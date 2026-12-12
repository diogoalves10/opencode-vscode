import assert from "node:assert/strict"
import { test } from "node:test"
import {
  clampQueueIndex,
  MessageQueue,
  recoverLastMessage,
  resolveSendDelivery,
  shouldPauseQueueOnError,
  shouldQueueMessage,
  toQueuedMessage,
  type QueuedSend,
} from "../../src/core/queue.ts"

function entry(id: string, overrides: Partial<QueuedSend> = {}): QueuedSend {
  return {
    id,
    sessionID: "s1",
    text: "texto " + id,
    modelID: "gateway/executor",
    agent: "build",
    chips: [],
    parts: [{ type: "text", text: "texto " + id }],
    ...overrides,
  }
}

// ---------- entrar na fila / ordem ----------

test("MessageQueue: as mensagens entram e saem por ordem de chegada (FIFO, T18)", () => {
  const queue = new MessageQueue()
  queue.setSession("s1")
  assert.equal(queue.enqueue(entry("q1")), true)
  assert.equal(queue.enqueue(entry("q2")), true)
  assert.equal(queue.enqueue(entry("q3")), true)
  assert.equal(queue.size, 3)

  // Dreno ao passar a idle: uma de cada vez, a mais antiga primeiro.
  assert.equal(queue.takeNext()?.id, "q1")
  assert.equal(queue.size, 2)
  assert.equal(queue.takeNext()?.id, "q2")
  assert.equal(queue.takeNext()?.id, "q3")
  assert.equal(queue.takeNext(), undefined)
  assert.equal(queue.size, 0)
})

test("MessageQueue: sem sessão conhecida, a primeira mensagem fixa a sessão", () => {
  const queue = new MessageQueue()
  assert.equal(queue.currentSessionID, undefined)
  assert.equal(queue.enqueue(entry("q1", { sessionID: "s9" })), true)
  assert.equal(queue.currentSessionID, "s9")
  assert.equal(queue.enqueue(entry("q2")), false)
  assert.equal(queue.size, 1)
})

test("MessageQueue: texto, modelo, agente, chips e parts ficam guardados como no envio", () => {
  const queue = new MessageQueue()
  const queued = entry("q1", {
    text: "faz isto a seguir",
    modelID: "gateway/muse-ember",
    agent: "plan",
    chips: [{ id: "c1", label: "src/a.ts", kind: "file" }],
    parts: [
      { type: "file", mime: "text/plain", filename: "src/a.ts", url: "file:///src/a.ts" },
      { type: "text", text: "faz isto a seguir" },
    ],
  })
  queue.enqueue(queued)
  assert.deepEqual(queue.takeNext(), queued)
})

test("MessageQueue: id duplicado, vazio, sem sessão ou com texto vazio não entra", () => {
  const queue = new MessageQueue()
  queue.setSession("s1")
  assert.equal(queue.enqueue(entry("q1")), true)
  assert.equal(queue.enqueue(entry("q1")), false)
  assert.equal(queue.enqueue(entry("")), false)
  assert.equal(queue.enqueue(entry("q2", { sessionID: "" })), false)
  assert.equal(queue.enqueue(entry("q3", { text: "" })), false)
  assert.equal(queue.enqueue(entry("q4", { text: "   \n " })), false)
  assert.deepEqual(
    queue.list().map((i) => i.id),
    ["q1"],
  )
})

// ---------- remover / limpar ----------

test("MessageQueue: remove tira uma mensagem do meio sem tocar no resto", () => {
  const queue = new MessageQueue()
  queue.setSession("s1")
  queue.enqueue(entry("q1"))
  queue.enqueue(entry("q2"))
  queue.enqueue(entry("q3"))
  assert.equal(queue.remove("q2"), true)
  assert.deepEqual(
    queue.list().map((i) => i.id),
    ["q1", "q3"],
  )
  assert.equal(queue.takeNext()?.id, "q1")
  assert.equal(queue.takeNext()?.id, "q3")
})

test("MessageQueue: remover id desconhecido (ou já removido) não faz nada", () => {
  const queue = new MessageQueue()
  queue.setSession("s1")
  queue.enqueue(entry("q1"))
  assert.equal(queue.remove("inexistente"), false)
  assert.equal(queue.remove("q1"), true)
  assert.equal(queue.remove("q1"), false)
  assert.equal(queue.size, 0)
})

