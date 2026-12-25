import { accessLabel, accountMenu, brand, escapeHtml as esc, icon, updated } from "./web-ui.js";

const pageSize = 50;
const projects = ["#ad99ff", "#74bbf4", "#71cfa8", "#eba875", "#e18abb", "#86d1d9"];
const views = { all: "All drafts", favorites: "Favorites", comparisons: "Comparisons", new: "New comparison" };

function project(draft) {
  if (draft.project) return { key: "project:" + draft.project, label: draft.project };
  if (!draft.repoOrg || !draft.repoName) return { key: "none", label: "Unassigned" };
  const repo = draft.repoOrg + "/" + draft.repoName;
  const host = draft.repoHost?.toLowerCase();
  const label = host ? host + "/" + repo : repo;
  // Legacy local-folder tags have no host and may not exist on GitHub.
  return { key: "repo:" + label, label, repo, href: host ? `https://${label}` : null };
}

function projectList(drafts) {
  const groups = new Map();
  for (const draft of drafts) {
    const item = project(draft);
    if (!groups.has(item.key)) groups.set(item.key, { ...item, count: 0, lastPush: 0 });
    const group = groups.get(item.key);
    if (draft.latestVersionAt) group.lastPush = Math.max(group.lastPush, new Date(draft.latestVersionAt).getTime());
    group.count++;
  }
  // Assign colors by name so a new push doesn't change the other folders' colors.
  const folders = [...groups.values()].sort((a, b) => a.label.localeCompare(b.label));
  let i = 0;
  for (const folder of folders) {
    folder.color = folder.key === "none" ? "#929299" : projects[i++ % projects.length];
  }
  folders.sort((a, b) => (a.key === "none") - (b.key === "none") || b.lastPush - a.lastPush);
  return new Map(folders.map(folder => [folder.key, folder]));
}

function url(params) {
  const search = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v) search.set(k, v);
  return esc("/dashboard" + (search.size ? "?" + search : ""));
}

function navItem(href, symbol, text, count, active, color) {
  return `<a href="${href}" ${active ? 'aria-current="page"' : ""}>
    <span${color ? ` style="color:${color}"` : ""}>${icon(symbol)}</span>
    <span class="nav-name" title="${esc(text)}">${esc(text)}</span><span class="total">${count}</span>
  </a>`;
}

function navigation(session, drafts, groups, comparisons, view, current) {
  return `<aside id="rail" tabindex="-1" aria-label="Dashboard navigation">
    <div class="rail-head">${brand()}<a href="#content" class="mobile icon-button" aria-label="Close navigation">${icon("close")}</a></div>
    <nav aria-label="Library">
      ${navItem("/dashboard", "drafts", views.all, drafts.length, view === "all" && !current)}
      ${navItem("?view=favorites", "star", views.favorites, drafts.filter(d => d.favorite).length, view === "favorites")}
      ${navItem("?view=comparisons", "compare", views.comparisons, comparisons.length, view === "comparisons" || view === "new")}
    </nav>
    ${groups.size ? `<h2 id="projects-title">Projects</h2>
    <nav class="projects" aria-labelledby="projects-title">
      ${[...groups.values()].map(g => navItem(url({ project: g.key }), "folder", g.label, g.count, g === current, g.color)).join("")}
    </nav>` : ""}
    <div class="rail-footer"><a href="/cli/auth">${icon("terminal")}CLI setup</a>${accountMenu(session)}</div>
  </aside>
  <a href="#content" class="scrim" aria-label="Dismiss navigation" tabindex="-1"></a>
  <div class="mobile mobile-head"><a href="#rail" class="icon-button" aria-label="Open navigation" aria-controls="rail" aria-expanded="false">${icon("menu")}</a>${brand()}</div>`;
}

function filter(name, label, value, options, symbol) {
  return `<label class="filter">${icon(symbol)}${icon("down")}
    <select name="${name}" aria-label="${label}">${Object.entries(options).map(([key, text]) =>
      `<option value="${key}"${key === value ? " selected" : ""}>${text}</option>`).join("")}</select></label>`;
}

function searchBox(value, placeholder) {
  return `<div class="searchbox">
    <button type="submit" aria-label="Search">${icon("search")}</button>
    <input type="search" name="q" aria-label="Search drafts" placeholder="${placeholder}" value="${esc(value)}" maxlength="250">
    <kbd>/</kbd>
  </div>`;
}

