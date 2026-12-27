// Custom folders for providers. A provider can sit in several folders at once
// (`provider.folders`), and `cfg.providerFolders` keeps the folder order and the
// registry of names. A folder that no provider uses stays in the registry until
// it is deleted or renamed away, so the user can create folders before sorting
// providers into them.
//
// Folders are separate from `cfg.tags`: tags describe chains and direct models,
// folders describe providers. Both share the chip look and nothing else.
//
// Filtering is by tabs: one "Все" tab plus one tab per folder (empty ones
// included). Every surface that picks a provider keeps its own active tab.
// Assigning is done the way playlists work elsewhere: the "＋" menu on a
// provider row ticks folders for that one provider, and "Выбрать несколько…"
// opens a checklist with a target folder for a bulk move.

const providerFolderNames = () => [...new Set((cfg.providerFolders ?? []).map(String).map((name) => name.trim()).filter(Boolean))]
const providerFoldersOf = (provider) => (Array.isArray(provider?.folders) ? provider.folders.filter(Boolean) : [])

/// Folder chips of one provider. Shared by the providers table, provider
/// pickers and chain steps, so the same folders read the same everywhere.
/// Only the first `max` folders get a chip; the rest collapse into a "+N"
/// counter with the full list in its tooltip, so one over-organised provider
/// cannot stretch a table row or a step chip across the page.
function providerFolderBadgesHtml(provider, max = 2) {
  const folders = providerFoldersOf(provider)
  if (!folders.length) return ""
  const shown = folders.slice(0, max)
  const rest = folders.slice(max)
  const chips = shown.map((folder) => `<span class="tag-chip" style="--tag-color:${tagColor(folder)}" data-tip="${esc(folder)}">${esc(folder)}</span>`)
  if (rest.length) chips.push(`<span class="tag-chip provider-folders-more" data-tip="${esc(rest.join(", "))}" aria-label="${esc(`ещё папки: ${rest.join(", ")}`)}">+${rest.length}</span>`)
  return `<span class="provider-folders">${chips.join("")}</span>`
}

/// Badge HTML for a provider name, for code that only has the name at hand.
function providerFolderBadgesFor(name, max = 2) {
  return typeof cfg === "undefined" ? "" : providerFolderBadgesHtml(cfg.providers?.[name], max)
}

// --- Tabs -------------------------------------------------------------------
// Active folder per surface: "" means "Все". The providers table has its own
// variable in core.js; the pickers keep theirs here.
const providerFolderTabState = { pm: "", check: "", dm: "", dom: "", ig: "" }

function providerFolderTabActive(surface) {
  return surface === "providers" ? providersFolderFilter : (providerFolderTabState[surface] ?? "")
}

function setProviderFolderTab(surface, value) {
  if (surface === "providers") providersFolderFilter = value
  else providerFolderTabState[surface] = value
}

/// True when the provider is visible under the surface's active folder tab.
function providerNameInFolderTab(surface, name) {
  const folder = providerFolderTabActive(surface)
  return !folder || providerFoldersOf(cfg.providers?.[name]).includes(folder)
}

/// Tab strip: "Все", then one tab per folder with its count. Empty folders are
/// shown with "0" so a freshly created folder is visible before it is filled.
function providerFolderTabsHtml(surface, names) {
  const folders = providerFolderNames()
  if (!folders.length) return ""
  const active = providerFolderTabActive(surface)
  const tab = (value, label, count) => `<button type="button" class="provider-folder-tab${active === value ? " active" : ""}" role="tab" aria-selected="${active === value}" data-provider-folder-tab="${esc(value)}"><span class="provider-folder-tab-label">${esc(label)}</span><span class="provider-folder-tab-count">${count}</span></button>`
  const inFolder = (folder) => names.filter((name) => providerFoldersOf(cfg.providers?.[name]).includes(folder)).length
  return [tab("", "Все", names.length), ...folders.map((folder) => tab(folder, folder, inFolder(folder)))].join("")
}

