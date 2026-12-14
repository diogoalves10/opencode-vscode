import assert from "node:assert/strict"
import { test } from "node:test"
import {
  isTaskTool,
  subagentStatusLabel,
  SubagentTracker,
  taskChildSessionID,
  TASK_TOOL,
  toSubagentStatus,
  toUiSubagentTools,
  toUiToolSummary,
} from "../../src/core/subagents.ts"
import type { UiPart, UiSubagentStatus } from "../../src/protocol.ts"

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

/** Sessão filha como a de `session.created` / `session.children` do SDK v1. */
function sdkChild(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "ses_child",
    projectID: "proj_1",
    directory: "C:/proj",
    parentID: "ses_parent",
    title: "Lê o README",
    version: "1",
    time: { created: 1000, updated: 2000 },
    ...extra,
  }
}

// ---------- isTaskTool / taskChildSessionID ----------

test("isTaskTool: só a tool task, sem caixa nem espaços", () => {
  assert.equal(TASK_TOOL, "task")
  assert.equal(isTaskTool("task"), true)
  assert.equal(isTaskTool(" Task "), true)
  assert.equal(isTaskTool("TASK"), true)
  assert.equal(isTaskTool("read"), false)
  assert.equal(isTaskTool("task force"), false)
  assert.equal(isTaskTool(undefined), false)
  assert.equal(isTaskTool(42), false)
})

test("taskChildSessionID: lê as chaves conhecidas dos metadados e do input", () => {
  assert.equal(taskChildSessionID({}, { sessionId: "ses_1" }), "ses_1")
  assert.equal(taskChildSessionID({}, { sessionID: "ses_2" }), "ses_2")
  assert.equal(taskChildSessionID({}, { session_id: "ses_3" }), "ses_3")
  assert.equal(taskChildSessionID({}, { childSessionId: "ses_4" }), "ses_4")
  assert.equal(taskChildSessionID({}, { session: { id: "ses_5" } }), "ses_5")
  assert.equal(taskChildSessionID({ session_id: "ses_6" }, {}), "ses_6")
})

test("taskChildSessionID: os metadados mandam sobre o input", () => {
  assert.equal(taskChildSessionID({ session_id: "ses_input" }, { sessionId: "ses_meta" }), "ses_meta")
})

test("taskChildSessionID: valores que não são texto não-vazio contam como ausentes", () => {
  assert.equal(taskChildSessionID({}, { sessionId: "" }), undefined)
  assert.equal(taskChildSessionID({}, { sessionId: 42 }), undefined)
  assert.equal(taskChildSessionID({}, { sessionId: null }), undefined)
  assert.equal(taskChildSessionID(null, null), undefined)
  assert.equal(taskChildSessionID("texto", "texto"), undefined)
  assert.equal(taskChildSessionID([], []), undefined)
  assert.equal(taskChildSessionID({ session_id: "ses_ok" }, { sessionId: "" }), "ses_ok")
})

// ---------- toSubagentStatus / rótulos ----------

test("toSubagentStatus: idle do session.status conta como concluída", () => {
  assert.equal(toSubagentStatus("idle"), "completed")
  assert.equal(toSubagentStatus("busy"), "running")
  assert.equal(toSubagentStatus("retry"), "running")
  assert.equal(toSubagentStatus("running"), "running")
  assert.equal(toSubagentStatus("pending"), "pending")
  assert.equal(toSubagentStatus("error"), "error")
  assert.equal(toSubagentStatus(" Completed "), "completed")
  assert.equal(toSubagentStatus("failed"), "error")
})

test("toSubagentStatus: valor desconhecido não mexe no estado (undefined)", () => {
  assert.equal(toSubagentStatus("compacting"), undefined)
  assert.equal(toSubagentStatus(""), undefined)
  assert.equal(toSubagentStatus(undefined), undefined)
  assert.equal(toSubagentStatus(200), undefined)
})

test("subagentStatusLabel: rótulos em português dos quatro estados", () => {
  assert.equal(subagentStatusLabel("pending"), "pendente")
  assert.equal(subagentStatusLabel("running"), "a correr")
  assert.equal(subagentStatusLabel("completed"), "concluída")
  assert.equal(subagentStatusLabel("error"), "erro")
})

// ---------- toUiToolSummary / toUiSubagentTools ----------