test("MessageQueue: clear esvazia a fila mantendo a sessão (parar o agente)", () => {
  const queue = new MessageQueue()
  queue.setSession("s1")
  queue.enqueue(entry("q1"))
  queue.enqueue(entry("q2"))
  queue.clear()
  assert.equal(queue.currentSessionID, "s1")
  assert.equal(queue.size, 0)
  assert.equal(queue.takeNext(), undefined)
  assert.equal(queue.enqueue(entry("q3")), true)
})

// ---------- sessão ----------

test("MessageQueue: mensagem de outra sessão é ignorada sem tocar na fila", () => {
  const queue = new MessageQueue()
  queue.setSession("s1")
  queue.enqueue(entry("q1"))
  assert.equal(queue.enqueue(entry("q2", { sessionID: "s2" })), false)
  assert.equal(queue.size, 1)
  assert.equal(queue.takeNext()?.id, "q1")
})

test("MessageQueue: trocar de sessão limpa a fila; repetir a mesma mantém", () => {
  const queue = new MessageQueue()
  queue.setSession("s1")
  queue.enqueue(entry("q1"))
  queue.enqueue(entry("q2"))
  queue.setSession("s1")
  assert.equal(queue.size, 2)

  queue.setSession("s2")
  assert.equal(queue.currentSessionID, "s2")
  assert.equal(queue.size, 0)
  assert.deepEqual(queue.list(), [])
  assert.equal(queue.enqueue(entry("q3")), false)
  assert.equal(queue.enqueue(entry("q4", { sessionID: "s2" })), true)
})

test("MessageQueue: setSession(undefined) limpa; a próxima mensagem fixa a nova sessão", () => {
  const queue = new MessageQueue()
  queue.setSession("s1")
  queue.enqueue(entry("q1"))
  queue.setSession(undefined)
  assert.equal(queue.currentSessionID, undefined)
  assert.equal(queue.size, 0)
  assert.equal(queue.enqueue(entry("q2", { sessionID: "s7" })), true)
  assert.equal(queue.currentSessionID, "s7")
})

// ---------- lista para o webview ----------

test("toQueuedMessage: só id, texto e chips vão para o webview (sem modelo/parts/sessão/variante)", () => {
  const queued = entry("q1", {
    modelID: "gateway/muse-ember",
    variant: "high",
    chips: [{ id: "c1", label: "src/a.ts#L2", kind: "selection" }],
  })
  assert.deepEqual(toQueuedMessage(queued), {
    id: "q1",
    text: "texto q1",
    chips: [{ id: "c1", label: "src/a.ts#L2", kind: "selection" }],
  })
})

test("MessageQueue: list() devolve cópia — mexer nela (e nos chips) não mexe na fila", () => {
  const queue = new MessageQueue()
  queue.setSession("s1")
  queue.enqueue(entry("q1", { chips: [{ id: "c1", label: "a.ts", kind: "file" }] }))
  const listed = queue.list()
  listed[0].text = "mudado"
  listed[0].chips[0].label = "mudado.ts"
  listed[0].chips.push({ id: "c2", label: "b.ts", kind: "file" })
  listed.pop()
  assert.deepEqual(queue.list(), [
    { id: "q1", text: "texto q1", chips: [{ id: "c1", label: "a.ts", kind: "file" }] },
  ])
  assert.equal(queue.size, 1)
})

// ---------- dreno ao passar a idle ----------

test("MessageQueue: dreno um-a-um por ordem, com remoção pelo meio (sequência do idle)", () => {
  const queue = new MessageQueue()
  queue.setSession("s1")
  for (const id of ["q1", "q2", "q3"]) queue.enqueue(entry(id))
  assert.equal(queue.remove("q2"), true)
  const drained: string[] = []
  let next = queue.takeNext()
  while (next) {
    drained.push(next.id)
    next = queue.takeNext()
  }
  assert.deepEqual(drained, ["q1", "q3"])
})

test("shouldQueueMessage: ocupado põe em fila; idle com fila à frente também (ninguém salta)", () => {
  assert.equal(shouldQueueMessage(true, 0), true)
  assert.equal(shouldQueueMessage(true, 2), true)
  assert.equal(shouldQueueMessage(false, 0), false)
  assert.equal(shouldQueueMessage(false, 1), true)
  assert.equal(shouldQueueMessage(false, 3), true)
})

// ---------- pausa por erro de quota / session.error (revisão T18) ----------

test("shouldPauseQueueOnError: erro de quota pausa (o idle a seguir não pode drenar)", () => {
  assert.equal(shouldPauseQueueOnError({ errorKind: "quota" }), true)
})

