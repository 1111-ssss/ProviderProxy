// Behavioural checks for the GUI. Source is split into frontend/css/*.css and
// frontend/js/*.js, linked from frontend/index.html. These tests load the real
// scripts in a VM and assert what they compute, plus one wiring check that every
// element id the scripts look up exists in the markup.
// Run: node --test frontend.test.mjs
import { readFileSync } from "node:fs"
import assert from "node:assert/strict"
import { test } from "node:test"
import vm from "node:vm"

const FRONTEND = new URL("rust-desktop/frontend/", import.meta.url)
const indexHtml = readFileSync(new URL("index.html", FRONTEND), "utf8")
const cssRefs = [...indexHtml.matchAll(/<link rel="stylesheet" href="\/css\/([^"]+)">/g)].map((m) => m[1])
const jsRefs = [...indexHtml.matchAll(/<script src="\/js\/([^"]+)"><\/script>/g)].map((m) => m[1])
const styles = cssRefs.map((n) => readFileSync(new URL(`css/${n}`, FRONTEND), "utf8")).join("\n")
const scripts = jsRefs.map((n) => readFileSync(new URL(`js/${n}`, FRONTEND), "utf8")).join("\n")
const html = indexHtml + "\n" + styles + "\n" + scripts

test("index.html wires every asset the server embeds", () => {
  assert.ok(cssRefs.length >= 1 && jsRefs.length >= 1, "the document must link its assets")
  for (const name of cssRefs) assert.doesNotThrow(() => readFileSync(new URL(`css/${name}`, FRONTEND)), `${name} must exist`)
  for (const name of jsRefs) assert.doesNotThrow(() => readFileSync(new URL(`js/${name}`, FRONTEND)), `${name} must exist`)
  // assets.rs is the Rust server's list; a missing entry means a blank page.
  const assetsRs = readFileSync(new URL("rust-desktop/src/proxy/assets.rs", import.meta.url), "utf8")
  for (const name of cssRefs) assert.ok(assetsRs.includes(`/css/${name}`), `assets.rs must serve /css/${name}`)
  for (const name of jsRefs) assert.ok(assetsRs.includes(`/js/${name}`), `assets.rs must serve /js/${name}`)
})

