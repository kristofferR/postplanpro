import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

test("retrying --new keeps its ID and privacy sources after another upload rebinds the path", async t => {
  const home = mkdtempSync(join(tmpdir(), "postplan-cli-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  writeFileSync(join(home, "plan.html"), "<!doctype html><title>Plan</title>");
  const uploads = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const upload = JSON.parse(body);
    uploads.push(upload);
    if (uploads.length === 2) return res.destroy();
    if (upload.copyFrom?.includes("1".repeat(26))) {
      return res.writeHead(409).end(JSON.stringify({ code: "source_unavailable", error: "Choose an audience." }));
    }
    res.end(JSON.stringify({
      ok: true, draftId: String(uploads.length).repeat(26), versionNumber: 1,
      publicUrl: "https://plans.example/d/test", visibility: upload.visibility === "public" ? "public" : "private"
    }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const cli = fileURLToPath(new URL("../bin/postplan.js", import.meta.url));
  const env = { PATH: process.env.PATH, HOME: home, USERPROFILE: home,
    POSTPLAN_API_URL: "http://127.0.0.1:" + server.address().port, POSTPLAN_API_KEY: "test" };
  const publish = (...flags) => promisify(execFile)(process.execPath,
    [cli, "upload", "plan.html", "--new", "--json", ...flags], { cwd: home, env });

  await publish("--private");
  await assert.rejects(publish());
  await publish("--public");
  for (let attempt = 0; attempt < 2; attempt++) {
    await assert.rejects(publish(), e => JSON.parse(e.stdout).code === "source_unavailable");
    const retry = uploads.at(-1);
    assert.equal(retry.operationId, uploads[1].operationId);
    assert.equal(retry.visibility, "inherit");
    assert.deepEqual(retry.copyFrom, ["1".repeat(26), "3".repeat(26)]);
  }
  await publish("--private");
  assert.equal(uploads.at(-1).visibility, "private");
});
