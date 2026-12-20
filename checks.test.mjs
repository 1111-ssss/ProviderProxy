import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import vm from "node:vm"

const source = readFileSync(new URL("rust-desktop/frontend/js/checks.js", import.meta.url), "utf8")

function harness({ providers, api = async () => response({ running: false, total: 0, completed: 0, results: [] }) } = {}) {
  const nodes = new Map()
  const makeNode = (id) => ({
    id, value: "", checked: false, disabled: false, hidden: false, innerHTML: "", textContent: "", dataset: {}, style: {},
    classList: { toggle() {}, add() {}, remove() {} }, setAttribute() {}, focus() {},
    querySelectorAll(selector) {
      if (id === "check-provider-options" && selector === "[data-provider]") return this.providers ?? []
      if (id === "check-model-list" && selector === "[data-check-model]") return this.models ?? []
      return []
    },
  })
  const $ = (id) => { if (!nodes.has(id)) nodes.set(id, makeNode(id)); return nodes.get(id) }
  const calls = []
  const sandbox = {
    $, cfg: { providers },
    providerOptionsHtml: (names, current, counts) => {
      const buttons = names.map((name) => Object.assign(makeNode(name), { dataset: { provider: name } }))
      $("check-provider-options").providers = buttons
      return names.map((name) => `${name}:${counts[name]}`).join(",")
    },
    emptyStateHtml: (text) => text,
    esc: (value) => String(value ?? "").replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;"),
    isImageModel: (_provider, id) => /image/i.test(id),
    isVideoModel: (_provider, id) => /video/i.test(id),
    contextBadge: (provider, id) => {
      const value = Number(providers?.[provider]?.modelInfo?.[id]?.contextLength)
      if (!Number.isFinite(value) || value <= 0) return ""
      const label = value >= 1000 ? `${Math.round(value / 1000)}k` : String(value)
      return `<span class="model-context">ctx ${label}</span>`
    },
    isAutoAllProvider: (name) => name === "auto",
    fetchProviderModels: async () => ({ ids: [], details: {} }),
    applyProviderCatalog: () => {}, cleanupModelMetadata() {}, saveNow: async () => {},
    flash: (...args) => calls.push(["flash", ...args]),
    api: async (...args) => { calls.push(args); return api(...args) },
    apiErrorMessage: (payload) => payload.error ?? "request failed",
    setTimeout: (fn) => { sandbox.pendingPoll = fn; return 1 }, clearTimeout() {},
  }
  vm.createContext(sandbox)
  vm.runInContext(source, sandbox)
  return { sandbox, $, calls }
}
const response = (payload, ok = true) => ({ ok, json: async () => payload })
const flush = () => new Promise((resolve) => setImmediate(resolve))

test("catalog includes unselected/manual/available/info chat models and excludes media", () => {
  const { sandbox } = harness({ providers: {
    alpha: {
      models: ["picked", "image-picked"], manualModels: ["typed"],
      modelAvailability: { served: { available: true }, stale: { available: false } },
      modelInfo: { cached: {}, "image-cached": { type: "image" }, "video-cached": { type: "video" } },
    },
  } })
  assert.deepEqual(Array.from(vm.runInContext('checkModelIds("alpha")', sandbox)), ["picked", "cached", "served", "typed"])
})

test("auto-all connected count includes currently available effective models", () => {
  const { sandbox, $ } = harness({ providers: { auto: {
    models: ["old"], autoSelectedModels: [], modelAvailability: { fresh: { available: true }, gone: { available: false } },
  } } })
  vm.runInContext("renderCheckPage()", sandbox)
  assert.equal($("check-selection-count").textContent, "Выбрано 0")
  assert.match($("check-provider-options").innerHTML, /auto:1/)
})

test("connected models come first and clear selection updates the count", () => {
  const { sandbox, $ } = harness({ providers: { alpha: { models: ["zeta"], manualModels: ["one"] } } })
  assert.deepEqual(Array.from(vm.runInContext('checkModelIds("alpha")', sandbox)), ["zeta", "one"])
  vm.runInContext('renderCheckPage(); checkState.selected.add("alpha\\u0000one"); renderCheckPage()', sandbox)
  assert.equal($("check-selection-count").textContent, "Выбрано 1")
  assert.equal($("check-run").disabled, false)
  assert.doesNotMatch($("check-model-list").innerHTML, /is-connected/)
  $("check-clear-selection").onclick()
  assert.equal($("check-selection-count").textContent, "Выбрано 0")
  assert.equal($("check-run").disabled, true)
})

