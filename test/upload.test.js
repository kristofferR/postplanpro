import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { mkdtempSync, readdirSync, rmSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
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
      const reply = () => res.end(JSON.stringify({ accountId }));
      if (!server.emit("account", reply)) reply();
      return;
    }
    let body = "";
    for await (const chunk of req) body += chunk;
    const upload = JSON.parse(body);
    uploads.push(upload);
    respond(upload, res, uploads.length, req.url);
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
  return { uploads, publish, env, home, server };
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
  const replay = await publish(...args);
  assert.match(JSON.parse(replay.stdout).warnings.join(" "), /--draft/);
  await publish("Edit");
  assert.equal(uploads[3].draftId, privateId);
});

for (const code of ["source_unavailable", "target_unavailable", "visibility_conflict"]) {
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
        code, currentVisibility: code === "visibility_conflict" ? "public" : "private",
        committed: { operationId: upload.operationId, draftId: "2".repeat(26), versionNumber: 1 }
      }));
    }
    res.end(JSON.stringify({
      ok: true, draftId: String(count).repeat(26), versionNumber: 1,
      publicUrl: "https://plans.example/d/test", visibility: upload.visibility === "public" ? "public" : "private"
    }));
  });
  await publish("Plan", "--new", code === "visibility_conflict" ? "--public" : "--private");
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

test("a lost public reply can be recovered explicitly after an audience block", async t => {
  const original = "a".repeat(26);
  const recovered = "b".repeat(26);
  const { uploads, publish } = await startCli(t, (upload, res, count) => {
    if (count === 2) return res.destroy();
    if (count === 3) return res.writeHead(409).end(JSON.stringify({ code: "target_unavailable" }));
    res.end(JSON.stringify({ ok: true, draftId: count === 1 ? original : recovered,
      versionNumber: 1, replayed: count === 4, publicUrl: "https://plans.example/d/test", visibility: "public" }));
  });
  await publish("Original");
  await assert.rejects(publish("Public", "--new", "--public"));
  await assert.rejects(publish("Unavailable", "--new", "--operation-id", "deleted-operation-id"));
  await assert.rejects(publish("Edit"), e => JSON.parse(e.stdout).code === "audience_required");
  await publish("Public", "--new", "--public");
  assert.equal(uploads[3].operationId, uploads[1].operationId);
  await publish("Edit");
  assert.equal(uploads[4].draftId, recovered);
});

test("an explicit public replay clears only the block it observed, even for a repeated operation ID", async t => {
  const received = new EventEmitter();
  const { uploads, publish } = await startCli(t, (upload, res, count) => {
    if (upload.operationId === "deleted-operation-id") return res.writeHead(409).end(JSON.stringify({ code: "target_unavailable" }));
    const reply = () => res.end(JSON.stringify({ ok: true, draftId: "a".repeat(26), versionNumber: 1,
      visibility: "public", replayed: count > 1 && upload.operationId === "original-operation", publicUrl: "https://plans.example/d/test" }));
    if (count === 3) received.emit("upload", reply);
    else reply();
  });
  const args = ["Public", "--new", "--public", "--operation-id", "original-operation"];
  const block = () => assert.rejects(publish("Unavailable", "--new", "--public", "--operation-id", "deleted-operation-id"),
    e => JSON.parse(e.stdout).code === "target_unavailable");
  await publish(...args);
  await block();
  const delayed = publish(...args);
  const [reply] = await once(received, "upload");
  await publish(...args);
  await block();
  reply();
  const stale = await delayed;
  await assert.rejects(publish("Edit"), e => JSON.parse(e.stdout).code === "audience_required");
  assert.match(JSON.parse(stale.stdout).warnings.join(" "), /audience/);
  const replay = await publish(...args);
  assert.deepEqual(JSON.parse(replay.stdout).warnings, []);
  await publish("Edit");
  assert.equal(uploads.at(-1).draftId, "a".repeat(26));
});

test("a public reply already in flight cannot clear a newer audience block", async t => {
  const received = new EventEmitter();
  const { uploads, publish } = await startCli(t, (upload, res, count) => {
    if (count === 3) return res.writeHead(409).end(JSON.stringify({ code: "target_unavailable" }));
    const reply = () => res.end(JSON.stringify({ ok: true, draftId: String(count).repeat(26),
      versionNumber: 1, publicUrl: "https://plans.example/d/test", visibility: "public" }));
    if (count === 2) received.emit("upload", reply);
    else reply();
  });
  await publish("Original");
  const delayed = publish("Public", "--new", "--public");
  const [reply] = await once(received, "upload");
  await assert.rejects(publish("Unavailable", "--new", "--public", "--operation-id", "deleted-operation-id"),
    e => JSON.parse(e.stdout).code === "target_unavailable");
  reply();
  assert.match(JSON.parse((await delayed).stdout).warnings.join(" "), /audience/);
  await assert.rejects(publish("Edit"), e => JSON.parse(e.stdout).code === "audience_required");
  assert.equal(uploads.length, 3);
});

