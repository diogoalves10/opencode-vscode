import assert from "node:assert/strict"
import { describe, test } from "node:test"
import {
  isSubagentQuestion,
  NO_QUESTION_SUBAGENTS,
  QUESTION_ANSWER_MAX,
  withSubagentQuestionDeny,
  toAnswerLists,
  toQuestionRequest,
  toQuestionResolved,
  validateQuestionAnswers,
} from "../../src/core/questions.ts"
import type { QuestionRequest } from "../../src/protocol.ts"

// Forma real de um `question.asked` do OpenCode 1.19.6 (trace de 2026-12-11).
const asked = {
  id: "que_01",
  sessionID: "ses_parent",
  questions: [
    {
      question: "Onde estás a tentar colar a imagem?",
      header: "Interface / sintoma",
      options: [
        { label: "TUI terminal", description: "OpenCode no terminal" },
        { label: "Desktop app", description: "App OpenCode desktop" },
      ],
    },
  ],
  tool: { messageID: "msg_1", callID: "call_1" },
}

function request(overrides: Partial<QuestionRequest> = {}): QuestionRequest {
  return {
    id: "que_01",
    sessionID: "ses_parent",
    questions: [
      {
        question: "Qual?",
        header: "Escolha",
        options: [{ label: "A" }, { label: "B" }],
        multiple: false,
        custom: true,
      },
    ],
    ...overrides,
  }
}

describe("toQuestionRequest", () => {
  test("converte a forma real do question.asked", () => {
    assert.deepEqual(toQuestionRequest(asked), {
      id: "que_01",
      sessionID: "ses_parent",
      callID: "call_1",
      questions: [
        {
          question: "Onde estás a tentar colar a imagem?",
          header: "Interface / sintoma",
          options: [
            { label: "TUI terminal", description: "OpenCode no terminal" },
            { label: "Desktop app", description: "App OpenCode desktop" },
          ],
          multiple: false,
          custom: true,
        },
      ],
    })
  })

  test("multiple e custom seguem o servidor; custom omisso = permitido", () => {
    const r = toQuestionRequest({
      id: "q",
      sessionID: "s",
      questions: [{ question: "x", header: "h", options: [{ label: "a" }], multiple: true, custom: false }],
    })
    assert.equal(r?.questions[0].multiple, true)
    assert.equal(r?.questions[0].custom, false)
  })

  test("pergunta sem opções e sem texto livre passa a aceitar texto", () => {
    const r = toQuestionRequest({ id: "q", sessionID: "s", questions: [{ question: "x", header: "h", custom: false }] })
    assert.equal(r?.questions[0].custom, true)
  })

  test("sem cabeçalho usa 'Pergunta'; opções sem rótulo caem", () => {
    const r = toQuestionRequest({
      id: "q",
      sessionID: "s",
      questions: [{ question: "x", options: [{ label: "" }, { description: "d" }, { label: "ok" }] }],
    })
    assert.equal(r?.questions[0].header, "Pergunta")
    assert.deepEqual(r?.questions[0].options, [{ label: "ok" }])
  })

  test("sem id, sessão ou perguntas válidas devolve undefined", () => {
    assert.equal(toQuestionRequest(undefined), undefined)
    assert.equal(toQuestionRequest({ sessionID: "s", questions: [{ question: "x" }] }), undefined)
    assert.equal(toQuestionRequest({ id: "q", questions: [{ question: "x" }] }), undefined)
    assert.equal(toQuestionRequest({ id: "q", sessionID: "s", questions: [{ header: "sem texto" }] }), undefined)
  })
})

describe("toQuestionResolved", () => {
  test("replied traz as respostas; rejected não", () => {
    assert.deepEqual(
      toQuestionResolved("question.replied", { sessionID: "s", requestID: "q", answers: [["A"], ["x", "y"]] }),
      { sessionID: "s", questionID: "q", answers: [["A"], ["x", "y"]] },
    )
    assert.deepEqual(toQuestionResolved("question.rejected", { sessionID: "s", requestID: "q" }), {
      sessionID: "s",
      questionID: "q",
    })
  })

  test("sem requestID devolve undefined", () => {
    assert.equal(toQuestionResolved("question.replied", { sessionID: "s" }), undefined)
  })

  test("toAnswerLists descarta o que não é texto", () => {
    assert.deepEqual(toAnswerLists([["a", 1], "x", null, ["b"]]), [["a"], [], [], ["b"]])
    assert.deepEqual(toAnswerLists("nada"), [])
  })
})

describe("subagentes sem perguntas (como no Claude Code)", () => {
  test("nega a tool question aos subagentes internos", () => {
    const cfg = withSubagentQuestionDeny(undefined)
    for (const name of NO_QUESTION_SUBAGENTS) {
      assert.deepEqual((cfg.agent as Record<string, unknown>)[name], { permission: { question: "deny" } })
    }
  })

  test("mantém o resto da config e ganha a um allow do utilizador", () => {
    const cfg = withSubagentQuestionDeny({
      url: "x",
      agent: {
        general: { model: "m", permission: { bash: "ask", question: "allow" } },
        explore: { permission: "allow" },
        build: { permission: { question: "allow" } },
      },
    })
    assert.equal(cfg.url, "x")
    const agent = cfg.agent as Record<string, Record<string, unknown>>
    assert.deepEqual(agent.general, { model: "m", permission: { bash: "ask", question: "deny" } })
    assert.deepEqual(agent.explore, { permission: { "*": "allow", question: "deny" } })
    assert.deepEqual(agent.build, { permission: { question: "allow" } })
  })

  test("só a sessão da conversa pergunta; uma filha é subagente", () => {
    assert.equal(isSubagentQuestion({ sessionID: "ses_a" }, "ses_a"), false)
    assert.equal(isSubagentQuestion({ sessionID: "ses_child" }, "ses_a"), true)
    assert.equal(isSubagentQuestion({ sessionID: "ses_a" }, undefined), false)
  })
})

describe("validateQuestionAnswers", () => {
  test("aceita uma opção e apara", () => {
    assert.deepEqual(validateQuestionAnswers(request(), [[" A "]]), { answers: [["A"]] })
  })

  test("aceita texto livre quando custom e corta-o ao máximo", () => {
    const long = "x".repeat(QUESTION_ANSWER_MAX + 10)
    const r = validateQuestionAnswers(request(), [[long]])
    assert.ok("answers" in r)
    assert.equal(r.answers[0][0].length, QUESTION_ANSWER_MAX)
  })

  test("recusa texto livre quando custom é false", () => {
    const req = request()
    req.questions[0].custom = false
    assert.ok("error" in validateQuestionAnswers(req, [["outra coisa"]]))
  })

  test("escolha única recusa duas respostas; múltipla aceita e tira repetidos", () => {
    assert.ok("error" in validateQuestionAnswers(request(), [["A", "B"]]))
    const multi = request()
    multi.questions[0].multiple = true
    assert.deepEqual(validateQuestionAnswers(multi, [["A", "B", "A", " "]]), { answers: [["A", "B"]] })
  })

  test("recusa resposta vazia, número errado de respostas e lixo", () => {
    assert.ok("error" in validateQuestionAnswers(request(), [[]]))
    assert.ok("error" in validateQuestionAnswers(request(), [["  "]]))
    assert.ok("error" in validateQuestionAnswers(request(), []))
    assert.ok("error" in validateQuestionAnswers(request(), [["A"], ["B"]]))
    assert.ok("error" in validateQuestionAnswers(request(), "A"))
    assert.ok("error" in validateQuestionAnswers(request(), [[1]]))
  })
})