test("search clear buttons empty the inputs and restore both lists", () => {
  const { sandbox, $ } = harness({ providers: { alpha: { models: ["one", "two"] } } })
  vm.runInContext("renderCheckPage()", sandbox)
  $("check-model-filter").oninput({ target: { value: "two" } })
  assert.equal($("check-model-filter").value, "two")
  assert.match($("check-model-list").innerHTML, /two/)
  assert.doesNotMatch($("check-model-list").innerHTML, /one/)
  $("check-model-filter-clear").onclick()
  assert.equal($("check-model-filter").value, "")
  assert.match($("check-model-list").innerHTML, /one/)
  assert.match($("check-model-list").innerHTML, /two/)

  $("check-provider-filter").oninput({ target: { value: "zzz" } })
  assert.doesNotMatch($("check-provider-options").innerHTML, /alpha/)
  $("check-provider-filter-clear").onclick()
  assert.equal($("check-provider-filter").value, "")
  assert.match($("check-provider-options").innerHTML, /alpha/)
})

test("check rows and result cards show the model context when known", () => {
  const { sandbox, $ } = harness({ providers: { alpha: {
    models: ["known", "unknown"],
    modelInfo: { known: { contextLength: 128000 } },
  } } })
  vm.runInContext("renderCheckPage()", sandbox)
  const list = $("check-model-list").innerHTML
  assert.equal((list.match(/ctx 128k/g) ?? []).length, 1)
  assert.match(list, /<code>known<\/code><span class="check-model-badges"><span class="model-context">ctx 128k<\/span>/)
  vm.runInContext('renderCheckRun({ running: false, total: 1, completed: 1, results: [{ provider: "alpha", model: "known", status: "done", result: null }] })', sandbox)
  assert.match($("check-results").innerHTML, /ctx 128k/)
})

test("providers without saved models remain selectable and refresh on choice", async () => {
  const fetched = []
  const { sandbox, $ } = harness({ providers: { empty: {}, alpha: { models: ["m"] } } })
  sandbox.fetchProviderModels = async (name) => { fetched.push(name); return { ids: [], details: {} } }
  vm.runInContext("renderCheckPage()", sandbox)
  assert.match($("check-provider-options").innerHTML, /empty:0/)
  $("check-provider-options").providers[0].onclick()
  await flush()
  assert.deepEqual(fetched, ["empty"])
  assert.match($("check-model-list").innerHTML, /нет сохранённых чат-моделей/)
})

test("selection pruning removes deleted providers and models", () => {
  const { sandbox, $ } = harness({ providers: { alpha: { models: ["one"] } } })
  vm.runInContext('checkState.selected.add("missing\\u0000old"); checkState.selected.add("alpha\\u0000gone"); renderCheckPage()', sandbox)
  assert.equal($("check-selection-count").textContent, "Выбрано 0")
})

test("submit posts provider/model pairs and locks model controls until response", async () => {
  let resolveStart
  const { sandbox, $, calls } = harness({ providers: { alpha: { models: ["one"] } }, api: async () => new Promise((resolve) => { resolveStart = resolve }) })
  vm.runInContext('renderCheckPage(); checkState.selected.add("alpha\\u0000one"); renderCheckPage()', sandbox)
  const pending = $("check-run").onclick()
  await flush()
  assert.equal($("check-run").disabled, true)
  assert.match($("check-model-list").innerHTML, /data-check-model="one" checked disabled/)
  assert.deepEqual(JSON.parse(calls[0][1].body), { models: [{ provider: "alpha", model: "one" }] })
  resolveStart(response({ running: true, total: 1, completed: 0, results: [{ provider: "alpha", model: "one", status: "running" }] }))
  await pending
  assert.equal($("check-run").disabled, true)
  assert.equal($("check-selection-view").hidden, true)
  assert.equal($("check-results-view").hidden, false)
  assert.match($("check-results").innerHTML, /data-check-cancel-provider="alpha"/)
  vm.runInContext('renderCheckRun({ running: false, total: 1, completed: 1, results: [] })', sandbox)
  assert.equal($("check-run").disabled, false)
})

