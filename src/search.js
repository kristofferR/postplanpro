import { parse } from "parse5";
import { pool, withTransaction } from "./db.js";
import { getHtmlObject } from "./storage.js";

const blockTags = new Set([
  "address", "article", "aside", "blockquote", "br", "caption", "dd", "details", "dialog", "div", "dl", "dt",
  "fieldset", "figcaption", "figure", "footer", "form", "header", "hr", "legend", "li", "main", "menu", "nav",
  "ol", "p", "pre", "section", "summary", "table", "td", "th", "tr", "ul"
]);

// Index static text only. Never evaluate a draft or load its images and scripts.
// Chunk long sections to keep each PostgreSQL tsvector well below its size limit.
export function searchSections(pages) {
  const sections = [];
  for (const { path, html } of pages) {
    let heading = "";
    let anchor = "";
    let words = [];
    function flush() {
      const body = words.join("").replace(/\s+/g, " ").trim();
      if (!body && !heading) return;
      let start = 0;
      do {
        let end = start + 16000;
        if (end < body.length) {
          const space = body.slice(start, end + 1).lastIndexOf(" ");
          if (space > 0) end = start + space;
          else if (body.codePointAt(end - 1) > 0xffff) end--;
        }
        sections.push({ path, heading, anchor, body: body.slice(start, end).toWellFormed() });
        start = body[end] === " " ? end + 1 : end;
      } while (start < body.length);
      words = [];
    }
    const stack = [parse(html)];
    const endHeading = Symbol();
    const space = { nodeName: "#text", value: " " };
    while (stack.length) {
      const node = stack.pop();
      if (node === endHeading) {
        heading = words.join("").replace(/\s+/g, " ").trim().slice(0, 300).toWellFormed();
        words = [];
        continue;
      }
      if (node.nodeName === "#text") {
        words.push(node.value);
        continue;
      }
      if (["script", "style", "head", "template", "svg", "noscript"].includes(node.tagName) ||
          node.attrs?.some(a => a.name === "hidden" || (a.name === "aria-hidden" && a.value === "true"))) continue;
      if (/^h[1-6]$/.test(node.tagName)) {
        flush();
        const id = node.attrs.find(a => a.name === "id")?.value;
        anchor = id && id.length <= 512 ? id.toWellFormed() : "";
        stack.push(endHeading);
      } else if (blockTags.has(node.tagName)) {
        // Inline markup can split a single word. Separate blocks on both sides.
        words.push(" ");
        stack.push(space);
      }
      if (node.childNodes) {
        for (let i = node.childNodes.length - 1; i >= 0; i--) stack.push(node.childNodes[i]);
      }
    }
    flush();
  }
  return sections.length ? sections : [{ path: pages[0]?.path ?? "index.html", heading: "", anchor: "", body: "" }];
}

export async function indexDraft(client, draftId, versionId, sections) {
  await client.query("DELETE FROM draft_search WHERE draft_id = $1", [draftId]);
  await client.query(
    `INSERT INTO draft_search (draft_id, version_id, path, section_number, anchor, heading, body)
     SELECT $1, $2, path, row_number() OVER (), anchor, heading, body
     FROM jsonb_to_recordset($3::jsonb) AS section(path text, anchor text, heading text, body text)`,
    [draftId, versionId, JSON.stringify(sections)]
  );
}

// Older drafts live in object storage. Read one at a time after startup, then
// recheck under the upload lock so a slow fetch cannot replace a newer index.
export async function backfillSearch() {
  const lock = await pool.connect();
  try {
    const { rows } = await lock.query("SELECT pg_try_advisory_lock(719854, 1) AS acquired");
    if (rows[0].acquired) await indexMissingDrafts();
  } finally {
    // Closing this dedicated connection releases the session lock on errors too.
    lock.release(true);
  }
}

async function indexMissingDrafts() {
  let cursor = "";
  while (true) {
    const { rows } = await pool.query(
      `SELECT d.id, v.id AS version_id, v.object_key FROM drafts d
       JOIN draft_versions v ON v.id = d.current_version_id
       WHERE d.id > $1 AND d.deleted_at IS NULL AND NOT d.access_disabled AND (d.disabled_at IS NULL OR d.is_private)
         AND NOT EXISTS (SELECT 1 FROM draft_search s WHERE s.draft_id = d.id AND s.version_id = v.id)
       ORDER BY d.id LIMIT 25`, [cursor]
    );
    if (!rows.length) return;
    for (const row of rows) {
      cursor = row.id;
      try {
        const extra = await pool.query("SELECT path, object_key FROM draft_pages WHERE draft_version_id = $1", [row.version_id]);
        const sections = [];
        for (const p of [{ path: "index.html", object_key: row.object_key }, ...extra.rows]) {
          const html = await getHtmlObject(p.object_key);
          for (const section of searchSections([{ path: p.path, html }])) sections.push(section);
        }
        await withTransaction(async client => {
          const current = await client.query("SELECT id FROM drafts WHERE id = $1 AND current_version_id = $2 AND deleted_at IS NULL AND NOT access_disabled FOR UPDATE", [row.id, row.version_id]);
          if (current.rowCount) await indexDraft(client, row.id, row.version_id, sections);
        });
      } catch (error) {
        console.warn("Could not index draft", row.id, error.name);
      }
    }
  }
}
