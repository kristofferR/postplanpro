import { structuredPatch } from "diff";
import { sha256 } from "./crypto.js";
import { getHtmlObject } from "./storage.js";

// A report can contain large screenshots. Show which assets changed without
// copying their base64 into the diff.
function compact(html) {
  return html.replace(/;base64,[a-zA-Z0-9+/=]{256,}/g, data => ";base64,[sha256 " + sha256(data.slice(8)) + "]");
}

// Bound storage reads before fetching any HTML. A big rewrite still gets a
// page list, even when the preview cannot show individual lines.
export async function pageChanges(before, after, owner) {
  const previous = new Map(before.map(page => [page.path, page]));
  const current = new Map(after.map(page => [page.path, page]));
  // Owners can compare a pair of standard 4 MiB screenshot reports.
  let bytes = (owner ? 8 : 2) * 1024 * 1024;
  let reads = 16;
  const changes = [];
  const pending = [];
  for (const path of new Set([...previous.keys(), ...current.keys()])) {
    const a = previous.get(path);
    const b = current.get(path);
    if (a?.content_hash && a.content_hash === b?.content_hash) continue;
    let status = "modified";
    if (!a) status = "added";
    else if (!b) status = "removed";
    else if ((!a.content_hash || !b.content_hash) && a.file_size === b.file_size) status = "not compared";
    const item = { path, status, hunks: null };
    changes.push(item);
    const size = (a?.file_size ?? 0) + (b?.file_size ?? 0);
    const count = a && b ? 2 : 1;
    if (size > bytes || count > reads) continue;
    bytes -= size;
    reads -= count;
    pending.push(Promise.all([item, a ? getHtmlObject(a.object_key) : "", b ? getHtmlObject(b.object_key) : ""]));
  }

  const pages = await Promise.all(pending);
  const deadline = Date.now() + 60;
  let remaining = 160_000;
  for (const [item, oldHtml, newHtml] of pages) {
    if (oldHtml === newHtml) {
      item.status = "unchanged";
      continue;
    }
    if (item.status === "not compared") item.status = "modified";
    if (remaining <= 0 || Date.now() >= deadline) continue;
    const a = compact(oldHtml);
    const b = compact(newHtml);
    if (a.length + b.length > 512_000 || a.split("\n", 12001).length + b.split("\n", 12001).length > 12000) continue;
    const patch = structuredPatch(item.path, item.path, a, b, "", "", {
      context: 2, timeout: Math.max(1, deadline - Date.now()), maxEditLength: a && b ? 800 : 12000
    });
    if (!patch?.hunks.length) continue;
    const size = JSON.stringify(patch.hunks).length;
    if (size > remaining) continue;
    item.hunks = patch.hunks;
    remaining -= size;
  }
  return changes.filter(item => item.status !== "unchanged");
}
