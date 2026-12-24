import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

async function startCli(t, respond) {
  const home = mkdtempSync(join(tmpdir(), "postplan-cli-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const uploads = [];
  const server = createServer(async (req, res) => {
    if (req.url === "/api/me") {
      const accountId = req.headers.authorization === "Bearer other" ? "another" : "owner";
      return res.end(JSON.stringify({ accountId }));
    }
    let body = "";
    for await (const chunk of req) body += chunk;
    const upload = JSON.parse(body);
    uploads.push(upload);
    respond(upload, res, uploads.length);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const cli = fileURLToPath(new URL("../bin/postplan.js", import.meta.url));
  const env = { PATH: process.env.PATH, HOME: home, USERPROFILE: home,
    POSTPLAN_API_URL: "http://127.0.0.1:" + server.address().port, POSTPLAN_API_KEY: "test" };
  function publish(title, ...flags) {
    writeFileSync(join(home, "plan.html"), "<!doctype html><title>" + title + "</title>");
    return promisify(execFile)(process.execPath,
      [cli, "upload", "plan.html", "--json", ...flags], { cwd: home, env });
  }
  return { uploads, publish, env };
}

test("replacement keys recover pending uploads only for the same account", async t => {
  const { uploads, publish, env } = await startCli(t, (upload, res, count) => {
    if (count <= 2) return res.destroy();
    res.end(JSON.stringify({ ok: true, draftId: "a".repeat(26), versionNumber: 1, publicUrl: "https://plans.example/d/test" }));
  });
  await assert.rejects(publish("Plan", "--new"));
  env.POSTPLAN_API_KEY = "other";
  await assert.rejects(publish("Plan", "--new"));
  env.POSTPLAN_API_KEY = "replacement";
  await publish("Plan", "--new");
  assert.notEqual(uploads[1].operationId, uploads[0].operationId);
  assert.equal(uploads[2].operationId, uploads[0].operationId);
});

test("a committed copy now private keeps the next edit off the old public draft", async t => {
  const privateId = "p".repeat(26);
  const { uploads, publish } = await startCli(t, (upload, res, count) => {
    if (count === 2) return res.destroy();
    if (count === 3) return res.writeHead(409).end(JSON.stringify({
      code: "visibility_conflict", currentVisibility: "private",
      committed: { operationId: upload.operationId, draftId: privateId, versionNumber: 1, visibility: "public" }
    }));
    res.end(JSON.stringify({ ok: true, draftId: upload.draftId || "a".repeat(26), versionNumber: 1,
      visibility: count === 1 ? "public" : "private", publicUrl: "https://plans.example/d/test" }));
  });
  await publish("Original");
  await assert.rejects(publish("Copy", "--new", "--public"));
  await assert.rejects(publish("Copy", "--new", "--public"), e => JSON.parse(e.stdout).currentVisibility === "private");
  await publish("Edit");
  assert.equal(uploads[2].operationId, uploads[1].operationId);
  assert.equal(uploads[3].draftId, privateId);
  assert.equal(uploads[3].expectedVersion, 1);
});

test("an explicit operation replay cannot replace a newer private binding with a public one", async t => {
  const privateId = "p".repeat(26);
  const { uploads, publish } = await startCli(t, (upload, res, count) => {
    const isPublic = upload.visibility === "public";
    res.end(JSON.stringify({ ok: true, draftId: isPublic ? "a".repeat(26) : privateId, versionNumber: 1,
      visibility: isPublic ? "public" : "private", replayed: count === 3, publicUrl: "https://plans.example/d/test" }));
  });
  const args = ["Original", "--new", "--public", "--operation-id", "explicit-operation-id"];
  await publish(...args);
  await publish("Private", "--new", "--private");
  await publish(...args);
  await publish("Edit");
  assert.equal(uploads[3].draftId, privateId);
});

for (const code of ["source_unavailable", "target_unavailable"]) {
  test(`retrying --new after a rebind preserves the operation and prevents public edits on ${code}`, async t => {
    await checkUnavailableCopy(t, code);
  });
}

async function checkUnavailableCopy(t, code) {
  const { uploads, publish } = await startCli(t, (upload, res, count) => {
    if (count === 2) return res.destroy();
    if (upload.copyFrom?.includes("1".repeat(26))) {
      if (code === "target_unavailable") return res.writeHead(409).end(JSON.stringify({ code }));
      return res.writeHead(409).end(JSON.stringify({
        code, currentVisibility: "private",
        committed: { operationId: upload.operationId, draftId: "2".repeat(26), versionNumber: 1 }
      }));
    }
    res.end(JSON.stringify({
      ok: true, draftId: String(count).repeat(26), versionNumber: 1,
      publicUrl: "https://plans.example/d/test", visibility: upload.visibility === "public" ? "public" : "private"
    }));
  });
  await publish("Plan", "--new", "--private");
  await assert.rejects(publish("Plan", "--new"));
  await publish("Plan", "--new", "--public");
  for (let attempt = 0; attempt < 2; attempt++) {
    await assert.rejects(publish("Plan", "--new"), e => JSON.parse(e.stdout).code === code);
    const retry = uploads.at(-1);
    assert.equal(retry.operationId, uploads[1].operationId);
    assert.equal(retry.visibility, "inherit");
    assert.deepEqual(retry.copyFrom, ["1".repeat(26), "3".repeat(26)]);
  }
  await assert.rejects(publish("Private edit"), e => JSON.parse(e.stdout).code === "audience_required");
  assert.equal(uploads.length, 5);
  await publish("Plan", "--new", "--private");
  assert.equal(uploads.at(-1).visibility, "private");
  await publish("Private edit");
  assert.equal(uploads.at(-1).draftId, "6".repeat(26));
}

test("a lost receipt survives a rollback and a newer edit without rewinding the binding", async t => {
  const draftId = "a".repeat(26);
  const { uploads, publish } = await startCli(t, (upload, res, count) => {
    if (count === 2) return res.destroy();
    if (count === 3) return res.writeHead(404).end("Missing v2 endpoint");
    const versionNumber = Number(upload.html.match(/<title>(\d+)/)[1]);
    res.end(JSON.stringify({ ok: true, draftId, versionNumber, publicUrl: "https://plans.example/d/test" }));
  });
  await publish("1");
  await assert.rejects(publish("2"));
  await assert.rejects(publish("2"), e => JSON.parse(e.stdout).status === 404);
  await publish("3", "--draft", draftId, "--if-version", "2");
  await publish("2");
  assert.equal(uploads[4].operationId, uploads[1].operationId);
  assert.equal(uploads[4].expectedVersion, 1);
  await publish("4");
  assert.equal(uploads[5].expectedVersion, 3);
});

test("overlapping edits advance the same draft to the newest acknowledged version", async t => {
  const draftId = "a".repeat(26);
  const received = new EventEmitter();
  const { uploads, publish } = await startCli(t, (upload, res, versionNumber) => {
    const reply = () => res.end(JSON.stringify({ ok: true, draftId, versionNumber, publicUrl: "https://plans.example/d/test" }));
    if (versionNumber === 2 || versionNumber === 3) received.emit("upload", reply);
    else reply();
  });
  await publish("One");
  // Both commands read the v1 binding before either receipt arrives.
  const second = publish("Two");
  const [replySecond] = await once(received, "upload");
  const third = publish("Three", "--draft", draftId, "--if-version", "2");
  const [replyThird] = await once(received, "upload");
  replySecond();
  replyThird();
  await Promise.all([second, third]);
  await publish("Four");
  assert.equal(uploads.at(-1).expectedVersion, 3);
});

test("recovering a private upload keeps later edits off an intervening public draft", async t => {
  const privateId = "p".repeat(26);
  const { uploads, publish } = await startCli(t, (upload, res, count) => {
    if (count === 1) return res.destroy();
    const isPublic = upload.visibility === "public";
    res.end(JSON.stringify({
      ok: true, draftId: isPublic ? "a".repeat(26) : privateId, versionNumber: 1,
      publicUrl: "https://plans.example/d/test", visibility: isPublic ? "public" : "private"
    }));
  });
  await assert.rejects(publish("Private", "--new", "--private"));
  await publish("Other", "--new", "--public");
  await publish("Private", "--new", "--private");
  await publish("Private edit");
  assert.equal(uploads[2].operationId, uploads[0].operationId);
  assert.equal(uploads[3].draftId, privateId);
});