const PROVIDER_FOLDER_TAB_BOXES = {
  providers: "providers-folder-bar",
  pm: "provider-folder-tabs-pm",
  check: "provider-folder-tabs-check",
  dm: "provider-folder-tabs-dm",
  dom: "provider-folder-tabs-dom",
  ig: "provider-folder-tabs-ig",
}

/// Render and wire the folder tabs of one surface. A tab pointing at a folder
/// that was renamed or deleted falls back to "Все" instead of showing nothing.
function renderProviderFolderTabs(surface, names, rerender) {
  const box = $(PROVIDER_FOLDER_TAB_BOXES[surface])
  if (!box) return
  const folders = providerFolderNames()
  const active = providerFolderTabActive(surface)
  if (active && !folders.includes(active)) setProviderFolderTab(surface, "")
  if (!folders.length && surface !== "providers") {
    box.hidden = true
    box.innerHTML = ""
    return
  }
  box.hidden = false
  const manage = surface === "providers"
    ? `<button type="button" class="icon-action provider-folder-manage" data-manage-folders aria-label="Управлять папками" data-tip="Папки"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z"></path></svg></button>`
    : ""
  box.innerHTML = providerFolderTabsHtml(surface, names) + manage
  box.querySelectorAll("[data-provider-folder-tab]").forEach((button) => {
    button.onclick = () => {
      setProviderFolderTab(surface, button.dataset.providerFolderTab)
      rerender?.()
    }
  })
  const manageButton = box.querySelector("[data-manage-folders]")
  if (manageButton) manageButton.onclick = () => openProviderFolderRegistry()
}

/// After a rename/removal a stale tab would point at a folder that no longer
/// exists; every surface starts from "Все".
function resetProviderFolderTabs() {
  for (const surface of Object.keys(providerFolderTabState)) {
    if (!providerFolderNames().includes(providerFolderTabState[surface])) providerFolderTabState[surface] = ""
  }
  if (providersFolderFilter && !providerFolderNames().includes(providersFolderFilter)) providersFolderFilter = ""
}

// --- Filtering and ordering -------------------------------------------------

/// Providers shown for the search query and the active folder tab.
function providerFilterMatches(provider, query, folder = "") {
  const needle = query.trim().toLowerCase()
  if (needle) {
    const haystack = `${provider?.name ?? ""} ${provider?.baseURL ?? ""}`.toLowerCase()
    if (!haystack.includes(needle)) return false
  }
  if (!folder) return true
  return providerFoldersOf(provider).includes(folder)
}

/// Filtered provider names, ordered for display. Inside one folder the order is
/// alphabetical; on "Все" the folders group the list in registry order, with
/// unassigned providers last.
function providerListNames(names, query, folder = "", folders = providerFolderNames()) {
  const shown = names.filter((name) => providerFilterMatches({ ...cfg.providers?.[name], name }, query, folder))
  if (!folders.length) return shown
  if (folder) {
    return shown
      .map((name, index) => ({ name, index }))
      .sort((a, b) => a.name.localeCompare(b.name, "ru") || a.index - b.index)
      .map(({ name }) => name)
  }
  const rank = (name) => {
    const held = providerFoldersOf(cfg.providers?.[name])
    const index = folders.findIndex((f) => held.includes(f))
    return index >= 0 ? index : folders.length
  }
  return shown
    .map((name, index) => ({ name, index }))
    .sort((a, b) => rank(a.name) - rank(b.name) || a.name.localeCompare(b.name, "ru") || a.index - b.index)
    .map(({ name }) => name)
}