test("cancelling a model drops it from the results and the selection", async () => {
  const final = { running: true, total: 2, completed: 1, results: [
    { provider: "alpha", model: "m", status: "cancelled", error: "Check cancelled" },
    { provider: "alpha", model: "other", status: "running" },
  ] }
  const { sandbox, $, calls } = harness({ providers: {}, api: async (url, options) => options?.method === "POST"
    ? response(final)
    : response(final) })
  vm.runInContext('checkState.selected.add("alpha\\u0000m"); renderCheckRun({ running: true, total: 2, completed: 0, results: [{ provider: "alpha", model: "m", status: "running" }, { provider: "alpha", model: "other", status: "queued" }] })', sandbox)
  await sandbox.cancelCheckItem("alpha", "m")
  assert.equal(calls[0][0], "/api/checks/cancel")
  assert.deepEqual(JSON.parse(calls[0][1].body), { provider: "alpha", model: "m" })
  const html = $("check-results").innerHTML
  assert.doesNotMatch(html, /alpha \/ m</)
  assert.doesNotMatch(html, /отменено/)
  assert.match(html, /data-check-cancel-model="other"/)
  assert.equal($("check-selection-count").textContent, "Выбрано 0")
  assert.equal(typeof sandbox.pendingPoll, "function")
})

test("renders top three report candidates, partial state, unscorable, not-model, and sample errors", () => {
  const { sandbox, $ } = harness({ providers: {} })
  const report = {
    schema: "fpd-detection-v1",
    rounds: [
      { analysis: { decision: "partial", results: [
        { display_name: "First", probability: 0.7 }, { display_name: "Second", probability: 0.2 },
        { display_name: "Third", probability: 0.1 }, { display_name: "Hidden", probability: 0.01 },
      ] }, samples: [{ error: "timeout" }] },
      { analysis: { decision: "unscorable", results: [] }, samples: [] },
      { analysis: { decision: "not_model", results: [] }, samples: [] },
    ],
  }
  sandbox.report = report
  vm.runInContext('renderCheckRun({ running: false, total: 1, completed: 1, results: [{ provider: "p", model: "m", status: "done", result: report }] })', sandbox)
  const html = $("check-results").innerHTML
  assert.match(html, /частичный результат/)
  assert.match(html, /70\.0%/)
  assert.match(html, /data-tip="First — 70\.0% · Second — 20\.0% · Third — 10\.0%"/)
  assert.match(html, /data-tip-html="First — 70\.0%&lt;br&gt;Second — 20\.0%&lt;br&gt;Third — 10\.0%"/)
  assert.match(html, /недостаточно образцов/)
  assert.match(html, /ответ не похож на языковую модель/)
  assert.match(html, /timeout/)
  assert.match(html, /не посчитано/)
  assert.match(html, /is-neutral/)
  assert.doesNotMatch(html, /is-warning|is-done|is-filled/)
  assert.doesNotMatch(html, /Hidden/)
})

test("a report without a measured prediction is a note, not a fake percent", () => {
  const { sandbox, $ } = harness({ providers: {} })
  vm.runInContext(`renderCheckRun({ running: false, total: 1, completed: 1, results: [{ provider: "p", model: "m", status: "done", result: { schema: "fpd-detection-v1", rounds: [{ analysis: { decision: "partial", results: [{ display_name: "ModelA" }, { display_name: "ModelB" }] }, samples: [{ error: "HTTP 503: busy" }] }] } }] })`, sandbox)
  const html = $("check-results").innerHTML
  assert.match(html, /<p class="check-card-note"[^>]*>частичный результат<\/p>/)
  assert.match(html, /не посчитано/)
  assert.doesNotMatch(html, /<strong>—<\/strong>/)
})

