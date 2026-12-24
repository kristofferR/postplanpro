import assert from "node:assert/strict";
import { test } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";

test("an owner disable during rollback permanently closes existing shares", async t => {
  const db = await PGlite.create();
  const socket = new PGLiteSocketServer({ db, host: "127.0.0.1", port: 0 });
  await socket.start();
  process.env.DATABASE_URL = `postgres://postgres@${socket.getServerConn()}/postgres`;
  const { initDb, pool } = await import("../src/db.js");
  t.after(async () => {
    await pool.end();
    await socket.stop();
    await db.close();
  });
  const { createShare, resolveShare, restrictDraft } = await import("../src/access.js");
  await initDb();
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

  // The 0.0.5 server knows only the timestamp and reason.
  await pool.query(`UPDATE drafts SET disabled_at = now(), disabled_reason = 'Disabled by owner.', updated_at = now()
    WHERE id = 'draft' AND account_id = 'owner' AND deleted_at IS NULL`);
  await initDb();
  assert.equal(await resolveShare(token), undefined);
  await assert.rejects(restrictDraft("owner", "draft", "private"), { statusCode: 404 });
});
