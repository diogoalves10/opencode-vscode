import assert from "node:assert/strict"
import { test } from "node:test"
import type { UiPart } from "../../src/protocol.ts"
import {
  buildFeedbackPrompt,
  buildImplementPrompt,
  hasPlanTurn,
  lastPlanTurn,
  planCommentsOf,
  planDiffSummary,
  planDocumentName,
  planDocumentText,
  planTextOfParts,
  stripPlanDocumentHeader,
} from "../../src/core/planReview.ts"

function textPart(messageID: string, text: string): UiPart {
  return { id: `prt_${messageID}`, messageID, type: "text", text }
}

function toolPart(messageID: string): UiPart {
  return { id: `prt_t_${messageID}`, messageID, type: "tool", tool: "read", status: "completed" }
}

const planMessages = [
  { role: "user", id: "msg_u1" },
  { role: "assistant", parts: [textPart("msg_a1", "Plano antigo\n\n- passo 1")] },
  { role: "assistant", parts: [toolPart("msg_a2")] },
  {
    role: "assistant",
    parts: [textPart("msg_a3", "Plano novo\n\n- passo A\n- passo B"), toolPart("msg_a3")],
  },
]

test("planTextOfParts: une as parts de texto verbatim, ignora o resto", () => {
  const parts: UiPart[] = [
    textPart("msg_a1", "Primeira linha\n"),
    { id: "prt_r", messageID: "msg_a1", type: "reasoning", text: "pensamento" },
    textPart("msg_a1", "Segunda linha"),
    toolPart("msg_a1"),
    { id: "prt_s", messageID: "msg_a1", type: "step-finish", cost: 0 },
  ]
  assert.equal(planTextOfParts(parts), "Primeira linha\nSegunda linha")
  assert.equal(planTextOfParts([]), "")
  assert.equal(planTextOfParts(undefined), "")
  assert.equal(planTextOfParts([textPart("msg_a1", "   ")]), "")
  assert.equal(planTextOfParts(null), "")
})

test("lastPlanTurn: último turno com texto; turno específico por messageID", () => {
  assert.deepEqual(lastPlanTurn(planMessages), {
    messageID: "msg_a3",
    text: "Plano novo\n\n- passo A\n- passo B",
  })
  assert.deepEqual(lastPlanTurn(planMessages, "msg_a1"), {
    messageID: "msg_a1",
    text: "Plano antigo\n\n- passo 1",
  })
  assert.equal(lastPlanTurn(planMessages, "msg_a2"), undefined)
  assert.equal(lastPlanTurn(planMessages, "msg_u1"), undefined)
  assert.equal(lastPlanTurn([], undefined), undefined)
  assert.equal(lastPlanTurn(undefined), undefined)
  assert.deepEqual(lastPlanTurn(planMessages, ""), lastPlanTurn(planMessages))
  assert.equal(hasPlanTurn(planMessages, "msg_a3"), true)
  assert.equal(hasPlanTurn(planMessages, "msg_a2"), false)
  assert.equal(hasPlanTurn(planMessages, ""), false)
})

test("planDocumentName: plan-<curto>.md a partir do id da sessão", () => {
  assert.equal(planDocumentName("ses_0123456789abcdef"), "plan-01234567.md")
  assert.equal(planDocumentName("0123456789"), "plan-01234567.md")
  assert.equal(planDocumentName(""), "plan-sessao.md")
  assert.equal(planDocumentName(undefined), "plan-sessao.md")
  assert.equal(planDocumentName("ses_"), "plan-sessao.md")
  assert.equal(planDocumentName("ses_0123456789", "msg_abcdef123456"), "plan-01234567-123456.md")
})

