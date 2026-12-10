import assert from "node:assert/strict"
import { test } from "node:test"
import {
  cleanEffortByModel,
  cleanVariants,
  cycleVariant,
  effortPillLabel,
  isValidVariant,
  modelVariants,
  normalizeVariant,
  orderVariants,
  parseEffortArg,
  resolveVariantForModel,
  variantFromMessageInfo,
} from "../../src/core/effort.ts"

// ---------- cleanVariants / modelVariants (T41) ----------

test("cleanVariants: as chaves do registo ordenadas pela escala; o resto é vazio", () => {
  assert.deepEqual(cleanVariants({ low: {}, medium: {}, high: {}, xhigh: {}, max: {} }), [
    "low",
    "medium",
    "high",
    "xhigh",
    "max",
  ])
  assert.deepEqual(cleanVariants({ none: {}, high: {} }), ["none", "high"])
  assert.deepEqual(cleanVariants(undefined), [])
  assert.deepEqual(cleanVariants(null), [])
  assert.deepEqual(cleanVariants("high"), [])
  assert.deepEqual(cleanVariants(3), [])
  assert.deepEqual(cleanVariants({}), [])
})

test("cleanVariants: uma lista de nomes também vale; aparada, sem vazios nem repetidos (caixa ignorada)", () => {
  assert.deepEqual(cleanVariants([" low ", "HIGH", "high", "", "  ", 2, "medium"]), ["low", "medium", "HIGH"])
})

test("cleanVariants: a escala conhecida ordena a ordem do servidor (gateway/muse-ember)", () => {
  // O OpenCode antepõe low/medium/high por omissão; minimal vem a seguir.
  assert.deepEqual(cleanVariants({ low: {}, medium: {}, high: {}, minimal: {}, xhigh: {}, max: {} }), [
    "minimal",
    "low",
    "medium",
    "high",
    "xhigh",
    "max",
  ])
  assert.deepEqual(cleanVariants({ max: {}, none: {}, xhigh: {}, low: {} }), ["none", "low", "xhigh", "max"])
})

test("cleanVariants: nomes conhecidos reconhecidos sem caixa, grafia do servidor mantida", () => {
  assert.deepEqual(cleanVariants({ MAX: {}, None: {}, High: {} }), ["None", "High", "MAX"])
})

test("cleanVariants: desconhecidos depois dos conhecidos, por ordem do servidor", () => {
  assert.deepEqual(cleanVariants({ turbo: {}, high: {}, zzz: {}, low: {}, alpha: {} }), [
    "low",
    "high",
    "turbo",
    "zzz",
    "alpha",
  ])
  assert.deepEqual(cleanVariants(["turbo", "alpha"]), ["turbo", "alpha"])
})

test("orderVariants: escala conhecida primeiro, resto estável; vazia fica vazia", () => {
  assert.deepEqual(orderVariants(["high", "minimal", "turbo", "none", "low"]), [
    "none",
    "minimal",
    "low",
    "high",
    "turbo",
  ])
  assert.deepEqual(orderVariants([]), [])
})

test("modelVariants: ordena pela escala mesmo com a ordem do servidor do gateway", () => {
  assert.deepEqual(
    modelVariants({ id: "muse-ember", variants: { low: {}, medium: {}, high: {}, minimal: {}, xhigh: {}, max: {} } }),
    ["minimal", "low", "medium", "high", "xhigh", "max"],
  )
})

test("cleanVariants: espaços internos colapsam na limpeza do nome", () => {
  assert.deepEqual(cleanVariants(["muito   alto", "x\t y"]), ["muito alto", "x y"])
})

test("modelVariants: só o `variants` do modelo; provider/options não contam", () => {
  assert.deepEqual(modelVariants({ id: "m", variants: { none: {}, high: {} } }), ["none", "high"])
  assert.deepEqual(modelVariants({ id: "m" }), [])
  assert.deepEqual(modelVariants({ id: "m", options: { variant: "high" } }), [])
  assert.deepEqual(modelVariants({ id: "m", variants: [] }), [])
  assert.deepEqual(modelVariants(undefined), [])
  assert.deepEqual(modelVariants("m"), [])
})