/// Replace the registry in one pass. Renaming rewrites every provider's
/// `folders` list and dropping removes the name from them, so the saved config
/// never points at a missing folder. Emptied lists disappear from the record.
function applyProviderFolders(nextNames, config = cfg) {
  const previous = providerFolderNames()
  const next = []
  for (const raw of nextNames ?? []) {
    const name = String(raw).trim()
    if (name && !next.includes(name)) next.push(name)
  }
  for (const provider of Object.values(config.providers ?? {})) {
    if (!Array.isArray(provider.folders)) continue
    const mapped = provider.folders.map((folder) => {
      const index = previous.indexOf(folder)
      return index >= 0 && index < next.length ? next[index] : folder
    })
    const kept = [...new Set(mapped.filter((folder) => next.includes(folder)))]
    if (kept.length) provider.folders = kept
    else delete provider.folders
  }
  if (next.length) config.providerFolders = next
  else delete config.providerFolders
  return config
}

/// Put a provider into a folder or take it out of it. Empty lists disappear
/// instead of being stored as `[]`.
function setProviderFolder(provider, folder, member) {
  const record = cfg.providers?.[provider]
  if (!record || !folder) return
  const current = providerFoldersOf(record).filter((name) => name !== folder)
  const next = member ? [...current, folder] : current
  if (next.length) record.folders = next
  else delete record.folders
}

/// Bulk move: put every listed provider into (or out of) one folder.
function setProvidersFolder(providers, folder, member) {
  let changed = 0
  for (const name of providers) {
    if (!cfg.providers?.[name] || !folder) continue
    const had = providerFoldersOf(cfg.providers[name]).includes(folder)
    if (had === member) continue
    setProviderFolder(name, folder, member)
    changed += 1
  }
  return changed
}

// --- Folder registry dialog -------------------------------------------------
// Edits happen on a draft copy, like the tag registry: cancel must not
// half-apply a rename. Folders are few, so the list needs no search or paging.

const dlgProviderFolders = $("dlg-provider-folders")
let providerFolderDraft = []
let providerFolderOnSaved = null

function openProviderFolderRegistry(onSaved = null) {
  providerFolderDraft = providerFolderNames()
  providerFolderOnSaved = onSaved
  dlgProviderFolders.returnValue = ""
  $("pf-new").value = ""
  renderProviderFolderRegistry()
  dlgProviderFolders.showModal()
}

function renderProviderFolderRegistry() {
  const list = $("pf-list")
  list.innerHTML = providerFolderDraft.length
    ? providerFolderDraft
        .map((name, index) => `<div class="tag-registry-row" data-folder-index="${index}">
            <span class="tag-chip" style="--tag-color:${tagColor(name)}" data-tip="${esc(name)}">${esc(name || "-")}</span>
            <input class="tag-registry-input" value="${esc(name)}" aria-label="Имя папки" data-new autocomplete="off">
            <button type="button" class="icon-action danger" data-remove aria-label="Удалить папку ${esc(name)}" data-tip="Удалить"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 6h18"></path><path d="M8 6V4h8v2"></path><path d="M19 6l-1 14H6L5 6"></path><path d="M10 11v6M14 11v6"></path></svg></button>
          </div>`)
        .join("")
    : emptyInlineHtml("папок пока нет")
  for (const row of list.querySelectorAll(".tag-registry-row")) {
    const index = Number(row.dataset.folderIndex)
    const chip = row.querySelector(".tag-chip")
    row.querySelector(".tag-registry-input").oninput = (event) => {
      providerFolderDraft[index] = event.target.value
      chip.textContent = event.target.value || "-"
      chip.style.setProperty("--tag-color", tagColor(event.target.value))
    }
    row.querySelector("[data-remove]").onclick = () => {
      providerFolderDraft.splice(index, 1)
      renderProviderFolderRegistry()
    }
  }
}

function addProviderFolderFromField() {
  const input = $("pf-new")
  const name = input.value.trim()
  if (!name) return
  if (!providerFolderDraft.includes(name)) providerFolderDraft.push(name)
  input.value = ""
  renderProviderFolderRegistry()
  $("pf-new").focus()
}

