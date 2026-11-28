// Shared search and filter UI. Every tab that filters a list draws the same
// field and the same flyout, so they are defined once here.

const FACET_SEARCH_ICON = `<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="11" cy="11" r="6.5"></circle><path d="m16 16 4.5 4.5"></path></svg>`
const FACET_CLEAR_ICON = `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m7 7 10 10M17 7 7 17"></path></svg>`
const FACET_FILTER_ICON = `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 5h16l-6.5 8v5.5L10 21v-8Z"></path></svg>`

/// Search field markup: the clear button is not optional, the filter button is.
/// `sticky` pins the whole field while the page scrolls. Fields written into
/// index.html by hand must produce the same ids, or bindSearchField misses.
function searchFieldHtml(inputId, clearId, placeholder, value = "", filterId = "", { sticky = false, filterTip = "Фильтр", filterLabel = "" } = {}) {
  const filter = filterId
    ? `<button id="${filterId}" class="search-filter" type="button" aria-label="${esc(filterTip)}" data-tip="${esc(filterTip)}" aria-expanded="false">${FACET_FILTER_ICON}</button>`
    : ""
  return `<label class="search-field${sticky ? " is-sticky" : ""}"><span class="sr-only">${esc(filterLabel || placeholder)}</span><input id="${inputId}" type="search" placeholder="${esc(placeholder)}" autocomplete="off" value="${esc(value)}">${filter}<button id="${clearId}" class="search-clear" type="button" aria-label="Очистить поиск" data-tip="Очистить">${FACET_CLEAR_ICON}</button></label>`
}

/// Wire a search field: typing, the filter flyout, and the clear button. Clear
/// always drops the query and, through `onReset`, every filter the field owns —
/// that is what "clear" means everywhere in the app.
function bindSearchField({ input, clear, filter = "", onInput, onReset = null, onFilter = null }) {
  const box = $(input)
  box.oninput = (event) => onInput(event.target.value)
  if (filter) $(filter).onclick = () => onFilter?.()
  $(clear).onclick = () => {
    box.value = ""
    closeSearchMenu()
    // A field with its own reset owns the whole gesture: query, filters and
    // the single redraw that follows. Without one, clearing is just the query.
    if (onReset) onReset()
    else onInput("")
    box.focus()
  }
}

/// Mark a filter button as holding a non-default state. `label` is the current
/// state, shown in the tooltip so the button says what is on without opening it.
function syncFacetButton(filterId, active, label = "Фильтр") {
  const button = $(filterId)
  button.classList.toggle("is-active", active)
  button.dataset.tip = label
  button.setAttribute("aria-expanded", String(searchMenuAnchor === button))
}

/// The shared filter flyout.
///
/// `groups` are the tabs (one group means no tab strip). A group holds:
///   key, label        tab identity
///   entries()         every checkbox entry as { value, label, tip, html };
///                     the component filters it by the group's search query
///   selected()        Set of ticked values
///   toggle(value, checked)   called on a tick
///   paged, searchable, empty, searchLabel
///   panel(state, refresh)    custom markup instead of the checkbox list
///   extra             [{ id, icon, tip, onclick(menu, refresh) }] footer buttons
///   wire(menu, refresh, state)   own the checkbox listeners (logs stages a drag);
///                     paging, search and extra buttons are still wired here
///
/// `onClose` runs when the menu is dismissed. Returns a controller whose
/// `refresh()` re-renders the open menu and `state` names its current view.
function openFacetMenu(anchor, spec, onClose = null) {
  const state = { view: spec.groups[0].key, page: {}, query: {}, open: {} }
  for (const group of spec.groups) {
    state.page[group.key] = 0
    state.query[group.key] = ""
    state.open[group.key] = false
  }
  const refresh = () => {
    renderFacetMenu(searchMenu, spec, state, refresh)
    if (searchMenuAnchor) positionSearchMenu(searchMenuAnchor)
  }
  openSearchMenuContent(anchor, () => refresh(), onClose)
  return { refresh, state }
}