function draftRow(draft, groups) {
  const id = esc(draft.draftId);
  const group = groups.get(project(draft).key);
  const detail = "/dashboard/drafts/" + id;
  const title = esc(draft.title);
  const match = draft.match;
  const version = draft.latestVersionNumber;
  const repo = draft.project && draft.repoOrg && draft.repoName && draft.repoOrg + "/" + draft.repoName;
  const secondary = [repo, draft.harness, draft.model, !match && draft.description].filter(Boolean).join(" · ");
  return `<div class="draft-row" id="draft-${id}">
    <div class="draft-info">
      <div class="doc">${icon("drafts")}</div>
      <div class="draft-text">
        <a class="row-title" href="${draft.disabled ? detail : esc(draft.publicUrl)}" ${draft.disabled ? "" : 'target="_blank" rel="noopener noreferrer"'}>${title}</a>
        <div class="secondary">
          ${group ? `<a href="${url({ project: group.key })}"><i style="background:${group.color}"></i><span>${esc(group.key === "none" ? draft.slug || draft.draftId : group.label)}</span></a>` : ""}
          ${secondary ? `<span class="description" title="${esc(secondary)}">${esc(secondary)}</span>` : ""}
        </div>
        ${match ? `<a class="snippet" href="${esc(match.url)}" target="_blank" rel="noopener noreferrer">${esc(match.snippet || match.heading || "Open match")}</a>` : ""}
      </div>
    </div>
    ${accessLabel(draft)}
    <a class="version" href="${detail}#history" title="${draft.versionCount} version${draft.versionCount === 1 ? "" : "s"}">${icon("history")}v${version ?? "?"}</a>
    ${updated(draft.updatedAt)}
    <div class="row-actions">
      <form method="post" action="${detail}/${draft.favorite ? "unfavorite" : "favorite"}">
        <button class="icon-button star${draft.favorite ? " on" : ""}" aria-label="Favorite" aria-pressed="${draft.favorite}" title="${draft.favorite ? "Remove from favorites" : "Add to favorites"}">${icon("star")}</button>
      </form>
      ${draft.disabled ? "" : `<button class="icon-button" data-copy="${esc(draft.publicUrl)}" title="Copy latest link" aria-label="Copy latest link">${icon("copy")}</button>`}
      <a class="icon-button" href="${detail}" title="Draft details">${icon("next")}<span class="sr">Details</span></a>
    </div>
  </div>`;
}

function section(label, drafts, groups) {
  if (!drafts.length) return "";
  return `<section class="drafts">
    <div class="columns"><h2>${label}</h2><span>Access</span><span>Version</span><span>Edited</span></div>
    ${drafts.map(draft => draftRow(draft, groups)).join("")}
  </section>`;
}

function comparisonList(comparisons) {
  if (!comparisons.length) return empty("No comparisons yet", "Choose drafts to review side by side.", "compare");
  return `<section class="boards">${comparisons.map(item => `
    <a class="board" href="/c/${esc(item.id)}">
      ${icon("compare")}<span><strong>${esc(item.title)}</strong>
        <span class="secondary">${item.entry_count} proposal${item.entry_count === 1 ? "" : "s"}${item.picked == null ? "" : " · Picked " + String.fromCharCode(65 + item.picked)}</span></span>
      ${accessLabel({ visibility: item.is_public ? "public" : "private" })}${updated(item.updated_at)}${icon("next")}
    </a>`).join("")}</section>`;
}

function newComparison(drafts) {
  const available = drafts.filter(d => !d.disabled && d.latestVersionNumber);
  return `<form method="post" action="/dashboard/comparisons" class="make">
    <div class="make-top"><div class="make-head">
      <input name="title" aria-label="Comparison title" required maxlength="200" placeholder="Comparison title">
      <label><input type="checkbox" name="public" aria-describedby="audience"> Public</label>
      <button class="button">Create comparison</button>
    </div>
    <p class="muted small" id="audience" aria-live="polite">Only you can open this comparison. You can add proposals later.</p>
    <div class="picker" hidden>
      <input type="search" placeholder="Find drafts, projects or models" aria-label="Find proposals">
      <button type="button" aria-pressed="false" disabled>0 selected</button>
    </div></div>
    ${available.map(d => `<label class="choice">
      <input type="checkbox" name="draft" value="${esc(d.draftId)}@${d.latestVersionNumber}" data-access="${d.visibility}">
      <span>${esc(d.title)}<span class="secondary">${esc([project(d).label, d.harness, d.model, "v" + d.latestVersionNumber].filter(Boolean).join(" · "))}</span></span>
      ${accessLabel(d)}</label>`).join("")}
    <p class="none muted" hidden>No matching drafts.</p>
  </form>`;
}

function empty(title, text, symbol = "drafts") {
  return `<div class="empty">${icon(symbol)}<h2>${title}</h2><p>${text}</p></div>`;
}

