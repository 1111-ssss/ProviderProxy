let checkState = { provider: null, providerFilter: "", modelFilter: "", selected: new Set(), run: null, starting: false, cancelling: new Set(), pollTimer: null }

function checkModelIds(provider) {
  const p = cfg.providers[provider]
  return [...new Set([...(p?.models ?? []), ...(p?.manualModels ?? []), ...Object.entries(p?.modelAvailability ?? {}).filter(([, state]) => state?.available === true).map(([id]) => id), ...Object.keys(p?.modelInfo ?? {})])]
    .filter((id) => !isImageModel(provider, id) && !isVideoModel(provider, id))
    .sort((a, b) => Number(checkConnected(provider, b)) - Number(checkConnected(provider, a)) || a.localeCompare(b))
}
function checkConnected(provider, model) {
  const p = cfg.providers[provider]
  const selected = isAutoAllProvider(provider) ? (p.autoSelectedModels ?? p.models) : p.models
  return Boolean(selected?.includes(model) || (isAutoAllProvider(provider) && p.modelAvailability?.[model]?.available === true))
}
function checkKey(provider, model) { return `${provider}\u0000${model}` }
function renderCheckSelection() {
  $("check-selection-count").textContent = `Выбрано ${checkState.selected.size}`
  $("check-run").disabled = checkState.starting || Boolean(checkState.run?.running) || !checkState.selected.size
}
function renderCheckPage() {
  const providers = Object.keys(cfg.providers ?? {})
  for (const key of checkState.selected) {
    const [provider, model] = key.split("\u0000")
    if (!cfg.providers[provider] || !checkModelIds(provider).includes(model)) checkState.selected.delete(key)
  }
  if (!providers.includes(checkState.provider)) checkState.provider = providers[0] ?? null
  const query = checkState.providerFilter.trim().toLowerCase()
  const shown = query ? providers.filter((provider) => provider.toLowerCase().includes(query)) : providers
  $("check-provider-options").innerHTML = shown.length
    ? providerOptionsHtml(shown, checkState.provider, Object.fromEntries(shown.map((provider) => [provider, checkModelIds(provider).filter((model) => checkConnected(provider, model)).length])))
    : emptyStateHtml(providers.length ? "ничего не найдено" : "нет провайдеров")
  $("check-provider-options").classList.toggle("is-empty", !shown.length)
  $("check-provider-options").querySelectorAll("[data-provider]").forEach((button) => {
    button.onclick = () => {
      checkState.provider = button.dataset.provider
      checkState.modelFilter = ""
      $("check-model-filter").value = ""
      renderCheckPage()
      refreshCheckProvider(button.dataset.provider)
    }
  })
  $("check-provider-filter").value = checkState.providerFilter
  $("check-provider-current").innerHTML = checkState.provider ? `<strong>${esc(checkState.provider)}</strong>` : ""
  const ids = checkState.provider ? checkModelIds(checkState.provider) : []
  const filter = checkState.modelFilter.trim().toLowerCase()
  const models = filter ? ids.filter((id) => id.toLowerCase().includes(filter)) : ids
  $("check-model-list").innerHTML = models.map((model) => {
    const selected = checkState.selected.has(checkKey(checkState.provider, model))
    const connected = checkConnected(checkState.provider, model)
    return `<label class="check-model-row"><input type="checkbox" data-check-model="${esc(model)}"${selected ? " checked" : ""}${checkState.starting ? " disabled" : ""}><span><code>${esc(model)}</code>${connected ? '<small>подключена</small>' : ""}</span></label>`
  }).join("") || emptyStateHtml(ids.length ? "ничего не найдено" : "у провайдера нет сохранённых чат-моделей")
  $("check-model-list").querySelectorAll("[data-check-model]").forEach((input) => {
    input.onchange = () => {
      const key = checkKey(checkState.provider, input.dataset.checkModel)
      input.checked ? checkState.selected.add(key) : checkState.selected.delete(key)
      renderCheckSelection()
    }
  })
  renderCheckSelection()
}
async function refreshCheckProvider(name) {
  try {
    const result = await fetchProviderModels(name)
    if (result.error || !cfg.providers[name]) return
    const before = JSON.stringify(cfg.providers[name])
    applyProviderCatalog(cfg.providers[name], result.ids, result.details)
    cleanupModelMetadata()
    // Opening the tab refreshes the catalog; only a real change is worth a save
    // (and the save toast would cover the check controls).
    if (JSON.stringify(cfg.providers[name]) !== before) await saveNow(true)
    if (checkState.provider === name) renderCheckPage()
  } catch (error) {
    flash(false, `Не удалось обновить модели ${name}: ${error.message}`)
  }
}
function checkPercent(value) {
  const number = Number(value)
  return Number.isFinite(number) ? `${(number * 100).toFixed(1)}%` : "—"
}
function checkAttr(value) { return esc(String(value ?? "")).replaceAll('"', "&quot;") }
function checkPredictionLines(result) {
  if (!result || typeof result !== "object") return []
  const rounds = Array.isArray(result.rounds) ? result.rounds : []
  const analyses = rounds.map((round) => round.analysis).filter(Boolean)
  if (!analyses.length && result.analysis) analyses.push(result.analysis)
  const names = { partial: "частичный результат", unscorable: "недостаточно образцов", not_model: "ответ не похож на языковую модель" }
  const lines = analyses.map((analysis) => {
    const candidates = (Array.isArray(analysis.results) ? analysis.results : []).slice(0, 3)
    const prediction = analysis.prediction_name ?? candidates[0]?.display_name
    const percent = analysis.probability ?? candidates[0]?.probability
    const measured = percent != null && Number.isFinite(Number(percent))
    const shown = candidates.map((item) => `${item.display_name ?? "неизвестная модель"} — ${checkPercent(item.probability)}`)
    return {
      name: names[analysis.decision] ?? prediction ?? analysis.decision ?? "анализ завершён",
      percent: measured ? checkPercent(percent) : "",
      note: !measured,
      title: shown.join(" · "),
      hint: shown.map(esc).join("<br>"),
    }
  })
  const seen = new Set()
  for (const round of rounds) {
    for (const error of [round.error, ...(round.samples ?? []).map((sample) => sample.error)].filter(Boolean)) {
      if (seen.has(error)) continue
      seen.add(error)
      lines.push({ error: String(error) })
    }
  }
  return lines.length ? lines : [{ error: "нет результатов анализа" }]
}
function checkVerdict(item) {
  if (item.status === "running") return { text: "проверяется", tone: "" }
  if (item.status === "queued") return { text: "в очереди", tone: "" }
  if (item.status === "cancelled") return { text: "отменено", tone: "error" }
  if (item.status === "error") return { text: "ошибка", tone: "error" }
  const result = item.result
  const rounds = Array.isArray(result?.rounds) ? result.rounds : []
  const analyses = rounds.map((round) => round.analysis).filter(Boolean)
  if (!analyses.length && result?.analysis) analyses.push(result.analysis)
  const errors = rounds.some((round) => round.error || (round.samples ?? []).some((sample) => sample.error))
  const scored = analyses.some((analysis) => analysis.decision === "scored")
  const partial = analyses.some((analysis) => analysis.decision === "partial")
  if (errors) return { text: scored ? "готово с ошибками" : "не посчитано", tone: scored ? "warning" : "" }
  if (!scored) return { text: partial ? "частично" : "без результата", tone: partial ? "warning" : "" }
  return { text: "готово", tone: "done" }
}
// The bar has three steps: one per requested sample, filled only by answers
// Dubias accepted.
function checkSampleCount(result) {
  const samples = (Array.isArray(result?.rounds) ? result.rounds : []).flatMap((round) => Array.isArray(round.samples) ? round.samples : [])
  return Math.min(3, samples.filter((sample) => sample.state === "complete" || sample.state === "truncated").length)
}
function checkErrorText(value) { return String(value ?? "неизвестная ошибка").replace(/\s+/g, " ").trim() }
function renderCheckView() {
  const hasRun = Boolean(checkState.run?.total)
  $("check-selection-view").hidden = hasRun
  $("check-results-view").hidden = !hasRun
  $("check-progress-label").hidden = !hasRun
}
function renderCheckRun(run = checkState.run) {
  checkState.run = run?.total ? run : null
  renderCheckView()
  if (!checkState.run) {
    $("check-progress-label").hidden = true
    $("check-recheck").hidden = true
    $("check-results").innerHTML = ""
    // The tab can be opened before the config arrives; drawing the whole
    // selection here keeps the lists usable after a discard.
    renderCheckPage()
    return
  }
  renderCheckSelection()
  // A cancelled model leaves the run: drop it from the list and the counters.
  const items = (run.results ?? []).filter((item) => item.status !== "cancelled")
  const total = items.length
  const completed = items.filter((item) => item.status === "done" || item.status === "error").length
  const label = $("check-progress-label")
  const percent = total ? Math.round(completed * 100 / total) : 0
  label.textContent = `${completed} / ${total} · ${percent}%${run.running ? " · проверяю…" : " · завершено"}`
  $("check-recheck").hidden = run.running || !items.length
  $("check-results").innerHTML = items.map((item) => {
    const failed = item.status === "error" || item.status === "cancelled" || Boolean(item.error)
    const running = item.status === "running"
    const queued = item.status === "queued"
    const verdict = checkVerdict(item)
    const rowClass = failed ? "is-error" : verdict.tone ? `is-${verdict.tone}` : running ? "is-running" : queued ? "is-queued" : "is-neutral"
    const filled = failed ? 0 : running || queued ? Math.max(0, Math.min(3, item.progress ?? 0)) : checkSampleCount(item.result)
    const lines = failed ? [] : checkPredictionLines(item.result)
    const error = (text) => `<p class="check-card-error" data-tip="${checkAttr(text)}">${esc(checkErrorText(text))}</p>`
    const body = failed
      ? error(item.status === "cancelled" ? "Проверка отменена" : item.error)
      : lines.length
        ? `<div class="check-card-lines">${lines.map((line) => line.error
          ? error(line.error)
          : line.note
            ? `<p class="check-card-note"${line.title ? ` data-tip="${checkAttr(line.title)}" data-tip-html="${checkAttr(line.hint)}"` : ""}>${esc(line.name)}</p>`
            : `<div class="check-card-line" data-tip="${checkAttr(line.title)}" data-tip-html="${checkAttr(line.hint)}"><span>${esc(line.name)}</span><strong>${esc(line.percent)}</strong></div>`).join("")}</div>`
        : item.status === "done" ? `<p class="check-card-status">нет отчёта</p>` : ""
    const cancel = run.running && (running || queued) ? `<button type="button" class="check-card-cancel" data-check-cancel-provider="${checkAttr(item.provider)}" data-check-cancel-model="${checkAttr(item.model)}"${checkState.cancelling.has(checkKey(item.provider, item.model)) ? " disabled" : ""}>Отменить</button>` : ""
    const bar = `<div class="check-result-bar" role="progressbar" aria-label="Ответы ${checkAttr(item.provider)} / ${checkAttr(item.model)}" aria-valuemin="0" aria-valuemax="3" aria-valuenow="${filled}">${[0, 1, 2].map((step) => `<span${step < filled ? ' class="is-filled"' : ""}></span>`).join("")}</div>`
    return `<article class="check-card ${rowClass}"><div class="check-card-head"><strong data-tip="${checkAttr(`${item.provider} / ${item.model}`)}">${esc(item.provider)} / ${esc(item.model)}</strong><span class="check-card-state">${esc(verdict.text)}</span>${cancel}</div>${body}${bar}</article>`
  }).join("")
  $("check-results").querySelectorAll("[data-check-cancel-provider]").forEach((button) => {
    button.onclick = () => cancelCheckItem(button.dataset.checkCancelProvider, button.dataset.checkCancelModel)
  })
  clearTimeout(checkState.pollTimer)
  if (run.running) checkState.pollTimer = setTimeout(pollCheckRun, 1000)
}
async function cancelCheckItem(provider, model) {
  const key = checkKey(provider, model)
  if (checkState.cancelling.has(key)) return
  const epoch = checkEpoch
  checkState.cancelling.add(key)
  try {
    const response = await api("/api/checks/cancel", { method: "POST", body: JSON.stringify({ provider, model }) })
    const payload = await response.json()
    if (!response.ok) throw new Error(apiErrorMessage(payload))
    checkState.selected.delete(key)
    if (epoch === checkEpoch) renderCheckRun(payload)
  } catch (error) {
    flash(false, `Не удалось отменить модель ${model}: ${error.message}`)
  } finally {
    checkState.cancelling.delete(key)
    if (epoch === checkEpoch && checkState.run?.running) renderCheckRun(checkState.run)
  }
}
let checkEpoch = 0
async function pollCheckRun() {
  const epoch = checkEpoch
  try {
    const response = await api("/api/checks")
    const payload = await response.json()
    if (!response.ok) throw new Error(apiErrorMessage(payload))
    if (epoch === checkEpoch) renderCheckRun(payload)
  } catch (error) {
    if (epoch !== checkEpoch) return
    $("check-progress-label").textContent = `не удалось обновить состояние: ${error.message}`
    if (checkState.run?.running) {
      clearTimeout(checkState.pollTimer)
      checkState.pollTimer = setTimeout(pollCheckRun, 1500)
    }
  }
}
$("check-provider-filter").oninput = (event) => { checkState.providerFilter = event.target.value; renderCheckPage() }
$("check-provider-filter-clear").onclick = () => { checkState.providerFilter = ""; renderCheckPage(); $("check-provider-filter").focus() }
$("check-model-filter").oninput = (event) => { checkState.modelFilter = event.target.value; renderCheckPage() }
$("check-model-filter-clear").onclick = () => { checkState.modelFilter = ""; renderCheckPage(); $("check-model-filter").focus() }
$("check-clear-selection").onclick = () => { checkState.selected.clear(); renderCheckPage() }
// Results live in the server snapshot. The back button drops that snapshot, so
// leaving and returning later (or reloading) no longer shows the old run.
$("check-back").onclick = async () => {
  checkEpoch += 1
  checkState.run = null
  clearTimeout(checkState.pollTimer)
  renderCheckRun(null)
  try {
    const response = await api("/api/checks/clear", { method: "POST" })
    if (!response.ok) throw new Error(apiErrorMessage(await response.json()))
  } catch (error) {
    flash(false, `Не удалось очистить результаты: ${error.message}`)
  }
}
async function startCheck(models) {
  if (!models.length || checkState.starting || checkState.run?.running) return
  checkState.starting = true
  checkEpoch += 1
  renderCheckPage()
  try {
    const response = await api("/api/checks", { method: "POST", body: JSON.stringify({ models }) })
    const payload = await response.json()
    if (!response.ok) throw new Error(apiErrorMessage(payload))
    renderCheckRun(payload)
  } catch (error) {
    flash(false, `Проверка моделей: ${error.message}`)
  } finally {
    checkState.starting = false
    renderCheckPage()
  }
}
$("check-run").onclick = () => startCheck([...checkState.selected].map((key) => {
  const [provider, model] = key.split("\u0000")
  return { provider, model }
}))
$("check-recheck").onclick = () => {
  const models = (checkState.run?.results ?? [])
    .filter((item) => item.status !== "cancelled")
    .map(({ provider, model }) => ({ provider, model }))
  startCheck(models)
}
