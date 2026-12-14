import assert from "node:assert/strict"
import { test } from "node:test"
import { statusBarText, statusBarTooltip } from "../../src/core/statusBar.ts"

test("statusBarText: estado do servidor em pt-PT, sem modelo fora de ready/busy", () => {
  assert.equal(statusBarText({ activity: "off", modelID: "gateway/executor" }), "$(circle-outline) OpenCode: desligado")
  assert.equal(statusBarText({ activity: "starting" }), "$(loading~spin) OpenCode: a arrancar…")
  assert.equal(statusBarText({ activity: "reconnecting" }), "$(loading~spin) OpenCode: a reconectar…")
  assert.equal(statusBarText({ activity: "error" }), "$(error) OpenCode: erro")
})

test("statusBarText: modelo activo aparece quando pronto e quando a trabalhar", () => {
  assert.equal(
    statusBarText({ activity: "ready", modelID: "gateway/muse-ember" }),
    "$(check) OpenCode · gateway/muse-ember",
  )
  assert.equal(
    statusBarText({ activity: "busy", modelID: "gateway/muse-ember" }),
    "$(sync~spin) OpenCode: a trabalhar · gateway/muse-ember",
  )
  assert.equal(statusBarText({ activity: "ready" }), "$(check) OpenCode")
  assert.equal(statusBarText({ activity: "busy", modelID: "  " }), "$(sync~spin) OpenCode: a trabalhar")
})

test("statusBarTooltip (T73): modelo real atrás do alias só no tooltip", () => {
  const tip = statusBarTooltip({ activity: "ready", modelID: "gateway/executor", aliasModel: "deepseek-v4.1-flash" })
  assert.ok(tip.includes("Modelo: gateway/executor → deepseek-v4.1-flash"))
  // O texto da barra fica curto, sem o modelo real.
  assert.equal(statusBarText({ activity: "ready", modelID: "gateway/executor", aliasModel: "deepseek-v4.1-flash" }), "$(check) OpenCode · gateway/executor")
  assert.ok(!statusBarTooltip({ activity: "ready", modelID: "gateway/executor", aliasModel: "  " }).includes("→"))
})

test("statusBarTooltip: diz o estado, o modelo e que o clique foca o chat", () => {
  const ready = statusBarTooltip({ activity: "ready", modelID: "gateway/executor" })
  assert.ok(ready.includes("servidor pronto"))
  assert.ok(ready.includes("Modelo: gateway/executor"))
  assert.ok(ready.includes("Clica para focar o chat"))
  assert.ok(!statusBarTooltip({ activity: "off" }).includes("Modelo:"))
})
