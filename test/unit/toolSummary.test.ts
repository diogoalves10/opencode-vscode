import assert from "node:assert/strict"
import { test } from "node:test"
import {
  diffCountsFromOutput,
  formatCompactTokens,
  formatDurationMs,
  formatToolResultSummary,
  formatTurnCost,
  formatTurnTotal,
  isReadingTool,
  parseToolInput,
  readingGroupCounts,
  readingGroupLabel,
  readingGroupStatus,
  readingGroups,
  stepFinishTitle,
  sumStepFinishParts,
  toolArgument,
  toolLine,
  toolLineLabel,
  toolVerb,
  turnDetailTitle,
  type StepFinishLikePart,
  type ToolLikePart,
} from "../../src/core/toolSummary.ts"

function tool(extra: Partial<ToolLikePart> = {}): ToolLikePart {
  return { id: "p1", type: "tool", tool: "read", status: "completed", ...extra }
}

function step(extra: Partial<StepFinishLikePart> = {}): StepFinishLikePart {
  return {
    id: "stp_1",
    type: "step-finish",
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 },
    ...extra,
  }
}

// ---------- verbo e argumento ----------

test("toolVerb: nomes conhecidos dos exemplos do plano e reserva com maiúscula", () => {
  assert.equal(toolVerb("read"), "Read")
  assert.equal(toolVerb("bash"), "Bash")
  assert.equal(toolVerb("edit"), "Edit")
  assert.equal(toolVerb("skill"), "Skill")
  assert.equal(toolVerb("grep"), "Grep")
  assert.equal(toolVerb("Task"), "Task")
  assert.equal(toolVerb("webfetch"), "WebFetch")
  assert.equal(toolVerb("ferramentaX"), "FerramentaX")
  assert.equal(toolVerb(""), "Tool")
  assert.equal(toolVerb(undefined), "Tool")
  assert.equal(toolVerb(42), "Tool")
})

test("parseToolInput: JSON da UI, registo directo e JSON truncado/inválido", () => {
  assert.deepEqual(parseToolInput('{"filePath":"src/a.ts"}'), { filePath: "src/a.ts" })
  assert.deepEqual(parseToolInput({ command: "ls" }), { command: "ls" })
  assert.equal(parseToolInput('{"command":"x'.repeat(3) + "…"), undefined)
  assert.equal(parseToolInput(""), undefined)
  assert.equal(parseToolInput(undefined), undefined)
  assert.equal(parseToolInput(42), undefined)
  assert.equal(parseToolInput("[1,2]"), undefined)
})

test("toolLineLabel read: ficheiro do input, ou lido do título quando o JSON não analisa", () => {
  assert.equal(
    toolLineLabel(tool({ input: JSON.stringify({ filePath: "README.md" }), title: "Ler README.md" })),
    "Read README.md",
  )
  // Input truncado acima de 2000 chars: não analisa, vale a referência do título.
  assert.equal(toolLineLabel(tool({ input: '{"filePath":"src/'+ "x".repeat(3000), title: "Ler src/a.ts" })), "Read src/a.ts")
  assert.equal(toolArgument(tool({ title: "README.md" })), "README.md")
})

test("toolLineLabel bash: primeira linha do comando, em mono", () => {
  const line = toolLine(
    tool({ tool: "bash", input: JSON.stringify({ command: "New-Item -ItemType Directory x\nls" }) }),
  )
  assert.equal(line.label, "Bash New-Item -ItemType Directory x")
  assert.equal(line.mono, true)
  assert.equal(toolLineLabel(tool({ tool: "bash", title: "echo ola\nmais" })), "Bash echo ola")
})