$("pf-add").onclick = addProviderFolderFromField
$("pf-new").onkeydown = (event) => {
  if (event.key !== "Enter") return
  event.preventDefault() // Enter adds a folder instead of submitting the dialog
  addProviderFolderFromField()
}
$("pf-cancel").onclick = () => dlgProviderFolders.close()
dlgProviderFolders.addEventListener("close", () => {
  if (dlgProviderFolders.returnValue !== "save") return
  applyProviderFolders(providerFolderDraft)
  resetProviderFolderTabs()
  save()
  renderAll()
  providerFolderOnSaved?.()
  providerFolderOnSaved = null
})

// --- Per-provider "＋" menu -------------------------------------------------
// Same shape as the playlist menu in the music player: one row per folder with
// a tick, the name and the member count; ticking toggles membership and keeps
// the menu open. Footer: create a folder or switch to the bulk checklist.
function openProviderFolderMenu(anchor, name, initialNames = [name]) {
  const rect = anchor.getBoundingClientRect()
  const state = { newFolder: false }
  const place = () => {
    const box = searchMenu.getBoundingClientRect()
    const margin = 8
    let left = Math.min(rect.right - box.width, window.innerWidth - box.width - margin)
    if (left < margin) left = margin
    const aboveTop = rect.top - box.height - 6
    let top = aboveTop >= margin ? aboveTop : rect.bottom + 6
    if (top + box.height > window.innerHeight - margin) top = Math.max(margin, aboveTop)
    searchMenu.style.left = `${left}px`
    searchMenu.style.top = `${top}px`
  }
  const render = () => {
    if (!cfg.providers?.[name]) return closeSearchMenu()
    const folders = providerFolderNames()
    const held = new Set(providerFoldersOf(cfg.providers[name]))
    const count = (folder) => Object.keys(cfg.providers ?? {}).filter((p) => providerFoldersOf(cfg.providers[p]).includes(folder)).length
    searchMenu.className = "search-menu provider-folder-menu"
    searchMenu.innerHTML = `<div class="pf-menu-head">Добавить в папку</div>
      <div class="pf-menu-list">${folders.length
        ? folders.map((folder) => `<button type="button" class="pf-menu-row${held.has(folder) ? " in" : ""}" data-pf-folder="${esc(folder)}" role="menuitemcheckbox" aria-checked="${held.has(folder)}"><span class="pf-menu-check" aria-hidden="true">${held.has(folder) ? "✓" : ""}</span><span class="pf-menu-name">${esc(folder)}</span><span class="pf-menu-count">${count(folder)}</span></button>`).join("")
        : `<div class="pf-menu-empty">папок пока нет</div>`}</div>
      ${state.newFolder ? `<div class="pf-menu-new"><input type="text" data-pf-new-name placeholder="Название папки" autocomplete="off" maxlength="60"><button type="button" class="primary" data-pf-new-confirm>Создать</button></div>` : ""}
      <div class="pf-menu-foot">
        <button type="button" class="link-button" data-pf-new>＋ Новая папка</button>
        <button type="button" class="link-button" data-pf-bulk>${initialNames && initialNames.length > 1 ? `Добавить выбранных (${initialNames.length})…` : "Выбрать несколько…"}</button>
      </div>`
    searchMenu.querySelectorAll("[data-pf-folder]").forEach((row) => {
      row.onclick = () => {
        const folder = row.dataset.pfFolder
        setProviderFolder(name, folder, !held.has(folder))
        save()
        renderProviders()
        render()
      }
    })
    const newButton = searchMenu.querySelector("[data-pf-new]")
    if (newButton) newButton.onclick = () => {
      state.newFolder = true
      render()
      searchMenu.querySelector("[data-pf-new-name]")?.focus()
    }
    const newInput = searchMenu.querySelector("[data-pf-new-name]")
    if (newInput) {
      newInput.onkeydown = (event) => {
        if (event.key === "Enter") {
          event.preventDefault()
          searchMenu.querySelector("[data-pf-new-confirm]")?.click()
        }
      }
      newInput.oninput = () => place()
    }
    const confirmNew = searchMenu.querySelector("[data-pf-new-confirm]")
    if (confirmNew) confirmNew.onclick = () => {
      const folder = newInput?.value.trim() ?? ""
      if (!folder) return newInput?.focus()
      const known = providerFolderNames()
      if (!known.includes(folder)) applyProviderFolders([...known, folder])
      else if (!known.length) applyProviderFolders([folder])
      setProviderFolder(name, folder, true)
      save()
      closeSearchMenu()
      renderAll()
    }
    const bulk = searchMenu.querySelector("[data-pf-bulk]")
    if (bulk) bulk.onclick = () => {
      closeSearchMenu()
      openProviderFolderBulk(initialNames)
    }
    place()
  }
  openSearchMenuContent(anchor, render)
}

