import assert from "node:assert/strict"
import { test } from "node:test"
import {
  countRunningSubagents,
  effectiveSubagentStatus,
  firstUserMessageStartedAt,
  formatModelVariant,
  formatRunningSubagents,
  formatSessionElapsed,
  isRunningSubagentPart,
  modelPillLabel,
  shortModelName,
  subagentEntries,
  validStartedAt,
} from "../../src/core/composerBar.ts"
import type { UiPart } from "../../src/protocol.ts"

type UiToolPart = Extract<UiPart, { type: "tool" }>

function toolPart(extra: Partial<UiToolPart> = {}): UiToolPart {
  return {
    id: "prt_1",
    messageID: "msg_1",
    type: "tool",
    tool: "read",
    status: "completed",
    ...extra,
  }
}

function taskPart(extra: Partial<UiToolPart> = {}): UiToolPart {
  return toolPart({ id: "prt_task", tool: "task", status: "running", ...extra })
}

// ---------- tempo da sessão ----------

const T0 = 1_700_000_000_000

test("formatSessionElapsed: formato m/h do exemplo da barra", () => {
  assert.equal(formatSessionElapsed(T0, T0), "0m")
  assert.equal(formatSessionElapsed(T0, T0 + 45_000), "0m")
  assert.equal(formatSessionElapsed(T0, T0 + 60_000), "1m")
  assert.equal(formatSessionElapsed(T0, T0 + 57 * 60_000), "57m")
  assert.equal(formatSessionElapsed(T0, T0 + 59 * 60_000 + 59_000), "59m")
  assert.equal(formatSessionElapsed(T0, T0 + 60 * 60_000), "1h")
  assert.equal(formatSessionElapsed(T0, T0 + 65 * 60_000), "1h05m")
  assert.equal(formatSessionElapsed(T0, T0 + 125 * 60_000), "2h05m")
  assert.equal(formatSessionElapsed(T0, T0 + 26 * 60 * 60_000), "26h")
})

test("formatSessionElapsed: sem início válido esconde; relógio atrás do início conta zero", () => {
  assert.equal(formatSessionElapsed(undefined, T0), "")
  assert.equal(formatSessionElapsed(0, T0), "")
  assert.equal(formatSessionElapsed(-5, T0), "")
  assert.equal(formatSessionElapsed(Number.NaN, T0), "")
  assert.equal(formatSessionElapsed("agora", T0), "")
  assert.equal(formatSessionElapsed(T0, T0 - 3_600_000), "0m")
  assert.equal(formatSessionElapsed(T0, Number.NaN), "0m")
})

test("validStartedAt: só números finitos e positivos", () => {
  assert.equal(validStartedAt(T0), T0)
  assert.equal(validStartedAt(0), undefined)
  assert.equal(validStartedAt(-1), undefined)
  assert.equal(validStartedAt(Number.POSITIVE_INFINITY), undefined)
  assert.equal(validStartedAt("1700000000000"), undefined)
  assert.equal(validStartedAt(null), undefined)
})

test("firstUserMessageStartedAt: primeira mensagem do utilizador com data válida", () => {
  assert.equal(
    firstUserMessageStartedAt([
      { role: "assistant", createdAt: T0 - 60_000 },
      { role: "user", createdAt: T0 },
      { role: "user", createdAt: T0 + 60_000 },
    ]),
    T0,
  )
  // Sem data utilizável na primeira, vale a seguinte com data.
  assert.equal(
    firstUserMessageStartedAt([
      { role: "user" },
      { role: "user", createdAt: "amanhã" },
      { role: "user", createdAt: T0 },
    ]),
    T0,
  )
})

test("firstUserMessageStartedAt: sem utilizador com data devolve undefined", () => {
  assert.equal(firstUserMessageStartedAt([]), undefined)
  assert.equal(firstUserMessageStartedAt([{ role: "assistant", createdAt: T0 }]), undefined)
  assert.equal(firstUserMessageStartedAt([{ role: "user", createdAt: 0 }]), undefined)
  assert.equal(firstUserMessageStartedAt(undefined), undefined)
  assert.equal(firstUserMessageStartedAt(null), undefined)
})

// ---------- subagentes a correr ----------

test("countRunningSubagents: conta tasks a correr, deduplicando por id (a última manda)", () => {
  const parts: UiPart[] = [
    taskPart({ id: "t1" }),
    taskPart({ id: "t2", status: "completed" }),
    taskPart({ id: "t3", status: "pending" }),
    toolPart({ id: "r1", tool: "read", status: "running" }),
    { id: "txt", messageID: "m", type: "text", text: "olá" },
  ]
  assert.equal(countRunningSubagents(parts), 1)
  // A mesma part repetida já concluída desce a contagem (fim do turno do subagente).
  assert.equal(countRunningSubagents([...parts, taskPart({ id: "t1", status: "completed" })]), 0)
  // E a repetida a correr volta a subir.
  assert.equal(countRunningSubagents([...parts, taskPart({ id: "t2", status: "running" })]), 2)
})

test("countRunningSubagents: o estado do snapshot manda sobre o da tool", () => {
  // Tool ainda a correr mas filha concluída: snapshot resolveu completed.
  assert.equal(
    countRunningSubagents([
      taskPart({ status: "running", subagent: { sessionID: "s1", title: "Filha", status: "completed", tools: [] } }),
    ]),
    0,
  )
  // Tool pendente mas filha a correr: conta.
  assert.equal(
    countRunningSubagents([
      taskPart({ status: "pending", subagent: { sessionID: "s1", title: "Filha", status: "running", tools: [] } }),
    ]),
    1,
  )
})