// ---------- normalizeVariant / isValidVariant ----------

test("normalizeVariant: devolve a grafia do servidor, ignorando caixa, diacríticos e espaços", () => {
  const variants = ["low", "Medium", "high"]
  assert.equal(normalizeVariant(variants, " medium "), "Medium")
  assert.equal(normalizeVariant(variants, "HIGH"), "high")
  assert.equal(normalizeVariant(["médio"], "MEDIO"), "médio")
  assert.equal(normalizeVariant(variants, "turbo"), undefined)
  assert.equal(normalizeVariant(variants, ""), undefined)
  assert.equal(normalizeVariant(variants, undefined), undefined)
  assert.equal(normalizeVariant(variants, 2), undefined)
  assert.equal(normalizeVariant([], "high"), undefined)
})

test("isValidVariant: só as oferecidas", () => {
  assert.equal(isValidVariant(["low", "high"], "High"), true)
  assert.equal(isValidVariant(["low", "high"], "max"), false)
  assert.equal(isValidVariant(["low", "high"], undefined), false)
})

// ---------- cleanEffortByModel / resolveVariantForModel ----------

test("cleanEffortByModel: só pares modelo->variante de texto, aparados; o resto cai", () => {
  assert.deepEqual(cleanEffortByModel({ "gateway/muse-ember": " high ", "opencode-go/step-5": "max" }), {
    "gateway/muse-ember": "high",
    "opencode-go/step-5": "max",
  })
  assert.deepEqual(cleanEffortByModel({ a: "", b: "  ", c: 3, "": "high", d: null }), {})
  assert.deepEqual(cleanEffortByModel(undefined), {})
  assert.deepEqual(cleanEffortByModel(null), {})
  assert.deepEqual(cleanEffortByModel("mapa"), {})
  assert.deepEqual(cleanEffortByModel([["a", "high"]]), {})
})

test("resolveVariantForModel: a guardada só quando ainda é oferecida por esse modelo", () => {
  const saved = { "gateway/muse-ember": "high", "opencode-go/step-5": "turbo" }
  assert.equal(resolveVariantForModel(saved, "gateway/muse-ember", ["low", "high"]), "high")
  assert.equal(resolveVariantForModel(saved, "gateway/muse-ember", ["low", "medium"]), undefined)
  assert.equal(resolveVariantForModel(saved, "opencode-go/step-5", ["low", "high"]), undefined)
  assert.equal(resolveVariantForModel(saved, "outro/modelo", ["high"]), undefined)
  assert.equal(resolveVariantForModel(undefined, "gateway/muse-ember", ["high"]), undefined)
  assert.equal(resolveVariantForModel(null, "gateway/muse-ember", ["high"]), undefined)
  assert.equal(resolveVariantForModel(saved, "gateway/muse-ember", []), undefined)
})

// ---------- cycleVariant ----------

test("cycleVariant: Padrão -> variantes -> Padrão; desconhecida conta como Padrão", () => {
  const variants = ["low", "medium", "high"]
  assert.equal(cycleVariant(variants, undefined), "low")
  assert.equal(cycleVariant(variants, "low"), "medium")
  assert.equal(cycleVariant(variants, "MEDIUM"), "high")
  assert.equal(cycleVariant(variants, "high"), undefined)
  assert.equal(cycleVariant(variants, "turbo"), "low")
  assert.equal(cycleVariant(variants, ""), "low")
  assert.equal(cycleVariant(variants, 3), "low")
})

test("cycleVariant: sem variantes fica sempre no Padrão", () => {
  assert.equal(cycleVariant([], undefined), undefined)
  assert.equal(cycleVariant([], "high"), undefined)
})

