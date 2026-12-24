import { readFileSync } from "node:fs";
import { library } from "./dashboard.js";
import { accessLabel, accountMenu, brand, escapeHtml, icon } from "./web-ui.js";

const styles = readFileSync(new URL("./assets/web.css", import.meta.url), "utf8");
const interactions = readFileSync(new URL("./assets/web.js", import.meta.url), "utf8");

// Server-rendered dashboard pages. These are postplan's own UI (apex domain
// only) — unlike draft serving they may use inline styles/JS freely; the
// draft-serving CSP never applies here.

export function renderSignIn({ next }) {
  const target = `/auth/sign-in?next=${encodeURIComponent(next || "/dashboard")}`;
  return webPage({
    title: "Sign in — Postplan",
    body: `
      <main class="signin">
        <h1>${brand()}</h1>
        <p class="muted">Sign in to open your drafts and comparisons.</p>
        <a class="button" href="${escapeHtml(target)}">Continue with shoo ${icon("next")}</a>
      </main>
    `
  });
}

export function renderAuthError({ message }) {
  return webPage({
    title: "Sign-in problem — Postplan",
    body: `
      <main class="narrow center">
        <h1>Sign-in problem</h1>
        <p class="muted">${escapeHtml(message)}</p>
        <p><a class="button" href="/auth/sign-in">Try again</a></p>
      </main>
    `
  });
}

export function renderDashboard(options) {
  return webPage(library(options));
}

