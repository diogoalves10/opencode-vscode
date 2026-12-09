import assert from "node:assert/strict"
import { test } from "node:test"
import {
  agentForCodeAction,
  buildExplainPrompt,
  buildFixPrompt,
  clampRangeToLineCount,
  displayLines,
  formatFileLineRef,
  lineRangeLabel,
  normalizeDiagnostics,
  parseCodeActionPayload,
  planCodeActions,
  type DiagnosticLike,
  type TextRangeLike,
} from "../../src/core/codeActions.ts"

function range(
  startLine: number,
  startCharacter: number,
  endLine: number,
  endCharacter: number,
): TextRangeLike {
  return { startLine, startCharacter, endLine, endCharacter }
}

const selection = range(9, 2, 19, 5)
const cursor = range(9, 2, 9, 2)

function diagnostic(overrides: Partial<DiagnosticLike> = {}): DiagnosticLike {
  return {
    message: "'x' is declared but never used.",
    range: range(9, 2, 9, 3),
    severity: "Erro",
    source: "ts",
    code: 6133,
    ...overrides,
  }
}

// ---------- planCodeActions ----------

test("planCodeActions: diagnóstico no contexto oferece só Corrigir (quickfix)", () => {
  const actions = planCodeActions({ diagnostics: [diagnostic()], range: cursor })
  assert.equal(actions.length, 1)
  assert.equal(actions[0].intent, "fix")
  assert.equal(actions[0].title, "Corrigir com OpenCode")
  assert.equal(actions[0].kindValue, "quickfix")
  assert.equal(actions[0].diagnostics.length, 1)
  assert.equal(actions[0].diagnostics[0].message, "'x' is declared but never used.")
})

test("planCodeActions: seleção sem diagnóstico oferece só Explicar (refactor)", () => {
  const actions = planCodeActions({ diagnostics: [], range: selection })
  assert.deepEqual(
    actions.map((a) => [a.intent, a.title, a.kindValue] as const),
    [["explain", "Explicar com OpenCode", "refactor"]],
  )
  assert.deepEqual(actions[0].diagnostics, [])
  assert.deepEqual(actions[0].range, selection)
})

test("planCodeActions: diagnóstico e seleção oferecem as duas, corrigir primeiro", () => {
  const actions = planCodeActions({ diagnostics: [diagnostic()], range: selection })
  assert.deepEqual(
    actions.map((a) => a.intent),
    ["fix", "explain"],
  )
})

test("planCodeActions: sem diagnóstico e cursor parado não oferece nada", () => {
  assert.deepEqual(planCodeActions({ diagnostics: [], range: cursor }), [])
  assert.deepEqual(planCodeActions({ diagnostics: [], range: undefined }), [])
})

test("planCodeActions: o tipo pedido (only) filtra cada acção", () => {
  const input = { diagnostics: [diagnostic()], range: selection }
  assert.deepEqual(
    planCodeActions({ ...input, only: "quickfix" }).map((a) => a.intent),
    ["fix"],
  )
  assert.deepEqual(
    planCodeActions({ ...input, only: "refactor" }).map((a) => a.intent),
    ["explain"],
  )
  assert.deepEqual(planCodeActions({ ...input, only: "source" }), [])
  // Um pedido específico não casa com o tipo genérico do explicar.
  assert.deepEqual(planCodeActions({ ...input, only: "refactor.extract" }), [])
})

test("planCodeActions: diagnósticos inúteis e duplicados não geram acção a dobrar", () => {
  const actions = planCodeActions({
    diagnostics: [diagnostic(), diagnostic(), { message: "  " }, null, "x", { message: "sem gama" }],
    range: cursor,
  })
  assert.equal(actions.length, 1)
  assert.equal(actions[0].diagnostics.length, 1)
  // A mesma mensagem noutra gama ou severidade é outro diagnóstico.
  const two = planCodeActions({
    diagnostics: [
      diagnostic(),
      diagnostic({ range: range(20, 0, 20, 1) }),
      diagnostic({ severity: "Aviso" }),
    ],
    range: cursor,
  })
  assert.equal(two[0].diagnostics.length, 3)
})

