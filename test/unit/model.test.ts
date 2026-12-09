import assert from "node:assert/strict"
import { test } from "node:test"
import { modelVariantFromOptions, parseModelID, resolveModelOptions, toModelOptions } from "../../src/core/model.ts"
import type { ModelOption } from "../../src/protocol.ts"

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

// ---------- toModelOptions (config.providers, a leitura do T15) ----------

// Forma do SDK v1: {providers: [{id, models: {"<modelo>": Model}}], default}.
function sdkProviders(): Record<string, unknown> {
  return {
    providers: [
      {
        id: "gateway",
        models: {
          executor: { id: "executor", providerID: "gateway", name: "Executor", limit: { context: 200000 } },
          "muse-ember": { id: "muse-ember", providerID: "gateway", limit: { context: 128000 } },
        },
      },
      {
        id: "opencode-go",
        models: {
          "kimi-k3": { id: "kimi-k3", providerID: "opencode-go", name: "Kimi K3", limit: { context: 256000 } },
        },
      },
    ],
    default: { gateway: "executor" },
  }
}

test("toModelOptions: lê os modelos de config.providers por ordem, com nome e provider no rótulo", () => {
  assert.deepEqual(toModelOptions(sdkProviders()), [
    { label: "Executor · gateway", modelID: "gateway/executor" },
    { label: "muse-ember · gateway", modelID: "gateway/muse-ember" },
    { label: "Kimi K3 · opencode-go", modelID: "opencode-go/kimi-k3" },
  ])
})

test("toModelOptions: aceita a lista solta, models como lista e id canónico do modelo", () => {
  const providers = sdkProviders().providers as Array<Record<string, unknown>>
  assert.equal(toModelOptions(providers)[0].modelID, "gateway/executor")
  assert.deepEqual(
    toModelOptions({ providers: [{ id: "p1", models: [{ id: "m1", name: "Um" }, { sem: "id" }] }] }),
    [{ label: "Um · p1", modelID: "p1/m1" }],
  )
  // Chave e model.id divergem: vale o id (o nome que o servidor espera no prompt).
  assert.deepEqual(
    toModelOptions({ providers: [{ id: "gateway", models: { executor: { id: "executor-v2" } } }] }),
    [{ label: "executor-v2 · gateway", modelID: "gateway/executor-v2" }],
  )
  // Sem id no modelo, fica a chave; sem limite.context o modelo entra na mesma
  // (só a percentagem do T15 precisa do limite).
  assert.deepEqual(toModelOptions({ providers: [{ id: "p1", models: { sem: {}, outro: "lixo" } }] }), [
    { label: "sem · p1", modelID: "p1/sem" },
  ])
})

test("toModelOptions: ignora entradas sem id, deduplica e entrada irreconhecível vale por []", () => {
  assert.deepEqual(toModelOptions(undefined), [])
  assert.deepEqual(toModelOptions({}), [])
  assert.deepEqual(toModelOptions({ providers: "não-lista" }), [])
  assert.deepEqual(
    toModelOptions({
      providers: [
        { models: { m: { id: "m" } } },
        { id: "p1", models: { m: { id: "m" }, outra: { id: "m" } } },
        "lixo",
      ],
    }),
    [{ label: "m · p1", modelID: "p1/m" }],
  )
})

test("modelVariantFromOptions: reasoningEffort/effort/variant, por esta ordem; o resto é ausente", () => {
  assert.equal(modelVariantFromOptions({ reasoningEffort: " medium " }), "medium")
  assert.equal(modelVariantFromOptions({ effort: "high", variant: "low" }), "high")
  assert.equal(modelVariantFromOptions({ reasoningEffort: " ", variant: "x" }), "x")
  assert.equal(modelVariantFromOptions({ reasoningEffort: 2 }), undefined)
  assert.equal(modelVariantFromOptions({ outro: "medium" }), undefined)
  assert.equal(modelVariantFromOptions(undefined), undefined)
  assert.equal(modelVariantFromOptions("medium"), undefined)
})