test("cycleVariant: segue a escala conhecida, não a ordem de entrada", () => {
  const serverOrder = ["low", "medium", "high", "minimal", "xhigh", "max"]
  assert.equal(cycleVariant(serverOrder, undefined), "minimal")
  assert.equal(cycleVariant(serverOrder, "minimal"), "low")
  assert.equal(cycleVariant(serverOrder, "high"), "xhigh")
  assert.equal(cycleVariant(serverOrder, "MAX"), undefined)
  assert.equal(cycleVariant(["high", "low"], "low"), "high")
})

// ---------- effortPillLabel ----------

test("effortPillLabel: `⚡ nome` com variante, `Padrão` sem ela", () => {
  assert.equal(effortPillLabel("high"), "⚡ high")
  assert.equal(effortPillLabel(" high "), "⚡ high")
  assert.equal(effortPillLabel(undefined), "Padrão")
  assert.equal(effortPillLabel(""), "Padrão")
  assert.equal(effortPillLabel("   "), "Padrão")
  assert.equal(effortPillLabel(2), "Padrão")
})

// ---------- variantFromMessageInfo ----------

test("variantFromMessageInfo: variant, depois reasoningEffort, depois effort; o resto é ausente", () => {
  assert.equal(variantFromMessageInfo({ variant: " high " }), "high")
  assert.equal(variantFromMessageInfo({ variant: " ", reasoningEffort: "low" }), "low")
  assert.equal(variantFromMessageInfo({ reasoningEffort: "medium", effort: "low" }), "medium")
  assert.equal(variantFromMessageInfo({ effort: "max" }), "max")
  assert.equal(variantFromMessageInfo({ cost: 1 }), undefined)
  assert.equal(variantFromMessageInfo({ variant: 3 }), undefined)
  assert.equal(variantFromMessageInfo(undefined), undefined)
  assert.equal(variantFromMessageInfo("high"), undefined)
})

// ---------- parseEffortArg ----------

test("parseEffortArg: sem argumentos mostra; nome oferecido escolhe (grafia do servidor)", () => {
  const variants = ["low", "medium", "high"]
  assert.deepEqual(parseEffortArg("", variants), { kind: "show" })
  assert.deepEqual(parseEffortArg("   ", variants), { kind: "show" })
  assert.deepEqual(parseEffortArg("high", variants), { kind: "set", variant: "high" })
  assert.deepEqual(parseEffortArg(" HIGH ", variants), { kind: "set", variant: "high" })
})

test("parseEffortArg: default/padrão (com ou sem acento) limpa", () => {
  const variants = ["low", "high"]
  assert.deepEqual(parseEffortArg("default", variants), { kind: "clear" })
  assert.deepEqual(parseEffortArg("padrão", variants), { kind: "clear" })
  assert.deepEqual(parseEffortArg("PADRAO", variants), { kind: "clear" })
})

test("parseEffortArg: um nome oferecido chamado default ganha ao alias de limpeza", () => {
  assert.deepEqual(parseEffortArg("default", ["default", "high"]), { kind: "set", variant: "default" })
})

test("parseEffortArg: desconhecido lista as opções; sem variantes diz que não há", () => {
  assert.deepEqual(parseEffortArg("turbo", ["low", "high"]), {
    kind: "invalid",
    message: "Esforço desconhecido: turbo. Opções: Padrão, low, high.",
  })
  // A lista de opções também segue a escala, não a ordem de entrada.
  assert.deepEqual(parseEffortArg("turbo", ["high", "minimal", "low"]), {
    kind: "invalid",
    message: "Esforço desconhecido: turbo. Opções: Padrão, minimal, low, high.",
  })
  assert.deepEqual(parseEffortArg("high", []), {
    kind: "invalid",
    message: "Este modelo não tem variantes de esforço.",
  })
  // Limpar continua válido mesmo sem variantes oferecidas.
  assert.deepEqual(parseEffortArg("default", []), { kind: "clear" })
})
