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
  assert.deepEqual(Array.from(vm.runInContext('checkModelIds("alpha")', sandbox)), ["cached", "picked", "served", "typed"])
})

test("auto-all connected count includes currently available effective models", () => {
  const { sandbox, $ } = harness({ providers: { auto: {
    models: ["old"], autoSelectedModels: [], modelAvailability: { fresh: { available: true }, gone: { available: false } },
  } } })
  vm.runInContext("renderCheckPage()", sandbox)
  assert.equal($("check-selection-count").textContent, "Выбрано 0 · подключено 1")
  assert.match($("check-provider-options").innerHTML, /auto:1/)
})

test("select all and clear selection update the selected count", () => {
  const { sandbox, $ } = harness({ providers: { alpha: { models: ["one", "two"] } } })
  vm.runInContext("renderCheckPage()", sandbox)
  $("check-model-select-all").onchange({ target: { checked: true } })
  assert.equal($("check-selection-count").textContent, "Выбрано 2 · подключено 2")
  assert.equal($("check-run").disabled, false)
  $("check-clear-selection").onclick()
  assert.equal($("check-selection-count").textContent, "Выбрано 0 · подключено 2")
  assert.equal($("check-run").disabled, true)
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
  assert.equal($("check-model-select-all").disabled, true)
})

test("selection pruning removes deleted providers and models", () => {
  const { sandbox, $ } = harness({ providers: { alpha: { models: ["one"] } } })
  vm.runInContext('checkState.selected.add("missing\\u0000old"); checkState.selected.add("alpha\\u0000gone"); renderCheckPage()', sandbox)
  assert.equal($("check-selection-count").textContent, "Выбрано 0 · подключено 1")
})

test("submit posts provider/model pairs and locks model controls until response", async () => {
  let resolveStart
  const { sandbox, $, calls } = harness({ providers: { alpha: { models: ["one"] } }, api: async () => new Promise((resolve) => { resolveStart = resolve }) })
  vm.runInContext("renderCheckPage()", sandbox)
  $("check-model-select-all").onchange({ target: { checked: true } })
  const pending = $("check-run").onclick()
  await flush()
  assert.equal($("check-run").disabled, true)
  assert.equal($("check-model-select-all").disabled, true)
  assert.match($("check-model-list").innerHTML, /data-check-model="one" checked disabled/)
  assert.deepEqual(JSON.parse(calls[0][1].body), { models: [{ provider: "alpha", model: "one" }] })
  resolveStart(response({ running: true, total: 1, completed: 0, results: [] }))
  await pending
  assert.equal($("check-run").disabled, true)
  assert.equal($("check-cancel").hidden, false)
  vm.runInContext('renderCheckRun({ running: false, total: 1, completed: 1, results: [] })', sandbox)
  assert.equal($("check-run").disabled, false)
})

test("cancel response is not treated as final; poll follows and renders final snapshot", async () => {
  const final = { running: false, total: 1, completed: 1, results: [{ provider: "alpha", model: "m", status: "done", result: { schema: "fpd-detection-v1", rounds: [{ analysis: { decision: "scored", prediction_name: "ModelX", probability: 0.82, results: [{ display_name: "ModelX", probability: 0.82 }, { display_name: "ModelY", probability: 0.11 }, { display_name: "ModelZ", probability: 0.07 }, { display_name: "noise", probability: 0.01 }] }, samples: [] }] } }] }
  const { sandbox, $, calls } = harness({ providers: {}, api: async (url, options) => options?.method === "DELETE"
    ? response({ running: true, total: 1, completed: 0, results: [] })
    : response(final) })
  vm.runInContext('renderCheckRun({ running: true, total: 1, completed: 0, results: [] })', sandbox)
  await $("check-cancel").onclick()
  assert.equal(calls[0][1].method, "DELETE")
  assert.equal(calls[1][0], "/api/checks")
  assert.equal($("check-results").innerHTML, "")
  sandbox.finalSnapshot = final
  vm.runInContext("renderCheckRun(finalSnapshot)", sandbox)
  assert.match($("check-results").innerHTML, /ModelX · 82\.0% · ModelX 82\.0% · ModelY 11\.0% · ModelZ 7\.0%/)
  assert.doesNotMatch($("check-results").innerHTML, /noise|predictions/)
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
  assert.match(html, /частичный результат · First 70\.0% · Second 20\.0% · Third 10\.0%/)
  assert.match(html, /недостаточно образцов/)
  assert.match(html, /ответ не похож на языковую модель/)
  assert.match(html, /ошибка: timeout/)
  assert.doesNotMatch(html, /Hidden/)
})

test("poll errors retry while the latest run is still running", async () => {
  const { sandbox, $, calls } = harness({ providers: {}, api: async () => response({ error: "temporary" }, false) })
  vm.runInContext('renderCheckRun({ running: true, total: 2, completed: 0, results: [] })', sandbox)
  await vm.runInContext("pollCheckRun()", sandbox)
  assert.match($("check-progress-label").textContent, /не удалось обновить состояние/)
  assert.equal(typeof sandbox.pendingPoll, "function")
  assert.equal(calls.length, 1)
})
