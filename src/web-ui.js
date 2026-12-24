// All draft and account strings are untrusted, including titles and Git metadata.
export function escapeHtml(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

const paths = {
  drafts: "M5 3h9l5 5v13H5z M14 3v6h5 M9 13h6 M9 17h4",
  star: "m12 2 3.1 6.4 7 1-5.05 5 1.2 7-6.25-3.3-6.25 3.3 1.2-7-5.05-5 7-1Z",
  compare: "M3 5h7v14H3z M14 5h7v14h-7z",
  folder: "M2 6a2 2 0 0 1 2-2h5l2.5 3H20a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2z",
  terminal: "m5 6 6 6-6 6 M13 18h7",
  down: "m6 9 6 6 6-6",
  next: "m9 6 6 6-6 6",
  back: "M20 12H4m7-7-7 7 7 7",
  open: "M6 18 18 6M7 6h11v11",
  search: "M18 10.5a7.5 7.5 0 1 1-15 0 7.5 7.5 0 1 1 15 0ZM16 16l5 5",
  sort: "M8 20V4M4 8l4-4 4 4m4-4v16m-4-4 4 4 4-4",
  filter: "M3 7h6m4 0h8M3 17h10m4 0h4M13 7a2 2 0 1 1-4 0 2 2 0 1 1 4 0Zm4 10a2 2 0 1 1-4 0 2 2 0 1 1 4 0Z",
  lock: "M7 10V7a5 5 0 0 1 10 0v3M6 10h12a2 2 0 0 1 2 2v7a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2v-7a2 2 0 0 1 2-2ZM12 14v3",
  globe: "M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0ZM2 12h20M12 2c-5.5 5-5.5 15 0 20 5.5-5 5.5-15 0-20Z",
  disabled: "M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0ZM5 5l14 14",
  copy: "M9 9h11v12H9z M5 15H3V3h11v2",
  history: "M3 11a9 9 0 1 1 2 7M3 5v6h6m3-4v5l3 2",
  check: "m4 12 5 5 11-11",
  menu: "M3 6h18M3 12h18M3 18h18",
  close: "M5 5l14 14M5 19 19 5",
  plus: "M12 4v16M4 12h16",
  logout: "M10 3H4v18h6m-1-9h12m-5-5 5 5-5 5"
};

export function icon(name) {
  return `<svg aria-hidden="true" class="icon i-${name}" viewBox="0 0 24 24"><path d="${paths[name]}"/></svg>`;
}

export function brand() {
  return `<a href="/dashboard" class="brand"><svg aria-hidden="true" viewBox="0 0 30 30" width="28" height="28">
    <path fill="#7365e7" d="M2 6.5 18 1l2 19L4 27z"/>
    <path fill="#aea4ff" d="M7 5h13l6 6v16H7z"/>
    <path fill="#e4deff" d="M20 5v6h6z"/>
    <path stroke="#211945" stroke-width="1.8" d="M11.5 15h10m-10 4h7"/></svg>Postplan</a>`;
}

export function accountMenu(session = {}) {
  // Never show an email as the display name on a shared screen.
  const name = session.accountName && session.accountName !== session.email ? session.accountName : "Account";
  const avatar = typeof session.pictureUrl === "string" && session.pictureUrl.startsWith("https://")
    ? `<img class="avatar" src="${escapeHtml(session.pictureUrl)}" alt="" referrerpolicy="no-referrer">`
    : `<span class="avatar" aria-hidden="true">${escapeHtml(name.slice(0, 1).toUpperCase())}</span>`;
  return `<details class="account">
    <summary aria-label="Account menu">${avatar}<span class="person">${escapeHtml(name)}</span>${icon("down")}</summary>
    <div class="popover">
      ${session.email ? `<button type="button" class="muted small pii" title="Reveal email">${escapeHtml(session.email)}</button>` : ""}
      <form method="post" action="/auth/sign-out"><button>${icon("logout")}Sign out</button></form>
    </div>
  </details>`;
}

export function accessLabel(item) {
  const mode = item.disabled ? "Disabled" : item.visibility === "private" ? "Private" : "Public";
  return `<span class="access ${mode.toLowerCase()}">${icon({ Disabled: "disabled", Private: "lock", Public: "globe" }[mode])}${mode}</span>`;
}

export function updated(value) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  const minutes = Math.floor((Date.now() - date) / 60_000);
  const short = minutes < 1 ? "Just now" : minutes < 60 ? minutes + "m ago" :
    minutes < 1440 ? Math.floor(minutes / 60) + "h ago" : minutes < 10080 ? Math.floor(minutes / 1440) + "d ago" :
    date.toLocaleDateString("en-US", { timeZone: "UTC", month: "short", day: "numeric",
      year: date.getUTCFullYear() === new Date().getUTCFullYear() ? undefined : "numeric" });
  return `<time datetime="${date.toISOString()}" title="${date.toUTCString()}">${short}</time>`;
}