test("countRunningSubagents: lista vazia ou sem tasks vale zero; nome da tool sem caixa", () => {
  assert.equal(countRunningSubagents([]), 0)
  assert.equal(countRunningSubagents([taskPart({ tool: "Task " })]), 1)
  assert.equal(countRunningSubagents([taskPart({ tool: "task force" })]), 0)
})

test("formatRunningSubagents: singular com 1, plural com 0 e com vários", () => {
  assert.equal(formatRunningSubagents(0), "0 subagentes")
  assert.equal(formatRunningSubagents(1), "1 subagente")
  assert.equal(formatRunningSubagents(2), "2 subagentes")
  assert.equal(formatRunningSubagents(7), "7 subagentes")
  // Inválidos contam como zero; frações arredondam para baixo.
  assert.equal(formatRunningSubagents(undefined), "0 subagentes")
  assert.equal(formatRunningSubagents(-1), "0 subagentes")
  assert.equal(formatRunningSubagents(Number.NaN), "0 subagentes")
  assert.equal(formatRunningSubagents(1.9), "1 subagente")
})

test("isRunningSubagentPart e effectiveSubagentStatus", () => {
  assert.equal(isRunningSubagentPart(taskPart()), true)
  assert.equal(isRunningSubagentPart(taskPart({ status: "error" })), false)
  assert.equal(isRunningSubagentPart(toolPart({ tool: "bash", status: "running" })), false)
  assert.equal(isRunningSubagentPart(null), false)
  assert.equal(isRunningSubagentPart("task"), false)
  assert.equal(effectiveSubagentStatus(taskPart({ status: "pending" })), "pending")
  assert.equal(
    effectiveSubagentStatus(
      taskPart({ status: "running", subagent: { sessionID: "s", title: "F", status: "error", tools: [] } }),
    ),
    "error",
  )
})

test("subagentEntries: só tasks, por ordem de primeira aparição, com título e estado efetivo", () => {
  const entries = subagentEntries([
    taskPart({ id: "t1", title: "Delegar leitura" }),
    toolPart({ id: "r1", tool: "read", status: "running" }),
    taskPart({
      id: "t2",
      subagent: { sessionID: "s2", title: "  Filha   dois\n", status: "completed", tools: [] },
    }),
    // Repetida: actualiza no sítio dela, sem duplicar nem mudar a ordem.
    taskPart({
      id: "t1",
      subagent: { sessionID: "s1", title: "Filha um", status: "running", tools: [] },
    }),
  ])
  assert.deepEqual(entries, [
    { partID: "t1", title: "Filha um", status: "running", running: true },
    { partID: "t2", title: "Filha dois", status: "completed", running: false },
  ])
})

test("subagentEntries: título cai para o da tool e depois para Subagente; sem tasks lista vazia", () => {
  assert.deepEqual(subagentEntries([taskPart({ title: "Delegar" })]), [
    { partID: "prt_task", title: "Delegar", status: "running", running: true },
  ])
  assert.deepEqual(subagentEntries([taskPart()]), [
    { partID: "prt_task", title: "Subagente", status: "running", running: true },
  ])
  assert.deepEqual(subagentEntries([]), [])
  assert.deepEqual(subagentEntries([toolPart()]), [])
})

// ---------- pílula do modelo ----------

test("shortModelName: id depois do primeiro provider", () => {
  assert.equal(shortModelName("gateway/muse-ember"), "muse-ember")
  assert.equal(shortModelName("opencode-go/minimax-m4"), "minimax-m4")
  assert.equal(shortModelName("a/b/c"), "b/c")
  assert.equal(shortModelName("muse-ember"), "muse-ember")
  assert.equal(shortModelName("  gateway/executor  "), "executor")
})

test("shortModelName: entrada inválida devolve vazio", () => {
  assert.equal(shortModelName(""), "")
  assert.equal(shortModelName("   "), "")
  assert.equal(shortModelName(undefined), "")
  assert.equal(shortModelName(42), "")
  assert.equal(shortModelName(null), "")
})

test("formatModelVariant: maiúscula inicial e resto como veio; ausente nos outros casos", () => {
  assert.equal(formatModelVariant("medium"), "Medium")
  assert.equal(formatModelVariant("Medium"), "Medium")
  assert.equal(formatModelVariant(" high "), "High")
  assert.equal(formatModelVariant(""), undefined)
  assert.equal(formatModelVariant("   "), undefined)
  assert.equal(formatModelVariant(undefined), undefined)
  assert.equal(formatModelVariant(2), undefined)
})

test("modelPillLabel: nome curto com variante quando existe, sem variante quando não", () => {
  assert.deepEqual(modelPillLabel({ modelID: "gateway/muse-ember", variant: "medium" }), {
    name: "muse-ember",
    variant: "Medium",
  })
  assert.deepEqual(modelPillLabel({ modelID: "gateway/executor" }), { name: "executor" })
  assert.deepEqual(modelPillLabel({ modelID: "gateway/executor", variant: 3 }), { name: "executor" })
  assert.deepEqual(modelPillLabel(undefined), { name: "" })
  assert.deepEqual(modelPillLabel(null), { name: "" })
})
