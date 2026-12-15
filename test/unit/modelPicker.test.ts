import assert from "node:assert/strict"
import { test } from "node:test"
import { buildModelPicker, type ModelPickerRow } from "../../src/core/modelPicker.ts"
import { parseAliases, type ProviderAliases } from "../../src/core/modelAliases.ts"
import type { ModelOption } from "../../src/protocol.ts"

const opt = (modelID: string, label = modelID): ModelOption => ({ modelID, label })

function sampleAliases(): Record<string, ProviderAliases> {
  const parsed = parseAliases({
    version: 1,
    aliases: {
      executor: { model: "deepseek-v4.1-flash", fallbacks: ["step-5", "minimax-m4"], use: "writing code" },
      planner: { model: "muse-ember", fallbacks: [], use: "planning" },
      fast: { model: "muse-ember-mini", fallbacks: [], use: "quick" },
      trivial: { model: "muse-ember-lite", fallbacks: [], use: "trivial" },
      auto: { model: null, fallbacks: [], use: "…", routes_to: ["planner", "executor", "fast", "trivial"] },
      "claude-sonnet-5-5": { model: "claude-sonnet-5-5-real", use: "anthropic named" },
    },
  })
  assert.ok(parsed)
  return { fakeproxy: parsed }
}

const baseModels: ModelOption[] = [
  opt("fakeproxy/claude-sonnet-5-5", "Claude Sonnet 5.5 · Proxy de teste"),
  opt("fakeproxy/executor", "executor · proxy"),
  opt("fakeproxy/planner", "planner · proxy"),
  opt("fakeproxy/fast", "fast · proxy"),
  opt("fakeproxy/trivial", "trivial · proxy"),
  opt("fakeproxy/auto", "auto · proxy"),
  opt("fakeproxy/step-5", "step-5 · Proxy de teste"),
  opt("opencode-go/minimax-m4", "MiniMax M4 · opencode-go"),
  opt("outro/modelo-x", "Modelo X · outro"),
]
const baseProviders = [
  { id: "fakeproxy", name: "Proxy de teste" },
  { id: "opencode-go", name: "OpenCode Go" },
  { id: "outro", name: "Outro" },
]

function separators(rows: ModelPickerRow[]): string[] {
  return rows.filter((r) => r.kind === "separator").map((r) => (r as { label: string }).label)
}
function modelRows(rows: ModelPickerRow[]) {
  return rows.filter((r) => r.kind === "model") as Extract<ModelPickerRow, { kind: "model" }>[]
}

test("buildModelPicker com endpoint: grupos por ordem, agora: e detalhe", () => {
  const rows = buildModelPicker({
    models: baseModels,
    providers: baseProviders,
    aliases: sampleAliases(),
    activeModelID: "fakeproxy/executor",
  })
  assert.deepEqual(separators(rows), [
    "Proxy de teste · por finalidade",
    "Mais capazes · índice 40 ou mais",
    "Sem avaliação · Outro",
  ])
  const models = modelRows(rows)
  // Every model appears exactly once.
  assert.deepEqual(new Set(models.map((m) => m.modelID)), new Set(baseModels.map((m) => m.modelID)))
  assert.equal(models.length, baseModels.length)
  // Alias order: planner, executor, fast, trivial, auto, then endpoint extras.
  const aliasGroup = models.slice(0, 6).map((m) => m.modelID)
  assert.deepEqual(aliasGroup, [
    "fakeproxy/planner",
    "fakeproxy/executor",
    "fakeproxy/fast",
    "fakeproxy/trivial",
    "fakeproxy/auto",
    "fakeproxy/claude-sonnet-5-5",
  ])
  const executor = models.find((m) => m.modelID === "fakeproxy/executor")!
  assert.equal(executor.description, "agora: deepseek-v4.1-flash · fakeproxy/executor · atual")
  assert.equal(executor.detail, "Escrever código · se falhar: step-5, minimax-m4")
  assert.ok(executor.label.startsWith("$(check) "))
  assert.equal(executor.active, true)
  const auto = models.find((m) => m.modelID === "fakeproxy/auto")!
  assert.equal(auto.description, "fakeproxy/auto")
  assert.equal(auto.detail, "Escolhe o modelo em cada pedido: planner, executor, fast, trivial")
  const planner = models.find((m) => m.modelID === "fakeproxy/planner")!
  assert.equal(planner.description, "agora: muse-ember · fakeproxy/planner")
  assert.equal(planner.detail, "Planear e analisar")
  const step = models.find((m) => m.modelID === "fakeproxy/step-5")!
  assert.equal(step.description, "fakeproxy/step-5 · índice 40")
  assert.equal(step.detail, undefined)
  const go = models.find((m) => m.modelID === "opencode-go/minimax-m4")!
  assert.equal(go.description, "opencode-go/minimax-m4 · índice 47")
})