test("planDocumentText / stripPlanDocumentHeader: cabeçalho sai e volta", () => {
  const doc = planDocumentText("Plano A\n\n- um")
  assert.ok(doc.startsWith("<!-- Plano gerado pelo agente plan."))
  assert.ok(doc.includes("`> `"))
  assert.equal(stripPlanDocumentHeader(doc), "Plano A\n\n- um")
  assert.equal(planDocumentText(""), "")
  assert.equal(planDocumentText(undefined), "")
  assert.equal(stripPlanDocumentHeader("Texto do utilizador\n\n- x"), "Texto do utilizador\n\n- x")
  assert.equal(stripPlanDocumentHeader(planDocumentText("  \n")), "")
})

test("planCommentsOf: linhas `> ` e blocos <!-- -->; cabeçalho ignorado", () => {
  const doc = [
    "<!-- Plano gerado pelo agente plan.",
    "Edita-o livremente. -->",
    "",
    "# Plano",
    "> rever o passo 2",
    "",
    "<!-- isto precisa de testes",
    "e de uma nota final -->",
    ">outra nota colada",
    ">",
    "<!--   -->",
    "- passo 1",
  ].join("\n")
  const comments = planCommentsOf(doc)
  assert.deepEqual(
    comments.map((c) => c.text),
    ["rever o passo 2", "isto precisa de testes\ne de uma nota final", "outra nota colada"],
  )
  assert.equal(comments[0].line, 5)
  assert.equal(comments[1].line, 7)
  assert.deepEqual(planCommentsOf("sem comentários\n- só texto"), [])
  assert.deepEqual(planCommentsOf(undefined), [])
  assert.deepEqual(planCommentsOf("<!-- sem fecho\nnota final"), [
    { text: "sem fecho\nnota final", line: 1 },
  ])
})

test("planDiffSummary: vazio sem alterações, patch com alterações", () => {
  const original = "Plano\n\n- passo 1\n- passo 2"
  assert.equal(planDiffSummary(original, original), "")
  assert.equal(planDiffSummary(original, planDocumentText(original)), "")
  const diff = planDiffSummary(original, original.replace("- passo 2", "- passo dois\n- passo 3"))
  assert.ok(diff.startsWith("--- plano.md"))
  assert.ok(diff.includes("-- passo 2"))
  assert.ok(diff.includes("+- passo dois"))
  assert.ok(diff.includes("+- passo 3"))
  assert.equal(planDiffSummary("", ""), "")
})

test("buildImplementPrompt: instrução + corpo sem cabeçalho; vazio não envia", () => {
  const doc = planDocumentText("Plano A\n\n- um")
  assert.equal(buildImplementPrompt(doc), "Implementa o plano seguinte.\n\nPlano A\n\n- um")
  assert.equal(buildImplementPrompt("Plano B"), "Implementa o plano seguinte.\n\nPlano B")
  assert.equal(buildImplementPrompt(""), "")
  assert.equal(buildImplementPrompt(planDocumentText("")), "")
  assert.equal(buildImplementPrompt(undefined), "")
})

test("buildFeedbackPrompt: diff + comentários; sem nada devolve vazio", () => {
  const original = "Plano\n\n- passo 1\n- passo 2"
  const edited = planDocumentText(original.replace("- passo 2", "- passo dois")) +
    "\n> falta o passo de testes\n"
  const prompt = buildFeedbackPrompt(original, edited)
  assert.ok(prompt.startsWith("Revi o plano"))
  assert.ok(prompt.includes("Alterações que fiz ao plano:"))
  assert.ok(prompt.includes("-- passo 2"))
  assert.ok(prompt.includes("+- passo dois"))
  assert.ok(prompt.includes("Os meus comentários:"))
  assert.ok(prompt.includes("falta o passo de testes"))
  assert.equal(buildFeedbackPrompt(original, planDocumentText(original)), "")
  assert.equal(buildFeedbackPrompt(original, original), "")
  const onlyComment = buildFeedbackPrompt(original, original + "\n> só um comentário")
  assert.ok(onlyComment.includes("Os meus comentários:"))
  // A linha `> ...` também aparece no diff: é uma alteração ao documento.
  assert.ok(onlyComment.includes("Alterações que fiz ao plano:"))
})