// --- Bulk checklist dialog ("Выбрать несколько…") ---------------------------
// Pick a target folder, tick providers, confirm. A provider already in the
// target folder is shown locked ("уже здесь") and not offered again.
const dlgProviderBulk = $("dlg-provider-bulk")
let providerBulk = null

const providerBulkFolderCount = (folder) => Object.keys(cfg.providers ?? {}).filter((name) => providerFoldersOf(cfg.providers[name]).includes(folder)).length

function openProviderFolderBulk(initialNames = []) {
  const folders = providerFolderNames()
  const selected = new Set(initialNames.filter((name) => cfg.providers?.[name]))
  providerBulk = { target: folders[0] ?? "", selected, search: "", newFolder: !folders.length }
  dlgProviderBulk.returnValue = ""
  $("pb-search").value = ""
  $("pb-new-name").value = ""
  renderProviderBulk()
  dlgProviderBulk.showModal()
  if (providerBulk.newFolder) $("pb-new-name").focus()
  else $("pb-search").focus()
}

/// Drops selections that no longer make sense: a provider that is gone or that
/// already sits in the target folder is shown locked and must not be re-added.
function providerBulkNormalize() {
  if (!providerBulk) return
  const folders = providerFolderNames()
  if (!folders.includes(providerBulk.target)) providerBulk.target = folders[0] ?? ""
  for (const name of [...providerBulk.selected]) {
    if (!cfg.providers?.[name]) providerBulk.selected.delete(name)
    else if (providerBulk.target && providerFoldersOf(cfg.providers[name]).includes(providerBulk.target)) providerBulk.selected.delete(name)
  }
}

function renderProviderBulk() {
  if (!providerBulk) return
  providerBulkNormalize()
  const folders = providerFolderNames()
  const select = $("pb-target")
  select.innerHTML = folders.length
    ? folders.map((folder) => `<option value="${esc(folder)}">${esc(folder)} (${providerBulkFolderCount(folder)})</option>`).join("")
    : `<option value="">папок пока нет</option>`
  select.disabled = !folders.length
  select.value = providerBulk.target
  $("pb-new-row").hidden = !providerBulk.newFolder
  renderProviderBulkList()
  renderProviderBulkSummary()
}

function providerBulkShownProviders() {
  const query = (providerBulk?.search ?? "").trim().toLowerCase()
  const names = Object.keys(cfg.providers ?? {}).filter((name) => !query || name.toLowerCase().includes(query))
  return names.sort((a, b) => a.localeCompare(b, "ru"))
}