test("toUiToolSummary: nome, estado e título só quando vem", () => {
  assert.deepEqual(toUiToolSummary(toolPart({ title: "a.ts" })), {
    id: "prt_1",
    tool: "read",
    status: "completed",
    title: "a.ts",
  })
  assert.deepEqual(toUiToolSummary(toolPart()), { id: "prt_1", tool: "read", status: "completed" })
})

test("toUiToolSummary: tool em erro leva o texto do erro, truncado", () => {
  assert.deepEqual(toUiToolSummary(toolPart({ tool: "bash", status: "error", output: "  regra bloqueou  \n" })), {
    id: "prt_1",
    tool: "bash",
    status: "error",
    error: "regra bloqueou",
  })
  const long = toUiToolSummary(toolPart({ status: "error", output: "x".repeat(600) }))
  assert.equal(long.error, "x".repeat(500) + "…")
  // Sem texto ou fora de erro: sem campo `error`.
  assert.equal("error" in toUiToolSummary(toolPart({ status: "error", output: "   " })), false)
  assert.equal("error" in toUiToolSummary(toolPart({ status: "completed", output: "ok" })), false)
})

test("toUiSubagentTools: só parts tool, por ordem de aparição, repetida actualiza no sítio dela", () => {
  const text: UiPart = { id: "p_text", messageID: "m", type: "text", text: "olá" }
  const tools = toUiSubagentTools([
    text,
    toolPart({ id: "a", tool: "read", status: "running" }),
    toolPart({ id: "b", tool: "bash", status: "completed", title: "echo ok" }),
    toolPart({ id: "a", tool: "read", status: "completed", title: "README.md" }),
  ])
  assert.deepEqual(tools, [
    { id: "a", tool: "read", status: "completed", title: "README.md" },
    { id: "b", tool: "bash", status: "completed", title: "echo ok" },
  ])
})

test("toUiSubagentTools: lista sem tools vale por lista vazia", () => {
  assert.deepEqual(toUiSubagentTools([]), [])
  assert.deepEqual(toUiSubagentTools([{ id: "p", messageID: "m", type: "text", text: "x" }]), [])
})

// ---------- SubagentTracker: ligação ----------

test("tracker: task sem filha conhecida ainda não tem snapshot", () => {
  const tracker = new SubagentTracker()
  assert.equal(tracker.observeTaskPart(taskPart(), "ses_parent"), undefined)
  assert.equal(tracker.snapshotFor("prt_task"), undefined)
  assert.equal(tracker.isChildSession("ses_parent"), false)
})

test("tracker: parts que não são a tool task são ignoradas", () => {
  const tracker = new SubagentTracker()
  assert.equal(tracker.observeTaskPart(toolPart({ tool: "read" }), "ses_parent"), undefined)
  assert.equal(tracker.observeTaskPart({ id: "p", messageID: "m", type: "text", text: "x" }, "ses_parent"), undefined)
  assert.deepEqual(tracker.taskIDsForSession("ses_parent"), [])
})

test("tracker: session.created da filha liga à task a correr (título, estado, tools vazias)", () => {
  const tracker = new SubagentTracker()
  tracker.observeTaskPart(taskPart(), "ses_parent")
  const partID = tracker.observeSession(sdkChild())
  assert.equal(partID, "prt_task")
  assert.deepEqual(tracker.snapshotFor("prt_task"), {
    sessionID: "ses_child",
    title: "Lê o README",
    status: "running",
    tools: [],
  })
})

test("tracker: filha que chega antes da part task liga-se quando a task aparece", () => {
  const tracker = new SubagentTracker()
  assert.equal(tracker.observeSession(sdkChild()), undefined)
  const snap = tracker.observeTaskPart(taskPart(), "ses_parent")
  assert.equal(snap?.sessionID, "ses_child")
  assert.equal(tracker.partIDForChild("ses_child"), "prt_task")
})

test("tracker: a pista dos metadados liga à filha certa, mesmo com outra mais antiga à espera", () => {
  const tracker = new SubagentTracker()
  tracker.observeTaskPart(taskPart({ id: "t1" }), "ses_parent")
  tracker.observeTaskPart(taskPart({ id: "t2" }), "ses_parent", "ses_second")
  tracker.observeSession(sdkChild({ id: "ses_first", time: { created: 1000, updated: 1000 } }))
  // Sem pista, t1 levaria a primeira; t2 fica à espera da segunda.
  assert.equal(tracker.snapshotFor("t1")?.sessionID, "ses_first")
  assert.equal(tracker.snapshotFor("t2"), undefined)
  tracker.observeSession(sdkChild({ id: "ses_second", title: "Segunda", time: { created: 2000, updated: 2000 } }))
  assert.equal(tracker.snapshotFor("t2")?.sessionID, "ses_second")
  assert.equal(tracker.snapshotFor("t2")?.title, "Segunda")
})