test("buildModelPicker sem endpoint: fallback só com pelo menos dois nomes-tier", () => {
  const rows = buildModelPicker({ models: baseModels, providers: baseProviders, aliases: undefined })
  assert.deepEqual(separators(rows), [
    "Proxy de teste · por finalidade",
    "Mais capazes · índice 40 ou mais",
    "Sem avaliação · Proxy de teste",
    "Sem avaliação · Outro",
  ])
  const models = modelRows(rows)
  const aliasGroup = models.slice(0, 5).map((m) => m.modelID)
  assert.deepEqual(aliasGroup, [
    "fakeproxy/planner",
    "fakeproxy/executor",
    "fakeproxy/fast",
    "fakeproxy/trivial",
    "fakeproxy/auto",
  ])
  // No "agora:" without endpoint data, but the use labels still show for the
  // fallback aliases? No: detail only comes from endpoint data.
  const executor = models.find((m) => m.modelID === "fakeproxy/executor")!
  assert.equal(executor.description, "fakeproxy/executor")
  assert.equal(executor.detail, undefined)
})

test("buildModelPicker: um só modelo chamado fast não é alias (fallback)", () => {
  const rows = buildModelPicker({
    models: [opt("outro/fast"), opt("outro/modelo-x")],
    providers: [{ id: "outro", name: "Outro" }],
  })
  assert.deepEqual(separators(rows), ["Sem avaliação · Outro"])
  assert.deepEqual(modelRows(rows).map((m) => m.modelID), ["outro/fast", "outro/modelo-x"])
})

test("buildModelPicker: opencode-go nunca usa o fallback de aliases", () => {
  const rows = buildModelPicker({
    models: [opt("opencode-go/planner"), opt("opencode-go/executor"), opt("opencode-go/fast")],
    providers: baseProviders,
  })
  assert.deepEqual(separators(rows), ["Sem avaliação · OpenCode Go"])
})

test("buildModelPicker: alias do endpoint que o provider não oferece não aparece", () => {
  const aliases = {
    fakeproxy: parseAliases({
      version: 1,
      aliases: {
        executor: { model: "real-x", use: "writing" },
        fantasma: { model: "real-y", use: "ghost" },
      },
    })!,
  }
  const rows = buildModelPicker({
    models: [opt("fakeproxy/executor"), opt("fakeproxy/step-5")],
    providers: baseProviders,
    aliases,
  })
  const ids = modelRows(rows).map((m) => m.modelID)
  assert.ok(!ids.some((id) => id.includes("fantasma")))
  assert.deepEqual(separators(rows), [
    "Proxy de teste · por finalidade",
    "Mais capazes · índice 40 ou mais",
  ])
})

test("buildModelPicker: dois proxies, cada um com os seus dois grupos", () => {
  const aliases = {
    fakeproxy: parseAliases({ version: 1, aliases: { executor: { model: "real-a", use: "a" } } })!,
    outro: parseAliases({ version: 1, aliases: { planner: { model: "real-b", use: "b" } } })!,
  }
  const rows = buildModelPicker({
    models: [opt("fakeproxy/executor"), opt("fakeproxy/step-5"), opt("outro/planner"), opt("outro/modelo-x")],
    providers: baseProviders,
    aliases,
  })
  assert.deepEqual(separators(rows), [
    "Proxy de teste · por finalidade",
    "Outro · por finalidade",
    "Mais capazes · índice 40 ou mais",
    "Sem avaliação · Outro",
  ])
  const models = modelRows(rows)
  assert.equal(models.find((m) => m.modelID === "outro/planner")!.description, "agora: real-b · outro/planner")
})