function renderProviderBulkList() {
  if (!providerBulk) return
  const list = $("pb-list")
  const scroll = list.scrollTop
  const target = providerBulk.target
  const names = providerBulkShownProviders()
  list.innerHTML = names.length
    ? names.map((name) => {
        const held = providerFoldersOf(cfg.providers[name])
        const inTarget = Boolean(target) && held.includes(target)
        const picked = !inTarget && providerBulk.selected.has(name)
        return `<label class="pb-row${picked ? " picked" : ""}${inTarget ? " locked" : ""}">
          <input type="checkbox" data-pb-provider="${esc(name)}"${inTarget ? " disabled checked" : picked ? " checked" : ""}>
          <span class="pb-row-name"><strong>${esc(name)}</strong>${providerFolderBadgesFor(name)}</span>
          <span class="pb-row-where">${inTarget ? "уже здесь" : esc(held.join(", "))}</span>
        </label>`
      }).join("")
    : emptyInlineHtml(Object.keys(cfg.providers ?? {}).length ? "ничего не найдено" : "провайдеров пока нет")
  list.scrollTop = scroll
  list.querySelectorAll("[data-pb-provider]").forEach((checkbox) => {
    checkbox.onchange = () => {
      const name = checkbox.dataset.pbProvider
      if (checkbox.checked) providerBulk.selected.add(name)
      else providerBulk.selected.delete(name)
      checkbox.closest(".pb-row")?.classList.toggle("picked", checkbox.checked)
      renderProviderBulkSummary()
    }
  })
}

function renderProviderBulkSummary() {
  if (!providerBulk) return
  const count = providerBulk.selected.size
  $("pb-count").textContent = count ? `Выбрано: ${count}` : "Ничего не выбрано"
  $("pb-clear").hidden = !count
  const confirm = $("pb-confirm")
  confirm.disabled = !count || !providerBulk.target
  confirm.textContent = count > 1 ? `Добавить (${count})` : "Добавить"
}

function closeProviderBulk() {
  providerBulk = null
  if (dlgProviderBulk.open) dlgProviderBulk.close()
}

$("pb-target").onchange = () => {
  if (!providerBulk) return
  providerBulk.target = $("pb-target").value
  renderProviderBulk()
}
$("pb-search").oninput = () => {
  if (!providerBulk) return
  providerBulk.search = $("pb-search").value
  renderProviderBulkList()
}
$("pb-search").onkeydown = (event) => {
  if (event.key === "Enter") event.preventDefault()
}
$("pb-clear").onclick = () => {
  if (!providerBulk) return
  providerBulk.selected.clear()
  renderProviderBulk()
}
$("pb-new").onclick = () => {
  if (!providerBulk) return
  providerBulk.newFolder = true
  $("pb-new-row").hidden = false
  $("pb-new-name").value = ""
  $("pb-new-name").focus()
}
$("pb-new-cancel").onclick = () => {
  if (!providerBulk) return
  providerBulk.newFolder = false
  $("pb-new-row").hidden = true
}
$("pb-new-confirm").onclick = () => {
  if (!providerBulk) return
  const input = $("pb-new-name")
  const folder = input.value.trim()
  if (!folder) return input.focus()
  if (!providerFolderNames().includes(folder)) {
    applyProviderFolders([...providerFolderNames(), folder])
    save()
    renderAll()
  }
  providerBulk.target = folder
  providerBulk.newFolder = false
  input.value = ""
  renderProviderBulk()
  $("pb-search").focus()
}
$("pb-new-name").onkeydown = (event) => {
  if (event.key === "Enter") {
    event.preventDefault()
    $("pb-new-confirm").click()
  }
}
$("pb-cancel").onclick = closeProviderBulk
$("pb-confirm").onclick = () => {
  if (!providerBulk || !providerBulk.target) return
  const names = [...providerBulk.selected]
  if (!names.length) return
  const folder = providerBulk.target
  setProvidersFolder(names, folder, true)
  save()
  renderAll()
  flash(true, `добавлено в «${folder}»: ${names.length}`)
  closeProviderBulk()
}
$("pb-form").addEventListener("submit", (event) => event.preventDefault())
dlgProviderBulk.addEventListener("close", () => { providerBulk = null })

