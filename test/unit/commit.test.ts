import assert from "node:assert/strict"
import { test } from "node:test"
import {
  assistantTextFromHistory,
  buildCommitPrompt,
  cleanCommitMessage,
  COMMIT_DIFF_MAX_CHARS,
  pickCommitDiff,
  prepareCommitDiff,
  selectGitRepositoryRoot,
} from "../../src/core/commit.ts"

// ---------- selectGitRepositoryRoot (T33) ----------

test("selectGitRepositoryRoot: a raiz que cobre cwd ganha entre vários", () => {
  assert.equal(
    selectGitRepositoryRoot(["/outra", "/home/u/proj", "/home/u/mais"], "/home/u/proj/src", "linux"),
    "/home/u/proj",
  )
  assert.equal(selectGitRepositoryRoot(["/home/u/proj"], "/home/u/proj", "linux"), "/home/u/proj")
})

test("selectGitRepositoryRoot: repositório aninhado dentro de cwd também cobre", () => {
  assert.equal(
    selectGitRepositoryRoot(["/fora", "/home/u/proj/repo"], "/home/u/proj", "linux"),
    "/home/u/proj/repo",
  )
})

test("selectGitRepositoryRoot: sem correspondência, o único repositório vale", () => {
  assert.equal(selectGitRepositoryRoot(["/sozinho"], "/home/u/proj", "linux"), "/sozinho")
})

test("selectGitRepositoryRoot: vários sem correspondência lançam erro em pt-PT", () => {
  assert.throws(
    () => selectGitRepositoryRoot(["/a", "/b"], "/home/u/proj", "linux"),
    /Não foi possível identificar o repositório git desta pasta/,
  )
})

test("selectGitRepositoryRoot: zero repositórios lançam o mesmo erro", () => {
  assert.throws(() => selectGitRepositoryRoot([], "/home/u/proj", "linux"), /repositório git/)
})

test("selectGitRepositoryRoot (win32): sem caixa e com barras trocadas, devolve a raiz como dada", () => {
  assert.equal(
    selectGitRepositoryRoot(["D:\\fora", "C:\\Users\\U\\Proj"], "c:/users/u/proj/src", "win32"),
    "C:\\Users\\U\\Proj",
  )
})

// ---------- pickCommitDiff ----------

test("pickCommitDiff: havendo algo em stage, usa o diff cached", () => {
  assert.equal(pickCommitDiff("diff --cached", "diff total"), "diff --cached")
})

test("pickCommitDiff: sem nada em stage, usa o diff total", () => {
  assert.equal(pickCommitDiff("", "diff total"), "diff total")
  assert.equal(pickCommitDiff("  \n\t ", "diff total"), "diff total")
})

test("pickCommitDiff: os dois vazios devolvem vazio", () => {
  assert.equal(pickCommitDiff("", ""), "")
  assert.equal(pickCommitDiff(" \n", "\n"), "\n")
})

// ---------- prepareCommitDiff ----------

test("prepareCommitDiff: o limite é 30000 caracteres (T25)", () => {
  assert.equal(COMMIT_DIFF_MAX_CHARS, 30_000)
})

test("prepareCommitDiff: diff curto ou exactamente no limite não é cortado", () => {
  assert.deepEqual(prepareCommitDiff("abc"), { diff: "abc", truncated: false, totalChars: 3 })
  const exact = "x".repeat(COMMIT_DIFF_MAX_CHARS)
  const prepared = prepareCommitDiff(exact)
  assert.equal(prepared.truncated, false)
  assert.equal(prepared.diff.length, COMMIT_DIFF_MAX_CHARS)
  assert.equal(prepared.totalChars, COMMIT_DIFF_MAX_CHARS)
})

test("prepareCommitDiff: acima do limite corta a 30000 e marca truncated", () => {
  const big = "y".repeat(COMMIT_DIFF_MAX_CHARS + 5)
  const prepared = prepareCommitDiff(big)
  assert.equal(prepared.truncated, true)
  assert.equal(prepared.diff.length, COMMIT_DIFF_MAX_CHARS)
  assert.equal(prepared.totalChars, COMMIT_DIFF_MAX_CHARS + 5)
})

// ---------- buildCommitPrompt ----------

test("buildCommitPrompt: pede resposta só com a mensagem e mete o diff dentro", () => {
  const prompt = buildCommitPrompt("diff --git a/a.txt b/a.txt\n+ola")
  assert.match(prompt, /Responde só com a mensagem de commit/)
  assert.match(prompt, /Não uses ferramentas nem alteres ficheiros/)
  assert.match(prompt, /Conventional Commits/)
  assert.ok(prompt.includes("diff --git a/a.txt b/a.txt\n+ola"))
  assert.doesNotMatch(prompt, /cortado a 30000/)
})

