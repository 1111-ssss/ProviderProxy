const dlgProvider = $("dlg-provider")
let editingProvider = null
// The script's source never goes into a form field: the dialog picks a file and
// keeps its text in this draft, so a cancel leaves the stored script untouched.
// `path` is the desktop-only half: the runner reads the file on every run, so an
// edit on disk needs no second pick.
let uptimeDraft = { script: "", file: "", path: "" }
// Folders picked in the open dialog; they are saved only on "Сохранить", so
// Cancel leaves the provider's real folder list alone.
let providerFoldersDraft = []
// A pasted endpoint often ends with "/v1/" or a stray slash; the proxy builds
// ".../chat/completions" from this value, so keep it without a trailing slash.
const normalizeBaseUrl = (url) => url.replace(/\/+$/, "")

function renderUptimeFile() {
  const name = $("dp-uptime-name")
  if (uptimeDraft.file) {
    name.textContent = uptimeDraft.file
    name.classList.remove("muted")
  } else {
    name.textContent = uptimeDraft.script ? "скрипт в конфиге" : "файл не выбран"
    name.classList.toggle("muted", !uptimeDraft.script)
  }
  // The full path is the point of the tooltip: the row only has room for a name.
  if (uptimeDraft.path) $("dp-uptime-name").dataset.tip = uptimeDraft.path
  else delete $("dp-uptime-name").dataset.tip
  $("dp-uptime-reload").hidden = !uptimeDraft.path
  $("dp-uptime-clear").hidden = !uptimeDraft.file && !uptimeDraft.script
}

/// Reads the picked file into the draft. A path read goes through the desktop
/// command so the dialog and the runner read the same bytes.
async function readUptimeFile(path) {
  try {
    uptimeDraft = { script: await tauriInvoke("read_uptime_file", { path }), file: path.split(/[\\/]/).pop(), path }
    renderUptimeFile()
  } catch (error) {
    flash(false, `не удалось прочитать файл: ${error?.message ?? error}`)
  }
}

function openProviderDialog(name = null) {
  editingProvider = name
  dlgProvider.returnValue = ""
  $("dp-title").textContent = name ? `Провайдер «${name}»` : "Добавить провайдера"
  $("dp-name").value = name ?? ""
  $("dp-url").value = name ? cfg.providers[name]?.baseURL ?? "" : ""
  $("dp-key").value = ""
  setKeyRevealed(false)
  $("dp-key").placeholder = name && cfg.providers[name]?.apiKeyConfigured ? "оставить текущий ключ" : "sk-..."
  $("dp-checkin").value = name ? cfg.providers[name]?.checkin ?? "" : ""
  $("dp-homepage").value = name ? cfg.providers[name]?.homepage ?? "" : ""
  const rec = name ? cfg.providers[name] : null
  uptimeDraft = {
    script: rec?.uptimeScript ?? "",
    file: rec?.uptimeScriptFile ?? "",
    path: rec?.uptimeScriptPath ?? "",
  }
  $("dp-uptime-file").value = ""
  renderUptimeFile()
  // Exact number, not the shorthand: a limit like 1234567 must round-trip
  // unchanged through the form.
  $("dp-token-limit").value = rec?.tokenLimit ? String(rec.tokenLimit) : ""
  providerFoldersDraft = rec ? [...providerFoldersOf(rec)] : []
  providerDialogFolders.delete("dp-folders")
  // A provider with an optional field set is the case the section exists for;
  // folding it away would hide the value the user came to check.
  $("dp-more").open = Boolean(rec?.checkin || rec?.homepage || uptimeDraft.script || rec?.tokenLimit)
  renderProviderDialogLimitStatus(name)
  renderProviderDialogFolders()
  $("dp-delete").hidden = !name
  dlgProvider.showModal()
}

/// Limit field and its "spent / remaining" line. An empty field means no
/// budget; a half-typed value is not valid until it parses, so the status
/// line stays on the saved limit until then.
function renderProviderDialogLimitStatus(name) {
  const field = $("dp-token-limit")
  const status = $("dp-token-limit-status")
  const reset = $("dp-token-limit-reset")
  if (!field || !status || !reset) return
  const savedLimit = name ? providerTokenLimit(name) : 0
  const info = name ? providerLimitInfo(name) : null
  if (info) {
    const spent = formatTokenBudget(info.spent)
    const limit = formatTokenBudget(info.limit)
    status.textContent = info.exhausted
      ? `исчерпан: потрачено ${spent} из ${limit}`
      : `потрачено ${spent} из ${limit}, осталось ${formatTokenBudget(info.remaining)}`
    status.classList.toggle("is-exhausted", info.exhausted)
  } else {
    status.textContent = savedLimit ? "" : "лимит не задан"
    status.classList.remove("is-exhausted")
  }
  reset.hidden = !(savedLimit || info)
  reset.dataset.provider = name ?? ""
}

/// Draws the folder picker of the provider dialog from the local draft. The
/// registry may have dropped a folder since the dialog opened, so stale names
/// leave the draft before the chips are built.
function renderProviderDialogFolders() {
  const known = providerFolderNames()
  providerFoldersDraft = providerFoldersDraft.filter((folder) => known.includes(folder))
  $("dp-folders").innerHTML = providerFolderPickerHtml(providerFoldersDraft, "dp-folders")
  wireProviderFolderPicker("dp-folders", () => providerFoldersDraft, (folders) => (providerFoldersDraft = folders), renderProviderDialogFolders)
}