// --- Folder picker for the provider dialog ----------------------------------
// The same toggle chips as the tag picker in chain/model dialogs, on a local
// draft so Cancel leaves the saved provider untouched. Picked folders come
// first, so a selection is never hidden by the fit.
const providerDialogFolders = new Map()
const providerDialogFolderState = (id) => {
  if (!providerDialogFolders.has(id)) providerDialogFolders.set(id, { query: "", search: false })
  return providerDialogFolders.get(id)
}

function providerFolderPickerHtml(selected, id = "dp-folders") {
  const picked = new Set(selected ?? [])
  const names = providerFolderNames()
  const ordered = [...names.filter((folder) => picked.has(folder)), ...names.filter((folder) => !picked.has(folder))]
  const chips = ordered
    .map((folder) => `<button type="button" class="tag-chip tag-toggle${picked.has(folder) ? " is-on" : ""}" data-folder="${esc(folder)}" aria-pressed="${picked.has(folder)}" style="--tag-color:${tagColor(folder)}">${esc(folder)}</button>`)
    .join("")
  const state = providerDialogFolderState(id)
  return `<span class="tag-picker-list">${chips || `<span class="muted">папок пока нет</span>`}<span class="tag-picker-empty" hidden>ничего не найдено</span></span>
    <span class="tag-picker-search${state.search ? " is-open" : ""}"><input type="search" data-folder-search aria-label="Поиск папок" placeholder="Поиск" value="${esc(state.query)}" autocomplete="off"></span>
    <button type="button" class="icon-action tag-picker-icon" data-folder-search-toggle aria-pressed="${state.search}" aria-label="${state.search ? "Скрыть поиск" : "Поиск папок"}" data-tip="${state.search ? "Скрыть поиск" : "Поиск"}">${TAG_SEARCH_ICON}</button>
    <button type="button" class="icon-action tag-picker-icon" data-folder-manage aria-label="Изменить папки" data-tip="Добавить или переименовать">${TAG_EDIT_ICON}</button>`
}

/// Hide the chips past the field width for the folder picker; the search
/// reaches the ones that do not fit.
function syncProviderFolderPicker(id) {
  const box = $(id)
  const list = box?.querySelector(".tag-picker-list")
  if (!list) return
  const query = providerDialogFolderState(id).query.trim().toLowerCase()
  const chips = [...list.querySelectorAll(".tag-toggle")]
  for (const chip of chips) chip.hidden = false
  // A hidden dialog reports no width; keep everything visible until it opens.
  if (!list.clientWidth) return
  let used = 0
  let shown = 0
  for (const chip of chips) {
    const matches = !query || chip.dataset.folder.toLowerCase().includes(query)
    if (!matches || used + chip.offsetWidth > list.clientWidth) {
      chip.hidden = true
      continue
    }
    used += chip.offsetWidth + 6
    shown += 1
  }
  const empty = list.querySelector(".tag-picker-empty")
  if (empty) empty.hidden = shown > 0
}

function wireProviderFolderPicker(containerId, getSelected, setSelected, rerender) {
  const box = $(containerId)
  box.querySelectorAll(".tag-toggle").forEach((button) => {
    button.onclick = () => {
      const next = new Set(getSelected())
      const folder = button.dataset.folder
      next.has(folder) ? next.delete(folder) : next.add(folder)
      setSelected([...next])
      rerender()
    }
  })
  box.querySelector("[data-folder-manage]").onclick = () => openProviderFolderRegistry(rerender)
  const state = providerDialogFolderState(containerId)
  const input = box.querySelector("[data-folder-search]")
  input.oninput = () => {
    state.query = input.value
    syncProviderFolderPicker(containerId)
  }
  input.onkeydown = (event) => {
    if (event.key === "Enter") event.preventDefault()
  }
  box.querySelector("[data-folder-search-toggle]").onclick = () => {
    state.search = !state.search
    if (!state.search) state.query = ""
    rerender()
    if (state.search) $(containerId).querySelector("[data-folder-search]")?.focus()
  }
  syncProviderFolderPicker(containerId)
}
