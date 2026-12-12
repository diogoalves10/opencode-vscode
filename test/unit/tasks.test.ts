import assert from "node:assert/strict"
import { test } from "node:test"
import {
  countRunningTasks,
  formatTaskElapsed,
  isRunningChildSession,
  runningTasks,
  taskElapsedLabel,
  tasksPillLabel,
} from "../../src/core/tasks.ts"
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
  return toolPart({
    id: "prt_task",
    tool: "task",
    status: "running",
    subagent: { sessionID: "ses_child1", title: "Subagente A", status: "running", tools: [] },
    ...extra,
  })
}

function bashPart(extra: Partial<UiToolPart> = {}): UiToolPart {
  return toolPart({ id: "prt_bash", tool: "bash", status: "running", title: "npm test", ...extra })
}

// ---------- formatTaskElapsed ----------

test("formatTaskElapsed: segundos, minutos e horas em pt-PT", () => {
  assert.equal(formatTaskElapsed(0), "0 s")
  assert.equal(formatTaskElapsed(-5000), "0 s")
  assert.equal(formatTaskElapsed(12_000), "12 s")
  assert.equal(formatTaskElapsed(59_999), "59 s")
  assert.equal(formatTaskElapsed(60_000), "1 min 00 s")
  assert.equal(formatTaskElapsed(65_000), "1 min 05 s")
  assert.equal(formatTaskElapsed(9 * 60_000 + 9_000), "9 min 09 s")
  assert.equal(formatTaskElapsed(59 * 60_000 + 59_000), "59 min 59 s")
  assert.equal(formatTaskElapsed(60 * 60_000), "1 h 00 min")
  assert.equal(formatTaskElapsed(62 * 60_000), "1 h 02 min")
  assert.equal(formatTaskElapsed(125 * 60_000), "2 h 05 min")
  assert.equal(formatTaskElapsed(26 * 60 * 60_000), "26 h 00 min")
})

test("formatTaskElapsed: entrada inválida conta como zero", () => {
  assert.equal(formatTaskElapsed(undefined), "0 s")
  assert.equal(formatTaskElapsed(null), "0 s")
  assert.equal(formatTaskElapsed("65"), "0 s")
  assert.equal(formatTaskElapsed(Number.NaN), "0 s")
  assert.equal(formatTaskElapsed(Number.POSITIVE_INFINITY), "0 s")
})

// ---------- tasksPillLabel ----------

test("tasksPillLabel: vazio esconde, singular e plural", () => {
  assert.equal(tasksPillLabel(0), "")
  assert.equal(tasksPillLabel(-1), "")
  assert.equal(tasksPillLabel(undefined), "")
  assert.equal(tasksPillLabel("2"), "")
  assert.equal(tasksPillLabel(1), "1 tarefa")
  assert.equal(tasksPillLabel(2), "2 tarefas")
  assert.equal(tasksPillLabel(7), "7 tarefas")
  assert.equal(tasksPillLabel(2.9), "2 tarefas")
})

// ---------- runningTasks ----------

test("runningTasks: subagente a correr com sessão filha é parável", () => {
  const list = runningTasks([taskPart()])
  assert.equal(list.length, 1)
  assert.deepEqual(list[0], {
    kind: "subagent",
    partID: "prt_task",
    messageID: "msg_1",
    title: "Subagente A",
    sessionID: "ses_child1",
    canStop: true,
  })
})

test("runningTasks: task sem sessão filha ligada não é parável", () => {
  const list = runningTasks([taskPart({ subagent: undefined, title: "delegar leitura" })])
  assert.equal(list.length, 1)
  assert.equal(list[0].kind, "subagent")
  assert.equal(list[0].sessionID, undefined)
  assert.equal(list[0].canStop, false)
  assert.equal(list[0].title, "delegar leitura")
})

test("runningTasks: título cai para o da tool e depois para Subagente/bash", () => {
  const noTitle = runningTasks([taskPart({ subagent: undefined, title: undefined })])
  assert.equal(noTitle[0].title, "Subagente")
  const bashNoTitle = runningTasks([bashPart({ title: undefined })])
  assert.equal(bashNoTitle[0].title, "bash")
})

test("runningTasks: bash a correr entra mas nunca é parável (SDK v1 sem endpoint)", () => {
  const list = runningTasks([bashPart()])
  assert.equal(list.length, 1)
  assert.equal(list[0].kind, "bash")
  assert.equal(list[0].title, "npm test")
  assert.equal(list[0].canStop, false)
  assert.equal(list[0].sessionID, undefined)
})

