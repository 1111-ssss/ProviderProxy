// Per-provider token budgets. `provider.tokenLimit` is a total token budget
// (input + output) the user sets, and the backend keeps the spend counter from
// the moment the budget is set until it is reset. The backend also skips a
// provider whose budget is spent, so the GUI only has to show the numbers and
// let the user reset the counter.

let providerSpend = {}
let providerLimitsLoaded = false

/// Human token figure, the same units as `fmtTok` on the statistics page:
/// 5000000 -> "5m", 3500000 -> "3.5m". Kept local so the helpers also run in
/// tests that do not load usage.js.
function formatTokenBudget(raw = 0) {
  const n = Math.max(0, Math.round(Number(raw) || 0))
  const units = [["", 1], ["k", 1e3], ["m", 1e6], ["b", 1e9], ["t", 1e12]]
  let i = 0
  while (i < units.length - 1 && n >= units[i + 1][1]) i++
  let value = n / units[i][1]
  let rounded = Number(value.toFixed(value >= 100 ? 0 : 1))
  if (rounded >= 1000 && i < units.length - 1) {
    i++
    value = n / units[i][1]
    rounded = Number(value.toFixed(value >= 100 ? 0 : 1))
  }
  return `${rounded}${units[i][0]}`
}

/// Parses what the user types in the limit field. Accepts a plain number
/// ("5000000", "1 500 000") or a shorthand: k = thousand, kk/m = million,
/// b = billion ("5kk", "1.5m", "2b"). Trailing "tokens"/"токенов" is ignored.
/// Returns null for empty or unreadable input; 0 is not a valid budget.
function parseTokenLimit(raw) {
  let text = String(raw ?? "").trim().toLowerCase()
  text = text.replace(/(tokens?|токен(ов|а|ы)?|ток)/g, "").replace(/[\s_,]/g, "")
  if (!text) return null
  const match = /^(\d+(?:\.\d+)?)(k|kk|m|b|к|кк|м|б|млн|млрд)?$/.exec(text)
  if (!match) return null
  const suffixes = {
    "": 1,
    k: 1e3,
    "к": 1e3,
    kk: 1e6,
    "кк": 1e6,
    m: 1e6,
    "м": 1e6,
    "млн": 1e6,
    b: 1e9,
    "б": 1e9,
    "млрд": 1e9,
  }
  const multiplier = suffixes[match[2] ?? ""]
  if (!multiplier) return null
  const value = Math.round(Number(match[1]) * multiplier)
  if (!Number.isFinite(value) || value <= 0) return null
  return Math.min(value, Number.MAX_SAFE_INTEGER)
}

function providerTokenLimit(name) {
  const limit = Number(cfg.providers?.[name]?.tokenLimit)
  return Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : 0
}

function providerSpentTokens(name) {
  return Math.max(0, Number(providerSpend[name]) || 0)
}

/// Budget state for one provider; null when the provider has no limit.
function providerLimitInfo(name) {
  const limit = providerTokenLimit(name)
  if (!limit) return null
  const spent = providerSpentTokens(name)
  return { limit, spent, remaining: Math.max(0, limit - spent), exhausted: spent >= limit }
}

function hasProviderTokenLimits() {
  return Object.keys(cfg.providers ?? {}).some((name) => providerTokenLimit(name) > 0)
}

function providerLimitCellHtml(name) {
  const info = providerLimitInfo(name)
  if (!info) return ""
  const spent = formatTokenBudget(info.spent)
  const limit = formatTokenBudget(info.limit)
  if (info.exhausted) {
    return `<span class="provider-limit exhausted" data-tip="${esc(`потрачено ${spent} из ${limit}`)}">лимит исчерпан</span>`
  }
  return `<span class="provider-limit" data-tip="${esc(`осталось ${formatTokenBudget(info.remaining)} из ${limit} · потрачено ${spent}`)}">${formatTokenBudget(info.remaining)}/${limit}</span>`
}

/// Replaces the local spend snapshot. Rerendering only when the numbers moved
/// keeps the 3-second poll from rebuilding the providers table every tick.
function applyProviderSpend(spend) {
  const next = {}
  for (const [name, value] of Object.entries(spend ?? {})) {
    const tokens = Math.max(0, Number(value) || 0)
    if (tokens > 0) next[name] = tokens
  }
  if (JSON.stringify(next) === JSON.stringify(providerSpend)) return
  providerSpend = next
  providerLimitsLoaded = true
  if (typeof tab !== "undefined" && tab === "providers" && typeof renderProviders === "function") renderProviders()
  const dialog = $("dlg-provider")
  if (dialog?.open && typeof renderProviderDialogLimitStatus === "function") {
    renderProviderDialogLimitStatus(typeof editingProvider !== "undefined" ? editingProvider : null)
  }
}

async function loadProviderLimits() {
  try {
    const r = await api("/api/provider-limits")
    if (!r.ok) return
    applyProviderSpend((await r.json())?.spend)
    providerLimitsLoaded = true
  } catch {
    /* прокси недоступен — следующий опрос повторит */
  }
}

async function resetProviderLimit(name, silent = false) {
  try {
    const r = await api("/api/provider-limits/reset", {
      method: "POST",
      body: JSON.stringify({ provider: name }),
    })
    if (!r.ok) {
      if (!silent) flash(false, apiErrorMessage(await r.json().catch(() => ({})), `HTTP ${r.status}`))
      return false
    }
    applyProviderSpend((await r.json())?.spend)
    if (!silent) flash(true, `расход «${name}» сброшен`)
    return true
  } catch (error) {
    if (!silent) flash(false, `не удалось сбросить расход: ${error?.message ?? error}`)
    return false
  }
}

/// Tells the backend a provider was renamed so its spend follows the new name.
async function renameProviderLimit(from, to) {
  if (!from || !to || from === to) return
  try {
    await api("/api/provider-limits/rename", {
      method: "POST",
      body: JSON.stringify({ from, to }),
    })
  } catch {
    /* the counter can be reset by hand if the rename call was lost */
  }
}
