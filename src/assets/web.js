// Progressive enhancements for the account pages. Draft HTML never runs here.
const notice = document.querySelector("#notice");
let hideNotice;
function notify(text) {
  notice.textContent = text;
  clearTimeout(hideNotice);
  hideNotice = setTimeout(() => { notice.textContent = ""; }, 2200);
}

document.addEventListener("click", async event => {
  const menu = document.querySelector(".account[open]");
  if (menu && !menu.contains(event.target)) menu.open = false;
  if (event.target.matches(".pii")) event.target.focus();
  const copy = event.target.closest("[data-copy]");
  if (!copy) return;
  const link = new URL(copy.dataset.copy, location.href).href;
  try {
    await navigator.clipboard.writeText(link);
    notify("Link copied");
  } catch {
    window.prompt("Copy this link", link);
  }
});

const rail = document.querySelector("#rail");
const navToggle = document.querySelector('[aria-controls="rail"]');
function setNavigation(open) {
  if (!open && location.hash === "#rail") location.replace("#content");
  rail.classList.toggle("is-open", open);
  navToggle.setAttribute("aria-expanded", String(open));
  document.querySelector("#content").inert = open;
  document.querySelector(".mobile-head").inert = open;
  (open ? rail : navToggle).focus({ preventScroll: true });
}
if (rail) {
  const mobile = matchMedia("(max-width: 900px)");
  function syncNavigation() {
    const open = mobile.matches && location.hash === "#rail";
    if (open !== rail.classList.contains("is-open")) setNavigation(open);
  }
  syncNavigation();
  window.addEventListener("hashchange", syncNavigation);
  mobile.addEventListener("change", syncNavigation);
  for (const link of document.querySelectorAll('a[href="#rail"], a[href="#content"]')) {
    link.addEventListener("click", event => {
      event.preventDefault();
      setNavigation(link === navToggle);
    });
  }
}

document.addEventListener("keydown", event => {
  if (event.key === "Escape") {
    const menu = document.querySelector(".account[open]");
    if (menu) {
      menu.open = false;
      menu.querySelector("summary").focus();
    } else if (rail?.classList.contains("is-open")) {
      setNavigation(false);
    }
  }
  if (event.key !== "/" || event.ctrlKey || event.altKey || event.metaKey ||
      event.target.matches("input, select, textarea, [contenteditable]")) return;
  if (rail?.classList.contains("is-open")) return;
  const field = document.querySelector("input[type=search]");
  if (field) {
    event.preventDefault();
    field.select();
    field.focus();
  }
});

for (const filter of document.querySelectorAll(".filter select")) {
  filter.addEventListener("change", () => filter.form.requestSubmit());
}
for (const form of document.querySelectorAll("form[data-confirm]")) {
  form.addEventListener("submit", event => {
    if (!confirm(form.dataset.confirm)) event.preventDefault();
  });
}

document.addEventListener("submit", async event => {
  const form = event.target;
  const star = form.querySelector(".star");
  if (!star) return;
  event.preventDefault();
  star.disabled = true;
  try {
    const response = await fetch(form.action, { method: "POST", headers: { Accept: "application/json" } });
    if (response.redirected) return location.reload();
    if (!response.ok || !(await response.json()).ok) throw new Error();
    // Keep the current filter, page and scroll position when a draft moves.
    location.reload();
  } catch {
    star.disabled = false;
    notify("Could not update favorites. Try again.");
  }
});

const make = document.querySelector(".make");
if (make) {
  const search = make.querySelector("input[type=search]");
  const choices = [...make.querySelectorAll("input[name=draft]")];
  const showSelected = make.querySelector(".picker button");
  make.querySelector(".picker").hidden = choices.length === 0;
  let selectedOnly = false;
  const audience = make.querySelector("input[name=public]");
  function refresh() {
    const needle = search.value.trim().toLowerCase();
    const selected = choices.filter(box => box.checked);
    audience.disabled = selected.some(box => box.dataset.access === "private");
    if (audience.disabled) audience.checked = false;
    const full = selected.length >= 26;
    if (!selected.length) selectedOnly = false;
    showSelected.disabled = selected.length === 0;
    showSelected.setAttribute("aria-pressed", String(selectedOnly));
    showSelected.textContent = selectedOnly ? "Show all drafts" : selected.length + " / 26 selected";
    let visible = 0;
    for (const box of choices) {
      const row = box.closest("label");
      row.hidden = selectedOnly ? !box.checked : !row.textContent.toLowerCase().includes(needle);
      if (!row.hidden) visible++;
      box.disabled = (full && !box.checked) || (audience.checked && box.dataset.access === "private");
    }
    make.querySelector(".none").hidden = !choices.length || Boolean(visible);
    document.querySelector("#audience").textContent = audience.checked
      ? "Anyone with the link can see this comparison. Only public drafts are available."
      : audience.disabled ? "This comparison must stay private because it includes a private draft."
        : "Only you can open this comparison. You can add proposals later.";
  }
  showSelected.addEventListener("click", () => {
    selectedOnly = !selectedOnly;
    search.value = "";
    refresh();
    make.scrollIntoView();
  });
  search.addEventListener("input", () => { selectedOnly = false; });
  search.addEventListener("keydown", event => { if (event.key === "Enter") event.preventDefault(); });
  make.addEventListener("input", event => {
    if (event.target.name !== "title") refresh();
  });
  refresh();
}
