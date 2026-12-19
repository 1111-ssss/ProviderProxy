import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { test } from "node:test"
import vm from "node:vm"

const frontend = new URL("rust-desktop/frontend/js/", import.meta.url)
const source = readFileSync(new URL("core.js", frontend), "utf8")
const start = source.indexOf("const modelDetails =")
const end = source.indexOf("const formatContext", start)
const context = vm.createContext({ cfg: { providers: {} }, esc: String })
vm.runInContext(source.slice(start, end), context)

const setInfo = (info) => { context.cfg.providers.p = { modelInfo: info } }

test("video models are detected from kind, endpoints, and ids", () => {
  setInfo({ kinded: { kind: "video" }, endpoint: { endpoints: ["/v1/videos/generations"] }, "video-model": {} })
  assert.equal(vm.runInContext('isVideoModel("p", "kinded")', context), true)
  assert.equal(vm.runInContext('isVideoModel("p", "endpoint")', context), true)
  assert.equal(vm.runInContext('isVideoModel("p", "video-model")', context), true)
})

test("catalog kind wins over stale metadata, manual overrides persist over catalog refresh", () => {
  setInfo({
    staleImageFlag: { image: true },
    forceChat: { image: false },
    forceImage: { kindManual: "image" },
    forceVideo: { kindManual: "video" },
  })
  vm.runInContext(`mergeProviderModelDetails(cfg.providers.p, {
    staleImageFlag: { kind: "video", video: true, contextLength: 1 },
    forceChat: { kind: "video", video: true, contextLength: 1 },
    forceImage: { kind: "video", video: true, contextLength: 1 },
    forceVideo: { type: "chat", contextLength: 1 }
  })`, context)
  assert.equal(vm.runInContext('isVideoModel("p", "staleImageFlag")', context), true)
  assert.equal(vm.runInContext('isImageModel("p", "staleImageFlag")', context), false)
  assert.equal(vm.runInContext('isVideoModel("p", "forceChat")', context), false)
  assert.equal(vm.runInContext('isImageModel("p", "forceChat")', context), false)
  assert.equal(vm.runInContext('isImageModel("p", "forceImage")', context), true)
  assert.equal(vm.runInContext('isVideoModel("p", "forceImage")', context), false)
  assert.equal(vm.runInContext('isVideoModel("p", "forceVideo")', context), true)
  assert.equal(vm.runInContext('isImageModel("p", "forceVideo")', context), false)
})

test("video models are omitted from direct chat model expansion", () => {
  setInfo({})
  context.cfg.providers.p.models = ["chat", "video"]
  context.cfg.providers.p.modelInfo.video = { kind: "video" }
  assert.deepEqual(Array.from(vm.runInContext('directModelIds("p", { all: true })', context)), ["chat"])
})

test("media form switches fields by the selected model kind and posts video to the video endpoint", async () => {
  const elements = new Map()
  const element = (id) => {
    if (!elements.has(id)) {
      elements.set(id, {
        id, innerHTML: "", textContent: "", value: "", checked: false, disabled: false, hidden: false,
        dataset: {}, files: [], focus() {}, setSelectionRange() {},
        closest: () => ({ classList: { toggle() {} } }),
        querySelectorAll: () => [],
      })
    }
    return elements.get(id)
  }
  const videoSource = readFileSync(new URL("images.js", frontend), "utf8")
  const calls = []
  const context = vm.createContext({
    $: element,
    document: { querySelectorAll: () => [] },
    esc: (value) => String(value ?? ""),
    flash() {},
    save() {},
    api: async (path, options) => {
      calls.push([path, options?.body ? JSON.parse(options.body) : null])
      return { ok: true, json: async () => ({ id: "task-9", status: "queued" }) }
    },
    URL: { createObjectURL: () => "blob:x", revokeObjectURL() {} },
    setTimeout: () => 1,
    clearTimeout() {},
    cfg: { providers: { p: { models: ["pic", "vid"], modelInfo: { pic: { type: "image" }, vid: { type: "video" } } } } },
    imageSettings: () => ({}),
    emptyStateHtml: (message) => message,
    isImageModel: (_provider, id) => id === "pic",
    isVideoModel: (_provider, id) => id === "vid",
    imageModelEndpoint: () => "images/generations",
    imageResultValue: () => null,
    imageTaskStatus: () => "queued",
    imageErrorMessage: () => "error",
    apiErrorMessage: () => "error",
    renderImageGenerator: () => {},
  })
  vm.runInContext(videoSource, context)
  vm.runInContext('imageState.provider = "p"', context)
  element("ig-task-status").textContent = "задача ещё не запущена"

  element("ig-model").value = "pic"
  vm.runInContext("renderMediaKind()", context)
  assert.equal(element("ig-image-fields").hidden, false)
  assert.equal(element("ig-video-fields").hidden, true)

  element("ig-model").value = "vid"
  vm.runInContext("renderMediaKind()", context)
  assert.equal(element("ig-image-fields").hidden, true)
  assert.equal(element("ig-video-fields").hidden, false)
  assert.match(element("ig-preview").innerHTML, /готовое видео/)

  element("ig-prompt").value = "wave"
  element("vg-seconds").value = "6"
  element("vg-size").value = "1280x720"
  element("vg-ratio").value = "16:9"
  element("vg-audio").checked = true
  await element("ig-form").onsubmit({ preventDefault() {} })
  assert.equal(calls[0][0], "/api/video-tasks")
  assert.deepEqual(calls[0][1], {
    provider: "p", model: "vid", prompt: "wave",
    seconds: 6, size: "1280x720", ratio: "16:9", audio: true,
  })
})

test("completed video loads content through the authenticated api instead of a bare video src", async () => {
  const elements = new Map()
  const element = (id) => {
    if (!elements.has(id)) {
      elements.set(id, {
        id, innerHTML: "", textContent: "", value: "", checked: false, disabled: false,
        dataset: {},
        closest: () => ({ classList: { toggle() {} } }),
      })
    }
    return elements.get(id)
  }
  const videoSource = readFileSync(new URL("images.js", frontend), "utf8")
  const calls = []
  const context = vm.createContext({
    $: element,
    document: { querySelectorAll: () => [] },
    esc: String,
    flash() {},
    api: async (path) => {
      calls.push(path)
      return { ok: true, status: 200, blob: async () => ({ size: 3 }) }
    },
    URL: {
      createObjectURL: () => "blob:video-1",
      revokeObjectURL() {},
    },
    setTimeout: () => 1,
    clearTimeout() {},
    cfg: { providers: {} },
    isImageModel: () => false,
    isVideoModel: () => true,
    imageErrorMessage: () => "error",
  })
  vm.runInContext(videoSource, context)
  vm.runInContext('imageState.provider = "p"; imageState.taskId = "t1"; imageState.kind = "video"', context)
  await vm.runInContext('showVideoContent("p", "t1", "http://provider/video.mp4")', context)
  assert.deepEqual(calls, ["/api/video-tasks/p/t1/content"])
  assert.match(element("ig-preview").innerHTML, /src="blob:video-1"/)

  element("ig-preview").innerHTML = ""
  context.api = async (path) => {
    calls.push(path)
    return { ok: false, status: 500 }
  }
  await vm.runInContext('showVideoContent("p", "t1", "http://provider/video.mp4")', context)
  assert.match(element("ig-preview").innerHTML, /src="http:\/\/provider\/video\.mp4"/)
})
