import assert from "node:assert/strict";
import { once } from "node:events";
import { get } from "node:http";
import { test } from "node:test";
import { isDraftId, newDraftId } from "../src/ids.js";
import { getDraftRefFromHost, slugProblem } from "../src/public-url.js";

const publicBaseUrl = "https://*.plans.example";

test("new and legacy draft IDs resolve on wildcard hosts and stay reserved", () => {
  const id = newDraftId();
  assert.match(id, /^[a-z0-9]{26}$/);
  for (const ref of [id, "abc123def456"]) {
    assert.ok(isDraftId(ref));
    assert.ok(slugProblem(ref));
    assert.equal(getDraftRefFromHost({ publicBaseUrl, host: ref + ".plans.example" }), ref);
  }
  assert.equal(slugProblem("my-draft"), null);
  assert.equal(isDraftId("a".repeat(25)), false);
  assert.equal(isDraftId("../" + "a".repeat(23)), false);
});

process.env.DATABASE_URL = "postgres://127.0.0.1:1/unused";
process.env.POSTPLAN_PUBLIC_BASE_URL = publicBaseUrl;
process.env.POSTPLAN_TRUSTED_PROXIES = "";
const { createApp } = await import("../src/api.js");
const { pool } = await import("../src/db.js");

async function start(t, trusted = []) {
  const app = createApp();
  if (trusted.length) app.set("trust proxy", trusted);
  const queries = t.mock.method(pool, "query", async () => ({ rows: [] }));
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  function request(path, headers = {}, signal) {
    return new Promise((resolve, reject) => {
      get({ host: "127.0.0.1", port: server.address().port, path, headers, signal }, res => {
        res.resume();
        resolve(res);
      }).on("error", reject);
    });
  }
  return { request, queries, server };
}

test("one guessing budget across draft aliases, downloads, comparisons and shares", async t => {
  const { request, queries } = await start(t);
  for (let i = 1; i <= 20; i++) {
    const response = await request("/d/SAME/v/" + i + "/raw");
    assert.equal(response.statusCode, 404);
    assert.equal(response.headers["referrer-policy"], "no-referrer");
    assert.equal(response.headers["x-robots-tag"], "noindex, nofollow");
  }
  const paths = ["/d/same", "/api/drafts/same/source", "/changes/same/1/2",
    "/api/drafts/missing/source", "/changes/another/1/2", "/s/" + "a".repeat(43) + "/",
    "/c/board", "/api/comparisons/board", "/api/comparisons/another"];
  for (const path of paths) assert.equal((await request(path)).statusCode, 404);
  // Six distinct misses so far. Neither forwarded header is trusted by default.
  for (let i = 0; i < 10; i++) {
    const res = await request("/", {
      host: "draft" + i + ".plans.example",
      "x-forwarded-for": "192.0.2." + i,
      "x-real-ip": "192.0.2." + i
    });
    assert.equal(res.statusCode, 404);
  }
  const count = queries.mock.callCount();
  for (const path of paths) assert.equal((await request(path)).statusCode, 429);
  assert.equal(queries.mock.callCount(), count);
  assert.equal((await request("/healthz")).statusCode, 200);
});

test("trusted proxies isolate clients and cooldowns escalate then expire", async t => {
  const { request } = await start(t, ["loopback"]);
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  for (const seconds of [60, 300, 1800, 60]) {
    for (let i = 0; i < 16; i++) {
      const res = await request("/d/ref" + i, { "x-forwarded-for": "203.0.113." + i + ", 192.0.2.1" });
      assert.equal(res.statusCode, 404);
    }
    const blocked = await request("/s/missing/", { "x-forwarded-for": "192.0.2.1" });
    assert.equal(blocked.statusCode, 429);
    assert.equal(blocked.headers["retry-after"], String(seconds));
    assert.equal((await request("/d/other", { "x-forwarded-for": "192.0.2.2" })).statusCode, 404);
    now += (seconds === 1800 ? 3600 : seconds) * 1000;
  }
});

test("concurrent lookups count until they settle, even after disconnect", async t => {
  const { request, queries, server } = await start(t);
  let release;
  const pending = new Promise(resolve => { release = resolve; });
  queries.mock.mockImplementation(() => pending);
  const abort = new AbortController();
  const disconnected = new Promise(resolve => {
    server.once("request", (_req, res) => res.once("close", resolve));
  });
  const reads = Array.from({ length: 33 }, () => request("/d/missing", {}, abort.signal));
  const timeout = setTimeout(() => release({ rows: [] }), 5000);
  try {
    assert.equal((await Promise.race(reads)).statusCode, 429);
    assert.equal(queries.mock.callCount(), 32);
    abort.abort();
    await disconnected;
    assert.equal((await request("/d/other")).statusCode, 429);
  } finally {
    clearTimeout(timeout);
    release({ rows: [] });
    await Promise.allSettled(reads);
  }
  assert.equal((await request("/d/other")).statusCode, 404);
});
