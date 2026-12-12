import assert from "node:assert/strict"
import { test } from "node:test"
import {
  buildSideQuestionPrompt,
  cleanSideQuestion,
  formatBtwQuote,
  isSideQuestionSession,
  parseBtwArgs,
  SIDE_QUESTION_MARKER,
  sideQuestionShortLabel,
  sideQuestionTitle,
  withoutSideQuestionSessions,
} from "../../src/core/sideQuestions.ts"

// ---------- clean / parse ----------

test("cleanSideQuestion: apara as pontas e normaliza CRLF, sem tocar no interior", () => {
  assert.equal(cleanSideQuestion("  porque falhou?\r\nsegunda linha\r\n"), "porque falhou?\nsegunda linha")
  assert.equal(cleanSideQuestion("a  b\n\nc"), "a  b\n\nc")
  // Espaços antes da quebra contam como interior: não são aparados.
  assert.equal(cleanSideQuestion("a  \nb"), "a  \nb")
})

test("cleanSideQuestion: vazio, só espaços e não-string valem undefined", () => {
  assert.equal(cleanSideQuestion(""), undefined)
  assert.equal(cleanSideQuestion("  \n\t "), undefined)
  assert.equal(cleanSideQuestion(undefined), undefined)
  assert.equal(cleanSideQuestion(null), undefined)
  assert.equal(cleanSideQuestion(42), undefined)
})

test("parseBtwArgs: pergunta utilizável, vazia e demasiado longa", () => {
  assert.deepEqual(parseBtwArgs("porque falhou o teste?"), {
    kind: "question",
    question: "porque falhou o teste?",
  })
  assert.deepEqual(parseBtwArgs(""), { kind: "empty" })
  assert.deepEqual(parseBtwArgs("   "), { kind: "empty" })
  assert.deepEqual(parseBtwArgs(null), { kind: "empty" })
  const long = "x".repeat(8001)
  const over = parseBtwArgs(long)
  assert.equal(over.kind, "too-long")
  assert.equal(over.kind === "too-long" ? over.question.length : 0, 8001)
  assert.equal(parseBtwArgs("x".repeat(8000)).kind, "question")
})

// ---------- prompt / title ----------

test("buildSideQuestionPrompt: instrução de leitura + pergunta tal qual", () => {
  const prompt = buildSideQuestionPrompt("  resumindo: o que foi decidido?\n")
  assert.ok(prompt)
  assert.match(prompt!, /Pergunta lateral/)
  assert.match(prompt!, /Não edites ficheiros/)
  assert.ok(prompt!.endsWith("resumindo: o que foi decidido?"))
  assert.equal(buildSideQuestionPrompt(""), undefined)
  assert.equal(buildSideQuestionPrompt("  "), undefined)
  assert.equal(buildSideQuestionPrompt(undefined), undefined)
})

test("sideQuestionTitle: marcador [btw] + pergunta curta numa linha", () => {
  assert.equal(sideQuestionTitle("porque falhou?"), "[btw] porque falhou?")
  assert.equal(sideQuestionTitle("  primeira\nsegunda   linha "), "[btw] primeira segunda linha")
  assert.equal(sideQuestionTitle(""), "[btw] Pergunta lateral")
  const long = sideQuestionTitle("y".repeat(200))
  assert.ok(long.length <= 120)
  assert.ok(long.startsWith(SIDE_QUESTION_MARKER + " "))
  assert.ok(long.endsWith("…"))
})

test("sideQuestionShortLabel: colapsa espaços e corta em 81 chars com reticências", () => {
  assert.equal(sideQuestionShortLabel("a  b\tc\nd"), "a b c d")
  assert.equal(sideQuestionShortLabel(""), "Pergunta lateral")
  const cut = sideQuestionShortLabel("z".repeat(90))
  assert.equal(cut.length, 81)
  assert.ok(cut.endsWith("…"))
})

// ---------- marker predicate / filtering ----------

test("isSideQuestionSession: só títulos que começam pelo marcador", () => {
  assert.equal(isSideQuestionSession("[btw] porque falhou?"), true)
  assert.equal(isSideQuestionSession("  [BTW] pergunta"), true)
  assert.equal(isSideQuestionSession("[btw]"), true)
  assert.equal(isSideQuestionSession("Sessão normal"), false)
  assert.equal(isSideQuestionSession("fala de [btw] no meio"), false)
  assert.equal(isSideQuestionSession("[btwx] quase"), false)
  assert.equal(isSideQuestionSession(""), false)
  assert.equal(isSideQuestionSession(undefined), false)
  assert.equal(isSideQuestionSession(null), false)
  assert.equal(isSideQuestionSession(7), false)
})

test("withoutSideQuestionSessions: tira os forks, mantém a ordem e não mexe na entrada", () => {
  const input = [
    { id: "1", title: "Normal" },
    { id: "2", title: "[btw] pergunta lateral" },
    { id: "3", title: "Outra normal" },
  ]
  const out = withoutSideQuestionSessions(input)
  assert.deepEqual(
    out.map((s) => s.id),
    ["1", "3"],
  )
  assert.equal(input.length, 3)
  assert.deepEqual(withoutSideQuestionSessions([]), [])
})

// ---------- quote formatting ----------

test("formatBtwQuote: prefixa /btw e cada linha com > ", () => {
  assert.equal(formatBtwQuote("frase escolhida"), "/btw \n> frase escolhida")
  assert.equal(formatBtwQuote("linha um\nlinha dois"), "/btw \n> linha um\n> linha dois")
})

test("formatBtwQuote: linhas em branco no meio viram > seco; pontas em branco saem", () => {
  assert.equal(formatBtwQuote("\n\n  \num\n\ndois\n\n  \n"), "/btw \n> um\n>\n> dois")
  assert.equal(formatBtwQuote("um\r\n\r\ndois"), "/btw \n> um\n>\n> dois")
  assert.equal(formatBtwQuote("um\n\n\ndois"), "/btw \n> um\n>\n>\n> dois")
})

test("formatBtwQuote: seleção vazia ou não-string vale undefined", () => {
  assert.equal(formatBtwQuote(""), undefined)
  assert.equal(formatBtwQuote("  \n  "), undefined)
  assert.equal(formatBtwQuote(undefined), undefined)
  assert.equal(formatBtwQuote(null), undefined)
})

test("formatBtwQuote: seleção longa é cortada na última quebra de linha dentro do limite", () => {
  const big = "abc\n".repeat(2000) // ~8000 chars de > abc
  const out = formatBtwQuote(big)
  assert.ok(out)
  assert.ok(out!.startsWith("/btw \n> abc\n> abc"))
  assert.ok(out!.length <= "/btw \n".length + 4000)
  assert.ok(!out!.endsWith("\n"))
})