test("toolLineLabel edit: ficheiro com +N −M só quando o output traz um diff", () => {
  const diff = [
    "--- a/src/x.ts",
    "+++ b/src/x.ts",
    "@@ -1,2 +1,3 @@",
    "+linha nova",
    "+outra",
    " contexto",
    "-linha velha",
  ].join("\n")
  assert.equal(
    toolLineLabel(tool({ tool: "edit", input: JSON.stringify({ filePath: "src/x.ts" }), output: diff })),
    "Edit src/x.ts +2 −1",
  )
  assert.deepEqual(diffCountsFromOutput(diff), { additions: 2, deletions: 1 })
  // Sem marcador de diff, não se inventam contagens a partir de linhas +/− soltas.
  assert.equal(diffCountsFromOutput("+solto\n-outra"), undefined)
  assert.equal(
    toolLineLabel(tool({ tool: "edit", input: JSON.stringify({ filePath: "src/x.ts" }), output: "Edit applied" })),
    "Edit src/x.ts",
  )
})

test("toolLineLabel edit (T37): as contagens estruturadas do diff ganham ao output", () => {
  const outputComDiff = [
    "--- a/src/x.ts",
    "+++ b/src/x.ts",
    "@@ -1,5 +1,5 @@",
    "+a",
    "+b",
    "+c",
    "+d",
    "+e",
    "-w",
    "-x",
    "-y",
    "-z",
    "-v",
  ].join("\n")
  const line = toolLine(
    tool({
      tool: "edit",
      input: JSON.stringify({ filePath: "src/x.ts" }),
      output: outputComDiff,
      diff: { additions: 1, deletions: 3 },
    }),
  )
  assert.equal(line.label, "Edit src/x.ts +1 −3")
})

test("toolLineLabel skill/grep/glob/list: argumento de cada uma", () => {
  assert.equal(toolLineLabel(tool({ tool: "skill", input: JSON.stringify({ name: "deep-research" }) })), "Skill deep-research")
  assert.equal(
    toolLineLabel(tool({ tool: "grep", input: JSON.stringify({ pattern: "padrão", path: "src/" }) })),
    'Grep "padrão" em src/',
  )
  assert.equal(toolLineLabel(tool({ tool: "grep", input: JSON.stringify({ pattern: '"ja"' }) })), 'Grep "ja"')
  assert.equal(toolLineLabel(tool({ tool: "glob", input: JSON.stringify({ pattern: "src/**/*.ts" }) })), "Glob src/**/*.ts")
  assert.equal(toolLineLabel(tool({ tool: "list", input: JSON.stringify({ path: "src/" }) })), "List src/")
})

test("toolArgument: question mostra os cabeçalhos das perguntas, não o JSON", () => {
  const input = JSON.stringify({
    questions: [
      { question: "Onde?", header: "Interface", options: [] },
      { question: "Sem cabeçalho?", options: [] },
    ],
  })
  assert.equal(toolArgument(tool({ tool: "question", input })), "Interface · Sem cabeçalho?")
  assert.equal(toolArgument(tool({ tool: "question", input: "{trunc", title: "Pergunta" })), "Pergunta")
})

test("toolArgument: tool desconhecida cai para campos conhecidos e depois para o título", () => {
  assert.equal(toolLineLabel(tool({ tool: "custom", input: JSON.stringify({ query: "pergunta" }) })), "Custom pergunta")
  assert.equal(toolLineLabel(tool({ tool: "custom", title: "Fazer uma coisa" })), "Custom Fazer uma coisa")
  assert.equal(toolLineLabel(tool({ tool: "" })), "Tool")
})

test("toolLine task: título · agente · N tools · duração, só com os pedaços conhecidos", () => {
  const task = tool({
    tool: "task",
    status: "running",
    input: JSON.stringify({ description: "Lê o README", subagent_type: "general" }),
    subagent: {
      sessionID: "ses_child",
      title: "Lê o README",
      status: "running",
      tools: [{ tool: "read" }, { tool: "bash", status: "running" }],
    },
  })
  assert.equal(toolLineLabel(task, { durationMs: 12000 }), "Task Lê o README · general · 2 tools · 12s")
  assert.equal(toolLineLabel(task), "Task Lê o README · general · 2 tools")
  // Sem filha nem agente: título do input e duração inválida omitida.
  const bare = tool({ tool: "task", input: JSON.stringify({ description: "Pesquisa" }) })
  assert.equal(toolLineLabel(bare, { durationMs: -1 }), "Task Pesquisa")
  // Sem título nenhum: o recurso é Subagente; uma tool conta no singular.
  assert.equal(toolLineLabel(tool({ tool: "task", subagent: { title: "Filha", tools: [{ tool: "read" }] } })), "Task Filha · 1 tool")
  assert.equal(toolLineLabel(tool({ tool: "task" })), "Task Subagente")
})