test("an ordinary edit cannot post to a public draft during a private upload", async t => {
  const received = new EventEmitter();
  const { uploads, publish } = await startCli(t, (upload, res, count) => {
    const reply = () => res.end(JSON.stringify({ ok: true, draftId: count === 1 ? "a".repeat(26) : "p".repeat(26),
      visibility: count === 1 ? "public" : "private", versionNumber: 1, publicUrl: "https://plans.example/d/test" }));
    if (count === 2) received.emit("upload", reply);
    else reply();
  });
  await publish("Public");
  const copy = publish("Private", "--new", "--private");
  const [reply] = await once(received, "upload");
  try {
    await assert.rejects(publish("Edit"), e => JSON.parse(e.stdout).code === "upload_in_progress");
    assert.equal(uploads.length, 2);
  } finally {
    reply();
    await copy;
  }
  await publish("Edit");
  assert.equal(uploads.at(-1).draftId, "p".repeat(26));
});

test("a gateway error after a private commit keeps edits off the old public draft", async t => {
  const { uploads, publish } = await startCli(t, (upload, res, count) => {
    if (count === 2) return res.writeHead(502).end("Bad gateway");
    res.end(JSON.stringify({ ok: true, draftId: count === 1 ? "a".repeat(26) : "p".repeat(26),
      versionNumber: 1, visibility: count === 1 ? "public" : "private", replayed: count === 3,
      publicUrl: "https://plans.example/d/test" }));
  });
  await publish("Public");
  await assert.rejects(publish("Private", "--new", "--private"), e => JSON.parse(e.stdout).status === 502);
  await assert.rejects(publish("Edit"), e => JSON.parse(e.stdout).code === "audience_required");
  assert.equal(uploads.length, 2);
  await publish("Private", "--new", "--private");
  assert.equal(uploads[2].operationId, uploads[1].operationId);
  await publish("Edit");
  assert.equal(uploads.at(-1).draftId, "p".repeat(26));
});

test("a dropped edit through the bound slug must settle before a private copy", async t => {
  const { uploads, publish } = await startCli(t, (upload, res, count) => {
    if (count === 2) return res.destroy();
    const copy = upload.visibility === "private";
    res.end(JSON.stringify({ ok: true, draftId: copy ? "p".repeat(26) : "a".repeat(26), slug: copy ? null : "report",
      versionNumber: count === 3 ? 2 : 1, visibility: copy ? "private" : "public",
      replayed: count === 3, publicUrl: "https://plans.example/d/test" }));
  });
  await publish("Public", "--slug", "report");
  await assert.rejects(publish("Edit", "--slug", "Report"));
  await assert.rejects(publish("Private", "--new", "--private"), e => JSON.parse(e.stdout).code === "unconfirmed_edit");
  assert.equal(uploads.length, 2);
  await publish("Edit", "--slug", "Report");
  assert.equal(uploads[2].operationId, uploads[1].operationId);
  assert.equal(uploads[2].expectedVersion, 1);
  await publish("Private", "--new", "--private");
  assert.equal(uploads.length, 4);
});

test("one receipt settles overlapping attempts of the same edit even when the other reply is lost", async t => {
  const received = new EventEmitter();
  const { uploads, publish, home } = await startCli(t, (upload, res, count) => {
    const reply = () => res.end(JSON.stringify({ ok: true, draftId: upload.visibility ? "p".repeat(26) : "a".repeat(26),
      versionNumber: count === 2 ? 2 : 1, visibility: upload.visibility || "public", publicUrl: "https://plans.example/d/test" }));
    if (count === 2) received.emit("upload", reply);
    else if (count === 3) res.destroy();
    else reply();
  });
  await publish("Original");
  const first = publish("Edit");
  const [reply] = await once(received, "upload");
  try {
    await assert.rejects(publish("Edit"), e => JSON.parse(e.stdout).code === "network");
    assert.equal(uploads[2].operationId, uploads[1].operationId);
  } finally {
    reply();
    await first;
  }
  await publish("Private", "--new", "--private");
  assert.deepEqual(readdirSync(join(home, ".postplan", "pending")), []);
});

