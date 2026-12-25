import { pool } from "./db.js";
import { randomToken, sha256 } from "./crypto.js";
import { newInternalId } from "./ids.js";
import { getDraftPublicUrl, getHomeUrl } from "./public-url.js";
import { config } from "./config.js";

export function httpError(statusCode, message, details = {}) {
  return Object.assign(new Error(message), { statusCode, details });
}

export function draftUrl(draft, requestBaseUrl, pinned = false) {
  const options = { publicBaseUrl: config.publicBaseUrl, requestBaseUrl };
  if (draft.is_private) return `${getHomeUrl(options)}/d/${draft.id}`;
  return getDraftPublicUrl({ ...options, draftId: pinned ? draft.id : draft.slug || draft.id });
}

export async function restrictDraft(accountId, id, action, reason) {
  if (action !== "private" && action !== "disable") throw httpError(400, "Invalid action.");
  // No inverse toggle. Making a private draft public would also expose its history.
  const result = await pool.query(
    `UPDATE drafts SET is_private = is_private OR $3, access_disabled = NOT $3,
       disabled_at = CASE WHEN $3 THEN coalesce(disabled_at, now()) ELSE now() END,
       disabled_reason = $4, updated_at = now()
     WHERE (id = $1 OR slug = $1) AND account_id = $2 AND deleted_at IS NULL
       AND NOT access_disabled AND (disabled_at IS NULL OR is_private) RETURNING id`,
    [id, accountId, action === "private", action === "private" ? "Private draft." : reason || "Disabled by owner."]
  );
  if (!result.rowCount) throw httpError(404, "Draft not found.");
}

export async function createShare(accountId, ref, version, days, baseUrl) {
  if (days != null && (!Number.isInteger(days) || days < 1 || days > 365)) {
    throw httpError(400, "Choose an expiry between 1 and 365 days.");
  }
  if (version != null && (!Number.isSafeInteger(version) || version < 1 || version > 999999999)) {
    throw httpError(400, "Invalid version.");
  }
  const token = randomToken();
  const id = newInternalId();
  const { rows } = await pool.query(
    `INSERT INTO draft_shares (id, version_id, token_hash, expires_at)
     SELECT $1, v.id, $2, now() + $3::int * interval '1 day'
     FROM drafts d JOIN draft_versions v ON v.draft_id = d.id
     WHERE d.account_id = $4 AND (d.id = $5 OR d.slug = $5) AND d.deleted_at IS NULL
       AND d.is_private AND NOT d.access_disabled AND ($6::int IS NULL AND v.id = d.current_version_id OR v.version_number = $6)
     RETURNING expires_at, (SELECT version_number FROM draft_versions WHERE id = version_id) AS version`,
    [id, sha256(token), days ?? null, accountId, ref, version ?? null]
  );
  if (!rows.length) throw httpError(404, "Private draft or version not found. Public drafts already allow anyone to read them.");
  return { id, url: `${baseUrl}/s/${token}/`, version: rows[0].version, expiresAt: rows[0].expires_at };
}

export async function listShares(accountId, ref) {
  const { rows } = await pool.query(
    `SELECT s.id, v.version_number AS version, s.created_at AS "createdAt", s.expires_at AS "expiresAt"
     FROM draft_shares s JOIN draft_versions v ON v.id = s.version_id JOIN drafts d ON d.id = v.draft_id
     WHERE d.account_id = $1 AND (d.id = $2 OR d.slug = $2) AND d.is_private AND NOT d.access_disabled AND d.deleted_at IS NULL
       AND s.revoked_at IS NULL AND (s.expires_at IS NULL OR s.expires_at > now())
     ORDER BY s.created_at DESC`,
    [accountId, ref]
  );
  return rows;
}

export async function revokeShare(accountId, id) {
  const result = await pool.query(
    `UPDATE draft_shares s SET revoked_at = now() FROM draft_versions v, drafts d
     WHERE s.id = $1 AND v.id = s.version_id AND d.id = v.draft_id AND d.account_id = $2
       AND s.revoked_at IS NULL`,
    [id, accountId]
  );
  if (!result.rowCount) throw httpError(404, "Share link not found.");
}

export async function resolveShare(token) {
  if (!/^[A-Za-z0-9_-]{43}$/.test(token)) return null;
  const { rows } = await pool.query(
    `SELECT v.*, d.account_id FROM draft_shares s
     JOIN draft_versions v ON v.id = s.version_id JOIN drafts d ON d.id = v.draft_id
     WHERE s.token_hash = $1 AND s.revoked_at IS NULL AND (s.expires_at IS NULL OR s.expires_at > now())
       AND d.is_private AND NOT d.access_disabled AND d.deleted_at IS NULL`,
    [sha256(token)]
  );
  return rows[0];
}