test("every element id the scripts look up exists in the markup", () => {
  // $("x") is the only lookup helper; a typo or a removed element breaks a tab.
  const used = new Set([...scripts.matchAll(/\$\("([^"]+)"\)/g)].map((m) => m[1]))
  assert.ok(used.size > 50, "the scripts should reference many elements")
  const missing = [...used].filter((id) => !indexHtml.includes(`id="${id}"`))
  assert.deepEqual(missing, [], "these ids are used by JS but absent from index.html")
})

test("the update entry sits pinned above Settings, outside the scrolling tab list", () => {
  // A tab list that scrolls must not carry the update entry: it used to sit
  // inside .tabs-scroll and showed up right under the last tab group, floating
  // in the middle of the navigation.
  const nav = indexHtml.slice(indexHtml.indexOf("<nav"), indexHtml.indexOf("</nav>"))
  const scroll = nav.slice(nav.indexOf('class="tabs-scroll"'), nav.indexOf('class="tabs-splitter"'))
  assert.ok(scroll.length > 100, "the scrolling tab list must exist")
  assert.ok(!scroll.includes("update-nav-button"), "the update entry must not live in the scrolling list")
  const afterSplitter = nav.slice(nav.indexOf('class="tabs-splitter"'))
  const update = afterSplitter.indexOf('id="update-nav-button"')
  const settings = afterSplitter.indexOf('class="settings-nav-button"')
  assert.ok(update > -1, "the update entry must follow the splitter")
  assert.ok(update < settings, "the update entry goes above Settings")
})

test("the desktop app flags its own frame so the window buttons are drawn", () => {
  // The window is undecorated: without this flag the caption bar has no
  // minimize/maximize/close at all, which is what Windows showed. On Windows a
  // Tauri init script runs before <html> exists, so the flag must come from the
  // page script, and only where window control actually exists.
  const source = scripts.slice(
    scripts.indexOf("// The desktop window is undecorated"),
    scripts.indexOf("// The settings cards scroll"),
  )
  const frame = (appWindow) => {
    const controls = { onclick: null, setAttribute() {}, dataset: {} }
    const sandbox = {
      window: { __TAURI__: appWindow ? { window: { getCurrentWindow: () => appWindow } } : undefined },
      document: { documentElement: { dataset: {} }, body: { classList: { toggle() {} } } },
      $: () => controls,
    }
    vm.createContext(sandbox)
    vm.runInContext(source, sandbox)
    return sandbox.document.documentElement.dataset.frame ?? ""
  }
  const appWindow = { minimize() {}, toggleMaximize() {}, close() {}, isMaximized: async () => false, onResized() {} }
  assert.equal(frame(appWindow), "custom", "inside the desktop webview the buttons get laid out")
  assert.equal(frame(null), "", "a plain browser keeps the browser's own frame")
  // A Tauri init script cannot do it: on Windows it runs before <html> exists.
  const mainRs = readFileSync(new URL("rust-desktop/src/main.rs", import.meta.url), "utf8")
  assert.ok(!mainRs.includes("dataset.frame"), "the flag must not come back as an init script")
})

test("a '?' inside a settings label never steals the label from its input", () => {
  // Chromium highlights a label's control on hover. Without an explicit `for`,
  // the first labelable element inside <label> is the "?" button, so hovering
  // the field name lit the "?" and a click opened its hint instead of the input.
  const labels = [...indexHtml.matchAll(/<label\b([^>]*)>([\s\S]*?)<\/label>/g)]
  const withHelp = labels.filter(([, , body]) => body.includes('class="field-help"'))
  assert.ok(withHelp.length >= 8, "settings fields still carry their help buttons")
  const broken = withHelp.filter(([, attrs]) => !/\bfor="/.test(attrs)).map(([, attrs]) => attrs.trim())
  assert.deepEqual(broken, [], "a label that contains a help button needs an explicit for=")
})

test("the concatenated scripts parse", () => {
  new vm.Script(scripts)
})

// A minimal DOM so the pure helpers can run without a browser.
const elements = new Map()
const element = (id) => {
  if (!elements.has(id)) elements.set(id, { value: "", innerHTML: "", querySelectorAll: () => [] })
  return elements.get(id)
}
const context = vm.createContext({
  $: element,
  save: () => {},
  esc: (s) => String(s ?? ""),
  emptyStateHtml: (message) => `<div class="sessions-empty"><strong>${message}</strong></div>`,
  providerOptionsHtml: (names) => names.map((name) => `<button type="button" class="provider-option" data-provider="${name}" role="option"><strong>${name}</strong></button>`).join(""),
})
const run = (code) => vm.runInContext(code, context)

run(`let cfg = {
  providers: {
    selected: {
      models: ["endpoint-only", "chosen-image", "chat", "chosen-image"],
      modelInfo: {
        "endpoint-only": { endpoints: ["images/generations"] },
        "chosen-image": { type: "image" },
        "cached-image": { type: "image" }
      },
      modelAvailability: { "availability-image": { available: true } }
    },
    unselected: { models: [], modelInfo: { "cached-image": { type: "image" } } }
  },
  imageSettings: { defaultProvider: "unselected", defaultModel: "cached-image", skillModels: { selected: ["cached-image"] } }
}`)
// The test slices helpers by newline markers; a Windows checkout turns the
// scripts into CRLF, so normalize before searching.
const lf = (text) => text.replace(/\r\n/g, "\n")
run(lf(scripts).slice(lf(scripts).indexOf("const plural ="), lf(scripts).indexOf("\n\n", lf(scripts).indexOf("const plural ="))))
run(scripts.slice(scripts.indexOf("const modelDetails ="), scripts.indexOf("async function api(")))
run(scripts.slice(scripts.indexOf('let imageProviderFilter = ""'), scripts.indexOf("function imageResultValue(")))
run(scripts.slice(scripts.indexOf("function removeModelFromChains"), scripts.indexOf("function removeImageModelsFromChains")))

test("context labels shrink to a provider maximum and keep the manual value", () => {
  assert.equal(run("formatContext(1000000)"), "1m")
  assert.equal(run("formatContext(1500000)"), "1.5m")
  assert.equal(run("contextLabel({ contextLength: 50000, contextLengthManual: true, providerContextLength: 1000000 })"), "50k / 1m")
  // A manual value above the provider maximum is clamped to it.
  assert.equal(run("contextValues({ contextLength: 2000000, contextLengthManual: true, providerContextLength: 1000000 }).current"), 1000000)
  run('cfg.providers.selected.modelInfo.chat = { contextLength: 500000 }')
  assert.equal(run('modelContextSuffix("selected", "chat")'), '<span class="model-context">(ctx 500k)</span>')
  assert.equal(run('modelContextSuffix("selected", "missing")'), "")
})

test("select-all direct models follow the provider model list", () => {
  run('cfg.providers.selected.models = ["chat", "new-model"]; cfg.opencodeModels = { selected: { all: true, models: ["chat"] } }')
  assert.deepEqual(JSON.parse(run('JSON.stringify(directModelIds("selected"))')), ["chat", "new-model"])
  run('cfg.providers.selected.models = ["endpoint-only", "chosen-image", "chat", "chosen-image"]; delete cfg.opencodeModels')
})

test("only selected Connections image models are available", () => {
  assert.deepEqual(Array.from(run('imageModelIds("selected")')), ["chosen-image", "endpoint-only"])
  assert.deepEqual(Array.from(run('imageModelIds("unselected")')), [])
  assert.deepEqual(Array.from(run('imageModelIds("missing")')), [])
  assert.deepEqual(Array.from(run("imageProviders()")), ["selected"])
  run("renderImageGenerator(); renderImageSettings()")
  assert.equal(element("ig-provider-current").innerHTML, "<strong>selected</strong>")
  assert.equal(element("ig-model").innerHTML, '<option value="chosen-image">chosen-image</option><option value="endpoint-only">endpoint-only</option>')
  assert.equal(element("ig-default-model").innerHTML, element("ig-model").innerHTML)

  // Deselecting the last image model must not resurrect it from cached metadata.
  run('cfg.providers.selected.models = ["chat"]; renderImageGenerator(); renderImageSettings()')
  assert.deepEqual(Array.from(run("imageProviders()")), [])
  assert.equal(element("ig-model").disabled, true)
  assert.equal(element("ig-provider-current").innerHTML, "<strong>-</strong>")
  assert.equal(element("ig-default-model").innerHTML, '<option value="">нет image-моделей</option>')
  assert.match(element("ig-provider-options").innerHTML, /«Подключения»/)
})

test("removing connection models cleans chains and direct models", () => {
  run(`cfg.opencodeModels = { selected: { models: ["chat", "keep"] }, unselected: { models: ["cached-image"] } }`)
  run(`cfg.models = { chain: { upstreams: [{ provider: "selected", model: "chat" }, { provider: "selected", model: "keep" }] } }`)
  run(`cfg.imageSettings = { defaultProvider: "selected", defaultModel: "chat", skillModels: { selected: ["chat"] } }`)

  run('removeModelReferences("selected", "chat")')
  assert.deepEqual(JSON.parse(run("JSON.stringify(cfg.models.chain.upstreams)")), [{ provider: "selected", model: "keep" }])
  assert.deepEqual(JSON.parse(run("JSON.stringify(cfg.opencodeModels.selected.models)")), ["keep"])
  assert.equal(run("cfg.imageSettings.defaultModel"), "")
  assert.equal(run("cfg.imageSettings.skillModels.selected"), undefined)

  run('removeModelReferences("selected", "keep")')
  assert.equal(run("cfg.opencodeModels.selected"), undefined, "empty direct provider should be removed")

  run('removeProviderReferences("unselected")')
  assert.equal(run("cfg.opencodeModels.unselected"), undefined)
})

test("the hour hint names the numbers in Russian and keeps them in a column", () => {
  const usage = readFileSync(new URL("js/usage.js", FRONTEND), "utf8")
  const source = usage.slice(usage.indexOf("function renderUsageHourChart"), usage.indexOf("// Compact two-row-per-record table"))
  const chart = { innerHTML: "", onpointermove: null, onfocusin: null }
  const title = { textContent: "" }
  const sandbox = {
    fmtNum: String,
    fmtTok: (v) => `${v}`,
    esc: (s) => String(s ?? ""),
    $: (id) => (id === "u-hour-chart" ? chart : title),
    Date,
  }
  vm.createContext(sandbox)
  vm.runInContext(source, sandbox)
  // One hour with every outcome, so all five hint lines are drawn.
  vm.runInContext(
    // A past date: "today" would be a rolling window and the fixed hour would
    // drop out of it as the clock moves.
    'renderUsageHourChart({ date: "2026-11-26", hours: { "10": { tokensIn: 1200, tokensOut: 90, requests: 5, ok: 4, failed: 1 } } }, { days: [] }, "2026-11-27")',
    sandbox,
  )
  // The labels read as words, not as "Ok"/"Err" abbreviations.
  assert.match(chart.innerHTML, /успех/)
  assert.match(chart.innerHTML, /ошибок/)
  assert.doesNotMatch(chart.innerHTML, />Ok /)
  assert.doesNotMatch(chart.innerHTML, />Err /)
  // Every hint line puts the value before its name, so digits line up.
  for (const [, value, name] of chart.innerHTML.matchAll(/<span class="hour-hint-line"><b>([^<]+)<\/b>([^<]+)<\/span>/g)) {
    assert.ok(value.trim().length, "a hint line must carry a value")
    assert.ok(["вход", "выход", "запросов", "успех", "ошибок"].includes(name.trim()), `unexpected hint label: ${name}`)
  }
  assert.match(chart.innerHTML, /<b>1200<\/b>вход/)
  assert.match(chart.innerHTML, /<b>4<\/b>успех/)
  assert.match(chart.innerHTML, /<b>1<\/b>ошибок/)
})

test("lifetime panel shows request-based favourites and generated images, not speed", () => {
  const usage = readFileSync(new URL("js/usage.js", FRONTEND), "utf8")
  const source = usage.slice(usage.indexOf("function renderLifetimePanel"), usage.indexOf("const usageDayLabel"))
  const tiles = { innerHTML: "" }
  const sandbox = {
    fmtNum: String,
    fmtTok: String,
    esc: (value) => String(value ?? ""),
    statTile: (kind, value, label) => `[${kind}|${value}|${label}]`,
    TILE_ICONS: { providers: "", models: "" },
    $: () => tiles,
  }
  vm.createContext(sandbox)
  vm.runInContext(source, sandbox)
  vm.runInContext('renderLifetimePanel({lifetimeTokens:{requests:15,tokensIn:100,tokensOut:200,streamMs:9000,imagesGenerated:7,providers:{alpha:8,beta:7},models:{"alpha/m1":9,"beta/m2":6}}})', sandbox)
  // One card holds both favourites: a separate wide tile for the model used to
  // leave a hole exactly one small tile wide in front of the last tile.
  assert.match(tiles.innerHTML, /tile-favourites/, "both favourites live in one block")
  assert.match(tiles.innerHTML, /Любимые за всё время/)
  assert.match(tiles.innerHTML, /alpha\/m1/)
  assert.match(tiles.innerHTML, /"alpha"/)
  assert.match(tiles.innerHTML, /9 запросов/)
  // 9 against an average of 6 for the rest is +50%.
  assert.match(tiles.innerHTML, /\+50% к среднему/)
  // 8 against 7 is +14%.
  assert.match(tiles.innerHTML, /\+14% к среднему/)
  assert.match(tiles.innerHTML, /изображений сгенерировано/)
  assert.match(tiles.innerHTML, /\|7\|/)
  assert.doesNotMatch(tiles.innerHTML, /в секунду/)
  // One entry is the whole field: no "average of the rest" to compare against.
  vm.runInContext('renderLifetimePanel({lifetimeTokens:{providers:{only:5},models:{}}})', sandbox)
  assert.doesNotMatch(tiles.innerHTML, /к среднему/)
  assert.match(tiles.innerHTML, />-</, "an empty favourite is a dash, not a blank tile")
})

test("provider model grid drops columns instead of cutting ids", () => {
  const shared = readFileSync(new URL("js/shared.js", FRONTEND), "utf8")
  const source = shared.slice(shared.indexOf("function pmColumnCount"), shared.indexOf("let pmColumnsObservers"))
  const sandbox = vm.createContext({})
  vm.runInContext(source, sandbox)
  const cols = (available, card) => vm.runInContext(`pmColumnCount(${available}, ${card})`, sandbox)
  assert.equal(cols(940, 220), 4, "narrow cards still fit four columns")
  assert.equal(cols(940, 300), 3, "wider cards drop a column rather than truncate")
  assert.equal(cols(460, 300), 1, "a narrow window shows one card per row")
  assert.equal(cols(2000, 120), 4, "four columns is the ceiling")
})

test("chat logs show model separately and put outcomes below it", () => {
  // logCard builds DOM nodes; give it a tiny node/document stub of its own.
  const node = (tag) => ({ tagName: tag, className: "", textContent: "", title: "", dataset: {}, children: [], append(...kids) { this.children.push(...kids) } })
  const ctx = vm.createContext({ document: { createElement: (tag) => node(tag) }, logSessionTitle: () => "" })
  vm.runInContext(scripts.slice(scripts.indexOf("const logCard = ("), scripts.indexOf("const logEmpty =")), ctx)
  const line = "[2026-11-15 10:04:35] logfare-1mil → ответ: logfare-1mil (deepseek-v4.1-flash-1017) [ses:ses_e21fa60f0ffeD7GJwkbN2F0UGs]"
  const card = vm.runInContext(`logCard(${JSON.stringify(line)})`, ctx)
  // The header holds the date and the session chip; the chip keeps the whole id.
  const top = card.children[0]
  assert.equal(top.className, "t")
  const ses = top.children.find((c) => c.className === "ses")
  assert.ok(ses, "the session chip is present")
  assert.equal(ses.textContent, "ses_e21fa60f0ffeD7GJwkbN2F0UGs", "the id is not shortened")
  assert.equal(ses.dataset.sessionCopy, "ses_e21fa60f0ffeD7GJwkbN2F0UGs", "clicking copies the full id")
  const badge = top.children.find((c) => c.className === "b")
  assert.equal(badge.textContent, "ответ", "the kind is the badge, so the message drops it")
  const chain = card.children.find((c) => c.className === "chain")
  assert.equal(chain.textContent, "logfare-1mil (deepseek-v4.1-flash-1017)")
  assert.equal(card.children.find((c) => c.className === "m"), undefined, "answers show only the model/chain")
  const switched = vm.runInContext(
    `logCard("[2026-11-15 10:04:35] logfare-1mil → свитч: logfare-1mil (deepseek-v4.1-flash-1017) — HTTP 429, заблокирован, пробую следующего")`,
    ctx,
  )
  assert.equal(switched.children.find((c) => c.className === "chain").textContent, "logfare-1mil (deepseek-v4.1-flash-1017)")
  assert.equal(switched.children.find((c) => c.className === "m").textContent, "HTTP 429, заблокирован, пробую следующего")
  const failed = vm.runInContext(
    `logCard("[2026-11-15 10:04:35] logfare-1mil → ошибка: logfare-1mil (deepseek-v4.1-flash-1017) — HTTP 401")`,
    ctx,
  )
  assert.equal(failed.children.find((c) => c.className === "m").textContent, "HTTP 401")
  // Image and HTTP lines are not chat events: their name stays above the message.
  const image = vm.runInContext(
    `logCard("[2026-11-15 10:04:35] image images/generations logfare/flux → HTTP 400: provider, model and prompt are required")`,
    ctx,
  )
  assert.equal(image.children.find((c) => c.className === "chain").textContent, "image images/generations logfare/flux")
})

test("the check-in field uses its name as the label and the exact hint copy", () => {
  assert.match(indexHtml, /<span class="field-label">Страница чек-ина \(опционально\)/)
  assert.match(indexHtml, /data-hint="добавляет кнопку для открытия страницы чек-ина \(ежедневного бонуса\)\."/)
})

test("applyTheme accepts every palette offered by the picker", () => {
  // THEMES is the single source: each picker button must map to a real palette.
  const ctx = vm.createContext({ document: { body: { dataset: {} }, documentElement: { style: {} } }, localStorage: { store: {}, getItem(k) { return this.store[k] ?? null }, setItem(k, v) { this.store[k] = v } } })
  vm.runInContext(scripts.slice(scripts.indexOf("const THEMES = ["), scripts.indexOf("async function api(")), ctx)
  const ids = vm.runInContext("THEMES.map((t) => t.id)", ctx)
  for (const id of ids) {
    vm.runInContext(`applyTheme(${JSON.stringify(id)})`, ctx)
    assert.equal(vm.runInContext("document.body.dataset.theme", ctx), id, `${id} must be applied`)
    assert.equal(vm.runInContext("THEME_IDS.includes(document.body.dataset.theme)", ctx), true)
  }
  vm.runInContext('applyTheme("does-not-exist")', ctx)
  assert.equal(vm.runInContext("document.body.dataset.theme", ctx), "dark", "an unknown value falls back to dark")
  // The labels come from the same list, so the settings button can name the theme.
  assert.equal(vm.runInContext('themeLabel("kanagawa")', ctx), "Kanagawa")
})

test("every picker theme has its own palette in the stylesheet", () => {
  const tokens = readFileSync(new URL("css/tokens.css", FRONTEND), "utf8")
  const core = readFileSync(new URL("js/core.js", FRONTEND), "utf8")
  const ids = [...core.slice(core.indexOf("const THEMES = ["), core.indexOf("const THEME_IDS")).matchAll(/id: "([^"]+)"/g)].map((m) => m[1])
  assert.ok(ids.length > 20, "the picker still lists the palettes")
  for (const id of ids) {
    // system is the media-query palette, every other id needs a preview block.
    if (id === "system") continue
    assert.match(tokens, new RegExp(`\\[data-theme-preview="${id}"\\]`), `${id} has no palette`)
  }
  // Light palettes must flip color-scheme or native controls stay dark.
  for (const id of ["light", "rose-pine-dawn"]) assert.match(tokens, new RegExp(`\\[data-theme-preview="${id}"\\] \\{\\s*color-scheme: light;`), `${id} is light`)
  // The new dark palettes ship with real tokens, not just a name.
  for (const id of ["everforest", "palenight", "synthwave", "horizon", "zenburn", "vesper"]) {
    const block = tokens.slice(tokens.indexOf(`[data-theme-preview="${id}"] {`))
    assert.match(block.slice(0, block.indexOf("}")), /--accent: #/, `${id} has tokens`)
  }
})

test("a manual model type overrides the image heuristic", () => {
  // isImageModel must respect the explicit flag from the model dialog.
  const source = scripts.slice(scripts.indexOf("const modelDetails ="), scripts.indexOf("const formatContext"))
  const sandbox = {}
  vm.createContext(sandbox)
  vm.runInContext(
    `const cfg = { providers: { p: { modelInfo: {
        auto:   {},
        forced: { image: true },
        plain:  { image: false, type: "image" },
        chatAuto: { image: true, endpoints: ["chat/completions", "messages", "responses"] },
        imageAuto: { type: "image", endpoints: ["images/generations"] },
        videoKind: { kind: "video" },
        chatOverride: { kindManual: "chat", kind: "video", video: false },
        imageOverride: { kindManual: "image", kind: "video", image: true },
        videoOverride: { kindManual: "video", type: "chat", video: true }
     } } } }
     ${source}
     this.result = {
       forced: isImageModel("p", "forced"),
       plain: isImageModel("p", "plain"),
       heuristic: isImageModel("p", "some-image-model"),
       auto: isImageModel("p", "auto"),
       chatAuto: isImageModel("p", "chatAuto"),
       imageAuto: isImageModel("p", "imageAuto"),
     }`,
    sandbox,
  )
  // Compare field by field: the sandbox object comes from another realm, so a
  // deepEqual would fail on prototype identity alone.
  assert.equal(sandbox.result.forced, true, "image:true wins")
  assert.equal(sandbox.result.plain, false, "image:false beats type=image")
  assert.equal(sandbox.result.heuristic, true, "the name heuristic still applies")
  assert.equal(sandbox.result.auto, false, "no flag, no image hint")
  assert.equal(sandbox.result.chatAuto, false, "chat endpoints override a stale auto-detected image flag")
  assert.equal(sandbox.result.imageAuto, true, "image endpoints still mean an image model")
})

test("digit shortcuts map to the ten tabs", () => {
  // 1..9 pick tabs in order and 0 opens settings.
  const line = scripts.match(/const TAB_KEYS = \{([^}]*)\}/)[1]
  const keys = Object.fromEntries([...line.matchAll(/"(\d)":\s*"([a-z-]+)"/g)].map((m) => [m[1], m[2]]))
  assert.deepEqual(keys, {
    "1": "providers", "2": "connections", "3": "integrations", "4": "chains",
    "5": "models", "6": "images", "7": "logs", "8": "usage", "9": "uptime", "0": "settings",
  })
  const tabs = JSON.parse(scripts.match(/const TABS = (\[[^\]]*\])/)[1].replace(/'/g, '"'))
  for (const name of Object.values(keys)) assert.ok(tabs.includes(name), `${name} must be a tab`)
  assert.equal(keys["9"], "uptime", "9 opens the uptime tab")
})

test("a quick second digit reaches tabs 11..19", () => {
  const source = scripts.slice(
    scripts.indexOf("const TAB_KEYS"),
    scripts.lastIndexOf('document.addEventListener("keydown"'),
  )
  const sandbox = { TABS: ["providers", "connections", "integrations", "chains", "models", "images", "logs", "usage", "settings", "ten", "eleven"] }
  vm.createContext(sandbox)
  vm.runInContext(source, sandbox)
  assert.equal(sandbox.digitTab("1", 0), "providers", "first press goes to tab 1")
  assert.equal(sandbox.digitTab("1", 100), "eleven", "second press within 200ms goes to tab 11")
  assert.equal(sandbox.digitTab("1", 400), "providers", "a slow press starts over")
  assert.equal(sandbox.digitTab("2", 450), "connections")
  // Only nine tabs exist in the app, so a double press of "5" cannot reach tab
  // 15: it falls back to tab 5, not to the first tab.
  assert.equal(sandbox.digitTab("5", 500), "models")
  assert.equal(sandbox.digitTab("5", 550), "models", "missing tab 15 falls back to tab 5")
  assert.equal(sandbox.digitTab("2", 600), "connections")
  assert.equal(sandbox.digitTab("2", 650), "connections", "double 2 stays on the second tab")
  assert.equal(sandbox.digitTab("3", 900), "integrations")
  assert.equal(sandbox.digitTab("3", 950), "integrations", "double 3 stays on the third tab")
})

test("update progress survives late events and missing content length", () => {
  // Two real bugs: an event arriving after the download finished flipped
  // "Перезапустить" back to "Обновление", and a server without Content-Length
  // showed an empty bar with no feedback at all.
  const source = scripts.slice(
    scripts.indexOf("let updateInfo = null"),
    scripts.indexOf("updateNavButton.onclick"),
  )
  const sandbox = { $: element, window: {} }
  vm.createContext(sandbox)
  vm.runInContext(source, sandbox)
  const button = element("update-nav-button")
  button.dataset = {}
  const label = element("update-nav-label")
  const bar = element("update-progress")
  bar.classList = { toggle() {}, remove() {} }
  bar.style = {}
  element("update-progress-fill").style = {}

  vm.runInContext('setUpdateNav({ mode: "progress", done: 50, total: 100 })', sandbox)
  assert.equal(label.textContent, "Обновление 50%")
  assert.equal(bar.hidden, false, "the bar is shown while downloading")

  // No Content-Length: report the size instead of an empty bar.
  vm.runInContext('setUpdateNav({ mode: "progress", done: 2097152, total: 0 })', sandbox)
  assert.equal(label.textContent, "Обновление 2.0 МБ")
  assert.equal(bar.hidden, false, "an unknown total must still show a bar")

  // Finished: the entry offers a restart.
  vm.runInContext('setUpdateNav({ mode: "restart" })', sandbox)
  assert.equal(label.textContent, "Перезапустить")
  assert.equal(bar.hidden, true)
})

test("log pages keep newest records on page one and prepend fresh lines at top", () => {
  // Page zero is the newest. Entries are shown newest-first within the page,
  // so fresh lines arrive at the top without rearranging older ones.
  const logs = lf(readFileSync(new URL("js/logs.js", FRONTEND), "utf8"))
  const source = logs.slice(logs.indexOf("function logPageSlice"), logs.indexOf("\n\nfunction logMatches"))
  const sandbox = { lines: Array.from({ length: 5 }, (_, i) => `line-${i + 1}`) }
  vm.createContext(sandbox)
  vm.runInContext(source, sandbox)
  assert.deepEqual(JSON.parse(vm.runInContext('JSON.stringify(logPageSlice(lines, 0, 3))', sandbox)), ["line-1", "line-2", "line-3"])
  assert.deepEqual(JSON.parse(vm.runInContext('JSON.stringify(logPageSlice(lines, 1, 3))', sandbox)), ["line-4", "line-5"])
})

test("clearing the log search resets the query, page and visible input", () => {
  const logs = readFileSync(new URL("js/logs.js", FRONTEND), "utf8")
  const facets = readFileSync(new URL("js/facets.js", FRONTEND), "utf8")
  const start = logs.indexOf("bindSearchField({")
  const block = logs.slice(start, logs.indexOf("\n})", start) + 3)
  const input = { value: "timeout", focus() { this.focused = true } }
  const button = { classList: { toggle() {} } }
  let renders = 0
  const sandbox = {
    logQuery: "timeout",
    logPage: 3,
    logFilters: new Set(["error"]),
    logChatFilters: new Set(["ses_1"]),
    logModelFilters: new Set(["alpha"]),
    syncLogFilterButton: () => {},
    closeSearchMenu() {},
    renderLogs() { renders++ },
    $: (id) => id === "log-search" ? input : button,
  }
  vm.createContext(sandbox)
  vm.runInContext(facets.slice(facets.indexOf("function bindSearchField"), facets.indexOf("/// Mark a filter button")) + block, sandbox)
  button.onclick()
  // Reset runs the field's own handler: the query lives in the render closure.
  assert.ok(renders >= 1, "the list is redrawn")
  assert.equal(sandbox.logQuery, "", "the clear button drops the query itself")
  assert.equal(sandbox.logFilters.size, 0, "the clear button drops the event filter too")
  assert.equal(sandbox.logChatFilters.size, 0, "chat filter is cleared as well")
  assert.equal(sandbox.logModelFilters.size, 0, "model filter is cleared as well")
  assert.equal(sandbox.logPage, 0)
  assert.equal(input.value, "")
  assert.equal(input.focused, true)
  assert.equal(renders, 1, "one redraw for the whole clear")
})

test("the all-days session search does not reuse the main session query", () => {
  const usage = readFileSync(new URL("js/usage.js", FRONTEND), "utf8")
  const source = usage.slice(usage.indexOf("function usageSessionRows"), usage.indexOf("function usageSessionTable"))
  const sandbox = {
    sessionQuery: "beta",
    sessionTitle: (_titles, id) => id === "a" ? "alpha" : "beta",
    sortSessionRows: (rows) => rows,
  }
  vm.createContext(sandbox)
  vm.runInContext(source, sandbox)
  const rows = JSON.parse(vm.runInContext(
    'JSON.stringify(usageSessionRows({ a: { ok: 1 }, b: { ok: 1 } }, {}, "alpha"))',
    sandbox,
  ))
  assert.deepEqual(rows.map((row) => row.id), ["a"], "the dialog uses its own query")
})

test("the all-days dialog lists lifetime sessions, not only the seven stored days", () => {
  const providers = readFileSync(new URL("js/providers.js", FRONTEND), "utf8")
  const source = providers.slice(providers.indexOf("function allSessions"), providers.indexOf('$("u-session-all").onclick'))
  const nodes = {
    "all-sessions-table": { innerHTML: "" },
    "all-sessions-pager": { innerHTML: "", querySelectorAll: () => [] },
    "all-sessions-count": { textContent: "" },
  }
  const sandbox = {
    usageReport: {
      days: [{ sessions: { ses_week: { requests: 1, ok: 1, tokensIn: 10, tokensOut: 2 } } }],
      lifetimeTokens: { sessions: { ses_old: { requests: 7, ok: 7, tokensIn: 9000, tokensOut: 1000, lastSeen: 100 } } },
      sessionTitles: {},
    },
    allSessionQuery: "",
    allSessionPage: 0,
    SESSION_PAGE_SIZE: 20,
    usageSessionRows: (obj) => Object.entries(obj).map(([id, stat]) => ({ id, stat, title: id })),
    sessionTableHtml: (list) => list.map((row) => row.id).join(","),
    $: (id) => nodes[id],
  }
  vm.createContext(sandbox)
  vm.runInContext(source, sandbox)
  vm.runInContext("renderAllSessions()", sandbox)
  assert.equal(nodes["all-sessions-table"].innerHTML, "ses_old", "a chat older than the window is listed, and days are not added on top")

  // A backend without the lifetime map still merges the day snapshots.
  sandbox.usageReport = {
    days: [
      { sessions: { ses_a: { requests: 1, ok: 1, tokensIn: 10 } } },
      { sessions: { ses_a: { requests: 2, ok: 2, tokensIn: 5 } } },
    ],
    sessionTitles: {},
  }
  vm.runInContext("renderAllSessions()", sandbox)
  assert.equal(nodes["all-sessions-table"].innerHTML, "ses_a")
  const merged = JSON.parse(vm.runInContext("JSON.stringify(allSessions(usageReport.days))", sandbox))
  assert.equal(merged.ses_a.requests, 3, "fallback still sums a session split across days")
  assert.equal(merged.ses_a.tokensIn, 15)
})

test("an empty session list shows the centered not-found illustration", () => {
  const usage = readFileSync(new URL("js/usage.js", FRONTEND), "utf8")
  const source = usage.slice(usage.indexOf("const sortArrow"), usage.indexOf('document.addEventListener("click"'))
  const sandbox = {
    sessionQuery: "",
    sessionSort: { key: "lastSeen", dir: -1 },
    sessionTitle: (_titles, id) => id,
    esc: (value) => String(value ?? ""),
    fmtNum: (value) => String(value ?? 0),
    fmtTok: (value) => String(value ?? 0),
    fmtUptime: (value) => String(value ?? 0),
    emptyStateHtml: (message) => `<div class="sessions-empty"><svg class="sessions-empty-icon"></svg><strong>${message}</strong></div>`,
    $: () => ({ textContent: "", innerHTML: "", querySelectorAll: () => [] }),
  }
  vm.createContext(sandbox)
  vm.runInContext(source, sandbox)
  const empty = vm.runInContext("sessionTableHtml([])", sandbox)
  assert.match(empty, /class="sessions-empty-icon"/)
  assert.match(empty, /<strong>ничего не найдено<\/strong>/)
  assert.doesNotMatch(empty, /<table>/)
  const filled = vm.runInContext('sessionTableHtml([{ id: "session-1", stat: { requests: 1 }, title: "Session" }])', sandbox)
  assert.match(filled, /^<table>/)
})

test("confirmed setting resets remove overrides and restore defaults", async () => {
  const providers = readFileSync(new URL("js/providers.js", FRONTEND), "utf8")
  const source = providers.slice(providers.lastIndexOf('document.querySelectorAll("[data-reset]")'), providers.indexOf('$("opencode-toggle").onclick'))
  const runReset = async (id, initial) => {
    const button = { dataset: { reset: id } }
    const controls = {
      "s-retry-forever": { checked: true },
      "s-pending-buffer": { value: "16384" },
    }
    let saves = 0
    let renders = 0
    const sandbox = {
      cfg: { ...initial },
      document: { querySelectorAll: () => [button] },
      askConfirm: async () => true,
      renderSettings() { renders++ },
      renderOpenCode() {},
      save() { saves++ },
      $: (elementId) => controls[elementId] ?? {},
    }
    vm.createContext(sandbox)
    vm.runInContext(source, sandbox)
    await button.onclick()
    return { cfg: sandbox.cfg, controls, saves, renders }
  }

  const limit = await runReset("s-limit", { limitCooldownSec: 12 })
  assert.equal(limit.cfg.limitCooldownSec, undefined)
  assert.equal(limit.saves, 1)
  assert.equal(limit.renders, 1)

  const retry = await runReset("s-retry-forever", { retryForever: false })
  assert.equal(retry.cfg.retryForever, undefined)
  assert.equal(retry.controls["s-retry-forever"].checked, true)

  const buffer = await runReset("s-pending-buffer", { pendingBufferBytes: 16384 })
  assert.equal(buffer.cfg.pendingBufferBytes, undefined)
  assert.equal(buffer.controls["s-pending-buffer"].value, "8388608")

  const path = await runReset("oc-path", { opencodeConfig: "/tmp/opencode.json" })
  assert.equal(path.cfg.opencodeConfig, undefined)
})

test("reset buttons appear only for non-default values, using the backend default", () => {
  const providers = readFileSync(new URL("js/providers.js", FRONTEND), "utf8")
  const source = providers.slice(providers.indexOf("const SETTINGS_RESET_DEFAULTS"), providers.indexOf("// Live typing"))
  const controls = {
    "s-port": { value: "8787" },
    "s-limit": { value: "300" },
    "s-retry-forever": { checked: true },
    "s-pending-buffer": { value: "8388608" },
    "oc-path": { value: "~/.config/opencode/opencode.json" },
    "oc-provider": { value: "provider-proxy" },
  }
  const buttons = Object.fromEntries(Object.keys(controls).map((id) => [id, { dataset: { reset: id }, hidden: false }]))
  const sandbox = {
    opencodeConfigDefault: "~/.config/opencode/opencode.json",
    DEFAULT_OPENCODE_PROVIDER: "provider-proxy",
    document: { querySelectorAll: () => Object.values(buttons) },
    $: (id) => controls[id],
  }
  vm.createContext(sandbox)
  vm.runInContext(source, sandbox)
  vm.runInContext("syncResetVisibility()", sandbox)
  for (const [id, button] of Object.entries(buttons)) assert.equal(button.hidden, true, `${id}: default value hides reset`)
  // The backend default is .json here: the .jsonc constant must not win.
  controls["oc-path"].value = "~/.config/opencode/opencode.jsonc"
  controls["s-port"].value = "9000"
  controls["s-retry-forever"].checked = false
  vm.runInContext("syncResetVisibility()", sandbox)
  assert.equal(buttons["oc-path"].hidden, false, "any path other than the effective default shows reset")
  assert.equal(buttons["s-port"].hidden, false)
  assert.equal(buttons["s-retry-forever"].hidden, false)
  assert.equal(buttons["s-limit"].hidden, true)
})

test("the provider table shows the name and its actions, not baseURL or a model count", () => {
  const providers = readFileSync(new URL("js/providers.js", FRONTEND), "utf8")
  const folders = readFileSync(new URL("js/provider-folders.js", FRONTEND), "utf8")
  const source = providers.slice(providers.indexOf("function renderProviders()"), providers.indexOf('$("p-checkins").onclick'))
  const box = { innerHTML: "", querySelectorAll: () => [], querySelector: () => null }
  const emptyBox = { innerHTML: "" }
  // `$` fallback shared by the dialog nodes: the folder module wires its close
  // handler at load time, so it must accept addEventListener.
  const checkins = { style: {}, addEventListener() {} }
  const folderBar = { innerHTML: "", querySelectorAll: () => [], querySelector: () => ({}) }
  const nodes = { providers: box, "providers-empty": emptyBox, "providers-folder-bar": folderBar, "p-checkins": checkins, "providers-bulk-bar": { hidden: true, innerHTML: "", querySelector: () => ({}) } }
  const sandbox = {
    cfg: { providers: {
      alpha: { baseURL: "https://a.example/v1", models: ["m1", "m2"], homepage: "https://a.example" },
      beta: { baseURL: "https://b.example/v1", models: ["m3"], checkin: "https://b.example/checkin" },
    } },
    providersFilter: "",
    providersFolderFilter: "",
    esc: (s) => String(s ?? ""),
    tagColor: () => "#6f99ed",
    emptyStateHtml: (message) => `<div class="sessions-empty"><strong>${message}</strong></div>`,
    $: (id) => nodes[id] ?? checkins,
    openProviderDialog() {}, openUrl() {},
  }
  vm.createContext(sandbox)
  vm.runInContext(folders, sandbox)
  vm.runInContext(source, sandbox)
  vm.runInContext("renderProviders()", sandbox)
  // A table row, one line per provider: the name with its icons right after it,
  // the URL in its own column and a bare edit icon at the end.
  assert.match(box.innerHTML, /<tr data-provider="alpha"/, "providers render as table rows")
  assert.match(box.innerHTML, /<th>имя<\/th><th>baseURL<\/th>/, "the URL has its own column")
  assert.match(box.innerHTML, /<div class="provider-name-line"><b>alpha<\/b><span class="provider-links">/, "the action icons follow the name, not a separate column")
  assert.match(box.innerHTML, /data-a="edit"[^>]*aria-label="Изменить"/, "every row has an edit action")
  assert.match(box.innerHTML, /data-a="folders"[^>]*aria-label="Добавить в папку alpha"/, "every row has a folder action")
  assert.doesNotMatch(box.innerHTML, /<span>Изменить<\/span>/, "the edit action is an icon, not a label")
  assert.match(box.innerHTML, /provider-url/, "the baseURL is shown")
  assert.doesNotMatch(box.innerHTML, /provider-card/, "no card markup")
  assert.doesNotMatch(box.innerHTML, />2</, "the model count is gone")
  assert.match(box.innerHTML, /data-a="homepage"/, "homepage link is kept")
  assert.match(box.innerHTML, /data-a="checkin"/, "checkin link is kept")
  assert.match(folderBar.innerHTML, /data-manage-folders/, "the manage button opens the folder registry")
  assert.doesNotMatch(box.innerHTML, /type="checkbox"/, "no selection checkbox column in the table")
  sandbox.providersFilter = "b.example"
  vm.runInContext("renderProviders()", sandbox)
  assert.match(box.innerHTML, /data-provider="beta"/, "search still matches the hidden baseURL")
  assert.doesNotMatch(box.innerHTML, /data-provider="alpha"/)
  sandbox.providersFilter = "нет такого"
  vm.runInContext("renderProviders()", sandbox)
  assert.match(emptyBox.innerHTML, /ничего не найдено/)
  // The URL takes the free track, the name and icons stay on one line.
  const components = readFileSync(new URL("css/components.css", FRONTEND), "utf8")
  assert.match(components, /#providers th:nth-child\(2\)[^}]*width: 100%/, "the URL takes the free width")
  assert.match(components, /#providers th:not\(:nth-child\(2\)\)[^}]*white-space: nowrap/, "name and actions never wrap")
})

test("provider folders filter the table by tab and badge the names", () => {
  const providers = readFileSync(new URL("js/providers.js", FRONTEND), "utf8")
  const folders = readFileSync(new URL("js/provider-folders.js", FRONTEND), "utf8")
  const source = providers.slice(providers.indexOf("function renderProviders()"), providers.indexOf('$("p-checkins").onclick'))
  const box = { innerHTML: "", querySelectorAll: () => [], querySelector: () => null }
  const emptyBox = { innerHTML: "" }
  // `$` fallback shared by the dialog nodes: the folder module wires its close
  // handler at load time, so it must accept addEventListener.
  const checkins = { style: {}, addEventListener() {} }
  const folderBar = { innerHTML: "", querySelectorAll: () => [], querySelector: () => ({}) }
  const nodes = { providers: box, "providers-empty": emptyBox, "providers-folder-bar": folderBar, "p-checkins": checkins }
  const sandbox = {
    cfg: {
      providerFolders: ["основные", "хуйня", "пустая"],
      providers: {
        alpha: { baseURL: "https://a.example/v1", folders: ["основные"] },
        beta: { baseURL: "https://b.example/v1", folders: ["основные", "хуйня"] },
        gamma: { baseURL: "https://g.example/v1" },
        delta: { baseURL: "https://d.example/v1", folders: ["хуйня"] },
      },
    },
    providersFilter: "",
    providersFolderFilter: "",
    esc: (s) => String(s ?? ""),
    tagColor: () => "#6f99ed",
    emptyStateHtml: (message) => `<div class="sessions-empty"><strong>${message}</strong></div>`,
    $: (id) => nodes[id] ?? checkins,
    openProviderDialog() {}, openUrl() {},
  }
  vm.createContext(sandbox)
  vm.runInContext(folders, sandbox)
  vm.runInContext(source, sandbox)
  vm.runInContext("renderProviders()", sandbox)
  // The badge sits after the action icons, not before the name.
  assert.match(box.innerHTML, /<span class="provider-folders"><span class="tag-chip"[^>]*>основные<\/span><span class="tag-chip"[^>]*>хуйня<\/span>/, "beta carries both folders in order")
  const rows = (html) => [...html.matchAll(/data-provider="([a-z]+)"/g)].map((m) => m[1])
  assert.deepEqual(rows(box.innerHTML), ["alpha", "beta", "delta", "gamma"], "folder order wins over insertion order, unassigned last")
  // Tabs: "Все" plus every folder, empty ones included, no "Без папки" tab.
  assert.match(folderBar.innerHTML, /class="provider-folder-tab active" role="tab" aria-selected="true" data-provider-folder-tab=""/, "Все is the default tab")
  assert.match(folderBar.innerHTML, /data-provider-folder-tab="основные"[\s\S]*?<span class="provider-folder-tab-count">2<\/span>/, "a tab counts its members")
  assert.match(folderBar.innerHTML, /data-provider-folder-tab="пустая"[\s\S]*?<span class="provider-folder-tab-count">0<\/span>/, "an empty folder still gets a tab")
  assert.doesNotMatch(folderBar.innerHTML, /Без папки/, "there is no unassigned tab")

  sandbox.providersFolderFilter = "хуйня"
  vm.runInContext("renderProviders()", sandbox)
  assert.deepEqual(rows(box.innerHTML), ["beta", "delta"], "a picked folder shows only its members")
  assert.match(folderBar.innerHTML, /class="provider-folder-tab active" role="tab" aria-selected="true" data-provider-folder-tab="хуйня"/, "the picked tab is marked active")

  sandbox.providersFolderFilter = "пустая"
  vm.runInContext("renderProviders()", sandbox)
  assert.deepEqual(rows(box.innerHTML), [], "an empty folder shows no rows")

  sandbox.providersFilter = "d.example"
  sandbox.providersFolderFilter = ""
  vm.runInContext("renderProviders()", sandbox)
  assert.match(folderBar.innerHTML, /data-provider-folder-tab=""[\s\S]*?<span class="provider-folder-tab-count">1<\/span>/, "the tab counts follow the search query")
  // Five folders on one provider: two chips plus a "+3" counter, not a wall of chips.
  const many = sandbox.providerFolderBadgesHtml({ folders: ["a", "b", "c", "d", "e"] })
  assert.match(many, /^<span class="provider-folders"><span class="tag-chip"[^>]*>a<\/span><span class="tag-chip"[^>]*>b<\/span><span class="tag-chip provider-folders-more"[^>]*>\+3<\/span><\/span>$/, "extra folders collapse into +N")
  assert.match(many, /data-tip="c, d, e"/, "the +N tooltip lists the hidden folders")
})

test("adding direct models hides delete even when that provider already has models", () => {
  const models = readFileSync(new URL("js/models.js", FRONTEND), "utf8")
  const source = models.slice(models.indexOf("function openOpenCodeModelDialog"), models.indexOf("function renderOpenCodeModelDialog"))
  const deleteButton = { hidden: false }
  const dialog = { returnValue: "save", showModal() {} }
  const sandbox = {
    cfg: { providers: { p: { models: ["m"] } }, opencodeModels: { p: { models: ["m"] } } },
    directModelIds: () => ["m"],
    directDraft: null,
    dlgOpenCodeModel: dialog,
    tagPickerState: new Map(),
    renderOpenCodeModelDialog() {},
    $: (id) => id === "dom-delete" ? deleteButton : {},
  }
  vm.createContext(sandbox)
  vm.runInContext(source, sandbox)
  vm.runInContext("openOpenCodeModelDialog()", sandbox)
  assert.equal(deleteButton.hidden, true, "add mode never exposes a destructive action")
  vm.runInContext('openOpenCodeModelDialog("p")', sandbox)
  assert.equal(deleteButton.hidden, false, "edit mode exposes delete for an existing entry")
})

test("model context reset confirms and clears the manual value", async () => {
  const source = scripts.slice(scripts.indexOf('$("dms-context-reset").onclick ='), scripts.indexOf("dlgModelSettings.addEventListener"))
  const field = { value: "128000", focus() { this.focused = true } }
  const button = { hidden: false }
  const sandbox = { $: (id) => id === "dms-context" ? field : button, askConfirm: async () => true }
  vm.createContext(sandbox)
  vm.runInContext(source, sandbox)
  await button.onclick()
  assert.equal(field.value, "", "the reset leaves /v1/models in control")
  assert.equal(field.focused, true)
  assert.equal(button.hidden, true, "reset hides itself once the value is default")
})

test("askConfirm resolves ok/cancel and Escape counts as cancel", async () => {
  const core = readFileSync(new URL("js/core.js", FRONTEND), "utf8")
  const source = core.slice(core.indexOf("let confirmRequest = null"), core.indexOf("// Shared popover"))
  const nodes = {}
  const node = (id) => nodes[id] ??= { textContent: "", className: "", onclick: null, focus() { this.focused = true } }
  const dialog = {
    open: false, returnValue: "", listeners: {},
    showModal() { this.open = true },
    close() { this.open = false; this.listeners.close?.() },
    addEventListener(type, fn) { this.listeners[type] = fn },
    querySelector: () => header,
  }
  const header = { hidden: false }
  const sandbox = { $: (id) => id === "dlg-confirm" ? dialog : node(id) }
  vm.createContext(sandbox)
  vm.runInContext(source, sandbox)

  const okRun = vm.runInContext('askConfirm("Удалить?", { okLabel: "Удалить", danger: true })', sandbox)
  assert.equal(dialog.open, true)
  assert.equal(header.hidden, false, "a titled dialog keeps its header")
  assert.equal(node("confirm-message").textContent, "Удалить?")
  assert.equal(node("confirm-ok").textContent, "Удалить")
  assert.equal(node("confirm-ok").className, "danger")
  node("confirm-ok").onclick()
  assert.equal(await okRun, true)
  assert.equal(dialog.open, false)

  const cancelRun = vm.runInContext('askConfirm("Сбросить?")', sandbox)
  node("confirm-cancel").onclick()
  assert.equal(await cancelRun, false)

  const escapeRun = vm.runInContext('askConfirm("Выйти?")', sandbox)
  dialog.close() // Escape closes the dialog without pressing a button
  assert.equal(await escapeRun, false)

  const resetRun = vm.runInContext('askConfirm("Вернуть значение по умолчанию?", { title: "", okLabel: "Подтвердить сброс" })', sandbox)
  assert.equal(header.hidden, true, "an empty title hides the header")
  assert.equal(node("confirm-ok").textContent, "Подтвердить сброс")
  node("confirm-cancel").onclick()
  assert.equal(await resetRun, false)
})

test("a catalog refresh drops models the provider no longer serves", () => {
  const connections = readFileSync(new URL("js/connections.js", FRONTEND), "utf8")
  const source = connections.slice(
    connections.indexOf("function applyProviderCatalog"),
    connections.indexOf("async function syncAutoAllProvider"),
  )
  const sandbox = {
    mergeProviderModelDetails(provider, details) { provider.modelInfo = { ...(provider.modelInfo ?? {}), ...details } },
  }
  vm.createContext(sandbox)
  vm.runInContext(source + "\nthis.applyProviderCatalog = applyProviderCatalog", sandbox)
  const provider = {
    // `gone` was picked from an old catalog, `hand` was typed in, `served` is
    // what the provider still lists.
    models: ["gone", "served"],
    manualModels: ["hand"],
    modelAvailability: { gone: { available: true, checkedAt: "2026-11-01T00:00:00Z" } },
  }
  sandbox.applyProviderCatalog(provider, ["served", "fresh"], { served: { contextLength: 8192 } })
  assert.deepEqual(Object.keys(provider.modelAvailability).sort(), ["fresh", "gone", "hand", "served"])
  assert.equal(provider.modelAvailability.served.available, true, "a served model is available")
  assert.equal(provider.modelAvailability.fresh.available, true, "a new model is recorded")
  // The stale entries stay but are marked unavailable: the map is rebuilt from
  // the answer, so a model cannot keep `true` forever.
  assert.equal(provider.modelAvailability.gone.available, false)
  assert.equal(provider.modelAvailability.hand.available, false, "a manual model the provider lacks is marked too")
  assert.equal(provider.modelInfo.served.contextLength, 8192, "details still merge")
})

test("connections bulk select ticks everything and deselect cleans references", () => {
  const connections = readFileSync(new URL("js/connections.js", FRONTEND), "utf8")
  const source = connections.slice(connections.indexOf("function pmBulkSelect"), connections.indexOf('$("pm-menu").onclick'))
  const removed = []
  const sandbox = {
    cfg: { providers: { p: { models: ["a"], modelAvailability: { a: { available: true }, b: { available: true }, c: { available: false } } } } },
    pmState: { provider: "p", ids: ["a", "b", "c"] },
    chainFillSnapshot: () => new Map(),
    removeModelReferences(provider, id) { removed.push(id) },
    isAutoAllProvider: () => false,
    saved: false,
    save() {},
    renderProviderModels() {}, renderProviders() {}, renderModels() {}, renderOpencodeModels() {}, renderOpenCode() {}, renderImageGenerator() {},
    reportEmptiedChains() {}, flash() {},
  }
  vm.createContext(sandbox)
  vm.runInContext(source, sandbox)
  vm.runInContext("pmBulkSelect(true)", sandbox)
  assert.deepEqual(JSON.parse(vm.runInContext("JSON.stringify(cfg.providers.p.models)", sandbox)), ["a", "b", "c"])
  vm.runInContext("pmBulkSelect(false)", sandbox)
  assert.deepEqual(JSON.parse(vm.runInContext("JSON.stringify(cfg.providers.p.models)", sandbox)), [])
  assert.deepEqual(removed, ["a", "b", "c"], "deselect removes every reference, not just the first")
  assert.deepEqual(JSON.parse(vm.runInContext("JSON.stringify(pmState.ids)", sandbox)), ["a", "b"], "unavailable ids drop out of the shown list")
})

test("the model selection filter keeps only the requested ticks", () => {
  const connections = readFileSync(new URL("js/connections.js", FRONTEND), "utf8")
  const source = connections.slice(connections.indexOf("function renderPmList"), connections.indexOf("No redraw per click") - 5) + "\n}"
  const list = { innerHTML: "", classList: { toggle() {} }, querySelectorAll: () => [] }
  const menuButton = { classList: { toggle() {} }, dataset: {} }
  const sandbox = {
    cfg: { providers: { p: { models: ["a"] } } },
    pmState: { provider: "p", ids: ["a", "b"], filter: "" },
    pmFilters: new Set(["selected"]),
    isAutoAllProvider: () => false,
    isImageModel: () => false,
    contextBadge: () => "", availabilityBadge: () => "",
    modelCardsHtml: (_provider, ids) => ids.map((id) => `<label data-id="${id}"></label>`).join(""),
    syncPmFilterButton: () => {},
    applyPmColumns: () => {},
    esc: (s) => String(s ?? ""),
    emptyStateHtml: (message) => `<div class="sessions-empty"><strong>${message}</strong></div>`,
    $: (id) => (id === "pm-filter-menu" ? menuButton : list),
  }
  vm.createContext(sandbox)
  vm.runInContext(source, sandbox)
  vm.runInContext("renderPmList()", sandbox)
  assert.match(list.innerHTML, /data-id="a"/)
  assert.doesNotMatch(list.innerHTML, /data-id="b"/, "unselected model is filtered out")
  sandbox.pmFilters.clear()
  sandbox.pmFilters.add("unselected")
  vm.runInContext("renderPmList()", sandbox)
  assert.match(list.innerHTML, /data-id="b"/)
  assert.doesNotMatch(list.innerHTML, /data-id="a"/)
  sandbox.pmState.filter = "нет такого"
  sandbox.pmFilters.clear()
  vm.runInContext("renderPmList()", sandbox)
  assert.match(list.innerHTML, /sessions-empty/, "a fruitless search shows the shared illustration")
})

test("model filters are independent checkboxes", () => {
  const connections = readFileSync(new URL("js/connections.js", FRONTEND), "utf8")
  const source = connections.slice(connections.indexOf("function togglePmFilter"), connections.indexOf('$("pm-filter-menu").onclick'))
  const sandbox = {
    pmFilters: new Set(),
    renderPmList: () => {},
    syncPmFilterButton: () => {},
    $: () => ({ classList: { toggle() {} }, dataset: {} }),
  }
  vm.createContext(sandbox)
  vm.runInContext(source, sandbox)
  const state = () => JSON.parse(vm.runInContext("JSON.stringify([...pmFilters])", sandbox))
  vm.runInContext('togglePmFilter("selected")', sandbox)
  assert.deepEqual(state(), ["selected"])
  vm.runInContext('togglePmFilter("image")', sandbox)
  assert.deepEqual(state(), ["selected", "image"], "groups combine")
  vm.runInContext('togglePmFilter("unselected")', sandbox)
  assert.deepEqual(state(), ["selected", "image", "unselected"], "every box can be on at once")
  vm.runInContext('togglePmFilter("unselected")', sandbox)
  assert.deepEqual(state(), ["selected", "image"], "a second click clears the box")
})

test("model cards put the not-found badge before the image icon and context", () => {
  const shared = readFileSync(new URL("js/shared.js", FRONTEND), "utf8")
  const source = shared.slice(shared.indexOf("function modelCardsHtml"), shared.indexOf("/// Provider buttons"))
  const sandbox = {
    esc: (value) => String(value ?? ""),
    modelKindIcon: () => "[IMAGE]",
    contextBadge: () => "[CTX]",
    availabilityBadge: () => "[MISSING]",
  }
  vm.createContext(sandbox)
  vm.runInContext(source, sandbox)
  const html = vm.runInContext('modelCardsHtml("p", ["img"])', sandbox)
  assert.ok(html.indexOf("[MISSING]") < html.indexOf("[IMAGE]"), "«не найдена» comes first")
  assert.ok(html.indexOf("[IMAGE]") < html.indexOf("[CTX]"), "the image icon comes before the context badge")
})

test("provider buttons show the selected model count only when asked", () => {
  const shared = readFileSync(new URL("js/shared.js", FRONTEND), "utf8")
  const source = shared.slice(shared.indexOf("function providerOptionsHtml"), shared.indexOf("/// Search field"))
  const sandbox = { esc: (value) => String(value ?? "") }
  vm.createContext(sandbox)
  vm.runInContext(source, sandbox)
  const plain = vm.runInContext('providerOptionsHtml(["alpha"], "alpha")', sandbox)
  assert.doesNotMatch(plain, /<small>/, "pickers without counts stay as they were")
  const counted = vm.runInContext('providerOptionsHtml(["alpha","beta"], "alpha", {alpha: 3, beta: 0})', sandbox)
  assert.match(counted, /alpha<\/strong>.*<\/span><small>3<\/small>/, "the connections list ends with the ticked count")
  assert.match(counted, /beta<\/strong>.*<\/span><small>0<\/small>/)
  // Folder chips travel with the provider name when the folder module is loaded.
  const withFolders = { ...sandbox, providerFolderBadgesFor: (name) => `<span class="provider-folders">[${name}]</span>` }
  vm.createContext(withFolders)
  vm.runInContext(source, withFolders)
  const badged = vm.runInContext('providerOptionsHtml(["alpha"], "alpha")', withFolders)
  assert.match(badged, /alpha<\/strong><span class="provider-folders">\[alpha\]<\/span>/, "folder chips sit inside the provider button")
})

test("folder badges keep provider pickers, chain steps and the chain editor at a uniform height", () => {
  const providers = readFileSync(new URL("js/providers.js", FRONTEND), "utf8")
  const chainDialog = readFileSync(new URL("js/dialogs-chain.js", FRONTEND), "utf8")
  const components = readFileSync(new URL("css/components.css", FRONTEND), "utf8")

  // The chains tab: the step chip stays single-line; badges live in the
  // editor, not inside the chip, so long model ids cannot wrap and make
  // neighbouring steps different heights.
  const step = providers.slice(providers.indexOf('<div class="step">'), providers.indexOf("</div>", providers.indexOf('<div class="step">')))
  assert.match(step, /class="opencode-model chain-model"/)
  assert.match(step, /class="chain-provider-name"/)
  assert.doesNotMatch(step, /providerFolderBadgesFor/, "chain steps show the provider name, not folder chips")
  assert.match(components, /\.chain \.step \.opencode-model \{[^}]*flex-wrap: nowrap/, "the step chip never wraps")

  // The chain editor: provider and its folder chips share one meta line under
  // the model id instead of stacking into three separate grid rows.
  const row = chainDialog.slice(chainDialog.indexOf('<div class="chain-row"'), chainDialog.indexOf('<div class="row-controls">', chainDialog.indexOf('<div class="chain-row"')))
  assert.match(row, /<span class="chain-model-meta"><span class="muted">[\s\S]*providerFolderBadgesFor/)
  assert.match(components, /\.chain-row \.chain-model-meta \{[^}]*display: flex/, "provider and chips share one line")

  // Picker buttons: folder chips sit under the name, so rows are as tall as
  // their content; the grid track must not lock them to the 38px button height
  // (that clipped chips when the pane was short).
  assert.match(components, /\.provider-options \{[^}]*grid-auto-rows: max-content/, "picker tracks grow with their multi-line buttons")
})

test("picking a provider keeps the typed model search", () => {
  const connections = readFileSync(new URL("js/connections.js", FRONTEND), "utf8")
  const source = connections.slice(connections.indexOf("function renderProviderModels"), connections.indexOf('// "Выбирать все автоматически"'))
  const options = { innerHTML: "", classList: { toggle() {}, add() {} }, buttons: [], querySelectorAll() { return this.buttons } }
  const list = { innerHTML: "", classList: { toggle() {} } }
  const current = { innerHTML: "" }
  const input = { value: "" }
  const providerInput = { value: "" }
  let loaded = null
  const sandbox = {
    cfg: { providers: { alpha: { models: ["m1"] }, beta: { models: ["m2"] } } },
    pmProviderFilter: "",
    pmState: { provider: "alpha", ids: ["m1"], filter: "deep", loading: false, error: null },
    providerOptionsHtml: (names) => {
      options.buttons = names.map((name) => ({ dataset: { provider: name } }))
      return names.join(",")
    },
    emptyStateHtml: (message) => message,
    isAutoAllProvider: () => false,
    pmCurrentLine() {},
    loadPmModels(name) { loaded = name },
    renderPmList() {},
    $: (id) => ({ "pm-provider-options": options, "pm-list": list, "pm-provider-current": current, "pm-filter": input, "pm-provider-filter": providerInput })[id],
  }
  vm.createContext(sandbox)
  vm.runInContext(source, sandbox)
  vm.runInContext("renderProviderModels()", sandbox)
  options.buttons.find((button) => button.dataset.provider === "beta").onclick()
  const state = vm.runInContext("pmState", sandbox)
  assert.equal(state.provider, "beta")
  assert.equal(state.filter, "deep", "the model search survives the provider switch")
  assert.equal(loaded, "beta", "the new provider's catalog is fetched")
  // The provider search keeps working on its own.
  sandbox.pmProviderFilter = "alph"
  vm.runInContext("renderProviderModels()", sandbox)
  assert.equal(JSON.stringify(options.buttons.map((button) => button.dataset.provider)), '["alpha"]')
})

test("log facets collect chats and requested models from actual lines only", () => {
  const logs = readFileSync(new URL("js/logs.js", FRONTEND), "utf8")
  const source = logs.slice(logs.indexOf("function logSessionId"), logs.indexOf("function logType"))
  const sandbox = {}
  vm.createContext(sandbox)
  vm.runInContext(source, sandbox)
  vm.runInContext('logSessionTitles = { ses_full1234: "Починить меню" }', sandbox)
  const lines = [
    "[2026-11-23 10:00:00] router → ответ: router (p/m) [ses:ses_full1234]",
    "[2026-11-23 10:00:01] deepseek-v4 → свитч: deepseek-v4 (p/m) — HTTP 429 [ses:ses_other]",
    "[2026-11-23 10:00:02] image images/generations p/flux → HTTP 400: bad",
    "[2026-11-23 10:00:03] GET /v1/models → 3 моделей",
  ]
  const facets = vm.runInContext(`JSON.stringify(logFacets(${JSON.stringify(lines)}))`, sandbox)
  const parsed = JSON.parse(facets)
  assert.deepEqual(parsed.models.sort(), ["deepseek-v4", "router"], "only names left of the arrow, no upstream and no HTTP lines")
  assert.deepEqual(parsed.chats.map((chat) => chat.id).sort(), ["ses_full1234", "ses_other"])
  const titled = parsed.chats.find((chat) => chat.id === "ses_full1234")
  assert.equal(titled.label, "Починить меню", "a known title replaces the raw id")
  assert.match(titled.tip, /ses_full1234/, "the tooltip keeps the full id")
  assert.equal(parsed.chats.find((chat) => chat.id === "ses_other").label, "ses_other", "without a title the id is shown")
})

test("the log facet list is ordered by last activity once per opening", () => {
  const logs = readFileSync(new URL("js/logs.js", FRONTEND), "utf8")
  const source = logs.slice(logs.indexOf("function logSessionId"), logs.indexOf("/// One group per tab."))
  const sandbox = {}
  vm.createContext(sandbox)
  vm.runInContext(source, sandbox)
  vm.runInContext('logSessionTitles = { ses_a: "Альфа", ses_b: "Бета" }', sandbox)
  // Newest first, as the log window is delivered: "бета" was active last, then
  // "Альфа", then the model nobody asked for alphabetically first.
  const lines = [
    "[2026-11-23 10:05:00] zeta → ответ: zeta (p/m) [ses:ses_b]",
    "[2026-11-23 10:04:00] alpha → ответ: alpha (p/m) [ses:ses_a]",
    "[2026-11-23 10:03:00] zeta → свитч: zeta (p/m) [ses:ses_a]",
  ]
  const snapshot = `const snap = logFacetOrderSnapshot(${JSON.stringify(lines)})
    JSON.stringify([[...snap.chats.keys()], [...snap.models.keys()]])`
  const [chatOrder, modelOrder] = JSON.parse(vm.runInContext(snapshot, sandbox))
  assert.deepEqual(chatOrder, ["ses_b", "ses_a"], "the chat active last leads")
  assert.deepEqual(modelOrder, ["zeta", "alpha"], "models follow the same rule, not the alphabet")

  // The snapshot, not the live lines, decides the order: a newer line arriving
  // while the menu is open must not reshuffle it.
  vm.runInContext(`logFacetOrder = logFacetOrderSnapshot(${JSON.stringify(lines)})`, sandbox)
  vm.runInContext(`logLines = ${JSON.stringify(["[2026-11-23 10:06:00] beta → ответ: beta (p/m) [ses:ses_c]", ...lines])}`, sandbox)
  const entries = (group) => JSON.parse(vm.runInContext(`JSON.stringify(logFacetEntries("${group}").map((entry) => entry.value))`, sandbox))
  assert.deepEqual(entries("chats").slice(-2), ["ses_b", "ses_a"], "a line that arrived after the opening does not reorder the list")
  assert.equal(entries("chats")[0], "ses_c", "but a brand-new chat still shows, ahead of the older ones")
  assert.deepEqual(entries("models").slice(-2), ["zeta", "alpha"])
})

test("log filters join groups with AND and values inside a group with OR", () => {
  const logs = readFileSync(new URL("js/logs.js", FRONTEND), "utf8")
  const source = logs.slice(logs.indexOf("const LOG_PAGE_SIZE"), logs.indexOf("function logFilterActive"))
  const sandbox = { document: { addEventListener() {} }, appSettings: () => ({ logsReversed: false }) }
  vm.createContext(sandbox)
  vm.runInContext(source, sandbox)
  const answer = "[2026-11-23 10:00:00] router → ответ: router (p/m) [ses:a]"
  const switchLine = "[2026-11-23 10:00:01] other → свитч: other (p/m) — HTTP 429 [ses:b]"
  const match = (types, chats, models, line) => vm.runInContext(
    `logQuery = ""; logFilters = new Set(${JSON.stringify(types)}); logChatFilters = new Set(${JSON.stringify(chats)}); logModelFilters = new Set(${JSON.stringify(models)}); logMatches(${JSON.stringify(line)})`,
    sandbox)
  assert.equal(match([], [], [], answer), true, "no selection shows everything")
  assert.equal(match(["answer", "switch"], [], [], switchLine), true, "values inside one group are OR-ed")
  assert.equal(match(["answer"], [], [], switchLine), false)
  assert.equal(match(["answer"], ["a"], [], answer), true)
  assert.equal(match(["answer"], ["b"], [], answer), false, "groups are AND-ed")
  assert.equal(match([], [], ["router"], answer), true)
  assert.equal(match([], ["a"], ["other"], answer), false)
})

test("log facet pages hold six entries and search filters the list", () => {
  const logs = readFileSync(new URL("js/logs.js", FRONTEND), "utf8")
  const source = logs.slice(logs.indexOf("function logPageSlice"), logs.indexOf("function logSessionId"))
  const sandbox = {}
  vm.createContext(sandbox)
  vm.runInContext(source, sandbox)
  const models = Array.from({ length: 8 }, (_, i) => `model-${i + 1}`)
  sandbox.models = models
  assert.deepEqual(JSON.parse(vm.runInContext("JSON.stringify(logPageSlice(models, 0, 6))", sandbox)), models.slice(0, 6))
  assert.deepEqual(JSON.parse(vm.runInContext("JSON.stringify(logPageSlice(models, 1, 6))", sandbox)), models.slice(6))
  const filtered = vm.runInContext(`models.filter((model) => model.includes("model-3"))`, sandbox)
  assert.deepEqual(filtered, ["model-3"], "the mini search narrows the facet list")
})

test("a drag pick is staged until the pointer is released", () => {
  const logs = readFileSync(new URL("js/logs.js", FRONTEND), "utf8")
  const source = logs.slice(logs.indexOf("function applyLogFacetDraft"), logs.indexOf("function logFacetEntries"))
  const release = logs.slice(logs.indexOf("function finishLogFacetDrag"), logs.indexOf("function renderLogs"))
  let renders = 0
  const sandbox = {
    logFilters: new Set(),
    logChatFilters: new Set(),
    logModelFilters: new Set(),
    logFacetDraft: { types: new Set(["answer"]), chats: new Set(["ses_a"]), models: new Set() },
    logFacetDrag: { view: "types", checked: true },
    logPage: 2,
    renderLogs() { renders++ },
    document: { addEventListener() {} },
  }
  vm.createContext(sandbox)
  vm.runInContext(source + release, sandbox)
  assert.equal(sandbox.logFilters.size, 0, "staged ticks are not applied while the mouse is down")
  vm.runInContext("finishLogFacetDrag()", sandbox)
  assert.equal(JSON.stringify([...sandbox.logFilters]), '["answer"]', "release applies the whole draft at once")
  assert.equal(JSON.stringify([...sandbox.logChatFilters]), '["ses_a"]', "the other groups apply together")
  assert.equal(sandbox.logPage, 0, "a new filter starts from the newest page")
  assert.equal(renders, 1, "one redraw for the whole drag")
  assert.equal(sandbox.logFacetDrag, null)
})

test("log search also matches the session title", () => {
  const logs = readFileSync(new URL("js/logs.js", FRONTEND), "utf8")
  const source = logs.slice(logs.indexOf("const LOG_PAGE_SIZE"), logs.indexOf("function renderLogs"))
  const sandbox = { document: { addEventListener() {} }, appSettings: () => ({ logsReversed: false }) }
  vm.createContext(sandbox)
  vm.runInContext(source, sandbox)
  vm.runInContext('logSessionTitles = { ses_abc123: "Починить меню" }', sandbox)
  const line = "[2026-11-23 10:00:00] chain → ответ: p/m [ses:ses_abc123]"
  const match = (query) => vm.runInContext(`logQuery = ${JSON.stringify(query)}; logMatches(${JSON.stringify(line)})`, sandbox)
  assert.equal(match(""), true)
  assert.equal(match("меню"), true, "the session title is searchable")
  assert.equal(match("abc123"), true, "the id still matches")
  assert.equal(match("нет такого"), false)
  // Event kinds are independent boxes; "Инфо" is everything without an outcome.
  const kind = (filters, value) => vm.runInContext(
    `logQuery = ""; logFilters = new Set(${JSON.stringify(filters)}); logMatches(${JSON.stringify(value)})`, sandbox)
  assert.equal(kind(["info"], "config обновлён"), true, "neutral lines are info")
  assert.equal(kind(["info"], line), false, "an answer is not info")
  assert.equal(kind(["answer"], line), true)
  assert.equal(kind(["info", "answer"], line), true, "boxes combine")
  assert.equal(kind([], "config обновлён"), true, "no filter shows everything")
})

test("a tag keeps its colour and a rename rewrites every reference", () => {
  const source = scripts.slice(scripts.indexOf("function tagColor("), scripts.indexOf("// --- Tag registry dialog"))
  const sandbox = {
    cfg: {
      tags: ["быстрый", "дешёвый"],
      models: { chain: { upstreams: [], tags: ["быстрый"] }, other: { upstreams: [], tags: ["дешёвый", "быстрый"] } },
      opencodeModels: { p: { models: ["m"], tags: ["дешёвый"] } },
    },
    esc: (s) => String(s ?? ""),
  }
  vm.createContext(sandbox)
  vm.runInContext(source, sandbox)
  const colour = (name) => vm.runInContext(`tagColor(${JSON.stringify(name)})`, sandbox)
  assert.equal(colour("быстрый"), colour("быстрый"), "the same tag keeps one colour")
  assert.notEqual(colour("быстрый"), colour("дешёвый"), "different tags differ")
  assert.match(vm.runInContext("tagChipsHtml(['быстрый'])", sandbox), /class="tag-chip"/)

  // Rename the first tag: every holder follows, nothing points at the old name.
  vm.runInContext("applyTagRegistry(['скорый', 'дешёвый'])", sandbox)
  assert.deepEqual(JSON.parse(vm.runInContext("JSON.stringify(cfg.models.chain.tags)", sandbox)), ["скорый"])
  assert.deepEqual(JSON.parse(vm.runInContext("JSON.stringify(cfg.models.other.tags)", sandbox)), ["дешёвый", "скорый"])
  assert.deepEqual(JSON.parse(vm.runInContext("JSON.stringify(cfg.opencodeModels.p.tags)", sandbox)), ["дешёвый"])
  // Dropping a tag removes it from the cards and empties arrays disappear.
  vm.runInContext("applyTagRegistry(['скорый'])", sandbox)
  assert.deepEqual(JSON.parse(vm.runInContext("JSON.stringify(cfg.models.other.tags)", sandbox)), ["скорый"], "a surviving tag stays")
  assert.equal(vm.runInContext("'tags' in cfg.opencodeModels.p", sandbox), false, "an emptied tag list is not saved")
  assert.deepEqual(JSON.parse(vm.runInContext("JSON.stringify(cfg.tags)", sandbox)), ["скорый"])
  // Filter group: OR inside, and an empty selection shows everything.
  const matches = (tags, selected) => vm.runInContext(
    `tagFilterMatches(${JSON.stringify(tags)}, new Set(${JSON.stringify(selected)}))`, sandbox)
  assert.equal(matches(["a"], []), true, "no picked tag shows everything")
  assert.equal(matches(["a", "b"], ["b"]), true, "any picked tag matches")
  assert.equal(matches(["a"], ["b"]), false)
})

test("the tag filter hides cards without a picked tag and cards show their chips", () => {
  const providers = readFileSync(new URL("js/providers.js", FRONTEND), "utf8")
  const source = providers.slice(providers.indexOf("function renderModels()"), providers.indexOf("// The steps inside every chain"))
  const box = { innerHTML: "", querySelectorAll: () => [], append() {}, querySelector: () => null }
  const sandbox = {
    cfg: {
      tags: ["быстрый", "дешёвый"],
      models: {
        fast: { upstreams: [{ provider: "p", model: "m" }], tags: ["быстрый"] },
        cheap: { upstreams: [{ provider: "p", model: "m" }], tags: ["дешёвый"] },
        plain: { upstreams: [{ provider: "p", model: "m" }] },
      },
      providers: { p: { models: ["m"] } },
    },
    modelSearch: "",
    chainFilters: new Set(),
    chainTags: new Set(),
    esc: (s) => String(s ?? ""),
    tagChipsHtml: (tags) => (tags ?? []).map((tag) => `<span class="tag-chip">${tag}</span>`).join(""),
    tagFilterMatches: (tags, selected) => !selected?.size || (tags ?? []).some((tag) => selected.has(tag)),
    chainContextBadge: () => "",
    debugLog() {},
    applyStepColumns() {},
    renderTagCategoryBar() {},
    syncFilterButton() {},
    emptyStateHtml: (message) => `<div class="sessions-empty">${message}</div>`,
    document: { createElement: () => ({ dataset: {}, querySelector: () => ({ onclick: null }), set innerHTML(v) { this.html = v }, append() {} }) },
    $: () => box,
  }
  vm.createContext(sandbox)
  vm.runInContext(source, sandbox)
  // The renderer creates each card and sets its innerHTML; capture that markup.
  vm.runInContext(
    `const created = []
     document.createElement = () => { const el = { dataset: {}, querySelector: () => ({ onclick: null }), append() {}, set innerHTML(v) { this.html = v; created.push(v) } }; return el }
     this.created = created`,
    sandbox,
  )
  const html = () => { vm.runInContext("created.length = 0; renderModels()", sandbox); return vm.runInContext("created.join('')", sandbox) }
  vm.runInContext("chainTags = new Set(['быстрый'])", sandbox)
  const onlyFast = html()
  assert.match(onlyFast, /fast/, "the tagged chain stays")
  assert.doesNotMatch(onlyFast, /plain/, "an untagged chain is hidden")
  assert.match(onlyFast, /<span class="tag-chip">быстрый<\/span>/, "the card shows its tag chip")
  vm.runInContext("chainTags = new Set(['быстрый','дешёвый'])", sandbox)
  const both = html()
  assert.match(both, /cheap/, "tags inside the group are OR-ed")
  vm.runInContext("chainTags.clear()", sandbox)
  assert.match(html(), /plain/, "no picked tag shows every chain")
})

test("the tag category row follows the setting and filters on one click", () => {
  const providers = readFileSync(new URL("js/providers.js", FRONTEND), "utf8")
  const source = providers.slice(providers.indexOf("function renderTagCategoryBar"), providers.indexOf("function renderModels()"))
  const makeBox = () => {
    const chips = []
    return {
      hidden: false,
      html: "",
      set innerHTML(v) {
        this.html = v
        chips.length = 0
        for (const m of v.matchAll(/data-tag="([^"]+)"/g)) chips.push({ dataset: { tag: m[1] }, onclick: null })
      },
      get innerHTML() { return this.html },
      querySelectorAll: () => chips,
      chips,
    }
  }
  let enabled = true
  let box = makeBox()
  const sandbox = {
    picked: [],
    cfg: { tags: ["быстрый", "дешёвый"] },
    appSettings: () => ({ tagCategories: enabled }),
    tagRegistryNames: () => ["быстрый", "дешёвый"],
    tagColor: () => "#000",
    esc: (v) => String(v ?? ""),
    $: () => box,
  }
  vm.createContext(sandbox)
  vm.runInContext(source, sandbox)
  const draw = () => vm.runInContext(`renderTagCategoryBar("bar", new Set(picked), (tag) => { picked.push(tag) })`, sandbox)

  // Off by default: the row keeps no chips at all, so it cannot steal a click.
  enabled = false
  draw()
  assert.equal(box.hidden, true, "the setting hides the row")
  assert.equal(box.innerHTML, "", "a hidden row renders nothing")
  enabled = true
  draw()
  assert.equal(box.hidden, false)
  assert.equal(box.chips.length, 2, "one chip per registry tag")
  // A click picks the tag through the same filter set the flyout uses.
  box.chips[1].onclick()
  assert.deepEqual(sandbox.picked, ["дешёвый"])
  draw()
  assert.match(box.innerHTML, /class="tag-chip tag-toggle is-on" data-tag="дешёвый"/, "the picked chip stays lit")
})

test("the uptime dialog draws bars, their time cells and both windows", async () => {
  // The script is the provider's own; the dialog only maps its answer onto the
  // shared bar markup. Cells are the strip a status page draws.
  const uptime = readFileSync(new URL("js/uptime.js", FRONTEND), "utf8")
  const draw = uptime.slice(uptime.indexOf("let uptimeProvider = null"), uptime.indexOf('$("uptime-refresh").onclick'))
  const element = () => ({ innerHTML: "", hidden: false, textContent: "", dataset: {}, buttons: [], querySelectorAll() { return this.buttons } })
  const body = element()
  // The switch is wired once the markup lands, so the stub hands back the same
  // button objects it parsed: the handler the code sets is the one clicked.
  body.querySelectorAll = function () {
    for (const [, value] of this.innerHTML.matchAll(/data-uptime-window="([^"]+)"/g)) {
      if (!this.buttons.some((button) => button.dataset.uptimeWindow === value)) {
        this.buttons.push({ dataset: { uptimeWindow: value }, onclick: null })
      }
    }
    return this.buttons
  }
  const meta = { textContent: "" }
  let payload = { bars: [{ label: "m1", percent: 99.5 }, { label: "m2", percent: 40 }] }
  const sandbox = {
    fmtUptimeMs: (v) => `${Math.round(v)} мс`,
    esc: (s) => String(s ?? ""),
    plural: (n, one) => `${n} ${one}`,
    apiErrorMessage: (p, fallback) => p?.error?.message ?? fallback,
    api: async () => ({ ok: true, status: 200, json: async () => payload }),
    $: (id) => (id === "uptime-body" ? body : meta),
    AbortController,
    setTimeout,
    clearTimeout,
    debugLog() {},
    cfg: { providers: {} },
    document: {},
    // The tab lives below this slice; the dialog only tells it to redraw.
    renderUptimeTab() {},
  }
  vm.createContext(sandbox)
  vm.runInContext(draw, sandbox)
  vm.runInContext('uptimeProvider = "p"', sandbox)
  await vm.runInContext("loadUptime()", sandbox)
  assert.match(body.innerHTML, /m1/, "every bar is drawn")
  assert.match(body.innerHTML, /99\.5%/, "the percentage is shown as the script reported it")
  assert.match(body.innerHTML, /uptime-row-percent success/, "a healthy model gets the success colour")
  assert.match(body.innerHTML, /uptime-row-percent error/, "a low one gets the problem colour")
  assert.doesNotMatch(body.innerHTML, /token-track|token-fill/, "the duplicate progress bar is gone")
  assert.match(meta.textContent, /2 модель/, "the header counts the bars")
  assert.match(meta.textContent, /за 24 часа/, "a bar with one percentage names its window")
  assert.doesNotMatch(body.innerHTML, /uptime-window/, "one window needs no switch")
  assert.doesNotMatch(body.innerHTML, /token-row-foot/, "no metrics, no empty row")

  // Optional numbers: speed, first token and ping are drawn only when sent.
  payload = { bars: [{ label: "m1", percent: 97, tps: 12.34, ttftMs: 820, latencyMs: 1500 }] }
  await vm.runInContext("loadUptime()", sandbox)
  assert.match(body.innerHTML, /12\.3 ток\/с/)
  assert.match(body.innerHTML, /1-й токен 820 мс/, "first token is spelled out, not ttft")
  assert.match(body.innerHTML, /ping 1\.5 с/, "a slow ping switches to seconds")

  // Both windows: a switch appears and picks the percentage to show.
  payload = { window: "24h", bars: [{ label: "m1", percent: 99, percent24h: 97.5, percent1h: 50 }] }
  await vm.runInContext("loadUptime()", sandbox)
  assert.match(body.innerHTML, /data-uptime-window="24h"/, "the switch names the open window")
  assert.match(body.innerHTML, /97\.5%/, "24h is the default")
  body.querySelectorAll()
  body.buttons.find((b) => b.dataset.uptimeWindow === "1h").onclick()
  assert.match(body.innerHTML, /50\.0%/, "the switch redraws with the hour window")
  assert.match(meta.textContent, /за 1 час/)

  // Time cells: one box per interval, its time and share in the tip, and the
  // strip follows the open window.
  vm.runInContext("uptimeWindow = ''", sandbox)
  payload = {
    window: "24h",
    bars: [{
      label: "m1",
      percent: 90,
      percent24h: 90,
      percent1h: 100,
      cells24h: [{ percent: 100, t: "2026-11-26T10:00:00Z" }, { percent: 20, t: "2026-11-26T11:00:00Z" }],
      cells1h: [{ percent: 100, t: "2026-11-26T11:45:00Z" }],
    }],
  }
  await vm.runInContext("loadUptime()", sandbox)
  const dayCells = [...body.innerHTML.matchAll(/class="uptime-cell ([a-z]+)" data-tip="([^"]*)"(?: style="background:([^"]*)")?/g)]
  assert.equal(dayCells.length, 2, "one box per day bucket")
  assert.deepEqual(dayCells.map((m) => m[1]), ["success", "error"], "a box is coloured by its own share")
  // The colour is a gradient, not three buckets: 100 % green, 0 % red, and the
  // two neighbours of 50 % land on yellow without a step.
  assert.match(dayCells[0][3], /hsl\(140 /, "a full box is green: " + dayCells[0][3])
  assert.match(dayCells[1][3], /hsl\(19\.2 /, "a failed box is red: " + dayCells[1][3])
  assert.match(dayCells[0][2], /100\.0%/)
  assert.match(dayCells[0][2], /\d{2}:00/, "the box tip names the bucket time")
  vm.runInContext("uptimeWindow = '1h'", sandbox)
  await vm.runInContext("renderUptimeBars()", sandbox)
  assert.equal([...body.innerHTML.matchAll(/class="uptime-cell /g)].length, 1, "the hour window shows the hour strip")
  vm.runInContext("uptimeWindow = ''", sandbox)

  // A bar with one plain percentage keeps it in either window.
  payload = { bars: [{ label: "a", percent: 88, percent24h: 88, percent1h: 88 }, { label: "b", percent: 99 }] }
  await vm.runInContext("loadUptime()", sandbox)
  assert.match(body.innerHTML, /99\.0%/, "a bar without windowed percentages falls back to percent")

  // A failure is cached and named, not drawn as a zero bar.
  payload = { error: { message: "нет интернета" } }
  sandbox.api = async () => ({ ok: false, status: 422, json: async () => payload })
  await vm.runInContext("loadUptime()", sandbox)
  assert.match(body.innerHTML, /нет интернета/)
})

test("the uptime round takes scripted providers in turn and never overlaps", async () => {
  const uptime = readFileSync(new URL("js/uptime.js", FRONTEND), "utf8")
  // Only the fetch half: the dialog and the tab sit below their own sections.
  const source = uptime.slice(
    uptime.indexOf("// provider -> { at, payload }"),
    uptime.indexOf("// --- Dialog"),
  )
  const calls = []
  // Each request parks until the test releases it, so a second round can only
  // start while the first is still in flight.
  const waiting = []
  const sandbox = {
    cfg: {
      providers: {
        a: { uptimeScript: "print(1)" },
        b: { baseURL: "https://b.example/v1" },
        c: { uptimeScriptPath: "/tmp/c.py" },
      },
    },
    AbortController,
    setTimeout,
    clearTimeout,
    debugLog() {},
    apiErrorMessage: (p, fallback) => p?.error?.message ?? fallback,
    api: (path, opts) => {
      // The bars push is best effort and must not count as a script run.
      if (path === "/api/uptime/bars") return Promise.resolve({ ok: true })
      const provider = JSON.parse(opts.body).provider
      calls.push(provider)
      return new Promise((resolve) => waiting.push(() => resolve({
        ok: true,
        status: 200,
        json: async () => ({ bars: [{ label: `${provider}-m`, percent: 100 }] }),
      })))
    },
    renderUptimeTab() {},
    uptimeCache: new Map(),
  }
  vm.createContext(sandbox)
  vm.runInContext(source, sandbox)
  const flush = () => new Promise((resolve) => setTimeout(resolve, 0))

  assert.deepEqual([...vm.runInContext("uptimeProviders()", sandbox)], ["a", "c"], "only providers with a script are asked")

  const round = vm.runInContext("refreshAllUptime()", sandbox)
  await flush()
  assert.deepEqual(calls, ["a"], "the first provider is asked first, alone")
  const skipped = await vm.runInContext("refreshAllUptime()", sandbox)
  assert.equal(skipped, false, "a round in flight makes the next tick skip")
  assert.deepEqual(calls, ["a"], "and does not start a second queue")
  waiting.shift()()
  await flush()
  assert.deepEqual(calls, ["a", "c"], "then the next provider, one at a time")
  waiting.shift()()
  assert.equal(await round, true)
  assert.deepEqual([...vm.runInContext("[...uptimeCache.keys()]", sandbox)], ["a", "c"])

  // With the round finished, the next one may start again.
  const again = vm.runInContext("refreshAllUptime()", sandbox)
  await flush()
  assert.deepEqual(calls, ["a", "c", "a"])
  waiting.shift()()
  await flush()
  waiting.shift()()
  await again
})

test("the uptime tab sorts by uptime, folds providers and drops models without data", () => {
  const uptime = readFileSync(new URL("js/uptime.js", FRONTEND), "utf8")
  // From the shared bar helpers, through the dialog (whose wiring only needs a
  // stub) and into the tab the test draws.
  const source = uptime.slice(
    uptime.indexOf("const uptimeSharesBoth"),
    uptime.indexOf("/// Called when the tab opens"),
  )
  const elements = {}
  const node = (id) => (elements[id] ??= {
    innerHTML: "",
    hidden: false,
    textContent: "",
    dataset: {},
    querySelectorAll: () => [],
    classList: { toggle() {} },
    setAttribute() {},
    addEventListener() {},
  })
  const sandbox = {
    cfg: {
      providers: {
        // `catalog-only` is what the provider listed but the user never picked:
        // the provider view must still show it. `dropped` was picked long ago
        // and the provider no longer serves it: it must not be listed, or the
        // view fills with models that have been gone for days.
        a: {
          uptimeScript: "print(1)",
          models: ["m1", "low", "unreported", "dropped"],
          manualModels: ["hand-added"],
          modelAvailability: { "catalog-only": { available: true }, dropped: { available: false } },
        },
        b: { uptimeScript: "print(2)", models: ["m2"] },
        bare: { baseURL: "https://x.example/v1", models: ["bare-model"] },
      },
      // c has no script, so its model can never report uptime.
      opencodeModels: { a: { models: ["m1"] }, b: { models: ["m2"] }, c: { models: ["m3"] } },
      models: {
        chain: { upstreams: [{ provider: "a", model: "m1" }, { provider: "b", model: "m2" }, { provider: "c", model: "m3" }] },
        dead: { upstreams: [{ provider: "c", model: "m3" }] },
      },
    },
    uptimeCache: new Map([
      ["a", { at: Date.now(), payload: { bars: [
        { label: "m1", percent: 99, percent24h: 99, percent1h: 100 },
        { label: "low", percent: 20, percent24h: 20, percent1h: 20 },
      ] } }],
      ["b", { at: Date.now(), payload: { bars: [{
        label: "m2",
        percent: 40,
        percent24h: 40,
        percent1h: 20,
        cells24h: [{ t: "2026-11-26T10:00:00", percent: 40 }],
        cells1h: [{ t: "2026-11-26T10:55:00", percent: 20 }],
      }] } }],
    ]),
    uptimeQuery: "",
    uptimeFilterProviders: new Set(),
    uptimeTabWindow: "24h",
    esc: (s) => String(s ?? ""),
    plural: (n, one, few, many) => `${n} ${many}`,
    emptyStateHtml: (message) => `<div class="sessions-empty">${message}</div>`,
    appSettings: () => ({ uptimeChainAverage: false }),
    directModelIds: (provider) => sandbox.cfg.opencodeModels[provider]?.models ?? [],
    isImageModel: () => false,
    isVideoModel: () => false,
    fmtUptimeMs: (v) => `${v} мс`,
    $: node,
    dlgUptime: { addEventListener() {} },
    bindSearchField() {},
    syncFacetButton() {},
    closeSearchMenu() {},
    openFacetMenu() {},
    openSearchMenu() {},
    openSearchMenuContent() {},
    searchMenu: { innerHTML: "" },
    searchMenuAnchor: null,
    positionSearchMenu() {},
    // The scripted providers come from the same helper the round uses.
    uptimeProviders: () => ["a", "b"],
  }
  vm.createContext(sandbox)
  vm.runInContext(source, sandbox)
  // The slice declares `uptimeAnswers` itself, so the answers are set after it
  // runs: model `a/m1` answered twice, chain `chain` once out of two.
  vm.runInContext(`uptimeAnswers = {
    models: { "a/m1": { percent: 100, percent24h: 100, percent1h: 100, ok: 2, total: 2, cells24h: [{ t: "2026-11-26T10:00:00", percent: 100, ok: 2, total: 2 }], cells1h: [{ t: "2026-11-26T10:55:00", percent: 100, ok: 2, total: 2 }] } },
    chains: { chain: { percent: 50, percent24h: 50, percent1h: 0, ok: 1, total: 2, cells24h: [{ t: "2026-11-26T11:00:00", percent: 50, ok: 1, total: 2 }], cells1h: [{ t: "2026-11-26T10:55:00", percent: null, ok: 0, total: 0 }] } },
  }`, sandbox)
  vm.runInContext("renderUptimeTab()", sandbox)

  // By providers: a card per scripted provider, ordered by its average uptime.
  const providers = elements["uptime-providers"].innerHTML
  assert.match(providers, />a</)
  assert.match(providers, />b</)
  assert.doesNotMatch(providers, />bare</, "a provider without a script has nothing to draw")
  assert.ok(providers.indexOf(">a<") < providers.indexOf(">b<"), "the better average leads")
  // Inside a provider the models are ordered by their own uptime.
  const cardA = providers.slice(providers.indexOf(">a<"), providers.indexOf(">b<"))
  assert.ok(cardA.indexOf("m1") < cardA.indexOf("low"), "the best model leads its card")
  assert.match(providers, /среднее 59\.5%/, "the card names its average")
  assert.match(providers, /99\.0%/, "the day window is the default")
  assert.match(providers, /unreported/, "provider view retains catalog models without uptime")
  assert.match(providers, /нет данных/, "unreported catalog models are explicitly marked")
  assert.match(providers, /catalog-only/, "the provider view is the whole catalog, not the selection")
  assert.doesNotMatch(providers, /dropped/, "a model the provider no longer serves is not listed")
  assert.match(providers, /hand-added/, "a model typed in by hand is listed")
  // The second strip is the proxy's own answers: only where there are some.
  assert.match(providers, /uptime-strip-answers/, "a model with answers gets a second strip")
  // Both strips carry their name, or the second one reads as more of the first.
  assert.match(providers, /uptime-strip-tag">Внешний</, "the script strip is labelled")
  assert.match(providers, /ответы 100\.0%/, "the answers number is shown next to the script's")
  const rowUnreported = providers.slice(providers.indexOf("unreported"), providers.indexOf("catalog-only"))
  assert.doesNotMatch(rowUnreported, /uptime-strip-answers/, "no answers, no second strip")
  assert.match(elements["uptime-tab-window"].innerHTML, /data-uptime-tab-window="1h"/, "two windows bring the switch")

  // By models: added models and chains with a number, best first, no holes.
  const models = elements["uptime-models"].innerHTML
  assert.match(models, /uptime-strip-tag">ответы</, "the proxy's strip is labelled")
  assert.match(models, /uptime-strip-tag">Внешний</, "the script's strip is labelled in the models view too")
  assert.match(models, /a\/m1/)
  assert.match(models, /b\/m2/)
  assert.match(models, /chain/, "a chain with live members stays")
  assert.doesNotMatch(models, /dead/, "a chain with nothing to report is not drawn")
  assert.doesNotMatch(models, /c\/m3/, "a model without uptime is not drawn")
  assert.doesNotMatch(models, /нет данных/, "no placeholder rows in the models view")
  assert.doesNotMatch(models, /максимум|среднее/, "the plain chain names no aggregation mode")
  assert.ok(models.indexOf("a/m1") < models.indexOf("b/m2"), "the highest uptime leads")
  // A chain's second strip is the chain's own answers, not its members'.
  assert.match(models, /ответы 50\.0%/, "the chain shows its own answer rate")
  assert.doesNotMatch(models, /no-such-model/, "the provider's whole catalog is not the list")

  // A chain row unfolds to its own upstream models, each with its own uptime
  // strips and answers; the expansion survives a redraw and folds back.
  assert.match(models, /data-uptime-chain-toggle="chain"/, "a chain can be unfolded")
  assert.match(models, /class="uptime-row-head uptime-row-toggle"/)
  assert.doesNotMatch(models, /uptime-chain-members/, "members stay out of the DOM until unfolded")
  vm.runInContext("toggleUptimeChain('chain')", sandbox)
  const expanded = elements["uptime-models"].innerHTML
  assert.match(expanded, /data-uptime-chain-toggle="chain" aria-expanded="true"/)
  const detail = expanded.slice(expanded.indexOf("uptime-chain-members"))
  assert.match(detail, /a\/m1/)
  assert.match(detail, /b\/m2/)
  assert.ok(detail.indexOf("a\/m1") < detail.indexOf("b\/m2"), "members follow chain priority")
  assert.match(detail, /99\.0%/, "the first member keeps its own uptime")
  assert.match(detail, /40\.0%/, "the second member keeps its own uptime")
  assert.match(detail, /uptime-strip-answers/, "the member keeps its own answers strip")
  assert.doesNotMatch(detail, /c\/m3/, "a member with no data is left out, like a top-level model")
  vm.runInContext("renderUptimeTab()", sandbox)
  assert.match(elements["uptime-models"].innerHTML, /uptime-chain-members/, "the expansion persists")
  vm.runInContext("toggleUptimeChain('chain')", sandbox)
  assert.match(elements["uptime-models"].innerHTML, /data-uptime-chain-toggle="chain" aria-expanded="false"/)
  assert.doesNotMatch(elements["uptime-models"].innerHTML, /uptime-chain-members/, "folding closes the detail")

  // A chain whose members all lack data has nothing to unfold: no chevron.
  vm.runInContext(`cfg.models.bare = { upstreams: [{ provider: "c", model: "m3" }] }`, sandbox)
  vm.runInContext("uptimeAnswers.chains.bare = { percent: 80, percent24h: 80, ok: 4, total: 5 }", sandbox)
  vm.runInContext("renderUptimeTab()", sandbox)
  assert.match(elements["uptime-models"].innerHTML, /bare/)
  assert.doesNotMatch(elements["uptime-models"].innerHTML, /data-uptime-chain-toggle="bare"/, "no dead chevron without members to show")
  vm.runInContext("delete cfg.models.bare; delete uptimeAnswers.chains.bare", sandbox)

  // The switch redraws with the hour numbers, and it moves the answers strip
  // too: a five-minute slot without traffic is a grey box, not a red one.
  vm.runInContext("uptimeTabWindow = '1h'", sandbox)
  vm.runInContext("renderUptimeTab()", sandbox)
  assert.match(elements["uptime-providers"].innerHTML, /100\.0%/)
  assert.match(elements["uptime-models"].innerHTML, /100\.0%/)
  assert.match(elements["uptime-models"].innerHTML, /uptime-cell empty/, "an empty slot is grey")
  assert.match(elements["uptime-providers"].innerHTML, /ответы 100\.0%/, "the answers number follows the window")

  // The setting turns the chain into the average of its members.
  sandbox.appSettings = () => ({ uptimeChainAverage: true })
  vm.runInContext("uptimeTabWindow = '24h'", sandbox)
  vm.runInContext("renderUptimeTab()", sandbox)
  assert.match(elements["uptime-models"].innerHTML, /среднее/)
  assert.match(elements["uptime-models"].innerHTML, /69\.5%/, "(99 + 40) / 2")

  // Search and the provider filter narrow both views.
  vm.runInContext("uptimeQuery = 'm2'", sandbox)
  vm.runInContext("renderUptimeTab()", sandbox)
  assert.match(elements["uptime-models"].innerHTML, /b\/m2/)
  assert.doesNotMatch(elements["uptime-models"].innerHTML, /a\/m1/)
  vm.runInContext("uptimeQuery = ''", sandbox)
  vm.runInContext("uptimeFilterProviders.clear(); uptimeFilterProviders.add('b')", sandbox)
  vm.runInContext("renderUptimeTab()", sandbox)
  assert.doesNotMatch(elements["uptime-models"].innerHTML, /a\/m1/, "a provider filter drops the other provider's models")
  assert.match(elements["uptime-models"].innerHTML, /b\/m2/)
  assert.doesNotMatch(elements["uptime-providers"].innerHTML, />a</, "and drops its card")

  // A threshold keeps only what passes it, in the chosen direction.
  vm.runInContext("uptimeFilterProviders.clear()", sandbox)
  vm.runInContext("uptimeFilterThreshold = 50; uptimeFilterDirection = 'below'", sandbox)
  vm.runInContext("renderUptimeTab()", sandbox)
  assert.match(elements["uptime-models"].innerHTML, /b\/m2/, "40% is below 50")
  assert.doesNotMatch(elements["uptime-models"].innerHTML, /a\/m1/, "99% is not")
  // The card keeps the models that pass, so the 20% model holds it on screen
  // even though the provider's average is over 50%.
  assert.match(elements["uptime-providers"].innerHTML, />a</)
  assert.match(elements["uptime-providers"].innerHTML, /low/)
  assert.doesNotMatch(elements["uptime-providers"].innerHTML, /m1/, "the passing models stay, the rest go")
  vm.runInContext("uptimeFilterDirection = 'above'", sandbox)
  vm.runInContext("renderUptimeTab()", sandbox)
  assert.match(elements["uptime-models"].innerHTML, /a\/m1/)
  assert.doesNotMatch(elements["uptime-models"].innerHTML, /b\/m2/)
  assert.doesNotMatch(elements["uptime-providers"].innerHTML, /m2/, "a provider whose models all fail is gone")
  vm.runInContext("uptimeFilterThreshold = null", sandbox)
  vm.runInContext("renderUptimeTab()", sandbox)
  assert.match(elements["uptime-providers"].innerHTML, /m1/, "no threshold shows everything again")

  // The provider card folds its models away, and the choice survives a redraw.
  vm.runInContext("toggleUptimeProvider('b')", sandbox)
  const folded = elements["uptime-providers"].innerHTML.split(">b<")[1]
  assert.match(folded, /class="token-bars" hidden/, "a folded card hides its bars")
  assert.match(elements["uptime-providers"].innerHTML, /aria-expanded="false"/)
  vm.runInContext("renderUptimeTab()", sandbox)
  assert.match(elements["uptime-providers"].innerHTML, /class="token-bars" hidden/, "the fold persists")
  vm.runInContext("toggleUptimeProvider('b')", sandbox)
  assert.doesNotMatch(elements["uptime-providers"].innerHTML.split(">b<")[1], /class="token-bars" hidden/)

  // The counter is gone: the filter bar shows no "N из M". ("из" now appears
  // only inside the answers tooltip, which is a different thing.)
  assert.equal(elements["uptime-count"], undefined, "no counter element is written")
})

test("the uptime filter menu pages providers and offers an uptime threshold", () => {
  const uptime = readFileSync(new URL("js/uptime.js", FRONTEND), "utf8")
  const facets = readFileSync(new URL("js/facets.js", FRONTEND), "utf8")
  // The tab's own filter spec, rendered by the shared flyout.
  const source = uptime.slice(uptime.indexOf("function uptimeFilterEntries"), uptime.indexOf('bindSearchField({'))
  const names = Array.from({ length: 14 }, (_, i) => `p${String(i).padStart(2, "0")}`)
  const sandbox = {
    esc: (s) => String(s ?? ""),
    uptimeProviders: () => names,
    uptimeFilterProviders: new Set(),
    uptimeFilterProviderDraft: new Set(),
    uptimeFilterThreshold: null,
    uptimeThresholdValue: 50,
    uptimeFilterDirection: "below",
    UPTIME_FILTER_PAGE_SIZE: 10,
    renderUptimeTab() {},
    $: () => ({ querySelectorAll: () => [] }),
  }
  vm.createContext(sandbox)
  vm.runInContext(facets.slice(0, facets.indexOf("/// Mark a filter button")), sandbox)
  vm.runInContext(facets.slice(facets.indexOf("function renderFacetMenu")), sandbox)
  vm.runInContext(source + "\nthis.spec = uptimeFilterSpec", sandbox)
  const state = { view: "providers", page: { providers: 0, threshold: 0 }, query: { providers: "", threshold: "" }, open: { providers: false, threshold: false } }
  const menu = { innerHTML: "", className: "", querySelectorAll: () => [], querySelector: () => null }
  const refresh = () => {}
  const spec = sandbox.spec()
  vm.runInContext("(menu, spec, state, refresh) => renderFacetMenu(menu, spec, state, refresh)", sandbox)(menu, spec, state, refresh)
  assert.match(menu.innerHTML, /data-facet-view="providers"/)
  assert.match(menu.innerHTML, /Порог аптайма/, "the threshold has its own tab")
  // Ten providers per page, so the pager is real with fourteen of them.
  assert.equal([...menu.innerHTML.matchAll(/data-tip="p\d\d"/g)].length, 10, "a page of ten providers")
  assert.match(menu.innerHTML, /data-facet-page="1"/)
  assert.match(menu.innerHTML, /data-facet-search/, "the provider list can be searched")

  // The threshold tab is a custom panel: slider, direction choices, off switch.
  state.view = "threshold"
  vm.runInContext("(menu, spec, state, refresh) => renderFacetMenu(menu, spec, state, refresh)", sandbox)(menu, spec, state, refresh)
  assert.match(menu.innerHTML, /type="range" min="0" max="100" step="10"/)
  assert.match(menu.innerHTML, /data-uptime-direction="above"/)
  assert.match(menu.innerHTML, /data-uptime-direction="below"/)
  assert.match(menu.innerHTML, /data-uptime-threshold-off/)

  // Dragging the slider only moves its own label; the filter is applied when
  // the pointer is released, so the tab is not rebuilt on every pixel.
  let redraws = 0
  let refreshes = 0
  const slider = { value: "50", listeners: {}, addEventListener(type, handler) { this.listeners[type] = handler } }
  const head = { textContent: "" }
  const direction = { dataset: { uptimeDirection: "below" }, classList: { toggle() {}, remove() {} }, setAttribute() {} }
  const off = { classList: { toggle() {}, remove() {}, add() {} }, setAttribute() {} }
  menu.querySelector = (selector) => (selector === ".uptime-threshold-slider" ? slider : selector === ".uptime-threshold-head b" ? head : null)
  menu.querySelectorAll = (selector) => (selector === "[data-uptime-direction]" ? [direction] : selector === "[data-uptime-threshold-off]" ? [off] : [])
  sandbox.renderUptimeTab = () => { redraws++ }
  spec.groups[1].wire(menu, () => { refreshes++ })
  slider.listeners.input({ target: { value: "80" } })
  assert.equal(sandbox.uptimeFilterThreshold, null, "dragging does not apply the threshold")
  assert.equal(sandbox.uptimeThresholdValue, 80, "the slider position is kept")
  assert.equal(redraws, 0, "no redraw while dragging")
  assert.equal(head.textContent, "80%", "the label follows the drag")
  slider.listeners.change({ target: { value: "80" } })
  assert.equal(sandbox.uptimeFilterThreshold, 80, "releasing applies it")
  assert.equal(redraws, 1, "one redraw per release")
  off.onclick()
  assert.equal(sandbox.uptimeFilterThreshold, null, "the off switch clears it")
  assert.equal(refreshes, 1, "and the menu is redrawn")
})

test("changing the auth token saves under the old token, then switches", async () => {
  // The token form used to swap the local token before the PUT, so the save
  // itself returned 401 and every request after it did too. The save must go
  // out with the token the server still knows.
  const source = scripts.slice(
    scripts.indexOf("let pendingAuth = null"),
    scripts.indexOf("function modelHasLocalReference"),
  )
  const requests = []
  let saved = 0
  let savePromise = Promise.resolve()
  const sandbox = {
    cfg: { authToken: "", authTokenConfigured: true, models: {} },
    token: "old",
    localStorage: { items: {}, setItem(k, v) { this.items[k] = v }, getItem(k) { return this.items[k] ?? null } },
    api: async (path, opts) => {
      requests.push({ path, auth: sandbox.token, body: JSON.parse(opts.body) })
      return { ok: sandbox.nextSaveOk !== false, status: 200, json: async () => ({}) }
    },
    renderSettings() { saved++ },
    flash() {},
    debugLog() {},
    $: () => ({}),
    // Stands in for the debounced save: one PUT, then the settle call.
    save() {
      savePromise = (async () => {
        const r = await sandbox.api("/api/config", { method: "PUT", body: JSON.stringify(sandbox.cfg) })
        sandbox.settlePendingAuth(r.ok)
      })()
    },
  }
  vm.createContext(sandbox)
  vm.runInContext(source + "\nthis.setAuthToken = setAuthToken; this.settlePendingAuth = settlePendingAuth", sandbox)
  vm.runInContext("setAuthToken('new')", sandbox)

  await savePromise
  assert.equal(requests.length, 1)
  assert.equal(requests[0].auth, "old", "the PUT uses the token the server still accepts")
  assert.equal(requests[0].body.authToken, "new", "the config carries the new token")
  assert.equal(sandbox.token, "new", "a successful save switches the GUI token")
  assert.equal(sandbox.localStorage.items.pp_token, "new")
  assert.equal(sandbox.cfg.authToken, "", "the saved token is no longer echoed in the field")
  assert.equal(sandbox.cfg.authTokenConfigured, true)

  // A rejected save must not leave the GUI claiming the token changed.
  sandbox.cfg = { authToken: "", authTokenConfigured: true, models: {} }
  sandbox.token = "old"
  sandbox.nextSaveOk = false
  vm.runInContext("setAuthToken('never-saved')", sandbox)
  await savePromise
  assert.equal(sandbox.token, "old", "a failed save keeps the working token")
  assert.equal(sandbox.cfg.authTokenConfigured, true, "the field falls back to 'token configured'")
  assert.equal(saved, 2, "the form is re-rendered after the save and after the failure")
})

test("the settings token field goes through the deferred save", () => {
  const providers = readFileSync(new URL("js/providers.js", FRONTEND), "utf8")
  const handler = providers.slice(providers.indexOf('$("s-auth").onchange'), providers.indexOf('$("u-session-search").oninput'))
  assert.match(handler, /setAuthToken\(/, "the field must not swap the token itself")
  assert.doesNotMatch(handler, /localStorage\.setItem/, "the token switch happens only after a successful save")
})

test("provider and model rows show tokens per second from their own stream time", () => {
  const usage = readFileSync(new URL("js/usage.js", FRONTEND), "utf8")
  const source = usage.slice(usage.indexOf("function usageCompactTable"), usage.indexOf("function usageTable(obj"))
  const table = (obj) => {
    const sandbox = {
      esc: (s) => String(s ?? ""),
      fmtNum: (n) => String(n ?? 0),
      fmtTok: (n) => String(n ?? 0),
      problemColor: () => "green",
      fmtSpeed: (tokens, ms) => {
        const seconds = (Number(ms) || 0) / 1000
        return seconds > 0 ? ((Number(tokens) || 0) / seconds).toFixed(1) : "-"
      },
    }
    vm.createContext(sandbox)
    vm.runInContext(source, sandbox)
    return vm.runInContext(`usageCompactTable(${JSON.stringify(obj)})`, sandbox)
  }
  const html = table({
    fast: { requests: 2, ok: 2, tokensIn: 100, tokensOut: 500, streamMs: 1000 },
    never: { requests: 1, ok: 1, tokensIn: 10, tokensOut: 0 },
  })
  assert.match(html, /<th>Запросы<\/th><th>Ток\/с<\/th>/, "speed follows the request count")
  assert.match(html, /500\.0\/с/, "speed is output tokens over that row's stream time")
  // A row that never streamed shows a dash rather than a misleading 0.0.
  assert.match(html, /<td class="muted">-<\/td>/)
})

test("usage provider tables search related providers, models and chains", () => {
  const usage = readFileSync(new URL("js/usage.js", FRONTEND), "utf8")
  const source = usage.slice(usage.indexOf("function usageSearchRows"), usage.indexOf("let usageTableQuery"))
  const sandbox = { Object, String }
  vm.createContext(sandbox)
  vm.runInContext(source, sandbox)
  const result = vm.runInContext(`usageSearchRows("p2", {
    providers: { p1: { requests: 2 }, p2: { requests: 1 } },
    models: { "p1/m1": { requests: 2 }, "p2/m2": { requests: 1 } },
    chains: { alpha: { upstreams: [{provider: "p1", model: "m1"}, {provider: "p2", model: "m2"}] }, beta: { upstreams: [{provider: "p1", model: "m1"}] } }
  })`, sandbox)
  assert.deepEqual(JSON.parse(JSON.stringify(result.providers.map((row) => row.name))), ["p1", "p2"])
  assert.deepEqual(JSON.parse(JSON.stringify(result.models.map((row) => row.name))), ["p1/m1", "p2/m2"])
  assert.deepEqual(JSON.parse(JSON.stringify(result.chains.map((row) => row.name))), ["alpha"])
  const queryModel = vm.runInContext(`usageSearchRows("m2", { providers: { p2: {} }, models: { "p2/m2": {} }, chains: { alpha: { upstreams: [{provider: "p2", model: "m2"}] }, beta: { upstreams: [] } } })`, sandbox)
  assert.deepEqual(JSON.parse(JSON.stringify(queryModel.chains.map((row) => row.name))), ["alpha"])
})

test("usage provider tables share one sort state and sort tokens by input only", () => {
  const usage = readFileSync(new URL("js/usage.js", FRONTEND), "utf8")
  const source = usage.slice(usage.indexOf("let usageTableQuery"), usage.indexOf("function renderUsageTables"))
  const sandbox = { Object }
  vm.createContext(sandbox)
  vm.runInContext(source, sandbox)
  const names = (key, dir) => vm.runInContext(`
    usageTableSort = { key: "${key}", dir: ${dir} }
    usageTableSortRows([
      { name: "a", stat: { requests: 5, tokensIn: 10, tokensOut: 900 } },
      { name: "b", stat: { requests: 5, tokensIn: 50, tokensOut: 0 } },
    ]).map((row) => row.name)`, sandbox)
  assert.deepEqual(JSON.parse(JSON.stringify(names("tokensIn", -1))), ["b", "a"], "a huge output count must not lift the row")
  assert.deepEqual(JSON.parse(JSON.stringify(names("tokensIn", 1))), ["a", "b"])
  assert.deepEqual(JSON.parse(JSON.stringify(names("name", 1))), ["a", "b"])
})

test("the provider-chain filter offers only names the tables can show", () => {
  const usage = readFileSync(new URL("js/usage.js", FRONTEND), "utf8")
  const source = usage.slice(usage.indexOf("function usageSearchRows"), usage.indexOf("function usageCompactTable"))
  const sandbox = { Object }
  vm.createContext(sandbox)
  vm.runInContext(source, sandbox)
  const result = vm.runInContext(`
    usageTableContext = {
      day: {
        providers: { live: { requests: 1, ok: 1 }, idle: {} },
        models: { "live/m1": { requests: 1, ok: 1 }, "idle/m2": {} },
      },
      chains: {
        used: { upstreams: [{ provider: "live", model: "m1" }] },
        unused: { upstreams: [] },
      },
      chainStats: { used: { requests: 1, ok: 1 }, unused: {} },
    };
    ({
      providers: usageFilterEntries("providers").map((entry) => entry.value),
      chains: usageFilterEntries("chains").map((entry) => entry.value),
    })`, sandbox)
  assert.deepEqual(JSON.parse(JSON.stringify(result.providers)), ["live"])
  assert.deepEqual(JSON.parse(JSON.stringify(result.chains)), ["used"])
})

test("provider tables carry the shared search and filter controls", () => {
  assert.match(indexHtml, /id="u-provider-tables-search"/)
  assert.match(indexHtml, /id="u-provider-tables-filter"/)
  assert.match(indexHtml, /id="u-provider-tables-clear"/)
  assert.match(indexHtml, /id="u-chains"/)
  const usage = readFileSync(new URL("js/usage.js", FRONTEND), "utf8")
  assert.match(usage, /usageTableSort/)
  assert.match(usage, /data-usage-sort=/)
})

test("usage chains aggregate their upstream model statistics", () => {
  const usage = readFileSync(new URL("js/usage.js", FRONTEND), "utf8")
  const source = usage.slice(usage.indexOf("function usageChainStats"), usage.indexOf("let usageTableQuery"))
  const sandbox = { Object }
  vm.createContext(sandbox)
  vm.runInContext(source, sandbox)
  const result = vm.runInContext(`usageChainStats({
    main: { upstreams: [{provider: "p1", model: "m1"}, {provider: "p2", model: "m2"}] },
    empty: { upstreams: [] }
  }, {
    "p1/m1": { requests: 2, ok: 2, tokensIn: 10, tokensOut: 30, streamMs: 1000 },
    "p2/m2": { requests: 1, errors: 1, tokensIn: 5, tokensOut: 0, streamMs: 0 }
  })`, sandbox)
  assert.deepEqual(JSON.parse(JSON.stringify(result.main)), {
    requests: 3, ok: 2, limits: 0, errors: 1, tokensIn: 15, tokensOut: 30, streamMs: 1000,
  })
  assert.deepEqual(JSON.parse(JSON.stringify(result.empty)), {
    requests: 0, ok: 0, limits: 0, errors: 0, tokensIn: 0, tokensOut: 0, streamMs: 0,
  })
})

test("each chain counts only its own attempts, not every chain sharing a model", () => {
  const usage = readFileSync(new URL("js/usage.js", FRONTEND), "utf8")
  const statsSource = usage.slice(usage.indexOf("function usageChainStats"), usage.indexOf("// Chains that were actually called"))
  const workSource = usage.slice(usage.indexOf("function usageChainWork"), usage.indexOf("// How one chain link"))
  const sandbox = { Object, Map }
  vm.createContext(sandbox)
  vm.runInContext(statsSource, sandbox)
  vm.runInContext(workSource, sandbox)
  const chains = {
    a: { upstreams: [{ provider: "p", model: "shared" }, { provider: "q", model: "only" }] },
    b: { upstreams: [{ provider: "p", model: "shared" }] },
  }
  const models = { "p/shared": { requests: 9, ok: 8, limits: 1 }, "q/only": { requests: 1, ok: 1 } }
  // The backend counts attempts by the chain alias that made them, so both
  // chains listing p/shared keep separate rows.
  const chainUsage = {
    a: { requests: 2, ok: 1, limits: 1, errors: 0, tokensIn: 5, tokensOut: 7, streamMs: 100 },
    b: { requests: 8, ok: 8, limits: 0, errors: 0, tokensIn: 40, tokensOut: 60, streamMs: 900 },
  }
  const stats = vm.runInContext(`usageChainStats(${JSON.stringify(chains)}, ${JSON.stringify(models)}, ${JSON.stringify(chainUsage)})`, sandbox)
  assert.equal(stats.a.requests, 2)
  assert.equal(stats.a.limits, 1)
  assert.equal(stats.b.requests, 8)
  assert.equal(stats.b.ok, 8)
  const rows = vm.runInContext(`usageChainWork(${JSON.stringify(chains)}, ${JSON.stringify(models)}, [], ${JSON.stringify(chainUsage)})`, sandbox)
  assert.deepEqual(
    JSON.parse(JSON.stringify(rows.map((r) => [r.name, r.requests, r.ok, r.limits, r.errors]))),
    [["b", 8, 8, 0, 0], ["a", 2, 1, 1, 0]],
  )
  // A snapshot with per-chain tracking but no row for this chain must show
  // nothing rather than falling back to the shared upstream totals.
  const trackedRows = vm.runInContext(`usageChainWork(${JSON.stringify(chains)}, ${JSON.stringify(models)}, [], {}, true)`, sandbox)
  assert.deepEqual(JSON.parse(JSON.stringify(trackedRows)), [])
  const trackedStats = vm.runInContext(`usageChainStats(${JSON.stringify(chains)}, ${JSON.stringify(models)}, {}, true)`, sandbox)
  assert.equal(trackedStats.a.requests, 0)
  // A day saved before per-chain counters existed still falls back to summing
  // its upstream models, so old history stays readable.
  const legacy = vm.runInContext(`usageChainStats(${JSON.stringify(chains)}, ${JSON.stringify(models)})`, sandbox)
  assert.equal(legacy.a.requests, 10)
  assert.equal(legacy.b.requests, 9)
  const legacyRows = vm.runInContext(`usageChainWork(${JSON.stringify(chains)}, ${JSON.stringify(models)}, [])`, sandbox)
  assert.equal(legacyRows.find((r) => r.name === "b").requests, 9)
})

test("chain link status marks only the last-answering model active", () => {
  const usage = readFileSync(new URL("js/usage.js", FRONTEND), "utf8")
  const source = usage.slice(usage.indexOf("function usageUpstreamState"), usage.indexOf("// The open rows"))
  const sandbox = { Date }
  vm.createContext(sandbox)
  vm.runInContext(source, sandbox)
  const state = (stat, opts) => vm.runInContext(`usageUpstreamState(${JSON.stringify(stat)}, ${JSON.stringify(opts)})`, sandbox)
  // Only the link the proxy picked last is active; earlier successes are reserve.
  assert.equal(state({ requests: 5, ok: 4, errors: 1 }, { active: true, now: 0 }).kind, "working")
  assert.equal(state({ requests: 5, ok: 4, errors: 1 }, { active: true, now: 0 }).label, "активна")
  assert.equal(state({ requests: 5, ok: 4, errors: 1 }, { now: 0 }).kind, "reserve")
  assert.equal(state({ requests: 5, ok: 4, errors: 1 }, { now: 0 }).label, "в резерве")
  // A cooldown wins even over active: the proxy is skipping the link right now.
  const paused = state({ requests: 1, limits: 1 }, { active: true, cooldownUntil: 5000, now: 1000 })
  assert.equal(paused.kind, "limit")
  assert.match(paused.label, /^пауза до /)
  assert.equal(state({ requests: 1, limits: 1 }, { now: 0 }).kind, "limit")
  assert.equal(state({ requests: 1, errors: 1 }, { now: 0 }).kind, "error")
  assert.equal(state({}, { available: false, now: 0 }).label, "недоступна")
  assert.equal(state({}, { now: 0 }).label, "нет запросов")
  assert.equal(state({ requests: 2 }, { now: 0 }).label, "без ответа")
})

test("a chain highlights the last-answering model and treats the rest as reserve", () => {
  const usage = readFileSync(new URL("js/usage.js", FRONTEND), "utf8")
  const workSource = usage.slice(usage.indexOf("function usageChainWork"), usage.indexOf("// How one chain link"))
  const sandbox = { Object, Map }
  vm.createContext(sandbox)
  vm.runInContext(workSource, sandbox)
  const chains = {
    main: { upstreams: [{ provider: "p1", model: "m1" }, { provider: "p2", model: "m2" }] },
    guessed: { upstreams: [{ provider: "p1", model: "m1" }, { provider: "p2", model: "m2" }] },
  }
  const models = {
    "p1/m1": { requests: 10, ok: 9 },
    "p2/m2": { requests: 2, ok: 2 },
  }
  const chainUsage = {
    main: { requests: 3, ok: 3 },
    guessed: { requests: 3, ok: 3 },
  }
  // The backend records which link answered last; it need not be the busiest.
  const recorded = vm.runInContext(`usageChainWork(${JSON.stringify(chains)}, ${JSON.stringify(models)}, [], ${JSON.stringify(chainUsage)}, true, {
    main: { provider: "p2", model: "m2", at: 1000 },
  })`, sandbox)
  const main = recorded.find((row) => row.name === "main")
  assert.deepEqual(JSON.parse(JSON.stringify(main.active)), { provider: "p2", model: "m2", at: 1000 })
  // Without recorded active info (older snapshots) the most successful link is guessed.
  const guessed = vm.runInContext(`usageChainWork(${JSON.stringify(chains)}, ${JSON.stringify(models)}, [], ${JSON.stringify(chainUsage)}, true, null)`, sandbox)
  assert.deepEqual(JSON.parse(JSON.stringify(guessed.find((row) => row.name === "guessed").active)), { provider: "p1", model: "m1", at: 0 })
  // A chain whose attempts all failed has no active link.
  const failed = vm.runInContext(`usageChainWork({ x: { upstreams: [{ provider: "p", model: "m" }] } }, {}, [], { x: { requests: 1, errors: 1 } }, true, {})`, sandbox)
  assert.equal(failed[0].active, null)
})

test("used chains expand to show which models work and how they fail", () => {
  const usage = readFileSync(new URL("js/usage.js", FRONTEND), "utf8")
  const source = usage.slice(usage.indexOf("function usageChainWork"), usage.indexOf("let usageTableQuery"))
  const nodes = {
    "u-chain-work": { innerHTML: "", onclick: null },
    "u-chain-work-count": { textContent: "" },
  }
  const sandbox = {
    Object, Date, Set, Map,
    cfg: {
      models: {
        main: { upstreams: [{ provider: "p1", model: "m1" }, { provider: "p2", model: "m2" }, { provider: "p4", model: "m4" }, { provider: "p5", model: "m5" }] },
        idle: { upstreams: [{ provider: "p3", model: "m3" }] },
      },
      providers: { p4: { modelAvailability: { m4: { available: false } } } },
    },
    fmtNum: (n) => String(n ?? 0),
    esc: (s) => String(s ?? ""),
    plural: (n, one, few, many) => `${n} ${n % 10 === 1 && n % 100 !== 11 ? one : n % 10 > 1 && n % 10 < 5 && (n % 100 < 10 || n % 100 > 20) ? few : many}`,
    problemColor: () => "green",
    $: (id) => nodes[id],
  }
  vm.createContext(sandbox)
  vm.runInContext(source, sandbox)
  vm.runInContext(`renderUsageChainWork({
    models: {
      "p1/m1": { requests: 3, ok: 2, errors: 1 },
      "p2/m2": { requests: 1, limits: 1 },
      "p3/m3": { requests: 0 },
      "p4/m4": { requests: 1, errors: 1 },
      "p5/m5": { requests: 4, ok: 3, errors: 1 },
    },
    chains: { main: { requests: 9, ok: 5, limits: 1, errors: 3 } },
    chainsVersion: 1,
    chainActive: { main: { provider: "p1", model: "m1", at: 0 } },
    cooldowns: [],
  })`, sandbox)
  const markup = nodes["u-chain-work"].innerHTML
  assert.equal(nodes["u-chain-work-count"].textContent, "1 цепочка")
  assert.match(markup, /data-chain-work="main"/)
  assert.match(markup, /aria-expanded="false"/)
  assert.match(markup, /chain-work-detail" hidden/)
  assert.match(markup, /chain-work-state is-working">активна</, "the last-answering link is marked active")
  assert.match(markup, /chain-work-state is-limit">лимит</, "another link that only hit a limit is not active")
  assert.match(markup, /chain-work-state is-error">недоступна</, "a checked-unavailable upstream is called out")
  assert.match(markup, /chain-work-state is-reserve">в резерве</, "a link that also answered today is reserve, not active")
  assert.match(markup, /class="chain-work-active"[^>]*>активна: p1\/m1</, "the collapsed row names the active model")
  assert.match(markup, /3 запросов · 2 успешно · 0 лимитов · 1 ошибок/, "failure counts live in the detail")
  assert.match(markup, /1 запросов · 0 успешно · 1 лимитов · 0 ошибок/)
  assert.match(markup, /1 запросов · 0 успешно · 0 лимитов · 1 ошибок/)
  assert.doesNotMatch(markup, /data-chain-work="idle"/, "a chain with no traffic is not listed")

  // A click opens the row and remembers it for the next poll render.
  const detail = { hidden: true }
  const classes = new Set()
  const row = {
    dataset: { chainWork: "main" },
    classList: { contains: (name) => classes.has(name), toggle: (name, on) => (on ? classes.add(name) : classes.delete(name)) },
    querySelector: () => detail,
  }
  const attrs = {}
  const button = { closest: (sel) => (sel === ".chain-work-row" ? row : null), setAttribute: (k, v) => (attrs[k] = v) }
  nodes["u-chain-work"].onclick({ target: { closest: (sel) => (sel === "[data-chain-work-toggle]" ? button : null) } })
  assert.equal(attrs["aria-expanded"], "true")
  assert.equal(detail.hidden, false)
  assert.equal(vm.runInContext("usageChainExpanded.has('main')", sandbox), true)

  // The row header shows the chain's own attempt count, not the upstream sum,
  // and a chain with no successful answer says so instead of naming an active model.
  vm.runInContext(`renderUsageChainWork({
    models: { "p1/m1": { requests: 9, limits: 9 } },
    chains: { main: { requests: 1, ok: 0, limits: 1, errors: 0 } },
    chainsVersion: 1,
    chainActive: {},
    cooldowns: [],
  })`, sandbox)
  const own = nodes["u-chain-work"].innerHTML
  assert.match(own, /chain-work-meta">1 зап\./)
  assert.doesNotMatch(own, /chain-work-meta">9 зап/)
  assert.match(own, /chain-work-active is-empty/)
  assert.match(own, /chain-work-state is-limit">лимит</, "a link that only hit a limit is not active")

  // The overview markup carries both containers, and the report renders them.
  assert.match(indexHtml, /id="u-chain-work"/)
  assert.match(indexHtml, /id="u-chain-work-count"/)
  const report = usage.slice(usage.indexOf("function renderUsageReport"), usage.indexOf("// The 3-second poll"))
  assert.match(report, /renderUsageChainWork\(u\)/)
})

test("the images panel has two separate last-model cards and no history table", () => {
  assert.doesNotMatch(indexHtml, /u-image-recent/, "the mixed block is gone")
  assert.doesNotMatch(indexHtml, /id="u-images"/, "the history table is gone")
  assert.match(indexHtml, /id="u-image-last-generate"/)
  assert.match(indexHtml, /id="u-image-last-edit"/)
  const usage = readFileSync(new URL("js/usage.js", FRONTEND), "utf8")
  const drawer = usage.slice(usage.indexOf('$("u-image-last-generate")'), usage.indexOf("// The 3-second poll"))
  assert.match(drawer, /Последняя модель для генерации/)
  assert.match(drawer, /Последняя модель для редактирования/)
  assert.doesNotMatch(drawer, /recentImages/, "the history list is not rendered")
  // The two cards sit on one row when there is room and stack when there is not.
  assert.match(styles, /\.last-models \{[^}]*auto-fit/, "the block is responsive")
})

test("saveNow waits for the queued write before it resolves", async () => {
  const core = readFileSync(new URL("js/core.js", FRONTEND), "utf8")
  const source = core.slice(core.indexOf("function saveNow"), core.indexOf("// A save queued"))
  let written = false
  let scheduled = false
  const sandbox = {
    // Stands in for save(): the real one only schedules the debounce.
    save() { scheduled = true },
    saveChain: Promise.resolve(),
    setTimeout,
  }
  vm.createContext(sandbox)
  vm.runInContext(source, sandbox)
  // A write that lands after save() returns, like the debounced PUT.
  sandbox.saveChain = new Promise((resolve) => setTimeout(() => { written = true; resolve() }, 30))
  await vm.runInContext("saveNow()", sandbox)
  assert.equal(scheduled, true, "the save is queued")
  assert.equal(written, true, "the script runs after the catalog is on the server, not before")
})

test("settings split into General, Miscellaneous and folded Advanced", () => {
  const order = [...indexHtml.matchAll(/<h3>([^<]+)<\/h3>/g)].map((m) => m[1])
  // Server and Connection come first as a pair; the request behaviour follows
  // them as one wide block, not a narrow card beside them.
  assert.ok(order.indexOf("Сервер") < order.indexOf("Подключение"), "Server and Connection open the page")
  assert.ok(order.indexOf("Подключение") < order.indexOf("Общее"), "Общее follows the pair")
  const general = indexHtml.slice(indexHtml.indexOf("<h3>Общее</h3>"), indexHtml.indexOf("<h3>Обновления</h3>"))
  assert.match(general, /s-retry-forever/)
  assert.match(
    indexHtml.slice(indexHtml.indexOf("<h3>Общее</h3>") - 200, indexHtml.indexOf("<h3>Общее</h3>")),
    /settings-block wide/,
    "Общее spans the whole page",
  )
  // "Прочее" holds the shortcuts; "Внешний вид и запуск" lost them.
  const misc = indexHtml.slice(indexHtml.indexOf("<h3>Прочее</h3>"), indexHtml.indexOf("<summary>Расширенные настройки</summary>"))
  assert.match(misc, /s-shortcut-wrap/)
  assert.match(misc, /settings-shutdown/, "the exit button lives in «Прочее»")
  const look = indexHtml.slice(indexHtml.indexOf("<h3>Внешний вид и запуск</h3>"), indexHtml.indexOf("<h3>Прочее</h3>"))
  assert.doesNotMatch(look, /s-shortcut-wrap/)
  assert.doesNotMatch(look, /s-uptime-refresh|s-uptime-chain-average/, "uptime moved out of appearance")
  // Uptime is its own card right after «Прочее», not buried in the fold.
  assert.match(misc, /<h3>Аптайм<\/h3>/)
  assert.match(misc, /s-uptime-refresh/)
  assert.match(misc, /s-uptime-chain-average/)
  // Advanced: folded, holds fault protection and import/export.
  const advanced = indexHtml.slice(indexHtml.indexOf("<summary>Расширенные настройки</summary>"), indexHtml.indexOf("<!-- Диалог: токен доступа к прокси"))
  assert.match(advanced, /Защита от сбоев/)
  assert.doesNotMatch(advanced, /s-uptime-refresh|s-uptime-chain-average/, "uptime is not in the fold")
  assert.match(advanced, /config-export/)
  assert.match(advanced, /config-import/)
  const before = indexHtml.slice(indexHtml.indexOf('data-tab="settings"'), indexHtml.indexOf("<summary>Расширенные настройки</summary>"))
  assert.doesNotMatch(before, /Защита от сбоев|config-export/, "the moved groups are only inside the fold")
  // The mirror switch lives in appearance and flips the log layout.
  assert.match(look, /s-logs-reversed/)
})

test("log mirroring flips the card order and swaps pager and search rows", () => {
  const logs = readFileSync(new URL("js/logs.js", FRONTEND), "utf8")
  const render = logs.slice(logs.indexOf("function renderLogs"), logs.indexOf("async function loadOlderLogs"))
  const cards = []
  const line = (n) => `[2026-11-23 10:00:0${n}] p → ответ: p/m [ses:s${n}]`
  const sandbox = {
    LOG_PAGE_SIZE: 50,
    logLines: [line(0), line(1), line(2)],
    logIds: [3, 2, 1],
    logHasMore: false,
    logHasRenderedRecords: false,
    logPage: 0,
    logQuery: "",
    logFilters: new Set(),
    logChatFilters: new Set(),
    logModelFilters: new Set(),
    logSessionTitles: {},
    logReversed: false,
    logFacetDrag: null,
    logFacetDraft: null,
    appSettings: () => ({ logsReversed: false }),
    syncLogFilterButton() {},
    logPageSlice: (lines) => lines,
    logMatches: () => true,
    logType: () => "info",
    logCard: (text) => { cards.push(text); return { dataset: { logLine: text }, getBoundingClientRect: () => ({ bottom: 0, top: 0 }) } },
    logEmpty: () => ({ dataset: {} }),
    $: () => box,
    getComputedStyle: () => ({ overflowY: "auto" }),
    document: { addEventListener() {} },
    Object,
  }
  const box = {
    closest: () => ({ getBoundingClientRect: () => ({ top: 0 }), classList: { toggle() {} }, scrollTop: 0 }),
    getBoundingClientRect: () => ({ top: 0 }),
    querySelectorAll: () => [],
    classList: { toggle() {} },
    scrollTop: 0,
    replaceChildren(...children) { this.children = children },
  }
  vm.createContext(sandbox)
  vm.runInContext(render, sandbox)
  vm.runInContext("renderLogs()", sandbox)
  // The default order: lines arrive newest first and stay that way.
  const shown = () => [...box.children].map((card) => card.dataset.logLine)
  assert.deepEqual(shown(), [line(0), line(1), line(2)])
  assert.doesNotMatch(shown().join(), /за сутки/, "the per-day counter is gone from the pager")
  vm.runInContext("logReversed = true", sandbox)
  vm.runInContext("renderLogs()", sandbox)
  assert.deepEqual(shown(), [line(2), line(1), line(0)], "mirrored: oldest on top")
  // The pager names are direction words now.
  assert.match(logs, />Назад<\/button>/)
  assert.match(logs, />Вперёд<\/button>/)
  assert.doesNotMatch(logs, />Новее<|>Старее</)
})

test("the information group holds logs, statistics and uptime", () => {
  assert.match(indexHtml, /<span>Информация<\/span>/, "the group is renamed")
  assert.doesNotMatch(indexHtml, /Статистика и логи/)
  assert.match(indexHtml, /data-tab="uptime"/)
  const uptime = readFileSync(new URL("js/uptime.js", FRONTEND), "utf8")
  assert.match(uptime, /function renderUptimeTab/, "the tab draws the cached answers")
  assert.doesNotMatch(uptime, /в разработке/, "the placeholder is gone")
  assert.match(indexHtml, /data-uptime-group="providers"/)
  assert.match(indexHtml, /data-uptime-group="models"/)
  // Search is the top row; the two visual grouping tabs follow it.
  const uptimeSection = indexHtml.slice(indexHtml.indexOf('<section data-tab="uptime">'), indexHtml.indexOf('<section data-tab="settings"'))
  assert.ok(uptimeSection.indexOf('id="uptime-search"') < uptimeSection.indexOf('id="uptime-groups"'))
  assert.doesNotMatch(uptimeSection, /uptime-count/, "the result counter is gone")
  assert.match(uptime, /data-uptime-toggle/, "provider headers fold their model list")
  assert.match(uptime, /uptime-threshold-slider/, "the threshold is a slider, not a row of buttons")
  assert.doesNotMatch(uptime, /data-uptime-threshold="\$\{value\}"|UPTIME_THRESHOLDS/, "the five fixed steps are gone")
  // Clearing the search also drops the provider filter and the threshold: one
  // button resets the whole filter bar.
  const clearBlock = uptime.slice(uptime.indexOf('input: "uptime-search"'), uptime.indexOf('onFilter: () =>'))
  assert.match(clearBlock, /uptimeFilterProviders\.clear\(\)/)
  assert.match(clearBlock, /uptimeFilterThreshold = null/)
  assert.match(uptime, /UPTIME_FILTER_PAGE_SIZE = 10/, "provider filtering is paged")
  // Search and filters work in both views, and the window switch sits in the search row.
  for (const id of ["uptime-search", "uptime-search-filter", "uptime-search-clear", "uptime-tab-window"]) {
    assert.match(indexHtml, new RegExp(`id="${id}"`), `${id} must exist`)
  }
  assert.match(uptime, /openFacetMenu\(\$\("uptime-search-filter"\)/, "the filter uses the shared flyout")
})

test("the provider dialog keeps a path to the uptime script so an edited file is re-read", () => {
  const dialog = readFileSync(new URL("js/dialogs-provider.js", FRONTEND), "utf8")
  const htmlBlock = indexHtml.slice(indexHtml.indexOf('id="dlg-provider"'), indexHtml.indexOf('id="dlg-model"'))
  assert.match(htmlBlock, /<details id="dp-more"/, "optional fields fold away")
  // The desktop picker is a button, not a label: a label's file input cannot
  // hand back a path, and without a path an edit on disk stays invisible.
  assert.match(htmlBlock, /id="dp-uptime-pick"/, "the picker is a button")
  // The browser fallback stays rendered (opacity 0): a display:none file input
  // may refuse a programmatic click.
  assert.match(htmlBlock, /id="dp-uptime-file" class="file-pick-input" type="file"/, "the browser fallback is invisible but clickable")
  assert.match(htmlBlock, /id="dp-uptime-reload"/, "the reload icon is present")
  const pickerRow = htmlBlock.slice(htmlBlock.indexOf('class="file-pick"'), htmlBlock.indexOf('</div>', htmlBlock.indexOf('id="dp-uptime-clear"')))
  assert.ok(pickerRow.indexOf('id="dp-uptime-reload"') < pickerRow.indexOf('id="dp-uptime-clear"'), "reload is left of clear")
  assert.doesNotMatch(htmlBlock, /id="dp-uptime"/, "the code textarea is gone")
  // The three required fields stay outside the fold.
  const beforeFold = htmlBlock.slice(0, htmlBlock.indexOf("<details"))
  for (const id of ["dp-name", "dp-url", "dp-key"]) assert.match(beforeFold, new RegExp(`id="${id}"`), `${id} stays visible`)
  assert.match(dialog, /uptimeScriptPath/, "the path is stored next to the text")
  assert.match(dialog, /__TAURI__\?\.dialog/, "the desktop picker asks for a path")
  assert.match(dialog, /read_uptime_file/, "the text comes from the file on disk")
  // The reload icon reads the stored path instead of asking again.
  const reload = dialog.slice(dialog.indexOf('$("dp-uptime-reload").onclick'), dialog.indexOf('$("dp-uptime-clear").onclick'))
  assert.match(reload, /readUptimeFile\(uptimeDraft\.path\)/)
  // Clearing removes all three halves, so no dead button is left behind.
  const clear = dialog.slice(dialog.indexOf('$("dp-uptime-clear").onclick'), dialog.indexOf('$("dp-delete").onclick'))
  assert.match(clear, /uptimeDraft = \{ script: "", file: "", path: "" \}/)
})

test("the config preview shows two rows and hides the toggle when nothing else is left", async () => {
  const providers = readFileSync(new URL("js/providers.js", FRONTEND), "utf8")
  const source = providers.slice(providers.indexOf("const previewEntries = new Map()"), providers.indexOf(" function renderOpenCode() {"))
  const run = (tops, expanded = false) => {
    const chips = tops.map((top) => ({ offsetTop: top, hidden: false }))
    let toggle = null
    const box = {
      querySelectorAll: () => chips,
      querySelector: () => toggle,
      append: (node) => { toggle = node },
    }
    const sandbox = {
      $: () => box,
      esc: (s) => String(s ?? ""),
      previewExpanded: { has: () => expanded, add() {}, delete() {} },
      renderOpenCode() {},
      document: { createElement: () => ({ classList: {}, remove() {} }) },
    }
    vm.createContext(sandbox)
    vm.runInContext(source + "\nthis.fit = fitPreviewRows", sandbox)
    // `previewEntries` lives in the slice, so fill it from inside that context.
    vm.runInContext(`previewEntries.set("oc-preview", ${JSON.stringify(tops.map((_, i) => [`m${i}`, ""]))})`, sandbox)
    vm.runInContext(`fit("oc-preview", ${expanded})`, sandbox)
    return { chips, toggle }
  }
  // Two rows of three: everything fits, no dead "показать ещё".
  const fits = run([0, 0, 0, 40, 40, 40])
  assert.equal(fits.chips.filter((chip) => !chip.hidden).length, 6)
  assert.equal(fits.toggle, null, "no toggle when every chip is already visible")

  // A third row is folded away and the toggle counts only what is hidden.
  const folded = run([0, 0, 0, 40, 40, 40, 80, 80])
  assert.deepEqual(folded.chips.map((chip) => chip.hidden), [false, false, false, false, false, false, true, true])
  assert.match(folded.toggle.innerHTML, /Показать ещё 2/)

  // Expanded means no hidden chips at all; the toggle only collapses.
  const expanded = run([0, 0, 0, 40, 40, 40, 80], true)
  assert.equal(expanded.chips.filter((chip) => chip.hidden).length, 0)
  assert.match(expanded.toggle.innerHTML, /Свернуть/)
})

test("the filter flyout ticks its own filters and the hint sits above the button", () => {
  // `checks` is an array; reading `checks.checked` threw the interface error on
  // every filter open ("checks.checked is not a function"). The shared flyout
  // asks each group for its selected set, so the tag menu only maps entries.
  const tags = readFileSync(new URL("js/tags.js", FRONTEND), "utf8")
  const flyout = tags.slice(tags.indexOf("function openTagFilterMenu"), tags.indexOf("// --- Tag registry dialog"))
  assert.match(flyout, /selected: \(\) => new Set\(checks/, "the ticked set comes from the checked callback")
  assert.doesNotMatch(flyout, /checks\.checked/)

  const core = readFileSync(new URL("js/core.js", FRONTEND), "utf8")
  const hint = core.slice(core.indexOf("function showFieldHint"), core.indexOf("function hideFieldHint"))
  assert.match(hint, /above/, "the hint prefers the space above the button")
  assert.doesNotMatch(hint, /let left = anchor\.right \+ 8/, "it no longer opens beside the button over a neighbour")
})

test("the tag row keeps one line and the search brings the hidden tags back", () => {
  const tags = readFileSync(new URL("js/tags.js", FRONTEND), "utf8")
  const source = tags.slice(tags.indexOf("const tagPickerState = new Map()"), tags.indexOf("function wireTagPicker"))
  const run = (names, room, query = "") => {
    const chips = names.map((tag) => ({ dataset: { tag }, offsetWidth: 30, hidden: false }))
    const empty = { hidden: true }
    const list = { clientWidth: room, querySelectorAll: () => chips, querySelector: () => empty }
    const sandbox = {
      $: () => ({ querySelector: (selector) => (selector === ".tag-picker-list" ? list : null) }),
      esc: (s) => String(s ?? ""),
      tagRegistryNames: () => names,
    }
    vm.createContext(sandbox)
    vm.runInContext(source + "\nthis.sync = syncTagPicker", sandbox)
    vm.runInContext(`tagPickerState.set("dm-tags", { query: ${JSON.stringify(query)}, search: false })`, sandbox)
    vm.runInContext('sync("dm-tags")', sandbox)
    return { chips, empty }
  }
  // 100px holds two 30px chips plus their gaps; the rest fold away.
  const narrow = run(["a1", "b2", "c3", "d4"], 100)
  assert.deepEqual(narrow.chips.map((chip) => chip.hidden), [false, false, true, true])
  assert.equal(narrow.empty.hidden, true, "there is still something to show")
  // The query decides visibility, not just the width: a chip that was folded
  // away is the one the search brings back.
  const found = run(["a1", "b2", "c3", "d4"], 100, "d4")
  assert.deepEqual(found.chips.map((chip) => chip.hidden), [true, true, true, false])
  // No match means the empty line, not a blank row.
  const none = run(["a1"], 100, "zz")
  assert.equal(none.chips[0].hidden, true)
  assert.equal(none.empty.hidden, false)
  // A closed dialog reports no width; nothing must be hidden before it opens.
  assert.equal(run(["a1", "b2", "c3", "d4"], 0).chips.filter((chip) => !chip.hidden).length, 4)
})

test("the tag flyout pages through the registry and offers the editor", () => {
  const tags = readFileSync(new URL("js/tags.js", FRONTEND), "utf8")
  const facets = readFileSync(new URL("js/facets.js", FRONTEND), "utf8")
  const source = tags.slice(tags.indexOf("function openTagFilterMenu"), tags.indexOf("// --- Tag registry dialog"))
  const registry = ["a1", "b2", "c3", "d4", "e5", "f6", "g7", "h8"]
  const sandbox = {
    tagRegistryNames: () => registry,
    tagColor: () => "#000",
    esc: (s) => String(s ?? ""),
    TAG_EDIT_ICON: "",
    openTagRegistry() {},
    TAG_FACET_PAGE_SIZE: 6,
  }
  vm.createContext(sandbox)
  vm.runInContext(facets.slice(0, facets.indexOf("/// Mark a filter button")), sandbox)
  vm.runInContext(facets.slice(facets.indexOf("function renderFacetMenu")), sandbox)
  vm.runInContext(source + "\nthis.open = openTagFilterMenu; this.spec = () => { let out = null; this.capture = (a, s) => { out = s }; return out }", sandbox)
  // Capture the spec the tag menu hands to the shared flyout.
  const spec = (() => {
    let captured = null
    sandbox.openFacetMenu = (_anchor, s) => { captured = s }
    vm.runInContext('open({}, { checks: [{ value: "active", label: "Активные" }], checked: (v) => v === "active", tagSet: new Set(["b2"]), onChecksChange() {}, onTagsChange() {} })', sandbox)
    return captured
  })()
  const state = { view: "tags", page: { filter: 0, tags: 0 }, query: { filter: "", tags: "" }, open: { filter: false, tags: false } }
  // A menu whose lookups read the markup it was just given.
  const makeMenu = () => ({
    className: "",
    _html: "",
    get innerHTML() { return this._html },
    set innerHTML(value) { this._html = value; this._nodes = [] },
    _nodes: [],
    _collect(selector, regex, build) {
      if (this._nodes.length && this._html) return
    },
    querySelectorAll(selector) {
      const attr = selector.startsWith("[data-") ? selector.slice(1, -1).split("=")[0] : null
      if (!attr) return []
      return [...this._html.matchAll(new RegExp(`${attr}="([^"]*)"`, "g"))].map((m) => {
        const key = attr.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase())
        return { dataset: { [key]: m[1] }, onclick: null }
      })
    },
    querySelector(selector) { return this.querySelectorAll(selector)[0] ?? null },
  })
  const menu = makeMenu()
  const render = vm.runInContext("(menu, spec, state, refresh) => renderFacetMenu(menu, spec, state, refresh)", sandbox)
  render(menu, spec, state, () => {})
  // Six per page: the seventh waits for the next page.
  assert.match(menu.innerHTML, /a1[\s\S]*f6/)
  assert.doesNotMatch(menu.innerHTML, /g7/)
  assert.match(menu.innerHTML, /data-facet-action="manage"/, "the editor sits next to the pager")
  assert.doesNotMatch(menu.innerHTML, /data-facet-page="1"[^>]*disabled/, "there is a second page to go to")
  state.page.tags = 1
  render(menu, spec, state, () => {})
  assert.match(menu.innerHTML, /g7[\s\S]*h8/)
  assert.doesNotMatch(menu.innerHTML, /a1/)
  assert.match(menu.innerHTML, /data-facet-page="1"[^>]*disabled/, "the last page stops the pager")
  // The first tab lists the plain checks with their tick state.
  state.view = "filter"
  render(menu, spec, state, () => {})
  assert.match(menu.innerHTML, /<input type="checkbox" value="active" checked>/, "a picked check is ticked")
})

test("the all-sessions pager shares the action row and the tables no longer scroll sideways", () => {
  // Paging used to hide behind a "Страницы" drawer; it now sits in the footer
  // next to "Закрыть", so it is always one click away.
  const dialog = indexHtml.slice(indexHtml.indexOf('id="dlg-all-sessions"'), indexHtml.indexOf('id="dlg-model-settings"'))
  const actions = dialog.slice(dialog.indexOf('<div class="dialog-actions">'))
  assert.match(actions, /id="all-sessions-pager"[\s\S]*Закрыть/, "the pager sits in the action row")
  assert.doesNotMatch(dialog, /pager-drawer/, "the drawer is gone")
  assert.doesNotMatch(scripts, /all-sessions-drawer-toggle/, "no handler is left for the removed drawer")

  // The statistics tables take the panel width; only the name column gives way.
  assert.match(styles, /#u-providers, #u-chains, #u-models \{ width: 100%; table-layout: fixed; \}/)
  assert.doesNotMatch(styles, /#u-providers, #u-chains, #u-models \{ display: block; overflow-x: auto; \}/)

  // Two tabs (chains/Models) now fill the row like three do in the logs.
  assert.match(styles, /\.log-filter-tabs \{ display: grid; grid-template-columns: repeat\(auto-fit, minmax\(0, 1fr\)\)/)
  // The chain editor is a single column, whatever the pane width.
  assert.match(styles, /\.chain-editor \{ display: grid; grid-template-columns: minmax\(0, 1fr\);/)
  assert.doesNotMatch(scripts, /applyChainColumns/, "the column fitting code is gone")
})

test("the tag registry searches and pages without losing the row it edits", () => {
  const tags = readFileSync(new URL("js/tags.js", FRONTEND), "utf8")
  const source = tags.slice(tags.indexOf("let tagRegistryPage = 0"), tags.indexOf("function addTagFromField"))
  const rows = (html) => [...html.matchAll(/data-tag-index="(\d+)"[\s\S]*?class="tag-registry-input" value="([^"]*)"/g)].map((m) => [Number(m[1]), m[2]])
  const make = (names) => {
    const list = { innerHTML: "" }
    const pager = { hidden: false, innerHTML: "", _buttons: [], querySelectorAll: () => [] }
    const chip = { textContent: "", style: { setProperty() {} } }
    const sandbox = {
      tagDraft: names,
      tagRegistryPage: 0,
      tagRegistryQuery: "",
      esc: (s) => String(s ?? ""),
      tagColor: () => "#000",
      tagRegistryNames: () => names,
      emptyInlineHtml: (message) => `<div class="empty-inline">${message}</div>`,
      $: (id) => (id === "tags-list" ? list : id === "tags-pager" ? pager : {}),
      document: { querySelectorAll: () => [] },
    }
    // Rows are built as markup, so the per-row handlers need element stubs.
    list.querySelectorAll = () => rows(list.innerHTML).map(([index, value]) => ({
      dataset: { tagIndex: String(index) },
      querySelector: (selector) => (selector === ".tag-chip" ? chip : { oninput: null, onclick: null, value }),
    }))
    vm.createContext(sandbox)
    vm.runInContext(source + "\nthis.render = renderTagRegistry", sandbox)
    return { sandbox, list, pager }
  }
  const many = ["a1", "b2", "c3", "d4", "e5", "f6", "g7", "h8", "i9"]
  const first = make(many)
  first.sandbox.render()
  assert.deepEqual(rows(first.list.innerHTML).map(([, value]) => value), ["a1", "b2", "c3", "d4", "e5", "f6", "g7", "h8"], "eight per page")
  assert.equal(first.pager.hidden, false, "nine tags need a pager")
  // The second page keeps the draft indexes, so a delete hits the right tag.
  vm.runInContext("tagRegistryPage = 1", first.sandbox)
  first.sandbox.render()
  assert.deepEqual(rows(first.list.innerHTML), [[8, "i9"]])
  // The search filters the whole draft and resets paging.
  vm.runInContext('tagRegistryQuery = "f"; tagRegistryPage = 0', first.sandbox)
  first.sandbox.render()
  assert.deepEqual(rows(first.list.innerHTML), [[5, "f6"]])
  // A query with no hit says so instead of drawing an empty list.
  vm.runInContext('tagRegistryQuery = "zzz"', first.sandbox)
  first.sandbox.render()
  assert.match(first.list.innerHTML, /ничего не найдено/)
})

test("the skills dialog lists installed skills and searches the catalogs", () => {
  const providers = readFileSync(new URL("js/providers.js", FRONTEND), "utf8")
  assert.match(indexHtml, /id="integrations-advanced"[^>]*>Управление скиллами</, "the button names skill management")
  assert.match(indexHtml, /id="integrations-agents"[^>]*>Управление агентами</)
  assert.match(indexHtml, /class="integration-management"[\s\S]*id="integrations-advanced"[\s\S]*id="integrations-agents"/)
  // One system agent instead of four per-task selects.
  assert.match(indexHtml, /id="agent-system-value"/, "the card shows the current value")
  assert.match(indexHtml, /id="agent-system-pick"[^>]*>Выбрать модель</)
  assert.match(indexHtml, /id="agent-system-reset"[^>]*hidden/, "the reset button only appears on a custom value")
  for (const tab of ["model", "chain", "tag"]) {
    assert.match(indexHtml, new RegExp(`data-agent-tab="${tab}"`), `the picker has a ${tab} tab`)
  }
  assert.doesNotMatch(indexHtml, /id="agent-compaction"/, "the four selects are gone")
  assert.doesNotMatch(indexHtml, /Основная модель сессии не меняется/, "the dialog header carries no description")
  assert.match(providers, /const AGENT_NAMES = \["compaction", "explore", "title", "summary"\]/, "all four agents still get the model")
  assert.match(providers, /tag:\$\{tag\}/)
  // The settings page has its own folded "Расширенные настройки" now.
  assert.doesNotMatch(indexHtml, /class="search-menu[\s\S]*Расширенные настройки/)
  assert.match(indexHtml, /<details class="settings-block wide settings-advanced">/)
  assert.match(indexHtml, /<summary>Расширенные настройки<\/summary>/)
  assert.match(indexHtml, /data-skills-tab="installed"[^>]*>Установленные</)
  assert.match(indexHtml, /data-skills-tab="browse"[^>]*>Браузер</)
  const dialog = providers.slice(providers.indexOf("function renderSkillsDialog"), providers.indexOf('$("image-settings-cancel")'))
  assert.match(dialog, /\/api\/skills\/search/, "the browser tab searches the catalogs")
  assert.match(dialog, /\/api\/skills\/popular/, "and opens on the popular list")
  assert.match(dialog, /skills\.sh/, "skills.sh is one of the sources")
  assert.match(indexHtml, /id="skills-installed-search"/, "the installed tab has its own search")
  assert.match(indexHtml, /id="skills-source-filter"[^>]*class="search-filter"/, "the provider filter sits in the search field")
  assert.match(indexHtml, /id="dlg-skill-content"/, "a skill opens in a dialog of its own")
  // The image skill lives in the Opencode card again; the dialog lists it too,
  // so both copies must follow the same state.
  assert.match(indexHtml, /id="oc-preview"[\s\S]*image-skill-install/, "the card carries the install button")
  assert.match(providers, /querySelectorAll\("\.image-skill-status"\)/, "both copies update together")
})

test("the hint opens above the button instead of over its neighbour", () => {
  const core = readFileSync(new URL("js/core.js", FRONTEND), "utf8")
  const source = core.slice(core.indexOf("function showFieldHint"), core.indexOf("function hideFieldHint"))
  const place = (buttonRect, viewport = { innerWidth: 700, innerHeight: 400 }) => {
    const hint = {
      hidden: true,
      textContent: "",
      innerHTML: "",
      style: {},
      parentElement: null,
      // A 140x30 tooltip: the sizes the clamp uses.
      getBoundingClientRect: () => ({ width: 140, height: 30 }),
    }
    const button = {
      dataset: { tip: "Очистить" },
      getBoundingClientRect: () => buttonRect,
      closest: () => null,
    }
    const sandbox = { fieldHint: hint, window: viewport, document: { body: { append() {} } }, button }
    vm.createContext(sandbox)
    vm.runInContext(source + "\nthis.showFieldHint = showFieldHint", sandbox)
    vm.runInContext("showFieldHint(button)", sandbox)
    return { top: Number.parseFloat(hint.style.top), left: Number.parseFloat(hint.style.left), height: 30, width: 140 }
  }
  // A clear icon in a mid-page toolbar with "Добавить" right after it: the hint
  // used to open beside the icon, on top of the neighbouring button.
  const bar = { left: 587, right: 617, top: 200, bottom: 230, width: 30, height: 30 }
  const hint = place(bar)
  assert.ok(hint.top + hint.height <= bar.top, `the hint sits above the button (top ${hint.top})`)
  assert.ok(hint.top >= 8, "and stays inside the window")

  // At the very top there is no room above, so it drops below the button
  // instead of covering it.
  const topBar = place({ ...bar, top: 16, bottom: 46 })
  assert.ok(topBar.top >= 46, `the hint drops below when the top is tight (top ${topBar.top})`)
})

test("the images panel renders its tiles from the day's image entries", () => {
  // `imageEntries` was dropped while the history table was removed, and every
  // statistics render threw a ReferenceError before painting the panel.
  const usage = readFileSync(new URL("js/usage.js", FRONTEND), "utf8")
  const report = usage.slice(usage.indexOf("function renderUsageReport"), usage.indexOf("// The 3-second poll"))
  const declared = report.indexOf("const imageEntries = Object.entries(u.images")
  const used = report.indexOf("imageEntries.reduce")
  assert.ok(declared > 0, "the image entries are computed")
  assert.ok(declared < used, "and before the tiles that use them")
})

test("the system agent picks default, chains, models or a tag chain", () => {
  const providers = readFileSync(new URL("js/providers.js", FRONTEND), "utf8")
  const source = providers.slice(
    providers.indexOf("const AGENT_NAMES"),
    providers.indexOf('$("integrations-agents").onclick'),
  )
  const sandbox = {
    esc: (s) => String(s ?? ""),
    directModelIds: (provider, definition) => definition.models ?? [],
    tagRegistryNames: () => ["cheap"],
    save: () => {},
    cfg: {
      models: {
        "fast-chain": { tags: ["cheap"], upstreams: [{ provider: "p", model: "m" }] },
        "off-chain": { enabled: false, tags: ["cheap"], upstreams: [{ provider: "p", model: "m" }] },
      },
      opencodeModels: {
        p: { tags: ["cheap"], models: ["model-a"] },
        off: { enabled: false, tags: ["cheap"], models: ["model-b"] },
      },
      opencodeAgentModels: { compaction: "chain:fast-chain", explore: "chain:fast-chain", title: "chain:fast-chain", summary: "chain:fast-chain" },
    },
  }
  vm.createContext(sandbox)
  vm.runInContext(source + "\nthis.options = agentSelectionOptions; this.label = agentSelectionLabel; this.value = agentSelection; this.set = setAgentSelection; this.tagTargets = agentTagTargets", sandbox)
  const options = Object.fromEntries(sandbox.options())
  // Same visibility rules as the OpenCode map: a disabled chain or provider is
  // not offered.
  assert.equal(options["chain:fast-chain"], "Цепочка · fast-chain")
  assert.equal(options["model:p/model-a"], "Модель · p/model-a")
  assert.equal(options["tag:cheap"], "Тег · cheap")
  assert.equal(options["chain:off-chain"], undefined)
  assert.equal(options["model:off/model-b"], undefined)

  assert.equal(sandbox.label("chain:fast-chain"), "Цепочка · fast-chain")
  assert.equal(sandbox.label("default"), "По умолчанию OpenCode")  // A selection that disappeared from the config stays visible, so "default"
  // is a real choice rather than a silent reset.
  assert.equal(sandbox.label("chain:gone"), "Недоступно · chain:gone")

  // The tag tab names what a tag covers, by kind: chains first, then models.
  assert.deepEqual([...sandbox.tagTargets("cheap").chains], ["fast-chain"])
  assert.deepEqual([...sandbox.tagTargets("cheap").models], ["p/model-a"])
  assert.equal(sandbox.tagTargets("missing").chains.length + sandbox.tagTargets("missing").models.length, 0)

  // The one card writes the same value to all four agents OpenCode asks for.
  sandbox.set("model:p/model-a")
  assert.deepEqual(sandbox.cfg.opencodeAgentModels, { compaction: "model:p/model-a", explore: "model:p/model-a", title: "model:p/model-a", summary: "model:p/model-a" })
  sandbox.set("default")
  assert.equal(sandbox.cfg.opencodeAgentModels, undefined, "resetting removes the whole map")
})

test("the skills dialog lists every skill folder and reads one in a dialog", () => {
  const providers = readFileSync(new URL("js/providers.js", FRONTEND), "utf8")
  const source = providers.slice(providers.indexOf("let skillsList = null"), providers.indexOf('$("image-settings-cancel")'))
  const dialog = { open: true, querySelector: () => ({}) }
  const nodes = {}
  let menuHtml = ""
  const sandbox = {
    api: async () => ({ ok: true, json: async () => ({ skills: [] }) }),
    apiErrorMessage: (payload, fallback) => fallback,
    imageSkillErrorMessage: (message) => message,
    imageSkillState: {},
    emptyInlineHtml: (message) => `<div class="empty-inline">${message}</div>`,
    // The filter is the shared flyout; the fake keeps the markup it draws.
    openFacetMenu: (anchor, spec) => {
      const state = { view: spec.groups[0].key, page: { sources: 0 }, query: { sources: "" }, open: { sources: false } }
      const menu = { className: "", innerHTML: "", querySelectorAll: () => [], querySelector: () => null }
      sandbox.renderFacetMenu(menu, spec, state, () => {})
      menuHtml = menu.innerHTML
    },
    closeSearchMenu() {},
    searchMenuAnchor: null,
    esc: (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]),
    dlgSkills: dialog,
    dlgSkillContent: { shown: 0, showModal() { this.shown += 1 } },
    clearTimeout: () => {},
    setTimeout: () => 0,
    $: (id) => (nodes[id] ??= { id, value: "", textContent: "", innerHTML: "", hidden: false, dataset: {}, querySelectorAll: () => [], classList: { toggle() {} }, setAttribute() {}, focus() {} }),
  }
  vm.createContext(sandbox)
  const facets = readFileSync(new URL("js/facets.js", FRONTEND), "utf8")
  // The field helpers and the flyout come from the real shared module.
  vm.runInContext(facets.slice(0, facets.indexOf("/// The shared filter flyout.")), sandbox)
  vm.runInContext(facets.slice(facets.indexOf("function renderFacetMenu")), sandbox)
  sandbox.renderFacetMenu = vm.runInContext("renderFacetMenu", sandbox)
  vm.runInContext(
    source + "\nthis.render = renderSkillsDialog; this.open = openSkillContent; this.browse = renderSkillsSearch; this.menu = openSkillsSourceFilter; this.setInstalledQuery = (q) => { skillsInstalledQuery = q }; this.set = (l) => { skillsList = l }; this.setPopular = (r, e) => { skillsPopular = r; skillsBrowse = { mode: \"popular\", page: 0, sources: new Set(), search: null, error: e ?? \"\" } }; this.setSearch = (r, e) => { skillsBrowse = { mode: \"search\", page: 0, sources: new Set(), search: r, error: e ?? \"\" } }",
    sandbox,
  )
  vm.runInContext(`set([
    { folder: "debugging", name: "debugging", description: "Find the cause", path: "/s/debugging/SKILL.md", content: "# debugging\\nsteps", bundled: false },
    { folder: "image-generation", name: "image-generation", description: "", path: "/s/image-generation/SKILL.md", content: "# image", bundled: true },
  ])`, sandbox)
  vm.runInContext("render()", sandbox)
  const html = nodes["skills-installed-list"].innerHTML
  assert.match(html, /<h4>debugging<\/h4>/, "a skill that is not image-generation is listed")
  assert.match(html, /Find the cause/, "its frontmatter description is shown")
  assert.match(html, /<h4>image-generation<\/h4>/, "the bundled skill is listed too")
  assert.match(html, /\/s\/debugging\/SKILL.md/, "each row keeps its path")
  assert.match(html, /<button[^>]*class="skill-card"/, "a card is a button that opens the reader")
  assert.doesNotMatch(html, /# debugging/, "the body is not printed into the list")
  assert.doesNotMatch(html, /установлен/, "the skills dialog does not claim the bundled skill is installed")
  assert.doesNotMatch(html, />Читать</, "the card needs no extra label: the whole card opens it")

  // The installed tab has its own search over names, folders and descriptions.
  vm.runInContext('setInstalledQuery("image"); render()', sandbox)
  assert.match(nodes["skills-installed-list"].innerHTML, /image-generation/)
  assert.doesNotMatch(nodes["skills-installed-list"].innerHTML, /<h4>debugging<\/h4>/)
  vm.runInContext('setInstalledQuery("nothing-like-this"); render()', sandbox)
  assert.match(nodes["skills-installed-list"].innerHTML, /ничего не найдено/)
  vm.runInContext('setInstalledQuery(""); render()', sandbox)

  // The reader dialog gets the file body as text, not as markup.
  vm.runInContext(`open({ name: "debugging", path: "/s/debug.md", content: "# <b>hi</b>" })`, sandbox)
  assert.equal(nodes["skill-content-title"].textContent, "debugging")
  assert.equal(nodes["skill-content-path"].textContent, "/s/debug.md")
  assert.equal(nodes["skill-content-body"].textContent, "# <b>hi</b>")
  assert.equal(sandbox.dlgSkillContent.shown, 1, "reading a skill opens its own dialog")

  // The browser tab opens on the popular list: 10 per page, a provider filter
  // from the owners, and a pager that walks the rest.
  const popular = Array.from({ length: 12 }, (_, i) => ({
    name: `skill-${i + 1}`,
    source: i < 11 ? "owner-a/repo" : "owner-b/repo",
    installs: 1000 - i,
    url: `https://skills.sh/skill-${i + 1}`,
  }))
  vm.runInContext(`setPopular(${JSON.stringify(popular)}); browse()`, sandbox)
  const first = nodes["skills-search-results"].innerHTML
  assert.match(first, /skill-1/, "the first popular page is listed")
  assert.doesNotMatch(first, /skill-11/, "the eleventh waits for the next page")
  assert.match(first, /href="https:\/\/skills\.sh\/skill-1"/, "each hit links to its catalog page")
  assert.match(first, /1000 установок/, "the install count is shown")
  assert.equal(nodes["skills-pager"].hidden, false, "twelve hits need a pager")
  // The provider filter is the log filter's checkbox list with its own pager,
  // so several providers can be on at once.
  vm.runInContext("menu()", sandbox)
  assert.match(menuHtml, /<input type="checkbox" value="owner-a"/, "each provider is a checkbox")
  assert.match(menuHtml, /<input type="checkbox" value="owner-b"/)
  assert.match(menuHtml, /data-facet-page="-1"/, "the filter pages its own list")
  assert.match(menuHtml, /data-facet-search/, "and has its own search")
  assert.doesNotMatch(menuHtml, /Все провайдеры/, "no extra 'all' row: unchecking clears the filter")
  assert.match(nodes["skills-source-filter"].dataset.tip, /Фильтр по провайдеру/, "no provider is picked by default")
  // The next page holds the rest; the filter narrows the whole list, not one page.
  vm.runInContext('skillsBrowse.page = 1; skillsBrowse.sources = new Set(); browse()', sandbox)
  assert.match(nodes["skills-search-results"].innerHTML, /skill-11/)
  assert.doesNotMatch(nodes["skills-search-results"].innerHTML, /skill-1<|skill-2<|skill-3</)
  vm.runInContext('skillsBrowse.page = 0; skillsBrowse.sources = new Set(["owner-b"]); browse()', sandbox)
  assert.equal(nodes["skills-pager"].hidden, true, "one owner fits a page")
  assert.match(nodes["skills-search-results"].innerHTML, /skill-12/)
  assert.doesNotMatch(nodes["skills-search-results"].innerHTML, /skill-1</)
  assert.match(nodes["skills-source-filter"].dataset.tip, /1/, "the button counts the picked providers")

  // Clearing the search resets the facet too, like every other clear button.
  vm.runInContext('skillsBrowse.sources = new Set(["owner-b"]); $("skills-search-clear").onclick()', sandbox)
  assert.equal(nodes["skills-source-filter"].dataset.tip, "Фильтр по провайдеру", "the clear button drops the facet")

  // A search replaces the popular list and keeps the same card markup.
  vm.runInContext(`setSearch([
    { name: "webapp-testing", source: "anthropics/skills", installs: 216090, url: "https://skills.sh/x" },
    { name: "claude-api", source: "anthropics/skills", installs: null, url: "https://github.com/x" },
  ]); browse()`, sandbox)
  const results = nodes["skills-search-results"].innerHTML
  assert.match(results, /webapp-testing/, "a search hit is listed")
  assert.match(results, /216090 установок/, "the install count is shown when known")
  assert.match(results, /href="https:\/\/skills\.sh\/x"/)
  vm.runInContext("setSearch([], 'каталоги сейчас недоступны'); browse()", sandbox)
  assert.match(nodes["skills-search-results"].innerHTML, /каталоги сейчас недоступны/)

  // An empty or unreadable folder is a message, not a blank panel.
  vm.runInContext("set([]); render()", sandbox)
  assert.match(nodes["skills-installed-list"].innerHTML, /ничего нет/)
  vm.runInContext("skillsError = 'нет доступа'; render()", sandbox)
  assert.match(nodes["skills-installed-list"].innerHTML, /нет доступа/)
})

test("the provider dialog reveals the key and aligns the file row", () => {
  assert.match(
    indexHtml,
    /<input id="dp-key" type="password"[^>]*>\s*<button type="button" id="dp-key-reveal"/,
    "the eye sits inside the key field",
  )
  const dialogs = readFileSync(new URL("js/dialogs-provider.js", FRONTEND), "utf8")
  assert.match(dialogs, /function setKeyRevealed/, "one place toggles the field type")
  assert.match(dialogs, /setKeyRevealed\(false\)/, "the dialog reopens with the key hidden")
  const reveal = dialogs.slice(dialogs.indexOf("function setKeyRevealed"), dialogs.indexOf('$("dp-key-reveal").onclick'))
  assert.doesNotMatch(reveal, /\.value\s*=/, "revealing only flips the field type")

  // The uptime caption is a plain block, not a `label`, so it needs the label
  // typography by hand or it renders in the body's colour and size.
  const components = readFileSync(new URL("css/components.css", FRONTEND), "utf8")
  assert.match(components, /\.field-block \{[^}]*font-size: 12px[^}]*color: var\(--muted\)/, "the uptime caption matches the other labels")
})

test("the image skill dialog says the default model is used when the skill runs", () => {
  const help = indexHtml.slice(indexHtml.indexOf('id="image-settings-help"'), indexHtml.indexOf("</p>", indexHtml.indexOf('id="image-settings-help"')))
  assert.match(help, /по умолчанию/)
  assert.match(help, /при запуске skill/, "the dialog explains the skill uses it too")
})

test("the eye button flips the key field between password and text", () => {
  const dialogs = readFileSync(new URL("js/dialogs-provider.js", FRONTEND), "utf8")
  const source = dialogs.slice(dialogs.indexOf("function setKeyRevealed"), dialogs.indexOf('$("dp-uptime-file").onchange'))
  const input = { type: "password" }
  const button = {
    dataset: {},
    setAttribute(key, value) { this[key] = value },
  }
  // Every id gets its own node: one shared stub let `dp-cancel` overwrite the
  // eye's handler and the test proved nothing.
  const nodes = { "dp-key": input, "dp-key-reveal": button }
  const sandbox = {
    $: (id) => nodes[id] ?? (nodes[id] = { dataset: {}, setAttribute() {} }),
    openProviderDialog() {},
    dlgProvider: { close() {} },
  }
  vm.createContext(sandbox)
  vm.runInContext(source, sandbox)
  vm.runInContext('$("dp-key-reveal").onclick()', sandbox)
  assert.equal(input.type, "text", "a click reveals the typed key")
  assert.equal(button["aria-pressed"], "true")
  assert.equal(button["aria-label"], "Скрыть ключ")
  assert.equal(button.dataset.tip, "Скрыть ключ", "the tip follows the state, not the old label")
  vm.runInContext('$("dp-key-reveal").onclick()', sandbox)
  assert.equal(input.type, "password", "and the next click hides it again")
  // Reopening the dialog must not leave a revealed field behind.
  vm.runInContext("setKeyRevealed(true); setKeyRevealed(false)", sandbox)
  assert.equal(input.type, "password")
})

test("folder renames rewrite providers, removals drop them and emptied lists disappear", () => {
  const folders = readFileSync(new URL("js/provider-folders.js", FRONTEND), "utf8")
  // Cut everything from the dialog section on: the sandbox has only the pure helpers.
  const pure = folders.slice(0, folders.indexOf("// --- Folder registry dialog"))
  const sandbox = {
    cfg: {
      providerFolders: ["основные", "хуйня"],
      providers: {
        a: { folders: ["основные"] },
        b: { folders: ["основные", "хуйня"] },
        c: { baseURL: "https://c" },
      },
    },
    esc: (s) => String(s ?? ""),
    tagColor: () => "#6f99ed",
  }
  vm.createContext(sandbox)
  vm.runInContext(pure, sandbox)
  const json = (expr) => JSON.parse(vm.runInContext(`JSON.stringify(${expr})`, sandbox))

  assert.deepEqual(json("cfg.providers.b.folders"), ["основные", "хуйня"])
  vm.runInContext('applyProviderFolders(["основные", "мертвые"])', sandbox)
  assert.deepEqual(json("cfg.providers.a.folders"), ["основные"], "a rename keeps the membership")
  assert.ok(sandbox.cfg.providers.a.folders.length === 1 && sandbox.cfg.providerFolders[0] === "основные")
  assert.equal("folders" in sandbox.cfg.providers.c, false, "a provider never assigned gets no empty list")

  // Renaming the first folder moves everyone with it; the old name is gone.
  vm.runInContext('applyProviderFolders(["главные", "мертвые"])', sandbox)
  assert.deepEqual(json("cfg.providers.a.folders"), ["главные"])
  assert.deepEqual(json("cfg.providers.b.folders"), ["главные", "мертвые"], "both memberships follow the index map")
  assert.deepEqual(json("cfg.providerFolders"), ["главные", "мертвые"])

  // Dropping a folder removes it from every provider, but keeps the rest.
  vm.runInContext('applyProviderFolders(["главные"])', sandbox)
  assert.deepEqual(json("cfg.providers.b.folders"), ["главные"], "the dropped folder leaves, the kept one stays")

  // Dropping the last folder used by a provider removes its now-empty list.
  vm.runInContext('applyProviderFolders([])', sandbox)
  assert.equal("folders" in sandbox.cfg.providers.a, false)
  assert.equal("folders" in sandbox.cfg.providers.b, false)
  assert.equal("providerFolders" in sandbox.cfg, false)

  // Names are trimmed and deduplicated on save.
  vm.runInContext('applyProviderFolders(["  x ", "", "x", "y"])', sandbox)
  assert.deepEqual(json("cfg.providerFolders"), ["x", "y"])

  // setProviderFolder toggles membership and never stores an empty array.
  vm.runInContext('setProviderFolder("c", "x", true)', sandbox)
  assert.deepEqual(json("cfg.providers.c.folders"), ["x"])
  vm.runInContext('setProviderFolder("c", "x", false)', sandbox)
  assert.equal("folders" in sandbox.cfg.providers.c, false)
})

test("token limits parse shorthand, format budgets and show the remaining balance", () => {
  const limits = readFileSync(new URL("js/provider-limits.js", FRONTEND), "utf8")
  const sandbox = {
    cfg: { providers: { openrouter: { tokenLimit: 5_000_000 }, free: {}, zero: { tokenLimit: 0 } } },
    esc: (s) => String(s ?? ""),
  }
  vm.createContext(sandbox)
  vm.runInContext(limits, sandbox)
  const value = (expr) => vm.runInContext(expr, sandbox)

  // What the user types: a plain number or the shorthands people actually use.
  assert.equal(value('parseTokenLimit("5000000")'), 5_000_000)
  assert.equal(value('parseTokenLimit("5kk")'), 5_000_000, "5kk is five million")
  assert.equal(value('parseTokenLimit("5кк")'), 5_000_000)
  assert.equal(value('parseTokenLimit("1.5m")'), 1_500_000)
  assert.equal(value('parseTokenLimit("2b")'), 2_000_000_000)
  assert.equal(value('parseTokenLimit("1 500 000 токенов")'), 1_500_000)
  assert.equal(value('parseTokenLimit("abc")'), null)
  assert.equal(value('parseTokenLimit("")'), null)
  assert.equal(value('parseTokenLimit("0")'), null, "a zero budget is not a budget")
  assert.equal(value('formatTokenBudget(5000000)'), "5m")
  assert.equal(value('formatTokenBudget(3500000)'), "3.5m")

  // Remaining balance = limit - spend, clamped at zero and flagged when spent.
  assert.equal(value('JSON.stringify(providerLimitInfo("openrouter"))'), '{"limit":5000000,"spent":0,"remaining":5000000,"exhausted":false}')
  vm.runInContext("providerSpend = { openrouter: 1_500_000 }", sandbox)
  assert.equal(value('JSON.stringify(providerLimitInfo("openrouter"))'), '{"limit":5000000,"spent":1500000,"remaining":3500000,"exhausted":false}')
  assert.match(value('providerLimitCellHtml("openrouter")'), />3\.5m\/5m</, "the cell is a compact remaining/limit pair")
  // Overspending (a single large answer can pass the limit) clamps at zero.
  vm.runInContext("providerSpend = { openrouter: 7_000_000 }", sandbox)
  assert.equal(value('JSON.stringify(providerLimitInfo("openrouter"))'), '{"limit":5000000,"spent":7000000,"remaining":0,"exhausted":true}')
  assert.match(value('providerLimitCellHtml("openrouter")'), /лимит исчерпан/)
  assert.equal(value('providerLimitInfo("free")'), null, "a provider without a limit has no budget cell")
  assert.equal(value('providerLimitCellHtml("free")'), "")
  assert.equal(value('hasProviderTokenLimits()'), true)
  sandbox.cfg.providers = { free: {} }
  assert.equal(value('hasProviderTokenLimits()'), false)
})

test("the provider dialog shows the spent balance and clears the budget on an empty field", () => {
  const limits = readFileSync(new URL("js/provider-limits.js", FRONTEND), "utf8")
  const dialog = readFileSync(new URL("js/dialogs-provider.js", FRONTEND), "utf8")
  const statusSource = dialog.slice(
    dialog.indexOf("function renderProviderDialogLimitStatus"),
    dialog.indexOf("function renderProviderDialogFolders"),
  )
  const nodes = {}
  const node = (id) => {
    if (!nodes[id]) nodes[id] = { id, value: "", textContent: "", hidden: false, dataset: {}, classList: { toggle() {}, remove() {}, add() {} } }
    return nodes[id]
  }
  const sandbox = {
    cfg: { providers: { openrouter: { tokenLimit: 5_000_000 }, free: {} } },
    esc: (s) => String(s ?? ""),
    $: node,
  }
  vm.createContext(sandbox)
  vm.runInContext(limits, sandbox)
  vm.runInContext(statusSource, sandbox)
  vm.runInContext("providerSpend = { openrouter: 1_500_000 }", sandbox)
  vm.runInContext('renderProviderDialogLimitStatus("openrouter")', sandbox)
  assert.match(node("dp-token-limit-status").textContent, /потрачено 1\.5m из 5m, осталось 3\.5m/)
  assert.equal(node("dp-token-limit-reset").hidden, false, "a saved budget offers a reset")

  // A provider without a limit says so and has no reset to offer.
  vm.runInContext('renderProviderDialogLimitStatus("free")', sandbox)
  assert.match(node("dp-token-limit-status").textContent, /лимит не задан/)
  assert.equal(node("dp-token-limit-reset").hidden, true)
})

test("folder tabs are single, include empty folders and reset when the folder vanishes", () => {
  const folders = readFileSync(new URL("js/provider-folders.js", FRONTEND), "utf8")
  const pure = folders.slice(0, folders.indexOf("// --- Folder registry dialog"))
  const sandbox = {
    cfg: {
      providerFolders: ["лучшие", "пустая"],
      providers: { a: { folders: ["лучшие"] }, b: {}, c: { folders: ["лучшие"] } },
    },
    providersFolderFilter: "",
    esc: (s) => String(s ?? ""),
    tagColor: () => "#fff",
  }
  vm.createContext(sandbox)
  vm.runInContext(pure, sandbox)
  const tabs = sandbox.providerFolderTabsHtml("pm", ["a", "b", "c"])
  assert.match(tabs, /data-provider-folder-tab=""[\s\S]*?<span class="provider-folder-tab-count">3<\/span>/, "Все counts every provider")
  assert.match(tabs, /data-provider-folder-tab="лучшие"[\s\S]*?<span class="provider-folder-tab-count">2<\/span>/)
  assert.match(tabs, /data-provider-folder-tab="пустая"[\s\S]*?<span class="provider-folder-tab-count">0<\/span>/, "empty folders still get a tab")
  // A single active tab: setting one replaces the previous one.
  vm.runInContext("setProviderFolderTab('pm', 'лучшие')", sandbox)
  assert.equal(sandbox.providerFolderTabActive("pm"), "лучшие")
  assert.equal(sandbox.providerNameInFolderTab("pm", "a"), true)
  assert.equal(sandbox.providerNameInFolderTab("pm", "b"), false)
  // Surfaces keep their own tab, so the chain picker is not dragged along.
  assert.equal(sandbox.providerFolderTabActive("dm"), "")
  // A renamed or removed folder drops every surface back to "Все".
  sandbox.cfg.providerFolders = ["пустая"]
  vm.runInContext("resetProviderFolderTabs()", sandbox)
  assert.equal(sandbox.providerFolderTabActive("pm"), "")
})

test("providers can be moved into a folder in one go", () => {
  const folders = readFileSync(new URL("js/provider-folders.js", FRONTEND), "utf8")
  const pure = folders.slice(0, folders.indexOf("// --- Folder registry dialog"))
  const sandbox = {
    cfg: { providers: { a: {}, b: {}, c: { folders: ["норм"] } }, providerFolders: ["лучшие", "норм"] },
    providersFolderFilter: "",
    esc: (s) => String(s ?? ""),
    tagColor: () => "#fff",
  }
  vm.createContext(sandbox)
  vm.runInContext(pure, sandbox)
  const foldersOf = (name) => JSON.parse(vm.runInContext(`JSON.stringify(providerFoldersOf(cfg.providers.${name}))`, sandbox))
  // One call puts every listed provider into the folder; c keeps its own folder.
  const changed = vm.runInContext("setProvidersFolder(['a', 'b', 'c', 'ghost'], 'лучшие', true)", sandbox)
  assert.equal(changed, 3)
  assert.deepEqual(foldersOf("a"), ["лучшие"])
  assert.deepEqual(foldersOf("b"), ["лучшие"])
  assert.deepEqual(foldersOf("c"), ["норм", "лучшие"])
  // Repeating the same move changes nothing.
  assert.equal(vm.runInContext("setProvidersFolder(['a', 'b'], 'лучшие', true)", sandbox), 0)
  // Removing a folder from the group touches only that folder.
  assert.equal(vm.runInContext("setProvidersFolder(['a', 'b', 'c'], 'лучшие', false)", sandbox), 3)
  assert.deepEqual(foldersOf("a"), [])
  assert.deepEqual(foldersOf("c"), ["норм"])
})