export function libraryPage({ session, drafts, results = drafts, query, comparisons, params }) {
  const groups = projectList(drafts);
  const view = typeof params.view === "string" && Object.hasOwn(views, params.view) ? params.view : "all";
  let current = view === "all" ? groups.get(params.project) : null;
  // Older dashboard links used the repository path alone.
  if (view === "all" && !current && typeof params.project === "string" && params.project.startsWith("repo:")) {
    const matches = [...groups.values()].filter(g => g.repo && "repo:" + g.repo === params.project);
    if (matches.length === 1) current = matches[0];
  }
  const accessOptions = { "": "All access", public: "Public", private: "Private", ...(!query && { disabled: "Disabled" }) };
  const sorts = { "": query ? "Relevance" : "Last edited", ...(query && { edited: "Last edited" }), name: "Title", versions: "Most versions" };
  const access = typeof params.access === "string" && Object.hasOwn(accessOptions, params.access) ? params.access : "";
  const sort = typeof params.sort === "string" && Object.hasOwn(sorts, params.sort) ? params.sort : "";
  const favorites = view === "favorites";
  const scope = { view: favorites ? view : "", project: current?.key };
  const list = results.filter(d => (!favorites || d.favorite) &&
    (!current || project(d).key === current.key) && (!access || (d.disabled ? "disabled" : d.visibility) === access));
  if (sort === "name") list.sort((a,b) => a.title.localeCompare(b.title));
  if (sort === "versions") list.sort((a,b) => b.versionCount - a.versionCount);
  if (sort === "edited") list.sort((a,b) => new Date(b.updatedAt) - new Date(a.updatedAt));
  const pages = Math.ceil(list.length / pageSize);
  const page = Math.min(Math.max(1, Number.parseInt(params.page, 10) || 1), pages || 1);
  const offset = (page - 1) * pageSize;
  const range = list.slice(offset, offset + pageSize);
  return { session, drafts, comparisons, groups, view, current, query, scope, range, sort, access,
    accessOptions, sorts, pages, page, offset, total: list.length, pin: !favorites && !query && !sort };
}

export function library(model) {
  const { session, drafts, comparisons, groups, view, current } = model;
  const heading = current?.label || views[view];
  const nav = navigation(session, drafts, groups, comparisons, view, current);
  const creating = view === "new";
  const boards = view === "comparisons";
  const action = creating ? '<a class="action" href="?view=comparisons">Cancel</a>' :
    `<a class="button" href="?view=new">${icon(boards ? "plus" : "compare")}${boards ? "New comparison" : "Compare drafts"}</a>`;
  const title = `<div class="title-line"><h1>${esc(heading)}</h1>
    ${current?.href ? `<a class="repo-link" href="${esc(current.href)}" target="_blank" rel="noopener noreferrer">Repository ↗</a>` : ""}${action}</div>`;
  const content = boards ? comparisonList(comparisons) : creating ? newComparison(drafts) :
    draftList(model);
  return { title: heading + " · Postplan", body: `<div class="library">${nav}<main id="content">${title}${content}</main></div>` };
}

function draftList({ drafts, query, scope, range, sort, access, accessOptions, sorts, pages, page, offset, total, pin, groups }) {
  const href = n => url({ ...scope, q: query, access, sort, page: n });
  const emptyState = !drafts.length ? empty("No drafts yet", 'Publish with <code>postplan upload plan.html</code> · <a href="/cli/auth">CLI setup</a>') :
    query || access ? empty("No matching drafts", `<a href="${url(scope)}">Clear search and filters</a>`, "search") :
    empty("No favorites yet", 'Use the star next to a draft to keep it here. <a href="/dashboard">All drafts</a>', "star");
  return `<form class="toolbar" action="/dashboard">
    ${Object.entries(scope).filter(([,v]) => v).map(([k,v]) => `<input type="hidden" name="${k}" value="${esc(v)}">`).join("")}
    ${searchBox(query, "Search drafts and page text")}
    ${filter("access", "Filter by access", access, accessOptions, "filter")}
    ${filter("sort", "Sort drafts", sort, sorts, "sort")}
    <noscript><button class="action">Apply</button></noscript>
  </form>
  ${total && (query || access) ? `<div class="result-count">${total} result${total === 1 ? "" : "s"} <a href="${url(scope)}">Clear filters</a></div>` : ""}
  ${total ? "" : emptyState}
  ${pin ? section("Favorites", range.filter(d => d.favorite), groups) : ""}
  ${section(query ? "Search results" : pin ? "Recent drafts" : "Drafts", pin ? range.filter(d => !d.favorite) : range, groups)}
  ${pages > 1 ? `<nav class="pagination" aria-label="Draft pages">
    <span>${offset + 1}–${offset + range.length} of ${total}</span>
    ${page > 1 ? `<a href="${href(page - 1)}">Previous</a>` : ""}
    ${page < pages ? `<a href="${href(page + 1)}">Next</a>` : ""}
  </nav>` : ""}`;
}