test("buildModelPicker: rótulo do utilizador mantém-se; $( do servidor é partido", () => {
  const rows = buildModelPicker({
    models: [opt("fakeproxy/executor", "O meu rótulo $(error)"), opt("fakeproxy/$(boom)", "x")],
    providers: baseProviders,
    aliases: sampleAliases(),
  })
  const models = modelRows(rows)
  const executor = models.find((m) => m.modelID === "fakeproxy/executor")!
  assert.equal(executor.label, "O meu rótulo $ (error)")
  // A modelID carrying "$(" never matches the active prefix "$(check) " —
  // only the codicon the server puts in the label is broken.
  for (const m of models) {
    assert.ok(!m.label.replace("$(check) ", "").includes("$("), m.label)
  }
})

test("buildModelPicker: lista vazia, provider sem nome usa o id, marca de activo", () => {
  assert.deepEqual(buildModelPicker({ models: [] }), [])
  const rows = buildModelPicker({
    models: [opt("semnome/executor"), opt("semnome/planner")],
    providers: [{ id: "semnome" }],
    activeModelID: "semnome/planner",
  })
  assert.deepEqual(separators(rows), ["semnome · por finalidade"])
  const planner = modelRows(rows).find((m) => m.modelID === "semnome/planner")!
  assert.equal(planner.active, true)
  assert.ok(planner.label.startsWith("$(check) "))
  assert.ok(planner.description.endsWith(" · atual"))
})

test("buildModelPicker: opencode-go e outro antes do proxy na lista ficam depois dos grupos do proxy", () => {
  const rows = buildModelPicker({
    models: [
      opt("opencode-go/minimax-m4", "MiniMax M4 · opencode-go"),
      opt("outro/modelo-x", "Modelo X · outro"),
      opt("fakeproxy/executor", "executor · proxy"),
      opt("fakeproxy/step-5", "step-5 · Proxy de teste"),
    ],
    providers: baseProviders,
    aliases: sampleAliases(),
  })
  assert.deepEqual(separators(rows), [
    "Proxy de teste · por finalidade",
    "Mais capazes · índice 40 ou mais",
    "Sem avaliação · Outro",
  ])
})

test("buildModelPicker: capacidade por índice, entre providers, e o resto por provider", () => {
  const rows = buildModelPicker({
    models: [
      opt("opencode/deepseek-v4.1-flash-free"),
      opt("opencode/big-pickle"),
      opt("opencode-go/gpt-6-luna"),
      opt("opencode-go/step-5"),
      opt("opencode-go/mimo-v2.6-pro"),
      opt("opencode-go/hy4"),
      opt("opencode-go/kimi-k3.1-pro"),
      opt("opencode-go/constructor"),
    ],
    providers: [{ id: "opencode", name: "OpenCode Zen" }, { id: "opencode-go", name: "OpenCode Go" }],
    activeModelID: "opencode-go/step-5",
  })
  assert.deepEqual(
    rows.map((r) => (r.kind === "separator" ? `# ${r.label}` : r.description)),
    [
      "# Mais capazes · índice 40 ou mais",
      "opencode-go/kimi-k3.1-pro · índice 47",
      "opencode-go/step-5 · índice 40 · atual",
      "# Capacidade média · índice 30 a 39",
      "opencode/deepseek-v4.1-flash-free · índice 32",
      "opencode-go/mimo-v2.6-pro · índice 30",
      "# Mais simples · índice abaixo de 30",
      "opencode-go/gpt-6-luna · índice 28",
      "# Sem avaliação · OpenCode Zen",
      "opencode/big-pickle",
      "# Sem avaliação · OpenCode Go",
      "opencode-go/hy4",
      "opencode-go/constructor",
    ],
  )
})