export function renderDraftDetail({ session, draft, versions, shares = [] }) {
  const base = "/dashboard/drafts/" + escapeHtml(draft.draftId);
  const isPrivate = draft.visibility === "private";
  const latest = versions[0]?.version_number;
  const pinned = number => escapeHtml(draft.versionBaseUrl) + "/v/" + Number(number);
  const rows = versions.map(v => {
    const n = Number(v.version_number);
    const author = [v.harness, v.model].filter(Boolean).join(" · ");
    const git = [v.git_branch, v.git_commit_sha?.slice(0, 7), v.git_dirty ? "Uncommitted changes" : null].filter(Boolean);
    return `<li class="revision">
      <div><div class="revision-name">
        ${draft.disabled ? "v" + n : `<a href="${pinned(n)}" target="_blank" rel="noopener noreferrer">v${n}</a>`}
        ${n === latest ? '<span class="latest">Latest</span>' : ""}
        ${escapeHtml(v.git_commit_subject || "")}
      </div>
      <div class="secondary">${author ? escapeHtml(author) + " · " : ""}${Math.ceil(v.file_size / 1024)} KiB · ${escapeHtml(formatDate(v.created_at))} UTC
        ${git.length ? " · " + escapeHtml(git.join(" · ")) : ""}</div></div>
      ${draft.disabled ? "" : `<div class="row-actions">
        ${n > 1 ? `<a class="changes-link" rel="nofollow" href="/changes/${escapeHtml(draft.draftId)}/${n - 1}/${n}">Changes</a>` : ""}
        <button class="icon-button" data-copy="${pinned(n)}/" title="Copy link to v${n}" aria-label="Copy link to v${n}">${icon("copy")}</button></div>`}
    </li>`;
  }).join("");
  return webPage({
    title: draft.title + " · Postplan",
    header: pageHeader({ session, active: "dashboard" }),
    body: `<main class="detail">
      <a class="back" href="/dashboard">${icon("back")} All drafts</a>
      <h1>${escapeHtml(draft.title)}</h1>
      <div class="detail-meta">${accessLabel(draft)}
        ${draft.disabled ? "" : `<a class="address" href="${escapeHtml(draft.publicUrl)}" target="_blank" rel="noopener noreferrer">${escapeHtml(draft.publicUrl.replace(/^https?:\/\//, ""))}</a>`}
        ${draft.project ? `<span>${escapeHtml(draft.project)}</span>` : ""}
        ${draft.repo ? `<span>${escapeHtml(draft.repo)}</span>` : ""}
        ${draft.sourceThread ? `<a href="${escapeHtml(draft.sourceThread)}">Source thread ${icon("open")}</a>` : ""}
      </div>
      ${draft.description ? `<p>${escapeHtml(draft.description)}</p>` : ""}
      ${draft.disabled ? "" : `<div class="controls">
        <a class="button" href="${escapeHtml(draft.publicUrl)}" target="_blank" rel="noopener noreferrer">Open draft ${icon("open")}</a>
        ${copyButton(draft.publicUrl, "Copy latest")}
        ${latest ? copyButton(draft.versionBaseUrl + "/v/" + latest + "/", "Cite v" + latest) : ""}
      </div>
      <p class="small muted">${isPrivate ? "Only you can open these links. Create a share link to give someone access to one version." : "Anyone with the link can read every version."}</p>
      ${isPrivate ? `<section><h2>Share a version</h2>
        <form method="post" action="${base}/share" class="controls">
          <select name="version" aria-label="Version">${versions.map(v => `<option value="${Number(v.version_number)}">v${Number(v.version_number)}</option>`).join("")}</select>
          <select name="days" aria-label="Expiry"><option value="7">7 days</option><option value="30">30 days</option><option value="">Until revoked</option></select>
          <button class="action">${icon("plus")}Create share link</button>
        </form>
        ${shares.map(share => `<form class="row share-row" action="${base}/revoke" method="post">
          <span>v${share.version} · Created ${formatDate(share.createdAt)} UTC<span class="secondary">${share.expiresAt ? "Expires " + formatDate(share.expiresAt) + " UTC" : "No expiry"}</span></span>
          <button class="linklike" name="share" value="${escapeHtml(share.id)}">Revoke</button></form>`).join("")}
      </section>` : ""}
      <details class="access-controls"><summary>Access controls ${icon("down")}</summary>
        <p>These changes are permanent. Readers may still have saved copies.</p><div class="controls">
        ${isPrivate ? "" : `<form action="${base}/private" method="post" data-confirm="Make every version private? This cannot be undone."><button class="action">Make all versions private</button></form>`}
        <form action="${base}/disable" method="post" data-confirm="Permanently disable every link, including your own?"><button class="action danger">Disable all links</button></form></div>
      </details>`}
      <section id="history"><h2>Version history <span class="total">${versions.length}</span></h2><ol>${rows}</ol></section>
    </main>`
  });
}

export function renderCliAuth({ session, keys = [] }) {
  const keyRows = keys
    .map(
      (key) => `
        <tr>
          <td>${escapeHtml(key.name)}</td>
          <td class="muted mono small">${escapeHtml(formatDate(key.created_at))}</td>
          <td class="muted mono small">${key.last_used_at ? escapeHtml(formatDate(key.last_used_at)) : "never used"}</td>
          <td>
            <form method="post" action="/cli/auth/keys/${escapeHtml(key.id)}/revoke">
              <button class="linklike" type="submit">Revoke</button>
            </form>
          </td>
        </tr>
      `
    )
    .join("\n");

  return webPage({
    title: "CLI setup — Postplan",
    header: pageHeader({ session, active: "cli" }),
    body: `
      <main class="narrow">
        <h1>Connect your CLI</h1>
        <p class="muted">Generate a key, then paste it into the waiting <code>postplan auth login</code> prompt in your terminal.</p>
        <form method="post" action="/cli/auth/keys">
          <button class="button" type="submit">Generate a new API key</button>
        </form>
        <p class="muted small">Each visit can mint a fresh key. Keys are shown once.</p>
        ${
          keys.length
            ? `<h2>Active keys</h2>
        <table>
          <tr><th>Name</th><th>Created</th><th>Last used</th><th></th></tr>
          ${keyRows}
        </table>`
            : ""
        }
      </main>
    `
  });
}

export function renderCliAuthKey({ session, token, keyName }) {
  return webPage({
    title: "Your new API key — Postplan",
    header: pageHeader({ session, active: "cli" }),
    body: `
      <main class="narrow">
        <h1>Your new API key</h1>
        <p class="muted">Named <strong>${escapeHtml(keyName)}</strong>. Shown once — copy it now and paste it into your terminal.</p>
        <div class="keybox">
          <code id="key">${escapeHtml(token)}</code>
          <button class="button" id="copy" type="button">Copy</button>
        </div>
        <p class="muted small">Terminal: <code>postplan auth login</code> (or <code>postplan auth set &lt;key&gt;</code>).</p>
        <script>
          document.getElementById("copy").addEventListener("click", async () => {
            await navigator.clipboard.writeText(document.getElementById("key").textContent);
            document.getElementById("copy").textContent = "Copied";
          });
        </script>
      </main>
    `
  });
}

export function renderShare(share, draftId) {
  return webPage({
    title: "Share version",
    body: `<main class="narrow">
      <h1>Share v${share.version}</h1>
      <p>Anyone with this link can open this version${share.expiresAt ? " until " + formatDate(share.expiresAt) + " UTC" : ""}. Copy it now. You can revoke it from the draft.</p>
      <p class="break"><a href="${escapeHtml(share.url)}" rel="noreferrer">${escapeHtml(share.url)}</a></p>
      ${copyButton(share.url,"Copy link")}
      <p><a href="/dashboard/drafts/${escapeHtml(draftId)}">Back to draft</a></p>
    </main>`
  });
}

function copyButton(url, label) {
  return `<button class="action" type="button" data-copy="${escapeHtml(url)}">${label}</button>`;
}

export function renderActionError(message) {
  return webPage({
    title: "Could not complete this action",
    body: `<main class="narrow"><h1>Could not complete this action</h1>
      <p>${escapeHtml(message)}</p><a href="/dashboard">Return to drafts</a></main>`
  });
}

export function renderChanges({ base, from, to, changes }) {
  const title = `Changes from v${from} to v${to}`;
  const files = changes.map(({ path, status, hunks }) => {
    const parts = hunks?.map(hunk => {
      const lines = hunk.lines.map(line => {
        const kind = line.startsWith("+") ? "added" : line.startsWith("-") ? "removed" : "";
        return `<span class="${kind}">${escapeHtml(line)}</span>`;
      });
      return `<pre class="patch"><span class="muted">@@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@</span>
${lines.join("\n")}</pre>`;
    });
    return `<section><h2>${escapeHtml(path)} · ${status}</h2>
      ${parts ? parts.join("") : "<p>Preview unavailable. Download both versions to compare this page.</p>"}</section>`;
  });
  return webPage({
    title,
    scripts: false,
    body: `<main><h1>${title}</h1>
      <div class="controls"><a href="${escapeHtml(base)}/v/${from}/">Open v${from}</a>
        <a href="${escapeHtml(base)}/v/${to}/">Open v${to}</a></div>
      ${files.join("") || "<p>The HTML is identical.</p>"}</main>`
  });
}

export function renderComparison(board, session) {
  const entries = board.entries.map(entry => {
    if (entry.unavailable) return `<section><h2>${entry.letter} · Unavailable</h2></section>`;
    const picked = entry.pickedVersion;
    const later = entry.latest > entry.version;
    return `<section>
      <div class="proposal-head">
        <h2><strong>${entry.letter}</strong> <a href="${escapeHtml(entry.url)}" target="_blank" rel="noopener noreferrer">${escapeHtml(entry.title)} · v${entry.version} ↗</a></h2>
        ${board.owner && picked !== entry.version ? `<form method="post" action="/c/${board.id}/pick">
          <input type="hidden" name="versionId" value="${escapeHtml(entry.versionId)}">
          <button class="action" name="letter" value="${entry.letter}">Pick ${entry.letter}</button></form>` : ""}
      </div>
      ${picked ? `<p class="chosen">✓ <a href="${escapeHtml(entry.pickedUrl)}" rel="noreferrer">Picked ${entry.letter} at v${picked}</a>
        ${picked !== entry.version ? ` · <a rel="nofollow" href="/changes/${escapeHtml(entry.draftId)}/${picked}/${entry.version}">Changes since pick</a>` : ""}</p>` : ""}
      ${later ? `<div class="controls small"><a href="${escapeHtml(entry.latestUrl)}" target="_blank" rel="noopener noreferrer">View newer v${entry.latest} ↗</a>
        <a rel="nofollow" href="/changes/${escapeHtml(entry.draftId)}/${entry.version}/${entry.latest}">Changes</a>
        ${board.owner ? `<form method="post" action="/c/${board.id}/add">
          <input type="hidden" name="ref" value="${escapeHtml(entry.draftId)}">
          <button class="linklike" name="version" value="${entry.latest}">Use v${entry.latest}</button></form>` : ""}</div>` : ""}
      <iframe title="Proposal ${entry.letter}" sandbox="allow-scripts allow-popups allow-popups-to-escape-sandbox" loading="lazy"
        referrerpolicy="no-referrer" src="${escapeHtml(entry.previewUrl || entry.url)}"></iframe>
    </section>`;
  }).join("");
  return webPage({
    title: board.title,
    header: board.owner ? pageHeader({ session, active: "dashboard" }) : "",
    body: `<main class="comparison">
      <h1>${escapeHtml(board.title)}</h1>
      <div class="controls"><span class="muted">${board.isPublic ? "Public" : "Only you"} · ${board.entries.length} proposals</span>
      ${copyButton("/c/" + board.id, "Copy comparison link")}</div>
      ${board.owner ? `<details><summary>Add a proposal</summary>
        <form class="controls" method="post" action="/c/${board.id}/add">
          <input name="ref" aria-label="Draft ID or slug" placeholder="Draft ID or slug" required>
          <button class="action">Add latest version</button>
        </form>
        <p class="small">Agents can submit with <code>postplan compare add ${board.id} &lt;draft&gt;</code>. A new version keeps the same letter.</p>
      </details>` : ""}
      <div class="proposals">${entries}</div>
    </main>`
  });
}

function pageHeader({ session, active }) {
  return `<header class="top"><nav>${brand()}
    <a href="/dashboard" class="${active === "dashboard" ? "active" : ""}">Drafts</a>
    <a href="/cli/auth" class="${active === "cli" ? "active" : ""}">CLI setup</a>
  </nav>${accountMenu(session)}</header>`;
}

function formatDate(value) {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "" : date.toISOString().slice(0, 16).replace("T", " ");
}

function webPage({ title, body, header = "", scripts = true }) {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <link rel="icon" href="/favicon.svg" type="image/svg+xml">
  <link rel="alternate icon" href="/favicon.png" type="image/png">
  <title>${escapeHtml(title)}</title>
  <meta name="color-scheme" content="dark">
  <style>${styles}</style>
</head>
<body>${header}${body}
${scripts ? `<div id="notice" role="status"></div><script>${interactions}</script>` : ""}
</body>
</html>`;
}