// ---------- resumo recolhido (⎿) ----------

test("formatToolResultSummary read: conta linhas (singular, quebra final, truncado com +)", () => {
  assert.equal(formatToolResultSummary(tool({ output: "uma\nduas\ntrês" })), "⎿ 3 linhas")
  assert.equal(formatToolResultSummary(tool({ output: "só uma\n" })), "⎿ 1 linha")
  assert.equal(formatToolResultSummary(tool({ output: "a\nb…" })), "⎿ 2+ linhas")
  assert.equal(formatToolResultSummary(tool({ output: "  \n " })), undefined)
})

test("formatToolResultSummary: erro mostra a primeira linha (ou só o prefixo sem output)", () => {
  assert.equal(
    formatToolResultSummary(tool({ tool: "bash", status: "error", output: "falhou aqui\nstacktrace" })),
    "⎿ erro: falhou aqui",
  )
  assert.equal(formatToolResultSummary(tool({ status: "error" })), "⎿ erro")
})

test("formatToolResultSummary: sem resumo a correr/pendente, em edições e sem output", () => {
  assert.equal(formatToolResultSummary(tool({ status: "running", output: "a b c" })), undefined)
  assert.equal(formatToolResultSummary(tool({ status: "pending", output: "a" })), undefined)
  assert.equal(formatToolResultSummary(tool({ tool: "edit", output: "@@ x\n+a" })), undefined)
  assert.equal(formatToolResultSummary(tool({ tool: "skill", output: "# Skill" })), undefined)
  assert.equal(formatToolResultSummary(tool({})), undefined)
})

test("formatToolResultSummary glob/grep/list/bash: contagem e primeira linha úteis", () => {
  assert.equal(formatToolResultSummary(tool({ tool: "glob", output: "a.ts\nb.ts\n" })), "⎿ 2 ficheiros")
  assert.equal(formatToolResultSummary(tool({ tool: "glob", output: '["a.ts"]' })), "⎿ 1 ficheiro")
  assert.equal(formatToolResultSummary(tool({ tool: "glob", output: "No files found" })), "⎿ 0 ficheiros")
  assert.equal(formatToolResultSummary(tool({ tool: "grep", output: "Found 12 matches" })), "⎿ 12 correspondências")
  assert.equal(
    formatToolResultSummary(tool({ tool: "grep", output: "src/a.ts:10:olá\nsrc/b.ts:2:adeus" })),
    "⎿ 2 correspondências",
  )
  assert.equal(formatToolResultSummary(tool({ tool: "grep", output: "src/a.ts:10:olá" })), "⎿ 1 correspondência")
  assert.equal(formatToolResultSummary(tool({ tool: "list", output: "src/\nREADME.md" })), "⎿ 2 entradas")
  assert.equal(formatToolResultSummary(tool({ tool: "bash", output: "feito\nresto" })), "⎿ feito")
})

// ---------- agrupamento de leituras ----------

test("isReadingTool: as quatro do plano, sem caixa; o resto não", () => {
  for (const name of ["read", "glob", "grep", "list", " Read ", "GREP"]) assert.equal(isReadingTool(name), true, name)
  for (const name of ["bash", "edit", "task", "", undefined, 42]) assert.equal(isReadingTool(name), false, String(name))
})