test("an empty reply is not an answer: one reason line and no percent", () => {
  const { sandbox, $ } = harness({ providers: {} })
  vm.runInContext(`renderCheckRun({ running: false, total: 1, completed: 1, results: [{ provider: "p", model: "m", status: "done", result: { schema: "fpd-detection-v1", rounds: [{ error: "Модель ответила пусто", samples: [{ error: "Модель ответила пусто" }, { error: "Модель ответила пусто" }] }] } }] })`, sandbox)
  const html = $("check-results").innerHTML
  assert.match(html, /не посчитано/)
  assert.match(html, /is-neutral/)
  assert.doesNotMatch(html, /is-warning|is-filled/)
  assert.equal((html.match(/class="check-card-error"/g) ?? []).length, 1)
  assert.doesNotMatch(html, /<div class="check-card-line"/)
})

test("each result line is a card row with a hover hint listing all three candidates", () => {
  const { sandbox, $ } = harness({ providers: {} })
  vm.runInContext(`renderCheckRun({ running: false, total: 1, completed: 1, results: [{ provider: "p", model: "m", status: "done", result: { schema: "fpd-detection-v1", rounds: [{ analysis: { decision: "scored", prediction_name: "ModelX", probability: 0.998, results: [{ display_name: "ModelX", probability: 0.998 }, { display_name: "ModelY", probability: 0.001 }, { display_name: "ModelZ", probability: 0.001 }] } }] } }] })`, sandbox)
  const html = $("check-results").innerHTML
  assert.match(html, /class="check-card /)
  assert.match(html, /<span>ModelX<\/span><strong>99\.8%<\/strong>/)
  assert.match(html, /data-tip="ModelX — 99\.8% · ModelY — 0\.1% · ModelZ — 0\.1%"/)
  assert.match(html, /data-tip-html="ModelX — 99\.8%&lt;br&gt;ModelY — 0\.1%&lt;br&gt;ModelZ — 0\.1%"/)
  assert.doesNotMatch(html, /ModelX · 99\.8% · ещё:/)
})

test("finished cards drop the progress bar, and cancelled models disappear", () => {
  const { sandbox, $ } = harness({ providers: {} })
  vm.runInContext(`renderCheckRun({ running: false, total: 3, completed: 3, results: [
    { provider: "p", model: "ok", status: "done", result: { schema: "fpd-detection-v1", rounds: [{ analysis: { decision: "scored", prediction_name: "ModelX", probability: 0.9, results: [] }, samples: [{ state: "complete" }, { state: "truncated" }, { state: "failed" }] }] } },
    { provider: "p", model: "bad", status: "error", error: "timeout" },
    { provider: "p", model: "next", status: "cancelled", error: "Check cancelled" },
  ] })`, sandbox)
  const html = $("check-results").innerHTML
  assert.match(html, /p \/ ok/)
  assert.match(html, /ModelX/)
  assert.match(html, /p \/ bad/)
  assert.match(html, /timeout/)
  assert.doesNotMatch(html, /p \/ next|Проверка отменена/)
  assert.doesNotMatch(html, /check-result-bar/)
  assert.equal($("check-progress-label").textContent, "2 / 2")
})

test("a running card shows answer status next to the state and fills one step per accepted sample", () => {
  const { sandbox, $ } = harness({ providers: {} })
  vm.runInContext(`renderCheckRun({ running: true, total: 2, completed: 0, results: [
    { provider: "p", model: "m", status: "running", progress: 1, responses: 2, detail: "жду ответ" },
    { provider: "p", model: "q", status: "queued" },
  ] })`, sandbox)
  const html = $("check-results").innerHTML
  assert.match(html, /проверяется · 2\/3/)
  assert.match(html, /aria-valuenow="1"/)
  assert.equal((html.match(/<span class="is-filled"><\/span>/g) ?? []).length, 1)
  assert.match(html, /check-card-detail[^>]*>жду ответ/)
  assert.doesNotMatch(html, /Sample|has-label|check-result-bar-label/)
})

test("the recheck button starts the last run again", () => {
  const { sandbox, $, calls } = harness({ providers: {}, api: async () => response({ running: true, total: 2, completed: 0, results: [{ provider: "p", model: "a", status: "queued" }, { provider: "p", model: "b", status: "queued" }] }) })
  vm.runInContext('renderCheckRun({ running: false, total: 2, completed: 2, results: [{ provider: "p", model: "a", status: "done", result: null }, { provider: "p", model: "b", status: "done", result: null }] })', sandbox)
  assert.equal($("check-recheck").hidden, false)
  $("check-recheck").onclick()
  assert.equal(calls[0][0], "/api/checks")
  assert.deepEqual(JSON.parse(calls[0][1].body), { models: [{ provider: "p", model: "a" }, { provider: "p", model: "b" }] })
})

test("back drops the results locally and on the server", async () => {
  const { sandbox, $, calls } = harness({ providers: { alpha: { models: ["one"] } } })
  vm.runInContext('renderCheckRun({ running: false, total: 1, completed: 1, results: [{ provider: "p", model: "m", status: "done", result: null }] })', sandbox)
  assert.equal($("check-results-view").hidden, false)
  await $("check-back").onclick()
  assert.equal($("check-results-view").hidden, true)
  assert.equal($("check-selection-view").hidden, false)
  assert.equal(calls[0][0], "/api/checks/clear")
  assert.equal(calls[0][1].method, "POST")
})

test("returning to the tab restores the last run from the snapshot", async () => {
  const snapshot = { running: false, total: 1, completed: 1, results: [{ provider: "p", model: "m", status: "done", result: { schema: "fpd-detection-v1", rounds: [{ analysis: { decision: "scored", prediction_name: "ModelX", probability: 0.9, results: [] } }] } }] }
  const { sandbox, $ } = harness({ providers: {}, api: async () => response(snapshot) })
  await sandbox.pollCheckRun()
  assert.equal($("check-results-view").hidden, false)
  assert.match($("check-results").innerHTML, /ModelX/)
})

test("refreshing the catalog saves silently and only when it changed", async () => {
  const saves = []
  const { sandbox } = harness({ providers: { alpha: { models: ["one"] } } })
  sandbox.saveNow = async (silent) => saves.push(silent)
  await sandbox.refreshCheckProvider("alpha")
  assert.deepEqual(saves, [])
  sandbox.applyProviderCatalog = (provider) => { provider.models = ["one", "two"] }
  await sandbox.refreshCheckProvider("alpha")
  assert.deepEqual(saves, [true])
})

test("poll errors retry while the latest run is still running", async () => {
  const { sandbox, $, calls } = harness({ providers: {}, api: async () => response({ error: "temporary" }, false) })
  vm.runInContext('renderCheckRun({ running: true, total: 2, completed: 0, results: [] })', sandbox)
  await vm.runInContext("pollCheckRun()", sandbox)
  assert.match($("check-progress-label").textContent, /не удалось обновить состояние/)
  assert.equal(typeof sandbox.pendingPoll, "function")
  assert.equal(calls.length, 1)
})

test("the top label shows only x / n and a countdown while a model is running", () => {
  const { sandbox, $ } = harness({ providers: {} })
  const deadlineMs = Date.now() + 65_000
  vm.runInContext(`renderCheckRun({ running: true, total: 3, completed: 1, results: [
    { provider: "p", model: "m", status: "running", deadlineMs: ${deadlineMs} },
    { provider: "p", model: "q", status: "done", result: null },
  ] })`, sandbox)
  assert.equal($("check-progress-label").textContent, "1 / 2")
  assert.match($("check-countdown").textContent, /^осталось 1:0[45]$/)
  assert.equal($("check-countdown").hidden, false)
})

test("back cancels a running batch but keeps the selection", async () => {
  const { sandbox, $, calls } = harness({ providers: { alpha: { models: ["one"] } } })
  vm.runInContext('checkState.selected.add("alpha\\u0000one"); renderCheckRun({ running: true, total: 1, completed: 0, results: [{ provider: "p", model: "m", status: "running" }] })', sandbox)
  await $("check-back").onclick()
  assert.deepEqual(calls.map((call) => [call[0], call[1]?.method]), [
    ["/api/checks", "DELETE"],
    ["/api/checks/clear", "POST"],
  ])
  assert.equal($("check-selection-count").textContent, "Выбрано 1")
})
