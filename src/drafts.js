import { pool, withTransaction } from "./db.js";
import { draftUrl, httpError } from "./access.js";
import { config } from "./config.js";
import { getDraftRawUrl } from "./public-url.js";
import { validRepo } from "./repo.js";

// The "my docs" feed: every draft owned by an account, favorites first, then
// newest first, with the aggregates a dashboard needs (latest version, version
// count, repo). Shared by GET /api/drafts and the server-rendered dashboard.
export async function listAccountDrafts(accountId, { requestBaseUrl, query = "", deferSnippets = false }) {
  const q = typeof query === "string" ? query.trim().slice(0, 250) : "";
  // PostgreSQL inserts an extra token for hyphenated words. A literal phrase
  // ending in "post" can otherwise miss "post-merge" in the source.
  const phrase = q.match(/^"([^"]+)"$/)?.[1];
  const result = await pool.query(
    `
      SELECT
        d.id,
        d.slug,
        d.title,
        d.description, d.project, d.source_thread, d.is_private, d.access_disabled,
        ${q ? "hit.path, hit.anchor, hit.heading," : ""}
        ${q && deferSnippets ? "hit.section_number, cv.id AS version_id," : ""}
        ${q && !deferSnippets ? `ts_headline('simple', hit.body, coalesce(plainto_tsquery('simple', $3), search_query),
          'StartSel="", StopSel="", MaxWords=32, MinWords=12') AS snippet,` : ""}
        d.repo_org,
        d.repo_name,
        d.repo_host,
        d.created_at,
        d.updated_at,
        d.disabled_at,
        d.favorited_at,
        cv.version_number AS latest_version_number,
        cv.harness, cv.model,
        cv.created_at AS latest_version_at,
        COALESCE(vc.version_count, 0) AS version_count
      FROM drafts d
      LEFT JOIN draft_versions cv ON cv.id = d.current_version_id
      LEFT JOIN (
        SELECT draft_id, COUNT(*)::int AS version_count
        FROM draft_versions
        GROUP BY draft_id
      ) vc ON vc.draft_id = d.id
      ${q ? `
      CROSS JOIN websearch_to_tsquery('simple', $2) search_query
      LEFT JOIN LATERAL (
        SELECT s.path, s.anchor, s.heading, s.section_number, s.body, ts_rank(s.terms, search_query) AS score
        FROM draft_search s
        WHERE s.draft_id = d.id AND s.version_id = d.current_version_id
          AND (s.terms @@ search_query
            OR ($3::text IS NOT NULL
                AND strpos(lower(coalesce(s.heading, '') || ' ' || s.body), lower($3)) > 0))
        ORDER BY score DESC, s.section_number LIMIT 1
      ) hit ON true` : ""}
      WHERE d.account_id = $1
        AND d.deleted_at IS NULL
      ${q ? `AND NOT d.access_disabled AND (d.disabled_at IS NULL OR d.is_private) AND (hit.path IS NOT NULL OR
        to_tsvector('simple', concat_ws(' ', d.title, d.description, d.project, d.repo_org, d.repo_name, d.slug, d.id, cv.harness, cv.model)) @@ search_query)
      ORDER BY (to_tsvector('simple', d.title) @@ search_query) DESC, hit.score DESC NULLS LAST, d.updated_at DESC, d.id ${deferSnippets ? "" : "LIMIT 100"}`
      : "ORDER BY d.favorited_at IS NULL, d.updated_at DESC, d.id"}
    `,
    q ? [accountId, q, phrase ?? null] : [accountId]
  );

  return result.rows.map((row) => {
    const versionUrl = `${draftUrl(row, requestBaseUrl, true)}/v/${row.latest_version_number}/`;
    return {
      draftId: row.id,
      slug: row.slug ?? null,
      title: row.title,
      description: row.description,
      repoOrg: row.repo_org,
      repoName: row.repo_name,
      repoHost: row.repo_host,
      harness: row.harness ?? null,
      model: row.model ?? null,
      latestVersionNumber:
        row.latest_version_number === null ? null : Number(row.latest_version_number),
      versionCount: Number(row.version_count),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      latestVersionAt: row.latest_version_at,
      disabled: row.access_disabled || (Boolean(row.disabled_at) && !row.is_private),
      visibility: row.is_private ? "private" : "public",
      project: row.project,
      sourceThread: row.source_thread,
      versionUrl,
      match: row.path ? {
        ...(deferSnippets ? { section: row.section_number, versionId: row.version_id } : { snippet: row.snippet }),
        heading: row.heading,
        url: versionUrl + (row.path === "index.html" ? "" : row.path) +
          (row.anchor ? "#" + encodeURIComponent(row.anchor) : "")
      } : null,
      favorite: Boolean(row.favorited_at),
      publicUrl: draftUrl(row, requestBaseUrl),
      rawUrl: getDraftRawUrl({
        draftId: row.slug || row.id,
        publicBaseUrl: config.publicBaseUrl,
        requestBaseUrl
      })
    };
  });
}

