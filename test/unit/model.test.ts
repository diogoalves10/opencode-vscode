import assert from "node:assert/strict"
import { test } from "node:test"
import { parseModelID } from "../../src/core/model.ts"

test("parseModelID: provider/modelo explícito", () => {
  assert.deepEqual(parseModelID("gateway/executor", "opencode-go"), {
    providerID: "gateway",
    modelID: "executor",
  })
  assert.deepEqual(parseModelID("opencode-go/minimax-m4", "opencode-go"), {
    providerID: "opencode-go",
    modelID: "minimax-m4",
  })
})

test("parseModelID: sem barra usa o provider predefinido", () => {
  assert.deepEqual(parseModelID("executor", "gateway"), { providerID: "gateway", modelID: "executor" })
  assert.deepEqual(parseModelID("executor", "opencode-go"), {
    providerID: "opencode-go",
    modelID: "executor",
  })
})

test("parseModelID: só a primeira barra separa", () => {
  assert.deepEqual(parseModelID("a/b/c", "fallback"), { providerID: "a", modelID: "b/c" })
})

test("parseModelID: barra no início conta como sem provider", () => {
  assert.deepEqual(parseModelID("/executor", "gateway"), { providerID: "gateway", modelID: "/executor" })
})

test("parseModelID: casos-limite (vazio e barra final)", () => {
  assert.deepEqual(parseModelID("", "gateway"), { providerID: "gateway", modelID: "" })
  assert.deepEqual(parseModelID("gateway/", "opencode-go"), { providerID: "gateway", modelID: "" })
})

