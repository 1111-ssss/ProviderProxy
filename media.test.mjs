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