test("readingGroupLabel: exemplo do plano e singulares", () => {
  const parts = [
    tool({ tool: "read" }),
    tool({ tool: "read" }),
    tool({ tool: "read" }),
    tool({ tool: "grep" }),
    tool({ tool: "grep" }),
  ]
  assert.equal(readingGroupLabel(parts), "Leu 3 ficheiros, pesquisou 2 padrões")
  assert.deepEqual(readingGroupCounts(parts), { read: 3, grep: 2, glob: 0, list: 0, total: 5 })
  assert.equal(readingGroupLabel([tool({ tool: "read" }), tool({ tool: "glob" })]), "Leu 1 ficheiro, encontrou 1 ficheiro")
  assert.equal(readingGroupLabel([tool({ tool: "list" }), tool({ tool: "list" })]), "listou 2 pastas")
})

test("readingGroupLabel: menos de duas, ou tool estranha misturada, não é grupo", () => {
  assert.equal(readingGroupLabel([]), undefined)
  assert.equal(readingGroupLabel([tool({ tool: "read" })]), undefined)
  assert.equal(readingGroupLabel([tool({ tool: "read" }), tool({ tool: "bash" })]), undefined)
  assert.equal(
    readingGroupLabel([tool({ tool: "read" }), { type: "text", text: "x" } as ToolLikePart]),
    undefined,
  )
})

test("readingGroups: corridas seguidas de 2+, quebradas por qualquer outra part", () => {
  const a = tool({ id: "a", tool: "read" })
  const b = tool({ id: "b", tool: "grep" })
  const solo = tool({ id: "solo", tool: "read" })
  const bash = tool({ id: "bash", tool: "bash" })
  const c = tool({ id: "c", tool: "glob" })
  const d = tool({ id: "d", tool: "list" })
  const text = { id: "t", type: "text", text: "meio" } as ToolLikePart
  assert.deepEqual(readingGroups([a]), [])
  assert.deepEqual(readingGroups([solo, bash, a, b, text, c, d]), [[a, b], [c, d]])
  assert.deepEqual(readingGroups([]), [])
})

test("readingGroupStatus: erro manda, depois correr, depois pendente", () => {
  assert.equal(readingGroupStatus([tool({ status: "completed" }), tool({ status: "completed" })]), "completed")
  assert.equal(readingGroupStatus([tool({ status: "completed" }), tool({ status: "pending" })]), "pending")
  assert.equal(readingGroupStatus([tool({ status: "pending" }), tool({ status: "running" })]), "running")
  assert.equal(readingGroupStatus([tool({ status: "running" }), tool({ status: "error" })]), "error")
})

// ---------- tokens, custo e duração ----------

test("formatCompactTokens: formato do exemplo e escalas", () => {
  assert.equal(formatCompactTokens(0), "0")
  assert.equal(formatCompactTokens(167), "167")
  assert.equal(formatCompactTokens(999), "999")
  assert.equal(formatCompactTokens(1000), "1k")
  assert.equal(formatCompactTokens(1500), "1,5k")
  assert.equal(formatCompactTokens(28600), "28,6k")
  assert.equal(formatCompactTokens(1500000), "1,5M")
  assert.equal(formatCompactTokens(-5), "0")
  assert.equal(formatCompactTokens(Number.NaN), "0")
  assert.equal(formatCompactTokens("muitos"), "0")
})

test("formatTurnCost: duas casas com vírgula", () => {
  assert.equal(formatTurnCost(0), "$0,00")
  assert.equal(formatTurnCost(1.2), "$1,20")
  assert.equal(formatTurnCost(undefined), "$0,00")
})

test("formatDurationMs: segundos, minutos e horas; inválidos omitidos", () => {
  assert.equal(formatDurationMs(0), "0s")
  assert.equal(formatDurationMs(12000), "12s")
  assert.equal(formatDurationMs(65000), "1m05s")
  assert.equal(formatDurationMs(125000), "2m05s")
  assert.equal(formatDurationMs(3600000), "1h00m")
  assert.equal(formatDurationMs(3900000), "1h05m")
  assert.equal(formatDurationMs(-1), undefined)
  assert.equal(formatDurationMs(Number.NaN), undefined)
  assert.equal(formatDurationMs("12s"), undefined)
})

