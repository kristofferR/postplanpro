import assert from "node:assert/strict";
import { once } from "node:events";
import { after, test } from "node:test";
import { S3Client } from "@aws-sdk/client-s3";
import { PGlite } from "@electric-sql/pglite";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";
import { sha256 } from "../src/crypto.js";

const db = await PGlite.create();
const socket = new PGLiteSocketServer({ db, host: "127.0.0.1", port: 0 });
await socket.start();
Object.assign(process.env, {
  DATABASE_URL: `postgres://postgres@${socket.getServerConn()}/postgres`,
  POSTPLAN_BOOTSTRAP_API_KEY: "test-key",
  AWS_ENDPOINT_URL: "http://127.0.0.1:1",
  AWS_S3_BUCKET_NAME: "test", AWS_ACCESS_KEY_ID: "test", AWS_SECRET_ACCESS_KEY: "test"
});
const { initDb, pool, ensureBootstrapApiKey, withTransaction } = await import("../src/db.js");
after(async () => {
  await pool.end();
  await socket.stop();
  await db.close();
});
const { createShare, resolveShare, restrictDraft } = await import("../src/access.js");
await initDb();

test("a writable rollback cannot shadow a permanent draft URL with a custom slug", async () => {
  await ensureBootstrapApiKey();
  const id = "d".repeat(26);
  const slug = "s".repeat(26);
  // Simulate a pre-upgrade slug, then install the new schema over it.
  await db.query("DROP TRIGGER reserve_draft_ids ON drafts");
  await db.query("INSERT INTO drafts (id, account_id, title, slug) VALUES ('legacy', 'acct_bootstrap', 'Old', $1)", [slug]);
  await initDb();
  await db.query("UPDATE drafts SET slug = $1 WHERE id = 'legacy'", [slug]);
  const insert = (id, slug) => db.query(
    "INSERT INTO drafts (id, account_id, title, slug) VALUES ($1, 'acct_bootstrap', 'Plan', $2)", [id, slug]);
  await insert(id, "regular-slug");
  const conflict = { code: "23505", constraint: "drafts_slug_idx" };
  await assert.rejects(insert("another", id), conflict);
  await assert.rejects(db.query("UPDATE drafts SET slug = $1 WHERE id = 'legacy'", [id]), conflict);
  await assert.rejects(insert(slug, null), conflict);
  for (const [ref, expected] of [[id, id], [slug, "legacy"]]) {
    const { rows } = await db.query("SELECT id FROM drafts WHERE id = $1 OR slug = $1", [ref]);
    assert.deepEqual(rows, [{ id: expected }]);
  }
});

test("an owner disable during rollback permanently closes existing shares", async () => {
  await pool.query(`
    INSERT INTO accounts (id, name) VALUES ('owner', 'Owner');
    INSERT INTO api_keys (id, account_id, name, key_hash) VALUES ('key', 'owner', 'Test', 'hash');
    INSERT INTO drafts (id, account_id, title) VALUES ('draft', 'owner', 'Plan');
    INSERT INTO draft_versions (id, draft_id, version_number, object_key, content_hash, file_size, created_by_api_key_id)
      VALUES ('version', 'draft', 1, 'file', 'hash', 1, 'key');
    UPDATE drafts SET current_version_id = 'version' WHERE id = 'draft';
  `);
  await restrictDraft("owner", "draft", "private");
  const share = await createShare("owner", "draft", 1, null, "https://plans.example");
  const token = new URL(share.url).pathname.split("/")[2];
  await restrictDraft("owner", "draft", "private");
  assert.ok(await resolveShare(token));

  // The old publisher appends the version and selects it in one transaction.
  const legacyUpload = () => withTransaction(async client => {
    await client.query(`INSERT INTO draft_versions
      (id, draft_id, version_number, object_key, content_hash, file_size, created_by_api_key_id)
      VALUES ('unchecked', 'draft', 2, 'other', 'hash2', 1, 'key')`);
    await client.query("UPDATE drafts SET current_version_id = 'unchecked' WHERE id = 'draft'");
  });
  await assert.rejects(legacyUpload(), { code: "42501" });

  // The 0.0.5 server knows only the timestamp and reason.
  await pool.query(`UPDATE drafts SET disabled_at = now(), disabled_reason = 'Disabled by owner.', updated_at = now()
    WHERE id = 'draft' AND account_id = 'owner' AND deleted_at IS NULL`);
  await assert.rejects(legacyUpload(), { code: "42501" });
  assert.equal((await pool.query("SELECT id FROM draft_versions WHERE draft_id = 'draft'")).rowCount, 1);
  await initDb();
  assert.equal(await resolveShare(token), undefined);
  await assert.rejects(restrictDraft("owner", "draft", "private"), { statusCode: 404 });
});