test("buildCommitPrompt: diff cortado leva o aviso dos 30000 caracteres", () => {
  const prompt = buildCommitPrompt("z".repeat(COMMIT_DIFF_MAX_CHARS + 100))
  assert.match(prompt, /cortado a 30000 caracteres/)
  assert.match(prompt, /30100/)
  // O prompt não carrega o diff inteiro: só a parte cortada está lá.
  assert.ok(prompt.length < COMMIT_DIFF_MAX_CHARS + 1000)
})

// ---------- cleanCommitMessage ----------

test("cleanCommitMessage: mensagem limpa fica como está", () => {
  assert.equal(cleanCommitMessage("feat: adiciona hello.txt"), "feat: adiciona hello.txt")
  assert.equal(
    cleanCommitMessage("fix(api): corrige o limite\n\nO limite era 10, passa a 20."),
    "fix(api): corrige o limite\n\nO limite era 10, passa a 20.",
  )
})

test("cleanCommitMessage: tira cercas de código à volta", () => {
  assert.equal(cleanCommitMessage("```\nfeat: adiciona x\n```"), "feat: adiciona x")
  assert.equal(cleanCommitMessage("```text\nfix: corrige y\n```\n"), "fix: corrige y")
  assert.equal(cleanCommitMessage("```\nfeat: sem fecho"), "feat: sem fecho")
})

test("cleanCommitMessage: tira aspas à volta da mensagem toda", () => {
  assert.equal(cleanCommitMessage('"feat: adiciona x"'), "feat: adiciona x")
  assert.equal(cleanCommitMessage("'fix: corrige y'"), "fix: corrige y")
  assert.equal(cleanCommitMessage("“feat: adiciona x”"), "feat: adiciona x")
})

test("cleanCommitMessage: tira o texto antes de feat:/fix:", () => {
  assert.equal(
    cleanCommitMessage("Claro! Aqui está a tua mensagem:\nfeat: adiciona x"),
    "feat: adiciona x",
  )
  assert.equal(cleanCommitMessage("Aqui vai: fix: corrige y"), "fix: corrige y")
  assert.equal(
    cleanCommitMessage("Mensagem de commit:\n\nchore: actualiza deps\n\nCorpo."),
    "chore: actualiza deps\n\nCorpo.",
  )
})

test("cleanCommitMessage: cerca + preâmbulo + aspas juntos saem todos", () => {
  assert.equal(
    cleanCommitMessage('```\nClaro:\n"feat: adiciona x"\n```'),
    "feat: adiciona x",
  )
})

test("cleanCommitMessage: sem tipo convencional, fica o texto (sem cercas/aspas)", () => {
  assert.equal(cleanCommitMessage("Adiciona o ficheiro hello.txt"), "Adiciona o ficheiro hello.txt")
  assert.equal(cleanCommitMessage("```\nAdiciona o ficheiro hello.txt\n```"), "Adiciona o ficheiro hello.txt")
  // Um "fix:" no meio de uma frase não é linha de assunto: não corta.
  assert.equal(cleanCommitMessage("Isto faz fix: nada"), "Isto faz fix: nada")
})

test("cleanCommitMessage: vazio ou só espaços devolve vazio", () => {
  assert.equal(cleanCommitMessage(""), "")
  assert.equal(cleanCommitMessage("  \n\t "), "")
  assert.equal(cleanCommitMessage("```\n```"), "")
})

// ---------- assistantTextFromHistory ----------

test("assistantTextFromHistory: só junta os textos do assistente, por ordem", () => {
  const text = assistantTextFromHistory([
    { role: "user", parts: [{ type: "text", text: "pedido" }] },
    {
      role: "assistant",
      parts: [
        { type: "reasoning", text: "a pensar" },
        { type: "text", text: "feat: " },
        { type: "tool", text: "tool" },
        { type: "text", text: "adiciona x" },
      ],
    },
    { role: "assistant", parts: [{ type: "text", text: "segunda" }] },
  ])
  assert.equal(text, "feat: adiciona x\nsegunda")
})

test("assistantTextFromHistory: sem assistente ou sem parts devolve vazio", () => {
  assert.equal(assistantTextFromHistory([]), "")
  assert.equal(assistantTextFromHistory([{ role: "user", parts: [{ type: "text", text: "oi" }] }]), "")
  assert.equal(assistantTextFromHistory([{ role: "assistant" }]), "")
})