// ---------- totais por turno ----------

test("sumStepFinishParts: soma do turno, deduplicando por id (a última manda)", () => {
  const parts = [
    step({ id: "s1", cost: 0.1, tokens: { input: 1000, output: 100, reasoning: 10, cacheRead: 500, cacheWrite: 0 } }),
    step({ id: "s2", cost: 0.2, tokens: { input: 2000, output: 67, reasoning: 0, cacheRead: 0, cacheWrite: 250 } }),
    // Repetida: substitui a primeira, não duplica.
    step({ id: "s1", cost: 0.1, tokens: { input: 1000, output: 100, reasoning: 10, cacheRead: 500, cacheWrite: 0 } }),
    tool({ id: "outra" }),
  ]
  assert.deepEqual(sumStepFinishParts(parts), {
    input: 3000,
    output: 167,
    reasoning: 10,
    cacheRead: 500,
    cacheWrite: 250,
    cost: 0.3,
  })
  // Forma do SDK (cache aninhado) também soma.
  const sdk = step({
    id: "sdk",
    tokens: { input: 10, output: 5, reasoning: 0, cache: { read: 7, write: 3 } } as StepFinishLikePart["tokens"],
  })
  assert.deepEqual(sumStepFinishParts([sdk]).cacheRead, 7)
  assert.deepEqual(sumStepFinishParts([sdk]).cacheWrite, 3)
})

test("formatTurnTotal: exemplo exacto do plano e casos vazios", () => {
  assert.equal(formatTurnTotal({ input: 28600, output: 167, cost: 0 }), "in 28,6k · out 167 · $0,00")
  assert.equal(formatTurnTotal({ input: 0, output: 0, cost: 0 }), "")
  assert.equal(formatTurnTotal(undefined), "")
  assert.equal(formatTurnTotal(null), "")
  assert.equal(formatTurnTotal({ cost: 1.5 }), "$1,50")
  assert.equal(formatTurnTotal({ input: 500 }), "in 500 · $0,00")
})

test("formatTurnTotal: variante conhecida fecha a linha; vazia ou inválida é ignorada (T41)", () => {
  assert.equal(
    formatTurnTotal({ input: 35000, output: 167, cost: 0 }, "high"),
    "in 35k · out 167 · $0,00 · high",
  )
  assert.equal(formatTurnTotal({ input: 500, cost: 0 }, "  max  "), "in 500 · $0,00 · max")
  assert.equal(formatTurnTotal({ input: 500, cost: 0 }, "   "), "in 500 · $0,00")
  assert.equal(formatTurnTotal({ input: 500, cost: 0 }, 3), "in 500 · $0,00")
  assert.equal(formatTurnTotal({ input: 500, cost: 0 }, undefined), "in 500 · $0,00")
  // O segundo argumento nunca ressuscita uma linha vazia.
  assert.equal(formatTurnTotal({ input: 0, output: 0, cost: 0 }, "high"), "")
})

test("stepFinishTitle e turnDetailTitle: detalhe por passo no title", () => {
  const one = step({
    id: "s1",
    cost: 0.01,
    tokens: { input: 28600, output: 167, reasoning: 1200, cacheRead: 900, cacheWrite: 300 },
  })
  assert.equal(stepFinishTitle(one), "in 28,6k · out 167 · reasoning 1,2k · cache 1,2k · $0,01")
  const two = step({ id: "s2", cost: 0, tokens: { input: 100, output: 2, reasoning: 0, cacheRead: 0, cacheWrite: 0 } })
  assert.equal(turnDetailTitle([one, two, one]), stepFinishTitle(one) + "\n" + stepFinishTitle(two))
  assert.equal(stepFinishTitle(tool({}) as StepFinishLikePart), "")
  assert.equal(turnDetailTitle([]), "")
})