function renderFacetMenu(menu, spec, state, refresh) {
  const pageSize = spec.pageSize ?? 6
  const group = spec.groups.find((item) => item.key === state.view) ?? spec.groups[0]
  const query = (state.query[group.key] ?? "").trim().toLowerCase()
  const entries = group.panel
    ? []
    : (group.entries?.() ?? []).filter((entry) => !query || `${entry.label} ${entry.tip ?? ""}`.toLowerCase().includes(query))
  const pages = Math.max(1, Math.ceil(entries.length / pageSize))
  if (group.paged) state.page[group.key] = Math.min(state.page[group.key], pages - 1)
  const shown = group.paged ? entries.slice(state.page[group.key] * pageSize, (state.page[group.key] + 1) * pageSize) : entries
  const selected = group.selected?.() ?? new Set()
  const options = () =>
    shown.length
      ? shown
          .map((entry) => `<label class="log-facet-option" data-tip="${esc(entry.tip ?? entry.label)}"><input type="checkbox" value="${esc(entry.value)}" ${selected.has(entry.value) ? "checked" : ""}><span>${entry.html ?? esc(entry.label)}</span></label>`)
          .join("")
      : `<div class="empty-inline">${query ? "ничего не найдено" : group.empty ?? "значений пока нет"}</div>`
  const footer = [
    group.paged ? `<button type="button" data-facet-page="-1" aria-label="Предыдущая страница" ${state.page[group.key] === 0 ? "disabled" : ""}>‹</button>` : "",
    group.searchable
      ? `<button type="button" data-facet-search aria-label="${state.open[group.key] ? "Скрыть поиск" : "Показать поиск"}" data-tip="Поиск" aria-pressed="${state.open[group.key]}">${FACET_SEARCH_ICON}</button>`
      : "",
    ...(group.extra ?? []).map((item) => `<button type="button" data-facet-action="${esc(item.id)}" aria-label="${esc(item.tip)}" data-tip="${esc(item.tip)}">${item.icon}</button>`),
    group.paged ? `<button type="button" data-facet-page="1" aria-label="Следующая страница" ${state.page[group.key] >= pages - 1 ? "disabled" : ""}>›</button>` : "",
  ].filter(Boolean)

  menu.className = `search-menu log-filter-menu${spec.menuClass ? ` ${spec.menuClass}` : ""}`
  menu.innerHTML = `${spec.groups.length > 1
    ? `<div class="log-filter-tabs">${spec.groups.map((item) => `<button type="button" data-facet-view="${esc(item.key)}" class="${item.key === group.key ? "active" : ""}" aria-pressed="${item.key === group.key}">${esc(item.label)}</button>`).join("")}</div>`
    : ""}
    ${group.panel ? group.panel(state, refresh) : `<div class="log-facet-options" role="group" aria-label="${esc(group.label)}">${options()}</div>`}
    ${footer.length ? `<div class="log-facet-footer" style="--facet-slots:${footer.length}">${footer.join("")}</div>` : ""}
    ${group.searchable && state.open[group.key] ? `<input class="log-facet-search" type="search" aria-label="${esc(group.searchLabel ?? "Поиск")}" placeholder="Поиск" value="${esc(state.query[group.key])}" autocomplete="off">` : ""}`

  menu.querySelectorAll("[data-facet-view]").forEach((button) => {
    button.onclick = () => {
      state.view = button.dataset.facetView
      refresh()
    }
  })
  menu.querySelectorAll("[data-facet-page]").forEach((button) => {
    button.onclick = () => {
      state.page[group.key] += Number(button.dataset.facetPage)
      refresh()
    }
  })
  menu.querySelector("[data-facet-search]")?.addEventListener("click", () => {
    state.open[group.key] = !state.open[group.key]
    if (!state.open[group.key]) state.query[group.key] = ""
    state.page[group.key] = 0
    refresh()
    if (state.open[group.key]) menu.querySelector(".log-facet-search")?.focus()
  })
  menu.querySelector(".log-facet-search")?.addEventListener("input", (event) => {
    state.query[group.key] = event.target.value
    state.page[group.key] = 0
    refresh()
    const input = menu.querySelector(".log-facet-search")
    input?.focus()
    input?.setSelectionRange(input.value.length, input.value.length)
  })
  for (const item of group.extra ?? []) {
    menu.querySelector(`[data-facet-action="${item.id}"]`).onclick = () => item.onclick(menu, refresh)
  }
  if (group.wire) {
    group.wire(menu, refresh, state)
    return
  }
  menu.querySelectorAll(".log-facet-option input").forEach((input) => {
    input.onchange = () => {
      group.toggle?.(input.value, input.checked)
      // A new set of ticks makes the old page number meaningless.
      state.page[group.key] = 0
      refresh()
    }
  })
}
