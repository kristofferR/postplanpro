import assert from "node:assert/strict";
import { test } from "node:test";
import { libraryPage } from "../src/dashboard.js";

test("repository filters keep equal paths on different hosts separate", () => {
  const drafts = ["github.com", "gitlab.com", null].map(repoHost => ({
    repoHost, repoOrg: "acme", repoName: "web"
  }));
  const page = libraryPage({ drafts, params: { project: "repo:gitlab.com/acme/web" } });
  assert.equal(page.groups.size, 3);
  assert.deepEqual(page.range, [drafts[1]]);
  assert.equal(page.current.href, "https://gitlab.com/acme/web");
  assert.equal(page.groups.get("repo:acme/web").href, null);
  const legacy = libraryPage({ drafts: [drafts[0]], params: { project: "repo:acme/web" } });
  assert.equal(legacy.current.href, "https://github.com/acme/web");
});

process.env.DATABASE_URL = "postgres://127.0.0.1:1/unused";
const { searchSections } = await import("../src/search.js");

test("search joins inline text and separates blocks, line breaks and table cells", () => {
  const html = "<h2>Foo<em>bar</em></h2>one<div>foo<strong>bar</strong></div>two<br>three" +
    "<p>four <span>five</span></p><table><tr><td>six</td><td>seven</td></tr></table>";
  const [section] = searchSections([{ path: "index.html", html }]);
  assert.equal(section.heading, "Foobar");
  assert.equal(section.body, "one foobar two three four five six seven");
});

test("search keeps whole words at section boundaries and bounds unbroken text", () => {
  const html = "<h2>Title</h2>" + "x ".repeat(7998) + "needle " + "z".repeat(15999) + "😀";
  const sections = searchSections([{ path: "index.html", html }]);
  assert.equal(sections[1].body, "needle");
  assert.ok(sections.every(section => section.heading === "Title" && section.body.length <= 16000));
  assert.equal(sections.slice(2).map(section => section.body).join(""), "z".repeat(15999) + "😀");
});