test("a late duplicate receipt cannot restore a private draft after an explicit public switch", async t => {
  const received = new EventEmitter();
  const { uploads, publish } = await startCli(t, (upload, res, count) => {
    const isPrivate = count <= 3;
    const reply = () => res.end(JSON.stringify({ ok: true, draftId: (isPrivate ? "p" : "a").repeat(26),
      versionNumber: count === 2 || count === 3 ? 2 : 1, visibility: isPrivate ? "private" : "public",
      replayed: count === 3, publicUrl: "https://plans.example/d/test" }));
    if (count === 2) received.emit("upload", reply);
    else reply();
  });
  await publish("Original", "--private");
  const delayed = publish("Edit");
  const [reply] = await once(received, "upload");
  try {
    await publish("Edit");
    assert.equal(uploads[1].operationId, uploads[2].operationId);
    await publish("Public", "--new", "--public");
  } finally {
    reply();
  }
  const receipt = JSON.parse((await delayed).stdout);
  await publish("Next");
  assert.equal(uploads.at(-1).draftId, "a".repeat(26));
  assert.equal(receipt.draftId, "p".repeat(26));
  assert.match(receipt.warnings.join(" "), /--draft/);
});

test("only a definitive rejection settles an interrupted stale edit", async t => {
  const { uploads, publish } = await startCli(t, (upload, res, count) => {
    if (count === 2) return res.destroy();
    if (count === 3) return res.writeHead(403).end(JSON.stringify({ ok: false, error: "Denied by gateway" }));
    if (count === 4) return res.writeHead(409, { "X-Postplan-Upload": "1" }).end(JSON.stringify({
      ok: false, code: "version_conflict", draftId: upload.draftId, currentVersion: 2
    }));
    res.end(JSON.stringify({ ok: true, draftId: count === 1 ? "a".repeat(26) : "p".repeat(26),
      versionNumber: 1, visibility: count === 1 ? "public" : "private", publicUrl: "https://plans.example/d/test" }));
  });
  await publish("Public");
  await assert.rejects(publish("Edit"));
  await assert.rejects(publish("Edit"), e => JSON.parse(e.stdout).status === 403);
  await assert.rejects(publish("Private", "--new", "--private"), e => JSON.parse(e.stdout).code === "unconfirmed_edit");
  await assert.rejects(publish("Edit"), e => JSON.parse(e.stdout).code === "version_conflict");
  assert.equal(uploads[3].operationId, uploads[1].operationId);
  await publish("Private", "--new", "--private");
});

test("an unrelated live process with a reused PID does not own an old copy checkpoint", async t => {
  const { home, publish } = await startCli(t, (upload, res) => {
    res.end(JSON.stringify({ ok: true, draftId: "p".repeat(26), visibility: "private",
      versionNumber: 1, replayed: false, publicUrl: "https://plans.example/d/test" }));
  });
  await publish("Base", "--private");
  const [file] = readdirSync(join(home, ".postplan", "drafts"));
  const stale = join(home, ".postplan", "pending", file + ".saving." + process.pid + ".copy.old.operation");
  writeFileSync(stale, "");
  utimesSync(stale, 1, 1);
  await assert.rejects(publish("Edit"), e => JSON.parse(e.stdout).code === "audience_required");
  await publish("Copy", "--new", "--private");
  assert.deepEqual(readdirSync(join(home, ".postplan", "pending")), []);
});

test("replaying an already saved private binding clears only that operation's checkpoint", async t => {
  const { home, uploads, publish } = await startCli(t, (upload, res, count) => {
    if (count === 1) return res.destroy();
    res.end(JSON.stringify({ ok: true, draftId: "p".repeat(26), versionNumber: 1, visibility: "private",
      replayed: count > 1, publicUrl: "https://plans.example/d/test" }));
  });
  const args = ["Private", "--new", "--private", "--operation-id", "private-operation"];
  await assert.rejects(publish(...args));
  const pending = join(home, ".postplan", "pending");
  const [marker] = readdirSync(pending);
  await publish(...args);
  // Simulate exit just after writing the binding, with another receipt also outstanding.
  const unrelated = marker.replace(/[^.]+$/, "another");
  writeFileSync(join(pending, marker), "");
  writeFileSync(join(pending, unrelated), "");
  const replay = await publish(...args);
  assert.deepEqual(JSON.parse(replay.stdout).warnings, []);
  assert.deepEqual(readdirSync(pending), [unrelated]);
  unlinkSync(join(pending, unrelated));
  await publish("Edit");
  assert.equal(uploads.at(-1).draftId, "p".repeat(26));
});