test("tracker: sem pista casa por ordem de criação, mesmo com a lista ao contrário", () => {
  const tracker = new SubagentTracker()
  tracker.observeTaskPart(taskPart({ id: "t1" }), "ses_parent")
  tracker.observeTaskPart(taskPart({ id: "t2" }), "ses_parent")
  const linked = tracker.setChildren("ses_parent", [
    sdkChild({ id: "ses_late", title: "Tarde", time: { created: 2000, updated: 2000 } }),
    sdkChild({ id: "ses_early", title: "Cedo", time: { created: 1000, updated: 1000 } }),
  ])
  assert.deepEqual(linked, ["t1", "t2"])
  assert.equal(tracker.snapshotFor("t1")?.sessionID, "ses_early")
  assert.equal(tracker.snapshotFor("t2")?.sessionID, "ses_late")
})

test("tracker: setChildren aceita filhas sem parentID (é o endpoint quem garante)", () => {
  const tracker = new SubagentTracker()
  tracker.observeTaskPart(taskPart(), "ses_parent")
  tracker.setChildren("ses_parent", [{ id: "ses_kid", title: "Filha", time: { created: 5, updated: 6 } }])
  assert.equal(tracker.snapshotFor("prt_task")?.sessionID, "ses_kid")
})

test("tracker: filha de outra sessão pai não se liga às tasks desta", () => {
  const tracker = new SubagentTracker()
  tracker.observeTaskPart(taskPart(), "ses_parent")
  tracker.observeSession(sdkChild({ parentID: "ses_other" }))
  assert.equal(tracker.snapshotFor("prt_task"), undefined)
  assert.equal(tracker.isChildSession("ses_child"), true)
})

test("tracker: sessão normal (sem parentID) nunca entra como filha", () => {
  const tracker = new SubagentTracker()
  tracker.observeTaskPart(taskPart(), "ses_parent")
  assert.equal(tracker.observeSession({ id: "ses_parent", title: "Normal", time: { created: 1 } }), undefined)
  assert.equal(tracker.isChildSession("ses_parent"), false)
  assert.equal(tracker.snapshotFor("prt_task"), undefined)
})

test("tracker: sessão sem id válido é ignorada", () => {
  const tracker = new SubagentTracker()
  tracker.observeTaskPart(taskPart(), "ses_parent")
  assert.equal(tracker.observeSession(sdkChild({ id: "" })), undefined)
  assert.equal(tracker.observeSession(sdkChild({ id: 42 })), undefined)
  assert.equal(tracker.observeSession(null), undefined)
  assert.equal(tracker.snapshotFor("prt_task"), undefined)
})

// ---------- SubagentTracker: título, estado e tools ----------

test("tracker: título cai para o da tool task e depois para Subagente", () => {
  const tracker = new SubagentTracker()
  tracker.observeTaskPart(taskPart({ title: "Delegar leitura" }), "ses_parent")
  tracker.observeSession(sdkChild({ title: "   " }))
  assert.equal(tracker.snapshotFor("prt_task")?.title, "Delegar leitura")
  tracker.observeSession(sdkChild({ title: "Título novo\ncom quebra" }))
  assert.equal(tracker.snapshotFor("prt_task")?.title, "Título novo com quebra")

  const semTitulos = new SubagentTracker()
  semTitulos.observeTaskPart(taskPart(), "ses_parent")
  semTitulos.observeSession(sdkChild({ title: undefined }))
  assert.equal(semTitulos.snapshotFor("prt_task")?.title, "Subagente")
})

test("tracker: o fim da tool manda no estado; o idle da filha conclui-a a correr", () => {
  const tracker = new SubagentTracker()
  tracker.observeTaskPart(taskPart(), "ses_parent")
  tracker.observeSession(sdkChild())
  assert.equal(tracker.snapshotFor("prt_task")?.status, "running")
  assert.equal(tracker.setChildStatus("ses_child", "idle"), "prt_task")
  assert.equal(tracker.snapshotFor("prt_task")?.status, "completed")

  tracker.observeTaskPart(taskPart({ status: "error" }), "ses_parent")
  assert.equal(tracker.snapshotFor("prt_task")?.status, "error")

  tracker.observeTaskPart(taskPart({ status: "completed" }), "ses_parent")
  assert.equal(tracker.snapshotFor("prt_task")?.status, "completed")
})