test("receipt recovery checks inherited privacy and reports a committed upload separately from current access", async t => {
  await ensureBootstrapApiKey();
  const { createApp } = await import("../src/api.js");
  const writes = t.mock.method(S3Client.prototype, "send", async () => ({}));
  const server = createApp().listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  async function upload(operationId, fields, status = 201, suffix = "") {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/api/v2/uploads${suffix}`, {
      method: "POST",
      headers: { Authorization: "Bearer test-key", "Content-Type": "application/json" },
      body: JSON.stringify({ operationId, html: "<!doctype html><title>Plan</title>", ...fields })
    });
    const body = await res.json();
    assert.equal(res.status, status, body.error);
    return body;
  }
  const absent = await upload("implicit-upload-id", {}, 409, "/replay");
  assert.equal(absent.code, "audience_required");
  assert.equal(writes.mock.callCount(), 0);
  const first = await upload("implicit-upload-id", {}, 201, "/");
  assert.equal(first.replayed, false);
  assert.equal((await upload(first.operationId, {}, 201, "/replay")).replayed, true);
  // Earlier servers recorded the literal request path, including a trailing slash.
  const previous = sha256(JSON.stringify(["/api/v2/uploads/", null, null, null, null, first.contentHash, null]));
  await pool.query("UPDATE upload_operations SET fingerprint = $1 WHERE operation_id = $2", [previous, first.operationId]);
  assert.equal((await upload(first.operationId, {}, 201, "/replay")).versionId, first.versionId);
  assert.equal((await upload(first.operationId, { visibility: "public" }, 409, "/replay")).code, "operation_conflict");
  const other = await upload("private-upload-id", { visibility: "private" });
  const edit = await upload("private-update-id", {
    draftId: other.draftId, expectedVersion: 1, html: "<!doctype html><title>Edited</title>"
  }, 200);
  assert.equal(edit.versionNumber, 2);
  const conflict = await upload(first.operationId, { visibility: "inherit", copyFrom: [other.draftId] }, 409);
  assert.equal(conflict.code, "visibility_conflict");
  assert.equal(conflict.committed.draftId, first.draftId);
  assert.equal(conflict.currentVisibility, "public");
  await restrictDraft("acct_bootstrap", other.draftId, "disable");
  const source = { visibility: "inherit", copyFrom: [other.draftId] };
  const unavailable = await upload(first.operationId, source, 409);
  assert.equal(unavailable.code, "source_unavailable");
  assert.equal(unavailable.committed.operationId, first.operationId);
  assert.equal(unavailable.committed.versionId, first.versionId);
  assert.equal(unavailable.currentVisibility, "public");
  const fresh = await upload("fresh-unavailable-id", source, 409);
  assert.equal(fresh.code, "source_unavailable");
  assert.equal(fresh.committed, undefined);

  await restrictDraft("acct_bootstrap", first.draftId, "private");
  await restrictDraft("acct_bootstrap", first.draftId, "disable");
  for (const fields of [source, {}]) {
    const disabled = await upload(first.operationId, fields, 409);
    assert.equal(disabled.code, "target_unavailable");
    assert.equal(disabled.committed.versionId, first.versionId);
    assert.equal(disabled.currentVisibility, "private");
  }
  await pool.query("UPDATE drafts SET deleted_at = now() WHERE id = $1", [first.draftId]);
  const deleted = await upload(first.operationId, {}, 409);
  assert.equal(deleted.code, "target_unavailable");
  assert.equal(deleted.committed, undefined);

  const explicit = await upload("explicit-public-id", { visibility: "public" });
  await restrictDraft("acct_bootstrap", explicit.draftId, "private");
  const changed = await upload(explicit.operationId, { visibility: "public" }, 409);
  assert.equal(changed.committed.versionId, explicit.versionId);
  assert.equal(changed.committed.visibility, "public");
  assert.equal(changed.currentVisibility, "private");
  assert.equal(writes.mock.callCount(), 4);
});