test("two lost inherited copies can recover their receipts independently", async t => {
  const paths = [];
  const { home, uploads, publish } = await startCli(t, (upload, res, count, url) => {
    paths.push(url);
    if (count === 2 || count === 3) return res.destroy();
    res.end(JSON.stringify({ ok: true, draftId: String(count).repeat(26), versionNumber: 1, visibility: "private",
      replayed: count > 3, publicUrl: "https://plans.example/d/test" }));
  });
  await publish("Base", "--private");
  const pending = join(home, ".postplan", "pending");
  await assert.rejects(publish("A", "--new"));
  // Older CLI versions allowed both requests to run before either connection dropped.
  const first = readdirSync(pending).find(name => name.includes(".saving."));
  unlinkSync(join(pending, first));
  await assert.rejects(publish("B", "--new"));
  writeFileSync(join(pending, first), "");
  await publish("A", "--new");
  assert.equal(paths[3], "/api/v2/uploads/replay");
  assert.equal(uploads[3].operationId, uploads[1].operationId);
  await assert.rejects(publish("Edit"), e => JSON.parse(e.stdout).code === "audience_required");
  const second = await publish("B", "--new");
  assert.equal(uploads[4].operationId, uploads[2].operationId);
  assert.match(JSON.parse(second.stdout).warnings.join(" "), /--draft/);
  assert.deepEqual(readdirSync(pending), []);
  await publish("Edit");
  assert.equal(uploads.at(-1).draftId, "4".repeat(26));
});

test("a failed local save keeps the committed receipt and blocks accidental public uploads", async t => {
  const privateId = "p".repeat(26);
  const { home, uploads, publish } = await startCli(t, (upload, res, count) => {
    // Make the binding directory unwritable after the request reaches the server.
    if (count === 1) writeFileSync(join(home, ".postplan", "drafts"), "");
    res.end(JSON.stringify({ ok: true, draftId: privateId, versionNumber: 1,
      publicUrl: "https://plans.example/d/test", visibility: "private", replayed: count === 2 }));
  });
  await assert.rejects(publish("Private", "--new", "--private"), error => {
    const report = JSON.parse(error.stdout);
    assert.equal(report.code, "mapping_failed");
    assert.equal(report.ok, false);
    assert.equal(report.committed.draftId, privateId);
    assert.equal(report.committed.operationId, uploads[0].operationId);
    assert.match(report.committed.updateCommand, /--private/);
    return true;
  });
  unlinkSync(join(home, ".postplan", "drafts"));
  await assert.rejects(publish("Edit"), e => JSON.parse(e.stdout).code === "audience_required");
  assert.equal(uploads.length, 1);
  await publish("Private", "--new", "--private");
  assert.equal(uploads[1].operationId, uploads[0].operationId);
  await publish("Edit");
  assert.equal(uploads[2].draftId, privateId);
});

test("an edit paused at account lookup cannot use a public binding after private recovery", async t => {
  const privateId = "p".repeat(26);
  const { home, uploads, publish, server } = await startCli(t, (upload, res, count) => {
    res.end(JSON.stringify({ ok: true, draftId: upload.draftId || (count === 1 ? "a".repeat(26) : privateId),
      versionNumber: 1, publicUrl: "https://plans.example/d/test", visibility: count === 1 ? "public" : "private" }));
  });
  await publish("Public");
  const drafts = join(home, ".postplan", "drafts");
  const lock = join(drafts, readdirSync(drafts)[0] + ".lock");
  writeFileSync(lock, "");
  await assert.rejects(publish("Private", "--new", "--private"), e => JSON.parse(e.stdout).code === "mapping_failed");
  unlinkSync(lock);

  const lookup = once(server, "account");
  const edit = publish("Edit");
  const [resume] = await lookup;
  await publish("Private", "--new", "--private");
  resume();
  await assert.rejects(edit, e => JSON.parse(e.stdout).code === "binding_changed");
  assert.equal(uploads.length, 3);
  await publish("Edit");
  assert.equal(uploads[3].draftId, privateId);
});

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
    const reply = () => res.end(JSON.stringify({ ok: true, draftId, versionNumber, visibility: "private", publicUrl: "https://plans.example/d/test" }));
    if (versionNumber === 2 || versionNumber === 3) received.emit("upload", reply);
    else reply();
  });
  await publish("One", "--private");
  // Both commands read the v1 binding before either receipt arrives.
  const second = publish("Two", "--private");
  const [replySecond] = await once(received, "upload");
  const third = publish("Three", "--draft", draftId, "--if-version", "2");
  try {
    const [replyThird] = await Promise.race([once(received, "upload"), third]);
    replyThird();
  } finally {
    replySecond();
    await second;
  }
  await third;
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