test("runningTasks: estado efectivo manda (snapshot da filha sobre a part)", () => {
  // part running mas filha concluída: já não corre
  const done = taskPart({ subagent: { sessionID: "ses_c", title: "A", status: "completed", tools: [] } })
  assert.equal(runningTasks([done]).length, 0)
  // part completed mas filha a correr: o fim da tool manda nos snapshots reais
  // (a bridge resolve assim), aqui o snapshot running conta como a correr
  const stillRunning = taskPart({
    status: "completed",
    subagent: { sessionID: "ses_c", title: "A", status: "running", tools: [] },
  })
  assert.equal(runningTasks([stillRunning]).length, 1)
  // pending não conta
  const pending = taskPart({ status: "pending", subagent: undefined })
  assert.equal(runningTasks([pending]).length, 0)
})

test("runningTasks: outras tools, texto e estados finais ficam de fora", () => {
  const parts: UiPart[] = [
    toolPart({ id: "prt_read", tool: "read", status: "running" }),
    bashPart({ id: "prt_bash_done", status: "completed" }),
    bashPart({ id: "prt_bash_err", status: "error" }),
    taskPart({ id: "prt_task_err", status: "error", subagent: { sessionID: "ses_x", title: "X", status: "error", tools: [] } }),
    { id: "prt_text", messageID: "msg_1", type: "text", text: "olá" },
  ]
  assert.equal(runningTasks(parts).length, 0)
  assert.equal(countRunningTasks(parts), 0)
})

test("runningTasks: ids repetidos contam uma vez (última versão)", () => {
  const first = bashPart()
  const done = bashPart({ status: "completed" })
  assert.equal(runningTasks([first, done]).length, 0)
  assert.equal(runningTasks([done, first]).length, 1)
  assert.equal(countRunningTasks([taskPart(), taskPart(), bashPart()]), 2)
})

test("runningTasks: startedAt só quando o mapa o traz válido", () => {
  const starts = new Map<string, number>([
    ["prt_task", 1_700_000_000_000],
    ["prt_bash", -5],
  ])
  const list = runningTasks([taskPart(), bashPart()], starts)
  const sub = list.find((t) => t.kind === "subagent")
  const bash = list.find((t) => t.kind === "bash")
  assert.equal(sub?.startedAt, 1_700_000_000_000)
  assert.equal(bash?.startedAt, undefined)
  // sem mapa, ninguém tem início
  assert.equal(runningTasks([taskPart()])[0].startedAt, undefined)
})

test("runningTasks: título limpo numa linha e truncado a 120", () => {
  const long = "x".repeat(150)
  const list = runningTasks([bashPart({ title: `  npm\n  test  ` }), taskPart({ title: long, subagent: undefined })])
  assert.equal(list[0].title, "npm test")
  assert.equal(list[1].title.length, 121)
  assert.ok(list[1].title.endsWith("…"))
})

test("runningTasks: entradas inválidas são ignoradas sem lançar", () => {
  const junk = [
    null as unknown as UiPart,
    undefined as unknown as UiPart,
    { type: "tool" } as UiPart,
    toolPart({ id: "" }),
    "texto" as unknown as UiPart,
  ]
  assert.deepEqual(runningTasks(junk), [])
})

// ---------- taskElapsedLabel ----------

test("taskElapsedLabel: tempo decorrido ou vazio sem início", () => {
  const t0 = 1_700_000_000_000
  assert.equal(taskElapsedLabel({ startedAt: t0 }, t0 + 65_000), "1 min 05 s")
  assert.equal(taskElapsedLabel({}, t0), "")
  assert.equal(taskElapsedLabel({ startedAt: -1 }, t0), "")
  assert.equal(taskElapsedLabel({ startedAt: t0 }, undefined), "0 s")
})

// ---------- isRunningChildSession ----------

test("isRunningChildSession: só a filha a correr desta lista", () => {
  const parts = [taskPart(), bashPart()]
  assert.equal(isRunningChildSession(parts, "ses_child1"), true)
  assert.equal(isRunningChildSession(parts, "ses_desconhecida"), false)
  assert.equal(isRunningChildSession(parts, ""), false)
  assert.equal(isRunningChildSession(parts, undefined), false)
  assert.equal(isRunningChildSession(parts, 42), false)
  // filha concluída já não é parável
  const done = [taskPart({ subagent: { sessionID: "ses_child1", title: "A", status: "completed", tools: [] } })]
  assert.equal(isRunningChildSession(done, "ses_child1"), false)
  // bash não tem sessão: nunca confunde
  assert.equal(isRunningChildSession([bashPart()], "ses_child1"), false)
})