// The eye toggles the field only; the value is never re-read from here, so a
// revealed key cannot leak into the saved config by accident.
function setKeyRevealed(revealed) {
  const button = $("dp-key-reveal")
  $("dp-key").type = revealed ? "text" : "password"
  button.setAttribute("aria-pressed", String(revealed))
  button.setAttribute("aria-label", revealed ? "Скрыть ключ" : "Показать ключ")
  button.dataset.tip = revealed ? "Скрыть ключ" : "Показать ключ"
}
$("dp-key-reveal").onclick = () => setKeyRevealed($("dp-key").type === "password")
$("p-add").onclick = () => openProviderDialog()
$("dp-cancel").onclick = () => dlgProvider.close()
// The desktop picker returns a path, which is what lets the runner see a later
// edit; a browser gets a file object and only its text, so no path is stored.
$("dp-token-limit-reset").onclick = async () => {
  const name = editingProvider
  if (name) await resetProviderLimit(name)
  renderProviderDialogLimitStatus(name)
}
$("dp-uptime-pick").onclick = async () => {
  const dialog = window.__TAURI__?.dialog
  if (!dialog?.open) {
    $("dp-uptime-file").click()
    return
  }
  const picked = await dialog.open({
    multiple: false,
    directory: false,
    filters: [{ name: "Python", extensions: ["py", "python", "txt"] }],
  })
  const path = typeof picked === "string" ? picked : picked?.path
  if (path) readUptimeFile(path)
}
$("dp-uptime-file").onchange = async (event) => {
  const file = event.target.files?.[0]
  if (!file) return
  try {
    uptimeDraft = { script: await file.text(), file: file.name, path: "" }
    renderUptimeFile()
  } catch (error) {
    flash(false, `не удалось прочитать файл: ${error?.message ?? error}`)
  }
}
$("dp-uptime-reload").onclick = () => uptimeDraft.path && readUptimeFile(uptimeDraft.path)
$("dp-uptime-clear").onclick = () => {
  uptimeDraft = { script: "", file: "", path: "" }
  $("dp-uptime-file").value = ""
  renderUptimeFile()
}
$("dp-delete").onclick = async () => {
  const name = editingProvider
  if (!name || !(await deleteProvider(name))) return
  dlgProvider.close()
}

$("dp-form").addEventListener("submit", (e) => {
  const name = $("dp-name").value.trim()
  if (cfg.providers[name] && name !== editingProvider) {
    e.preventDefault()
    flash(false, "имя провайдера занято")
  }
})
dlgProvider.addEventListener("close", () => {
  if (dlgProvider.returnValue !== "save") return
  const name = $("dp-name").value.trim()
  // keep fields the dialog does not edit (models allowlist, headers) when renaming/editing
  const rec = { ...(editingProvider ? cfg.providers[editingProvider] : {}), baseURL: normalizeBaseUrl($("dp-url").value.trim()), apiKey: $("dp-key").value.trim() }
  if (editingProvider && !rec.apiKey && cfg.providers[editingProvider]?.apiKeyConfigured) rec.apiKeySource = editingProvider
  // Token budgets: empty field clears the limit; an unreadable value keeps the
  // stored limit and says why instead of silently dropping it.
  const limitInput = $("dp-token-limit")
  const limitRaw = limitInput?.value.trim() ?? ""
  if (!limitRaw) {
    delete rec.tokenLimit
  } else {
    const parsed = parseTokenLimit(limitRaw)
    if (parsed) rec.tokenLimit = parsed
    else {
      flash(false, "лимит токенов: укажи число или сокращение вроде 5kk / 1.5m")
      if (editingProvider && cfg.providers[editingProvider]?.tokenLimit) rec.tokenLimit = cfg.providers[editingProvider].tokenLimit
      else delete rec.tokenLimit
    }
  }
  const checkin = $("dp-checkin").value.trim()
  if (checkin) rec.checkin = checkin
  else delete rec.checkin
  const homepage = $("dp-homepage").value.trim()
  if (homepage) rec.homepage = homepage
  else delete rec.homepage
  // The text is the fallback the runner executes; the path is what it prefers,
  // so an edited file works without picking it again. The name is only a label.
  if (uptimeDraft.script.trim()) rec.uptimeScript = uptimeDraft.script
  else delete rec.uptimeScript
  if (uptimeDraft.file) rec.uptimeScriptFile = uptimeDraft.file
  else delete rec.uptimeScriptFile
  if (uptimeDraft.path) rec.uptimeScriptPath = uptimeDraft.path
  else delete rec.uptimeScriptPath
  const folders = [...new Set(providerFoldersDraft.map((folder) => String(folder).trim()).filter((folder) => providerFolderNames().includes(folder)))]
  if (folders.length) rec.folders = folders
  else delete rec.folders
  cfg.providers[name] = rec
  if (editingProvider && editingProvider !== name) {
    delete cfg.providers[editingProvider]
    if (typeof renameProviderLimit === "function") renameProviderLimit(editingProvider, name)
    if (cfg.opencodeModels?.[editingProvider]) {
      cfg.opencodeModels[name] = cfg.opencodeModels[editingProvider]
      delete cfg.opencodeModels[editingProvider]
    }
    for (const m of Object.values(cfg.models))
      for (const u of m.upstreams ?? []) if (u.provider === editingProvider) u.provider = name
  }
  save(); renderAll()
})