test("planCodeActions: coordenadas negativas e fracionárias são aparadas", () => {
  const actions = planCodeActions({
    diagnostics: [diagnostic({ range: range(-1.7, 2.9, 9.2, -3) })],
    range: range(9.9, -2, 19.1, 5),
  })
  assert.deepEqual(actions[0].diagnostics[0].range, range(0, 2, 9, 0))
  assert.equal(actions[1].intent, "explain")
  assert.deepEqual(actions[1].range, range(9, 0, 19, 5))
})

test("planCodeActions: gama ao contrário vale por vazia (sem explicar)", () => {
  const actions = planCodeActions({ diagnostics: [], range: range(19, 5, 9, 2) })
  assert.deepEqual(actions, [])
})

// ---------- linhas e referências ----------

test("displayLines/lineRangeLabel: uma linha, várias linhas e fim na coluna 0", () => {
  assert.deepEqual(displayLines(range(9, 2, 9, 3)), { start: 10, end: 10 })
  assert.equal(lineRangeLabel(range(9, 2, 9, 3)), "#L10")
  assert.deepEqual(displayLines(range(9, 2, 19, 5)), { start: 10, end: 20 })
  assert.equal(lineRangeLabel(range(9, 2, 19, 5)), "#L10-20")
  // Termina na coluna 0 da linha 20: essa linha não entra na gama.
  assert.deepEqual(displayLines(range(9, 2, 19, 0)), { start: 10, end: 19 })
  assert.equal(lineRangeLabel(range(9, 2, 19, 0)), "#L10-19")
  // Coluna 0 na mesma linha inicial continua a ser essa linha.
  assert.equal(lineRangeLabel(range(9, 0, 9, 0)), "#L10")
})

test("formatFileLineRef: junta caminho e linhas aparando espaços", () => {
  assert.equal(formatFileLineRef(" src/a.ts ", selection), "src/a.ts#L10-20")
  assert.equal(formatFileLineRef("src/a.ts", cursor), "src/a.ts#L10")
})

// ---------- prompts ----------

test("buildFixPrompt: um diagnóstico leva ficheiro, linhas e mensagem com detalhes", () => {
  assert.equal(
    buildFixPrompt("src/a.ts", [diagnostic()]),
    "Corrige este erro em src/a.ts#L10 (Erro; ts; 6133):\n\n'x' is declared but never used.",
  )
})

test("buildFixPrompt: sem severidade/fonte/código não há parêntesis; código 0 conta", () => {
  const plain: DiagnosticLike = { message: "Boom.", range: range(0, 0, 0, 4) }
  assert.equal(buildFixPrompt("a.ts", [plain]), "Corrige este erro em a.ts#L1:\n\nBoom.")
  assert.equal(
    buildFixPrompt("a.ts", [{ ...plain, code: 0 }]),
    "Corrige este erro em a.ts#L1 (0):\n\nBoom.",
  )
})

test("buildFixPrompt: vários diagnósticos viram uma lista, duplicados fora", () => {
  const prompt = buildFixPrompt("src/a.ts", [
    diagnostic(),
    diagnostic(),
    diagnostic({
      message: "Segunda coisa.",
      range: range(20, 0, 22, 0),
      severity: undefined,
      source: undefined,
      code: undefined,
    }),
  ])
  assert.equal(
    prompt,
    "Corrige estes diagnósticos:\n" +
      "- src/a.ts#L10 (Erro; ts; 6133): 'x' is declared but never used.\n" +
      "- src/a.ts#L21-22: Segunda coisa.",
  )
})

test("buildFixPrompt: sem ficheiro ou sem diagnóstico utilizável não há prompt", () => {
  assert.equal(buildFixPrompt("", [diagnostic()]), undefined)
  assert.equal(buildFixPrompt("   ", [diagnostic()]), undefined)
  assert.equal(buildFixPrompt("src/a.ts", []), undefined)
  assert.equal(buildFixPrompt("src/a.ts", [{ message: "" }]), undefined)
  assert.equal(buildFixPrompt(undefined, [diagnostic()]), undefined)
})

test("buildExplainPrompt: pedido com a referência da seleção", () => {
  assert.equal(
    buildExplainPrompt("src/a.ts", selection),
    "Explica a seleção em src/a.ts#L10-20.",
  )
  assert.equal(buildExplainPrompt("src/a.ts", undefined), undefined)
  assert.equal(buildExplainPrompt("", selection), undefined)
})

