import assert from "node:assert/strict"
import { test } from "node:test"
import {
  buildContextUsage,
  CONTEXT_WARNING_PERCENT,
  contextLimitFor,
  contextTokensUsed,
  formatCost,
  formatTokenCount,
  SessionUsage,
  toContextLimits,
} from "../../src/core/contextUsage.ts"
import type { UiPart } from "../../src/protocol.ts"

// Formas do SDK v1: `config.providers` é
// {providers: [{id, models: {"<modelo>": {id, providerID, limit: {context, output}}}}],
//  default: {...}} e o `step-finish` traz {cost, tokens: {input, output, reasoning,
// cache: {read, write}}} (a UI achata a cache para cacheRead/cacheWrite).
function sdkProviders(): Record<string, unknown> {
  return {
    providers: [
      {
        id: "gateway",
        name: "Gateway",
        models: {
          executor: { id: "executor", providerID: "gateway", limit: { context: 200000, output: 8192 } },
          "muse-ember": { id: "muse-ember", providerID: "gateway", limit: { context: 128000, output: 4096 } },
        },
      },
      {
        id: "opencode-go",
        models: {
          "kimi-k3": { id: "kimi-k3", providerID: "opencode-go", limit: { context: 256000, output: 8192 } },
        },
      },
    ],
    default: { gateway: "executor" },
  }
}

function stepFinish(extra: Record<string, unknown> = {}): UiPart {
  return {
    id: "part1",
    messageID: "msg1",
    type: "step-finish",
    cost: 0.01,
    tokens: { input: 1000, output: 500, reasoning: 100, cacheRead: 200, cacheWrite: 50 },
    ...extra,
  } as UiPart
}

// ---------- contextTokensUsed ----------

test("contextTokensUsed: input + cacheRead + cacheWrite, sem output nem reasoning", () => {
  assert.equal(
    contextTokensUsed({ input: 1000, output: 500, reasoning: 100, cacheRead: 200, cacheWrite: 50 }),
    1250,
  )
  assert.equal(contextTokensUsed({ input: 0, output: 9999, reasoning: 9999, cacheRead: 0, cacheWrite: 0 }), 0)
})

test("contextTokensUsed: aceita a forma do SDK com cache {read, write}", () => {
  assert.equal(
    contextTokensUsed({ input: 1000, output: 500, reasoning: 100, cache: { read: 200, write: 50 } }),
    1250,
  )
  // A forma achatada da UI ganha quando as duas vêm juntas.
  assert.equal(contextTokensUsed({ input: 10, cacheRead: 1, cacheWrite: 2, cache: { read: 90, write: 90 } }), 13)
})

test("contextTokensUsed: valores inválidos contam como 0 e nunca rebentam", () => {
  assert.equal(contextTokensUsed(undefined), 0)
  assert.equal(contextTokensUsed(null), 0)
  assert.equal(contextTokensUsed("tokens"), 0)
  assert.equal(contextTokensUsed([100, 200]), 0)
  assert.equal(contextTokensUsed({}), 0)
  assert.equal(contextTokensUsed({ input: -5, cacheRead: Number.NaN, cacheWrite: "x" }), 0)
  assert.equal(contextTokensUsed({ input: 10.9, cacheRead: 2.5 }), 12)
})

// ---------- toContextLimits ----------

test("toContextLimits: lê limit.context de config.providers por provider/modelo", () => {
  assert.deepEqual(toContextLimits(sdkProviders()), {
    "gateway/executor": 200000,
    "gateway/muse-ember": 128000,
    "opencode-go/kimi-k3": 256000,
  })
})

test("toContextLimits: aceita a lista de providers solta e models como lista", () => {
  const providers = sdkProviders().providers as Array<Record<string, unknown>>
  assert.equal(toContextLimits(providers)["gateway/executor"], 200000)
  assert.deepEqual(
    toContextLimits({
      providers: [
        {
          id: "p1",
          models: [{ id: "m1", providerID: "p1", limit: { context: 64000 } }],
        },
      ],
    }),
    { "p1/m1": 64000 },
  )
})