// Resolve excerpts only after filtering and pagination. A concurrent edit
// cannot attach the new version's text to a link into the old one.
export async function loadDashboardSnippets(accountId, query, drafts) {
  const hits = drafts.filter(d => d.match);
  if (!hits.length) return;
  const { rows } = await pool.query(
    `SELECT s.draft_id, ts_headline('simple', s.body,
       coalesce(plainto_tsquery('simple', $3), websearch_to_tsquery('simple', $2)),
       'StartSel="", StopSel="", MaxWords=32, MinWords=12') AS snippet
     FROM unnest($4::text[], $5::int[]) AS hit(version_id, section_number)
     JOIN drafts d ON d.current_version_id = hit.version_id
     JOIN draft_search s ON s.draft_id = d.id AND s.version_id = hit.version_id AND s.section_number = hit.section_number
     WHERE d.account_id = $1 AND d.deleted_at IS NULL AND NOT d.access_disabled`,
    [accountId, query, query.match(/^"([^"]+)"$/)?.[1] ?? null, hits.map(d => d.match.versionId), hits.map(d => d.match.section)]
  );
  const snippets = new Map(rows.map(row => [row.draft_id, row.snippet]));
  for (const draft of hits) draft.match.snippet = snippets.get(draft.draftId);
}

// Check the version and the previous tag in the write itself. Roll back the
// whole batch if a draft moved, disappeared, or belongs to another account.
export async function changeRepos(accountId, edits) {
  if (!Array.isArray(edits) || !edits.length || edits.length > 100) {
    throw httpError(400, "Provide 1 to 100 repository edits.");
  }
  const ids = new Set();
  for (const edit of edits) {
    const { draftId, expectedVersion, before, after } = edit || {};
    if (typeof draftId !== "string" || !/^[a-z0-9]{12}$/.test(draftId) || ids.has(draftId) ||
        !Number.isSafeInteger(expectedVersion) || expectedVersion < 1 || expectedVersion > 2147483647) {
      throw httpError(400, "Each edit needs a distinct draft ID and its current version.");
    }
    ids.add(draftId);
    // Old clients guessed tags from local folder names, including spaces.
    if (before !== null && (!before || ![before.org, before.name, before.host].every(s =>
      s === null || (typeof s === "string" && s.length <= 255 && !/[\0\p{Cs}]/u.test(s))))) {
      throw httpError(400, "Specify the previous repository as {org, name, host} or null.");
    }
    if (after !== null && !validRepo(after?.org, after?.name, after?.host)) {
      throw httpError(400, "Specify the new repository as {org, name, host} or null.");
    }
  }
  return withTransaction(async client => {
    const result = await client.query(
      `UPDATE drafts d SET repo_org = e.next_repo->>'org', repo_name = e.next_repo->>'name',
          repo_host = e.next_repo->>'host'
       FROM jsonb_to_recordset($2::jsonb) AS e(id text, version int, prev_repo jsonb, next_repo jsonb)
       JOIN draft_versions v ON v.draft_id = e.id AND v.version_number = e.version
       WHERE d.id = e.id AND d.account_id = $1 AND d.deleted_at IS NULL AND d.current_version_id = v.id
         AND d.repo_org IS NOT DISTINCT FROM e.prev_repo->>'org'
         AND d.repo_name IS NOT DISTINCT FROM e.prev_repo->>'name'
         AND d.repo_host IS NOT DISTINCT FROM e.prev_repo->>'host'`,
      [accountId, JSON.stringify(edits.map(e => ({
        id: e.draftId, version: e.expectedVersion, prev_repo: e.before, next_repo: e.after
      })))]
    );
    if (result.rowCount !== edits.length) throw httpError(409, "Draft or repository changed or unavailable. Refresh the list and retry.");
    return result.rowCount;
  });
}

// Adds or removes one of the account's drafts from its favorites. `ref` is a
// draft ID or custom URL slug. Returns the draft ID, or null when the account
// has no such draft. Does not touch updated_at: favoriting is not an edit.
export async function setDraftFavorite(accountId, ref, favorite) {
  const result = await pool.query(
    `
      UPDATE drafts
      SET favorited_at = $3
      WHERE (id = $1 OR slug = $1)
        AND account_id = $2
        AND deleted_at IS NULL
      RETURNING id
    `,
    [ref, accountId, favorite ? new Date() : null]
  );
  return result.rows[0]?.id ?? null;
}

export async function getAccountDraftWithVersions(accountId, draftId, { requestBaseUrl }) {
  const draftResult = await pool.query(
    `
      SELECT *
      FROM drafts
      WHERE id = $1 AND account_id = $2 AND deleted_at IS NULL
      LIMIT 1
    `,
    [draftId, accountId]
  );
  const draft = draftResult.rows[0];
  if (!draft) return null;

  const versionsResult = await pool.query(
    `
      SELECT id, version_number, created_at, git_branch, git_commit_sha, harness, model,
             git_commit_subject, git_dirty, file_size
      FROM draft_versions
      WHERE draft_id = $1
      ORDER BY version_number DESC
    `,
    [draftId]
  );

  return {
    draft: {
      draftId: draft.id,
      title: draft.title,
      description: draft.description,
      publicUrl: draftUrl(draft, requestBaseUrl),
      versionBaseUrl: draftUrl(draft, requestBaseUrl, true),
      visibility: draft.is_private ? "private" : "public",
      disabled: draft.access_disabled || (Boolean(draft.disabled_at) && !draft.is_private),
      project: draft.project,
      repo: draft.repo_org && draft.repo_name ? draft.repo_org + "/" + draft.repo_name : null,
      sourceThread: draft.source_thread
    },
    versions: versionsResult.rows
  };
}