test("shouldPauseQueueOnError: session.error pausa, seja qual for a classificação", () => {
  assert.equal(shouldPauseQueueOnError({ sessionError: true }), true)
  assert.equal(shouldPauseQueueOnError({ sessionError: true, errorKind: "other" }), true)
  assert.equal(shouldPauseQueueOnError({ sessionError: true, errorKind: "rate" }), true)
  assert.equal(shouldPauseQueueOnError({ sessionError: true, errorKind: "quota" }), true)
})

test("shouldPauseQueueOnError: rate e outros erros sem session.error não pausam", () => {
  assert.equal(shouldPauseQueueOnError({ errorKind: "rate" }), false)
  assert.equal(shouldPauseQueueOnError({ errorKind: "other" }), false)
  assert.equal(shouldPauseQueueOnError({ errorKind: "rate", sessionError: false }), false)
  assert.equal(shouldPauseQueueOnError({}), false)
  assert.equal(shouldPauseQueueOnError(undefined), false)
  assert.equal(shouldPauseQueueOnError(null), false)
})

test("MessageQueue: pause()/resume() ligam e desligam a pausa sem tocar nas mensagens", () => {
  const queue = new MessageQueue()
  queue.setSession("s1")
  queue.enqueue(entry("q1"))
  queue.enqueue(entry("q2"))
  assert.equal(queue.paused, false)

  queue.pause()
  assert.equal(queue.paused, true)
  assert.equal(queue.size, 2)
  assert.deepEqual(
    queue.list().map((i) => i.id),
    ["q1", "q2"],
  )

  queue.resume()
  assert.equal(queue.paused, false)
  assert.equal(queue.takeNext()?.id, "q1")
})

test("MessageQueue: clear levanta a pausa e mantém a sessão (parar / Limpar)", () => {
  const queue = new MessageQueue()
  queue.setSession("s1")
  queue.enqueue(entry("q1"))
  queue.pause()
  queue.clear()
  assert.equal(queue.paused, false)
  assert.equal(queue.size, 0)
  assert.equal(queue.currentSessionID, "s1")
  assert.equal(queue.enqueue(entry("q2")), true)
})

test("MessageQueue: trocar de sessão levanta a pausa; repetir a mesma mantém", () => {
  const queue = new MessageQueue()
  queue.setSession("s1")
  queue.enqueue(entry("q1"))
  queue.pause()
  queue.setSession("s1")
  assert.equal(queue.paused, true)
  assert.equal(queue.size, 1)

  queue.setSession("s2")
  assert.equal(queue.paused, false)
  assert.equal(queue.size, 0)
})

// ---------- recuperação com ↑ ----------

test("recoverLastMessage: input vazio recupera a última mensagem tal como foi escrita", () => {
  assert.equal(recoverLastMessage("", "última mensagem"), "última mensagem")
  assert.equal(recoverLastMessage("", "  com espaços  "), "  com espaços  ")
})

test("recoverLastMessage: com qualquer coisa no input não recupera nada", () => {
  assert.equal(recoverLastMessage("texto", "última"), undefined)
  assert.equal(recoverLastMessage(" ", "última"), undefined)
  assert.equal(recoverLastMessage("\n", "última"), undefined)
})

test("recoverLastMessage: sem última mensagem (ou vazia) não há o que recuperar", () => {
  assert.equal(recoverLastMessage("", undefined), undefined)
  assert.equal(recoverLastMessage("", ""), undefined)
  assert.equal(recoverLastMessage("", "   "), undefined)
})

// ---------- T55: entrega steer/stopAndSend, reordenar, enviar já, editar ----------

test("resolveSendDelivery: idle devolve sempre queue (envio directo a seguir)", () => {
  assert.equal(resolveSendDelivery(undefined, false, 0), "queue")
  assert.equal(resolveSendDelivery("queue", false, 0), "queue")
  assert.equal(resolveSendDelivery("steer", false, 0), "queue")
  assert.equal(resolveSendDelivery("stopAndSend", false, 0), "queue")
  assert.equal(resolveSendDelivery("steer", false, 2), "queue")
})

test("resolveSendDelivery: ocupado sem fila — queue fica, steer e stopAndSend passam", () => {
  assert.equal(resolveSendDelivery(undefined, true, 0), "queue")
  assert.equal(resolveSendDelivery("queue", true, 0), "queue")
  assert.equal(resolveSendDelivery("steer", true, 0), "steer")
  assert.equal(resolveSendDelivery("stopAndSend", true, 0), "stopAndSend")
  assert.equal(resolveSendDelivery("stopAndSend", true, 3), "stopAndSend")
})