test("toContextLimits: quando a chave e o model.id divergem, regista os dois nomes", () => {
  assert.deepEqual(
    toContextLimits({
      providers: [
        {
          id: "gateway",
          models: { executor: { id: "executor-v2", providerID: "gateway", limit: { context: 200000 } } },
        },
      ],
    }),
    { "gateway/executor": 200000, "gateway/executor-v2": 200000 },
  )
})

test("toContextLimits: ignora limites inválidos e entradas sem id", () => {
  const limits = toContextLimits({
    providers: [
      { id: "p1", models: { zero: { limit: { context: 0 } }, neg: { limit: { context: -1 } }, txt: { limit: { context: "200000" } }, sem: {} } },
      { models: { m: { limit: { context: 1000 } } } },
      "lixo",
      null,
    ],
  })
  assert.deepEqual(limits, {})
})

test("toContextLimits: entrada irreconhecível vale por {}", () => {
  assert.deepEqual(toContextLimits(undefined), {})
  assert.deepEqual(toContextLimits(null), {})
  assert.deepEqual(toContextLimits({}), {})
  assert.deepEqual(toContextLimits({ providers: "não-lista" }), {})
  assert.deepEqual(toContextLimits("providers"), {})
})

// ---------- contextLimitFor ----------

test("contextLimitFor: lookup exacto por provider/modelo", () => {
  const limits = toContextLimits(sdkProviders())
  assert.equal(contextLimitFor(limits, "gateway/executor"), 200000)
  assert.equal(contextLimitFor(limits, " gateway/muse-ember "), 128000)
  assert.equal(contextLimitFor(limits, "gateway/desconhecido"), undefined)
  assert.equal(contextLimitFor(limits, "executor"), undefined)
  assert.equal(contextLimitFor(limits, ""), undefined)
  assert.equal(contextLimitFor(limits, undefined), undefined)
  assert.equal(contextLimitFor(undefined, "gateway/executor"), undefined)
  assert.equal(contextLimitFor({}, "gateway/executor"), undefined)
})

// ---------- buildContextUsage ----------

test("buildContextUsage: percentagem contra o limite e aviso desligado abaixo de 80%", () => {
  const usage = buildContextUsage(84000, 200000, 0.1234)
  assert.equal(usage.tokensUsed, 84000)
  assert.equal(usage.limit, 200000)
  assert.equal(usage.percent, 42)
  assert.equal(usage.warning, false)
  assert.equal(usage.totalCost, 0.1234)
  assert.equal(usage.label, "Contexto 42% · 84 000 / 200 000 tokens · Custo $0.1234")
})

test("buildContextUsage: aos 80% exactos o aviso liga (CONTEXT_WARNING_PERCENT)", () => {
  assert.equal(CONTEXT_WARNING_PERCENT, 80)
  const at = buildContextUsage(160000, 200000, 1)
  assert.equal(at.percent, 80)
  assert.equal(at.warning, true)
  const below = buildContextUsage(158000, 200000, 1)
  assert.equal(below.percent, 79)
  assert.equal(below.warning, false)
  const above = buildContextUsage(224000, 200000, 1)
  assert.equal(above.percent, 112)
  assert.equal(above.warning, true)
})

test("buildContextUsage: sem limite conhecido mostra tokens e custo, sem percentagem nem aviso", () => {
  const usage = buildContextUsage(5000, undefined, 0.5)
  assert.equal(usage.percent, undefined)
  assert.equal(usage.warning, false)
  assert.ok(!("limit" in usage))
  assert.equal(usage.label, "5 000 tokens · Custo $0.5000")
  assert.equal(buildContextUsage(5000, 0, 0.5).percent, undefined)
  assert.equal(buildContextUsage(5000, Number.NaN, 0.5).warning, false)
})

test("buildContextUsage: sem tokens nem custo o label é vazio", () => {
  assert.deepEqual(buildContextUsage(0, 200000, 0), {
    tokensUsed: 0,
    limit: 200000,
    percent: 0,
    totalCost: 0,
    warning: false,
    label: "",
  })
  assert.equal(buildContextUsage(-1, undefined, -2).label, "")
})

