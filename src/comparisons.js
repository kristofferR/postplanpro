import { pool, withTransaction } from "./db.js";
import { draftUrl, httpError } from "./access.js";
import { newInternalId } from "./ids.js";

export async function listComparisons(accountId) {
  const result = await pool.query(
    `SELECT id, title, is_public, picked, updated_at,
       (SELECT count(*)::int FROM comparison_entries e WHERE e.comparison_id = c.id) AS entry_count
     FROM comparisons c WHERE account_id = $1 ORDER BY updated_at DESC`,
    [accountId]
  );
  return result.rows;
}

export async function createComparison(accountId, { title, entries = [], isPublic = false }) {
  if (typeof title !== "string" || !title.trim() || title.length > 200 ||
      typeof isPublic !== "boolean" || !Array.isArray(entries) || entries.length > 26) {
    throw httpError(400, "Choose a title and up to 26 drafts.");
  }
  return withTransaction(async client => {
    const id = newInternalId();
    await client.query(
      "INSERT INTO comparisons (id, account_id, title, is_public) VALUES ($1, $2, $3, $4)",
      [id, accountId, title.trim(), isPublic]
    );
    for (const entry of entries) await submit(client, { id, account_id: accountId, is_public: isPublic }, entry);
    return id;
  });
}

// Serialize submissions on the parent so two agents never receive the same letter.
export async function changeComparison(accountId, id, action, input) {
  return withTransaction(async client => {
    const { rows } = await client.query("SELECT * FROM comparisons WHERE id = $1 AND account_id = $2 FOR UPDATE", [id, accountId]);
    const comparison = rows[0];
    if (!comparison) throw httpError(404, "Comparison not found.");
    if (action === "add") {
      await submit(client, comparison, input);
      await client.query("UPDATE comparisons SET updated_at = now() WHERE id = $1", [id]);
    } else if (action === "pick") {
      const letter = String(input?.letter || "").toUpperCase();
      if (!input?.versionId && (!Number.isInteger(input?.version) || input.version < 1 || input.version > 999999999)) {
        throw httpError(400, "Specify the proposal version you reviewed.");
      }
      if (!/^[A-Z]$/.test(letter)) throw httpError(400, "Choose a letter from A to Z.");
      const result = await client.query(
        `UPDATE comparisons c SET picked = e.position, picked_version_id = e.version_id, updated_at = now()
         FROM comparison_entries e JOIN drafts d ON d.id = e.draft_id
         WHERE c.id = $1 AND c.id = e.comparison_id AND e.position = $2 AND d.deleted_at IS NULL AND NOT d.access_disabled
           AND (d.disabled_at IS NULL OR (d.is_private AND NOT c.is_public))
           AND (($3::text IS NOT NULL AND e.version_id = $3) OR
             ($3::text IS NULL AND e.version_id IN (SELECT id FROM draft_versions WHERE draft_id = d.id AND version_number = $4)))`,
        [id, letter.charCodeAt(0) - 65, input.versionId ?? null, input.version ?? null]
      );
      if (!result.rowCount) throw httpError(409, "Proposal unavailable or changed. Reload the comparison.");
    } else {
      throw httpError(400, "Unknown comparison action.");
    }
  });
}

async function submit(client, comparison, entry) {
  const { ref, version } = entry || {};
  if (typeof ref !== "string" || (version != null && (!Number.isInteger(version) || version < 1 || version > 999999999))) {
    throw httpError(400, "Invalid draft or version.");
  }
  const { rows } = await client.query(
    `SELECT d.id, v.id AS version_id FROM drafts d JOIN draft_versions v ON v.draft_id = d.id
     WHERE d.account_id = $1 AND (d.id = $2 OR d.slug = $2) AND d.deleted_at IS NULL AND NOT d.access_disabled
       AND (d.disabled_at IS NULL OR (d.is_private AND NOT $3))
       AND (($4::int IS NULL AND v.id = d.current_version_id) OR v.version_number = $4)`,
    [comparison.account_id, ref.trim().toLowerCase(), comparison.is_public, version ?? null]
  );
  if (!rows.length) throw httpError(404, "Draft or version unavailable. Public comparisons require public drafts you own.");
  const draft = rows[0];
  const params = [comparison.id, draft.id, draft.version_id];
  // Resubmitting a revision keeps the same letter and any previous decision.
  const updated = await client.query(
    "UPDATE comparison_entries SET version_id = $3 WHERE comparison_id = $1 AND draft_id = $2", params
  );
  if (updated.rowCount) return;
  const added = await client.query(
    `INSERT INTO comparison_entries (comparison_id, draft_id, version_id, position)
     SELECT $1, $2, $3, count(*) FROM comparison_entries WHERE comparison_id = $1 HAVING count(*) < 26`,
    params
  );
  if (!added.rowCount) throw httpError(400, "A comparison holds at most 26 drafts.");
}

export async function readComparison(id, accountId, requestBaseUrl) {
  const { rows } = await pool.query(
    "SELECT * FROM comparisons WHERE id = $1 AND (is_public OR account_id = $2)", [id, accountId]
  );
  const comparison = rows[0];
  if (!comparison) throw httpError(404, "Comparison not found.");
  const entries = await pool.query(
    `SELECT e.position, d.id, d.is_private, v.id AS version_id, coalesce(v.title, d.title) AS title,
       v.version_number, latest.version_number AS latest, picked.version_number AS picked
     FROM comparison_entries e
     LEFT JOIN drafts d ON d.id = e.draft_id AND d.account_id = $2 AND d.deleted_at IS NULL AND NOT d.access_disabled
       AND (d.disabled_at IS NULL OR (d.is_private AND NOT $3))
     LEFT JOIN draft_versions v ON v.id = e.version_id AND v.draft_id = d.id
     LEFT JOIN draft_versions latest ON latest.id = d.current_version_id
     LEFT JOIN draft_versions picked ON picked.id = $4 AND picked.draft_id = d.id
     WHERE e.comparison_id = $1 ORDER BY e.position`,
    [id, comparison.account_id, comparison.is_public, comparison.picked_version_id]
  );
  const owner = comparison.account_id === accountId;
  return {
    id, title: comparison.title, owner, isPublic: comparison.is_public,
    picked: comparison.picked == null ? null : String.fromCharCode(65 + comparison.picked),
    entries: entries.rows.map(row => {
      const letter = String.fromCharCode(65 + row.position);
      if (!row.id || !row.version_id) return { letter, unavailable: true };
      const base = draftUrl(row, requestBaseUrl, true);
      return {
        letter, title: row.title, draftId: row.id, version: row.version_number, versionId: row.version_id,
        url: `${base}/v/${row.version_number}/`,
        previewUrl: row.is_private ? `/preview/${id}/${row.version_id}/` : undefined,
        latest: row.latest,
        latestUrl: `${base}/v/${row.latest}/`,
        pickedVersion: row.picked, pickedUrl: row.picked ? `${base}/v/${row.picked}/` : null
      };
    })
  };
}