test("toModelOptions: variante das options do modelo (reserva: as do provider), omitida quando não existe", () => {
  const out = toModelOptions({
    providers: [
      {
        id: "gateway",
        options: { reasoningEffort: "low" },
        models: {
          "muse-ember": { id: "muse-ember", name: "Muse Ember", options: { reasoningEffort: "medium" } },
          executor: { id: "executor" },
        },
      },
    ],
  })
  assert.deepEqual(out, [
    { label: "Muse Ember · gateway", modelID: "gateway/muse-ember", variant: "medium" },
    { label: "executor · gateway", modelID: "gateway/executor", variant: "low" },
  ])
})

// ---------- resolveModelOptions (T26: a config só filtra e ordena) ----------

const DISCOVERED: ModelOption[] = [
  { label: "Executor · gateway", modelID: "gateway/executor" },
  { label: "Muse · gateway", modelID: "gateway/muse-ember" },
  { label: "Kimi · opencode-go", modelID: "opencode-go/kimi-k3" },
]

test("resolveModelOptions: a variante descoberta atravessa a limpeza e o filtro do utilizador (T35)", () => {
  const discovered: ModelOption[] = [
    { label: "Muse · gateway", modelID: "gateway/muse-ember", variant: "medium" },
    { label: "Executor · gateway", modelID: "gateway/executor" },
  ]
  const configured: ModelOption[] = [{ label: "meu muse", modelID: "gateway/muse-ember" }]
  assert.deepEqual(resolveModelOptions(discovered, configured, true).models, [
    { label: "meu muse", modelID: "gateway/muse-ember", variant: "medium" },
  ])
  assert.deepEqual(resolveModelOptions(discovered, [], false).models, discovered)
})

test("resolveModelOptions: sem definição do utilizador, todos os descobertos pela ordem dos providers", () => {
  const configured: ModelOption[] = [{ label: "curado", modelID: "opencode-go/kimi-k3" }]
  assert.deepEqual(resolveModelOptions(DISCOVERED, configured, false), { models: DISCOVERED, missing: [] })
  assert.deepEqual(resolveModelOptions(DISCOVERED, [], true), { models: DISCOVERED, missing: [] })
})

test("resolveModelOptions: definida pelo utilizador, filtra e ordena pela lista dele", () => {
  const configured: ModelOption[] = [
    { label: "o meu kimi", modelID: "opencode-go/kimi-k3" },
    { label: "o meu executor", modelID: "gateway/executor" },
  ]
  assert.deepEqual(resolveModelOptions(DISCOVERED, configured, true), {
    models: [
      { label: "o meu kimi", modelID: "opencode-go/kimi-k3" },
      { label: "o meu executor", modelID: "gateway/executor" },
    ],
    missing: [],
  })
})

test("resolveModelOptions: configurados que não existem nos providers ficam de fora e são devolvidos em missing", () => {
  const configured: ModelOption[] = [
    { label: "executor", modelID: "gateway/executor" },
    { label: "fantasma", modelID: "gateway/inexistente" },
    { label: "sem provider", modelID: "outro/x" },
  ]
  assert.deepEqual(resolveModelOptions(DISCOVERED, configured, true), {
    models: [{ label: "executor", modelID: "gateway/executor" }],
    missing: [
      { label: "fantasma", modelID: "gateway/inexistente" },
      { label: "sem provider", modelID: "outro/x" },
    ],
  })
})

test("resolveModelOptions: nenhum configurado existe cai para todos os descobertos (seletor nunca vazio)", () => {
  const configured: ModelOption[] = [{ label: "fantasma", modelID: "gateway/inexistente" }]
  const resolved = resolveModelOptions(DISCOVERED, configured, true)
  assert.deepEqual(resolved.models, DISCOVERED)
  assert.deepEqual(resolved.missing, configured)
})

test("resolveModelOptions: sem descobertos volta aos configurados limpos (reserva pré-ligação)", () => {
  const configured: ModelOption[] = [
    { label: "  ", modelID: " gateway/executor " },
    { label: "duplicado", modelID: "gateway/executor" },
    { label: "sem id", modelID: " " },
  ]
  const resolved = resolveModelOptions([], configured, true)
  assert.deepEqual(resolved.models, [{ label: "gateway/executor", modelID: "gateway/executor" }])
  assert.deepEqual(resolved.missing, resolved.models)
  assert.deepEqual(resolveModelOptions([], undefined, false), { models: [], missing: [] })
})