// ---------- formatação ----------

test("formatTokenCount: agrupa de três em três em pt-PT", () => {
  assert.equal(formatTokenCount(0), "0")
  assert.equal(formatTokenCount(999), "999")
  assert.equal(formatTokenCount(1000), "1 000")
  assert.equal(formatTokenCount(200000), "200 000")
  assert.equal(formatTokenCount(1234567), "1 234 567")
  assert.equal(formatTokenCount(-5), "0")
  assert.equal(formatTokenCount("1000"), "0")
})

test("formatCost: $ com quatro casas; inválidos valem $0.0000", () => {
  assert.equal(formatCost(0.5), "$0.5000")
  assert.equal(formatCost(12.34567), "$12.3457")
  assert.equal(formatCost(0), "$0.0000")
  assert.equal(formatCost(-1), "$0.0000")
  assert.equal(formatCost(undefined), "$0.0000")
})

// ---------- SessionUsage ----------

test("SessionUsage: acumula o custo de todos os step-finish e fica com os tokens do último", () => {
  const usage = new SessionUsage()
  usage.addPart(stepFinish({ id: "s1", cost: 0.1 }))
  usage.addPart(
    stepFinish({
      id: "s2",
      cost: 0.2,
      tokens: { input: 2000, output: 800, reasoning: 0, cacheRead: 0, cacheWrite: 0 },
    }),
  )
  const snap = usage.snapshot(200000)
  assert.equal(snap.totalCost, 0.3)
  assert.equal(snap.tokensUsed, 2000)
  assert.equal(snap.percent, 1)
})

test("SessionUsage: a mesma part reenviada substitui, não duplica o custo", () => {
  const usage = new SessionUsage()
  usage.addPart(stepFinish({ id: "s1", cost: 0.5 }))
  usage.addPart(stepFinish({ id: "s1", cost: 0.7 }))
  const snap = usage.snapshot()
  assert.equal(snap.totalCost, 0.7)
  assert.equal(snap.tokensUsed, 1250)
})

test("SessionUsage: ignora parts que não são step-finish e entradas inválidas", () => {
  const usage = new SessionUsage()
  usage.addPart({ id: "t1", messageID: "m1", type: "text", text: "olá" })
  usage.addPart({ id: "tool1", messageID: "m1", type: "tool", tool: "read", status: "completed" })
  usage.addPart(null)
  usage.addPart("step-finish")
  usage.addPart(undefined)
  const snap = usage.snapshot(200000)
  assert.equal(snap.tokensUsed, 0)
  assert.equal(snap.totalCost, 0)
  assert.equal(snap.label, "")
})

test("SessionUsage: parts sem id acumulam cada uma; snapshot sem limite não inventa percentagem", () => {
  const usage = new SessionUsage()
  usage.addPart({ messageID: "m1", type: "step-finish", cost: 0.25, tokens: { input: 100, cacheRead: 0, cacheWrite: 0 } })
  usage.addPart({ messageID: "m2", type: "step-finish", cost: 0.25, tokens: { input: 300, cacheRead: 0, cacheWrite: 0 } })
  const snap = usage.snapshot()
  assert.equal(snap.totalCost, 0.5)
  assert.equal(snap.tokensUsed, 300)
  assert.equal(snap.percent, undefined)
  assert.equal(snap.label, "300 tokens · Custo $0.5000")
})

test("SessionUsage: reset recomeça do zero (trocar de sessão, repor histórico)", () => {
  const usage = new SessionUsage()
  usage.addPart(stepFinish({ id: "s1", cost: 0.5 }))
  usage.reset()
  assert.equal(usage.snapshot(200000).label, "")
  usage.addPart(stepFinish({ id: "s2", cost: 0.1 }))
  const snap = usage.snapshot(200000)
  assert.equal(snap.totalCost, 0.1)
  assert.equal(snap.tokensUsed, 1250)
})

