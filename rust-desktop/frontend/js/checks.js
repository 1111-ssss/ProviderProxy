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
  const connected = Object.keys(cfg.providers ?? {}).reduce((count, provider) => count + checkModelIds(provider).filter((model) => checkConnected(provider, model)).length, 0)
  $("check-selection-count").textContent = `Выбрано ${checkState.selected.size} · подключено ${connected}`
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
    applyProviderCatalog(cfg.providers[name], result.ids, result.details)
    cleanupModelMetadata()
    await saveNow()
    if (checkState.provider === name) renderCheckPage()
  } catch (error) {
    flash(false, `Не удалось обновить модели ${name}: ${error.message}`)
  }
}
function checkPredictionResult(result) {
  if (typeof result === "string") return result
  const rounds = Array.isArray(result?.rounds) ? result.rounds : []
  const analyses = rounds.map((round) => round.analysis).filter(Boolean)
  if (!analyses.length && result?.analysis) analyses.push(result.analysis)
  const errors = rounds.flatMap((round) => [round.error, ...(round.samples ?? []).map((sample) => sample.error)].filter(Boolean))
  if (!analyses.length) return ["нет результатов анализа", ...errors.map((error) => `ошибка: ${error}`)].join(" · ")
  const percent = (value) => `${(Number(value) * 100).toFixed(1)}%`
  const summaries = analyses.map((analysis) => {
    const decision = analysis.decision
    const names = { partial: "частичный результат", unscorable: "недостаточно образцов", not_model: "ответ не похож на языковую модель" }
    const candidates = (Array.isArray(analysis.results) ? analysis.results : []).slice(0, 3)
    const prediction = analysis.prediction_name
    const title = names[decision] ?? prediction ?? candidates[0]?.display_name ?? decision ?? "анализ завершён"
    const confidence = analysis.probability == null ? "" : ` · ${percent(analysis.probability)}`
    const rest = candidates.filter((item) => item.display_name !== prediction)
      .map((item) => `${item.display_name ?? "неизвестная модель"} ${item.probability == null ? "—" : percent(item.probability)}`)
    return `${title}${confidence}${rest.length ? ` · ещё: ${rest.join(" · ")}` : ""}`
  })
  const allErrors = rounds.flatMap((round) => [round.error, ...(round.samples ?? []).map((sample) => sample.error)].filter(Boolean))
  return [...summaries, ...allErrors.map((error) => `ошибка: ${error}`)].join(" · ")
}
function renderCheckRun(run = checkState.run) {
  checkState.run = run
  const label = $("check-progress-label")
  label.hidden = !run || (!run.running && run.total === 0)
  renderCheckSelection()
  if (!run) return
  const percent = run.total ? Math.round(run.completed * 100 / run.total) : 0
  label.textContent = `${run.completed} / ${run.total} · ${percent}%${run.running ? " · проверяю…" : " · завершено"}`
  $("check-results").innerHTML = (run.results ?? []).map((item) => {
    const failed = item.status === "error" || item.status === "cancelled" || Boolean(item.error)
    const running = item.status === "running"
    const queued = item.status === "queued"
    const state = running ? "проверяется" : queued ? "в очереди" : failed ? (item.status === "cancelled" ? "отменено" : `ошибка: ${item.error ?? "неизвестная ошибка"}`) : checkPredictionResult(item.result)
    const rowClass = failed ? "is-error" : item.status === "done" ? "is-done" : running ? "is-running" : "is-queued"
    const rowPercent = failed || item.status === "done" ? 100 : 0
    const cancel = run.running && (running || queued) ? `<button type="button" class="check-result-cancel" data-check-cancel-provider="${esc(item.provider)}" data-check-cancel-model="${esc(item.model)}"${checkState.cancelling.has(checkKey(item.provider, item.model)) ? " disabled" : ""}>Отменить</button>` : ""
    return `<div class="check-result-row ${rowClass}"><div class="check-result-head"><strong>${esc(item.provider)} / ${esc(item.model)}</strong><span>${esc(state)}</span>${cancel}</div><div class="check-result-bar" role="progressbar" aria-label="Прогресс ${esc(item.provider)} / ${esc(item.model)}" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${rowPercent}"><span style="width:${rowPercent}%"></span></div></div>`
  }).join("")
  $("check-results").querySelectorAll("[data-check-cancel-provider]").forEach((button) => {
    button.onclick = () => cancelCheckItem(button.dataset.checkCancelProvider, button.dataset.checkCancelModel)
  })
  if (run.running) {
    clearTimeout(checkState.pollTimer)
    checkState.pollTimer = setTimeout(pollCheckRun, 1000)
  }
}
async function cancelCheckItem(provider, model) {
  const key = checkKey(provider, model)
  if (checkState.cancelling.has(key)) return
  checkState.cancelling.add(key)
  try {
    const response = await api("/api/checks/cancel", { method: "POST", body: JSON.stringify({ provider, model }) })
    const payload = await response.json()
    if (!response.ok) throw new Error(apiErrorMessage(payload))
    renderCheckRun(payload)
  } catch (error) {
    flash(false, `Не удалось отменить модель ${model}: ${error.message}`)
  } finally {
    checkState.cancelling.delete(key)
    if (checkState.run?.running) renderCheckRun(checkState.run)
  }
}
async function pollCheckRun() {
  try {
    const response = await api("/api/checks")
    const payload = await response.json()
    if (!response.ok) throw new Error(apiErrorMessage(payload))
    renderCheckRun(payload)
  } catch (error) {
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
$("check-run").onclick = async () => {
  const models = [...checkState.selected].map((key) => {
    const [provider, model] = key.split("\u0000")
    return { provider, model }
  })
  if (!models.length || checkState.starting || checkState.run?.running) return
  checkState.starting = true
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