test("agentForCodeAction: corrigir usa build, explicar usa plan", () => {
  assert.equal(agentForCodeAction("fix"), "build")
  assert.equal(agentForCodeAction("explain"), "plan")
})

// ---------- normalizeDiagnostics ----------

test("normalizeDiagnostics: apara textos e descarta o que não presta", () => {
  const result = normalizeDiagnostics([
    { message: "  Ola  ", range: range(1, 0, 1, 2), severity: " Aviso ", code: " X1 " },
    { message: "sem gama" },
    { message: "gama má", range: { startLine: "1", startCharacter: 0, endLine: 1, endCharacter: 1 } },
    42,
    null,
    undefined,
  ])
  assert.deepEqual(result, [
    { message: "Ola", range: range(1, 0, 1, 2), severity: "Aviso", code: "X1" },
  ])
})

// ---------- clampRangeToLineCount ----------

test("planCodeActions: gama inválida com diagnóstico oferece só corrigir", () => {
  // Sem seleção pedida válida não há o que explicar, mesmo que o
  // diagnóstico tenha a sua gama.
  const actions = planCodeActions({ diagnostics: [diagnostic()], range: undefined })
  assert.deepEqual(
    actions.map((a) => a.intent),
    ["fix"],
  )
  assert.deepEqual(actions[0].range, range(9, 2, 9, 3))
})

test("clampRangeToLineCount: linhas além do fim vão para a última linha", () => {
  assert.deepEqual(clampRangeToLineCount(selection, 12), range(9, 2, 11, 5))
  assert.deepEqual(clampRangeToLineCount(selection, 20), selection)
  // O início já não existe no documento: colapsa para vazia no fim.
  assert.deepEqual(clampRangeToLineCount(selection, 0), range(0, 2, 0, 2))
  assert.deepEqual(clampRangeToLineCount(selection, "x"), range(0, 2, 0, 2))
  assert.deepEqual(clampRangeToLineCount(selection, 5), range(4, 2, 4, 2))
  assert.equal(clampRangeToLineCount(undefined, 10), undefined)
})

// ---------- parseCodeActionPayload ----------

test("parseCodeActionPayload: corrigir válido guarda diagnósticos aparados", () => {
  const payload = parseCodeActionPayload({
    intent: "fix",
    uri: " file:///proj/src/a.ts ",
    fileLabel: " src/a.ts ",
    range: selection,
    diagnostics: [diagnostic(), diagnostic(), null],
  })
  assert.deepEqual(payload, {
    intent: "fix",
    uri: "file:///proj/src/a.ts",
    fileLabel: "src/a.ts",
    range: selection,
    diagnostics: [diagnostic()],
  })
})

test("parseCodeActionPayload: explicar deita os diagnósticos fora", () => {
  const payload = parseCodeActionPayload({
    intent: "explain",
    uri: "file:///proj/src/a.ts",
    fileLabel: "src/a.ts",
    range: selection,
    diagnostics: [diagnostic()],
  })
  assert.equal(payload?.intent, "explain")
  assert.deepEqual(payload?.diagnostics, [])
})

test("parseCodeActionPayload: o que não presta não executa nada", () => {
  const base = {
    intent: "fix",
    uri: "file:///proj/src/a.ts",
    fileLabel: "src/a.ts",
    range: selection,
    diagnostics: [diagnostic()],
  }
  assert.equal(parseCodeActionPayload(undefined), undefined)
  assert.equal(parseCodeActionPayload(null), undefined)
  assert.equal(parseCodeActionPayload([base]), undefined)
  assert.equal(parseCodeActionPayload({ ...base, intent: "outra" }), undefined)
  assert.equal(parseCodeActionPayload({ ...base, uri: "  " }), undefined)
  assert.equal(parseCodeActionPayload({ ...base, fileLabel: "" }), undefined)
  assert.equal(parseCodeActionPayload({ ...base, range: undefined }), undefined)
  assert.equal(parseCodeActionPayload({ ...base, diagnostics: [] }), undefined)
  assert.equal(parseCodeActionPayload({ ...base, diagnostics: "x" }), undefined)
})