test("resolveSendDelivery: steer com fila à frente cai para queue (ninguém salta)", () => {
  assert.equal(resolveSendDelivery("steer", true, 1), "queue")
  assert.equal(resolveSendDelivery("steer", true, 5), "queue")
})

test("resolveSendDelivery: valores inválidos contam como queue", () => {
  assert.equal(resolveSendDelivery("directo" as never, true, 0), "queue")
  assert.equal(resolveSendDelivery(null as never, true, 0), "queue")
})

test("clampQueueIndex: limita ao tamanho e trata inválidos", () => {
  assert.equal(clampQueueIndex(0, 3), 0)
  assert.equal(clampQueueIndex(2, 3), 2)
  assert.equal(clampQueueIndex(99, 3), 2)
  assert.equal(clampQueueIndex(-5, 3), 0)
  assert.equal(clampQueueIndex(1.9, 3), 1)
  assert.equal(clampQueueIndex(Number.NaN, 3), 0)
  assert.equal(clampQueueIndex(0, 0), 0)
})

test("MessageQueue.move: reordena para a posição pedida (drag-and-drop, T55)", () => {
  const queue = new MessageQueue()
  queue.setSession("s1")
  for (const id of ["q1", "q2", "q3", "q4"]) queue.enqueue(entry(id))
  assert.equal(queue.move("q4", 0), true)
  assert.deepEqual(queue.list().map((i) => i.id), ["q4", "q1", "q2", "q3"])
  assert.equal(queue.move("q4", 2), true)
  assert.deepEqual(queue.list().map((i) => i.id), ["q1", "q2", "q4", "q3"])
  // Para além do fim: fica no fim.
  assert.equal(queue.move("q1", 99), true)
  assert.deepEqual(queue.list().map((i) => i.id), ["q2", "q4", "q3", "q1"])
})

test("MessageQueue.move: mesma posição, desconhecido ou fila vazia não mudam nada", () => {
  const queue = new MessageQueue()
  queue.setSession("s1")
  queue.enqueue(entry("q1"))
  queue.enqueue(entry("q2"))
  assert.equal(queue.move("q1", 0), false)
  assert.equal(queue.move("inexistente", 1), false)
  assert.deepEqual(queue.list().map((i) => i.id), ["q1", "q2"])
  const empty = new MessageQueue()
  assert.equal(empty.move("q1", 0), false)
})

test("MessageQueue.take: tira e devolve o item (Enviar agora / Editar, T55)", () => {
  const queue = new MessageQueue()
  queue.setSession("s1")
  queue.enqueue(entry("q1"))
  queue.enqueue(entry("q2"))
  queue.enqueue(entry("q3"))
  const taken = queue.take("q2")
  assert.equal(taken?.id, "q2")
  assert.deepEqual(queue.list().map((i) => i.id), ["q1", "q3"])
  assert.equal(queue.take("inexistente"), undefined)
  assert.equal(queue.size, 2)
})

test("MessageQueue.get/indexOf: consulta sem tirar (decisão antes de entregar)", () => {
  const queue = new MessageQueue()
  queue.setSession("s1")
  queue.enqueue(entry("q1"))
  queue.enqueue(entry("q2"))
  assert.equal(queue.get("q2")?.id, "q2")
  assert.equal(queue.get("inexistente"), undefined)
  assert.equal(queue.indexOf("q1"), 0)
  assert.equal(queue.indexOf("q2"), 1)
  assert.equal(queue.indexOf("inexistente"), -1)
  assert.equal(queue.size, 2)
})

test("restore devolve à posição original uma mensagem cujo envio falhou", () => {
  const q = new MessageQueue()
  for (const id of ["a", "b", "c"]) q.enqueue(entry(id))
  const taken = q.take("b")
  assert.ok(taken)
  assert.equal(q.restore(taken, 1), true)
  assert.deepEqual(q.list().map((m) => m.id), ["a", "b", "c"])
  assert.equal(q.restore(taken, 1), false)
  q.setSession("outra")
  assert.equal(q.restore(taken, 0), false)
})

test("enqueue aceita só anexos sem texto, mas não uma mensagem vazia", () => {
  const q = new MessageQueue()
  assert.equal(q.enqueue(entry("vazia", { text: "", chips: [] })), false)
  const chip = { id: "c1", label: "imagem.png", kind: "image" as const }
  assert.equal(q.enqueue(entry("imagem", { text: "", chips: [chip] })), true)
})