test("tracker: estado desconhecido da filha não apaga o que corria", () => {
  const tracker = new SubagentTracker()
  tracker.observeTaskPart(taskPart(), "ses_parent")
  tracker.observeSession(sdkChild())
  tracker.setChildStatus("ses_child", "busy")
  tracker.setChildStatus("ses_child", "compacting")
  assert.equal(tracker.snapshotFor("prt_task")?.status, "running")
})

test("tracker: tools da filha ao vivo, por ordem, com o estado mais novo", () => {
  const tracker = new SubagentTracker()
  tracker.observeTaskPart(taskPart(), "ses_parent")
  tracker.observeSession(sdkChild())
  assert.equal(tracker.observeChildPart("ses_child", toolPart({ id: "c1", tool: "read", status: "running" })), "prt_task")
  tracker.observeChildPart("ses_child", toolPart({ id: "c2", tool: "bash", status: "completed", title: "echo ok" }))
  tracker.observeChildPart("ses_child", toolPart({ id: "c1", tool: "read", status: "completed", title: "README.md" }))
  assert.deepEqual(tracker.snapshotFor("prt_task")?.tools, [
    { id: "c1", tool: "read", status: "completed", title: "README.md" },
    { id: "c2", tool: "bash", status: "completed", title: "echo ok" },
  ])
})

test("tracker: setChildTools junta as do histórico sem apagar as já vistas ao vivo", () => {
  const tracker = new SubagentTracker()
  tracker.observeTaskPart(taskPart(), "ses_parent")
  tracker.observeSession(sdkChild())
  tracker.observeChildPart("ses_child", toolPart({ id: "live", tool: "read", status: "completed" }))
  tracker.setChildTools("ses_child", [
    { id: "old", tool: "glob", status: "completed" },
    { id: "live", tool: "read", status: "completed", title: "depois" },
  ])
  assert.deepEqual(tracker.snapshotFor("prt_task")?.tools, [
    { id: "live", tool: "read", status: "completed", title: "depois" },
    { id: "old", tool: "glob", status: "completed" },
  ])
})

test("tracker: o snapshot é uma cópia (mexer nele não mexe no tracker)", () => {
  const tracker = new SubagentTracker()
  tracker.observeTaskPart(taskPart(), "ses_parent")
  tracker.observeSession(sdkChild())
  tracker.observeChildPart("ses_child", toolPart({ id: "c1" }))
  const snap = tracker.snapshotFor("prt_task")
  snap?.tools.push({ id: "fake", tool: "bash", status: "error" })
  assert.equal(tracker.snapshotFor("prt_task")?.tools.length, 1)
})

test("tracker: forgetChild desfaz a ligação e devolve a part afectada", () => {
  const tracker = new SubagentTracker()
  tracker.observeTaskPart(taskPart(), "ses_parent")
  tracker.observeSession(sdkChild())
  assert.equal(tracker.forgetChild("ses_child"), "prt_task")
  assert.equal(tracker.snapshotFor("prt_task"), undefined)
  assert.equal(tracker.isChildSession("ses_child"), false)
  assert.equal(tracker.forgetChild("ses_child"), undefined)
})

test("tracker: taskIDsForSession só lista as tasks da sessão, por ordem de aparecimento", () => {
  const tracker = new SubagentTracker()
  tracker.observeTaskPart(taskPart({ id: "t2" }), "ses_parent")
  tracker.observeTaskPart(taskPart({ id: "t1" }), "ses_parent")
  tracker.observeTaskPart(taskPart({ id: "tx" }), "ses_other")
  assert.deepEqual(tracker.taskIDsForSession("ses_parent"), ["t2", "t1"])
  assert.deepEqual(tracker.taskIDsForSession("ses_other"), ["tx"])
  assert.deepEqual(tracker.taskIDsForSession("ses_none"), [])
})

test("tracker: os quatro estados passam pelo snapshot sem perder a filha", () => {
  const tracker = new SubagentTracker()
  const estados: UiSubagentStatus[] = ["pending", "running", "completed", "error"]
  for (const status of estados) {
    tracker.observeTaskPart(taskPart({ status }), "ses_parent")
    tracker.observeSession(sdkChild())
    assert.equal(tracker.snapshotFor("prt_task")?.status, status)
  }
})

