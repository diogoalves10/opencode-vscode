import assert from "node:assert/strict"
import { test } from "node:test"
import {
  TODO_CONTENT_MAX,
  todoProgress,
  todoStatusLabel,
  toTodoStatus,
  toUiTodo,
  toUiTodos,
  visibleTodos,
} from "../../src/core/todos.ts"
import type { UiTodo } from "../../src/protocol.ts"

// Formas do SDK v1: `Todo` de `todo.updated` / `session.todo` é
// {content, status, priority, id} com status pending|in_progress|completed|cancelled.
function sdkTodo(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { id: "t1", content: "Fazer uma coisa", status: "pending", priority: "medium", ...extra }
}

function uiTodo(extra: Partial<UiTodo> = {}): UiTodo {
  return { id: "t1", content: "Fazer uma coisa", status: "pending", ...extra }
}

// ---------- toTodoStatus ----------

test("toTodoStatus: os quatro estados documentados do SDK v1", () => {
  assert.equal(toTodoStatus("pending"), "pending")
  assert.equal(toTodoStatus("in_progress"), "in_progress")
  assert.equal(toTodoStatus("completed"), "completed")
  assert.equal(toTodoStatus("cancelled"), "cancelled")
})

test("toTodoStatus: grafias alternativas e maiúsculas são normalizadas", () => {
  assert.equal(toTodoStatus(" IN_PROGRESS "), "in_progress")
  assert.equal(toTodoStatus("in-progress"), "in_progress")
  assert.equal(toTodoStatus("running"), "in_progress")
  assert.equal(toTodoStatus("Completed"), "completed")
  assert.equal(toTodoStatus("done"), "completed")
  assert.equal(toTodoStatus("canceled"), "cancelled")
})

test("toTodoStatus: valor desconhecido ou em falta conta como pendente (não perde a tarefa)", () => {
  assert.equal(toTodoStatus("blocked"), "pending")
  assert.equal(toTodoStatus(""), "pending")
  assert.equal(toTodoStatus(undefined), "pending")
  assert.equal(toTodoStatus(null), "pending")
  assert.equal(toTodoStatus(42), "pending")
})

// ---------- toUiTodo / toUiTodos ----------

test("toUiTodo: converte um Todo do SDK mantendo id, texto, estado e prioridade", () => {
  assert.deepEqual(toUiTodo(sdkTodo({ status: "in_progress", priority: "high" })), {
    id: "t1",
    content: "Fazer uma coisa",
    status: "in_progress",
    priority: "high",
  })
})

test("toUiTodo: prioridade não reconhecida é omitida, não inventada", () => {
  const todo = toUiTodo(sdkTodo({ priority: "urgente" }))
  assert.ok(todo)
  assert.equal(todo.priority, undefined)
  assert.ok(!("priority" in todo))
  assert.equal(toUiTodo(sdkTodo({ priority: 3 }))?.priority, undefined)
})

test("toUiTodo: sem texto válido devolve undefined", () => {
  assert.equal(toUiTodo(sdkTodo({ content: "" })), undefined)
  assert.equal(toUiTodo(sdkTodo({ content: "   \n\t " })), undefined)
  assert.equal(toUiTodo(sdkTodo({ content: 42 })), undefined)
  assert.equal(toUiTodo(null), undefined)
  assert.equal(toUiTodo("texto solto"), undefined)
  assert.equal(toUiTodo([{ content: "x" }]), undefined)
})

test("toUiTodo: texto é limpo numa linha e truncado a TODO_CONTENT_MAX", () => {
  assert.equal(toUiTodo(sdkTodo({ content: "  uma\n  tarefa\t aqui " }))?.content, "uma tarefa aqui")
  const long = toUiTodo(sdkTodo({ content: "x".repeat(900) }))
  assert.ok(long)
  assert.equal(long.content.length, TODO_CONTENT_MAX + 1)
  assert.ok(long.content.endsWith("…"))
})

test("toUiTodo: sem id válido usa um id sintético determinístico pelo índice", () => {
  assert.equal(toUiTodo({ content: "Sem id", status: "pending" }, 3)?.id, "todo-3")
  assert.equal(toUiTodo(sdkTodo({ id: "" }), 0)?.id, "todo-0")
  assert.equal(toUiTodo(sdkTodo({ id: 7 }), 2)?.id, "todo-2")
})

test("toUiTodos: mantém a ordem do servidor e os três estados mostrados", () => {
  const todos = toUiTodos([
    sdkTodo({ id: "a", content: "Primeira", status: "completed" }),
    sdkTodo({ id: "b", content: "Segunda", status: "in_progress" }),
    sdkTodo({ id: "c", content: "Terceira", status: "pending" }),
  ])
  assert.deepEqual(
    todos.map((t) => [t.id, t.status]),
    [
      ["a", "completed"],
      ["b", "in_progress"],
      ["c", "pending"],
    ],
  )
})

test("toUiTodos: cancelled é mantido na conversão; visibleTodos é que o esconde", () => {
  const todos = toUiTodos([
    sdkTodo({ id: "a", content: "Fica", status: "pending" }),
    sdkTodo({ id: "b", content: "Sai", status: "cancelled" }),
    sdkTodo({ id: "c", content: "Fica também", status: "completed" }),
  ])
  assert.deepEqual(
    todos.map((t) => t.id),
    ["a", "b", "c"],
  )
  assert.deepEqual(
    visibleTodos(todos).map((t) => t.id),
    ["a", "c"],
  )
  assert.deepEqual(visibleTodos([]), [])
})

test("toUiTodos: descarta itens inválidos sem rebentar com o resto", () => {
  const todos = toUiTodos([
    null,
    "lixo",
    42,
    sdkTodo({ id: "sem-texto", content: " " }),
    sdkTodo({ id: "ok", content: "Válida" }),
  ])
  assert.deepEqual(todos, [{ id: "ok", content: "Válida", status: "pending", priority: "medium" }])
})

test("toUiTodos: não-lista vale por lista vazia", () => {
  assert.deepEqual(toUiTodos(undefined), [])
  assert.deepEqual(toUiTodos(null), [])
  assert.deepEqual(toUiTodos({ content: "uma só" }), [])
  assert.deepEqual(toUiTodos("lista?"), [])
  assert.deepEqual(toUiTodos([]), [])
})

test("toUiTodos: ids repetidos ficam com a última ocorrência, na posição dela", () => {
  const todos = toUiTodos([
    sdkTodo({ id: "a", content: "Primeira versão", status: "pending" }),
    sdkTodo({ id: "b", content: "Outra", status: "pending" }),
    sdkTodo({ id: "a", content: "Versão final", status: "completed" }),
  ])
  assert.deepEqual(todos, [
    { id: "b", content: "Outra", status: "pending", priority: "medium" },
    { id: "a", content: "Versão final", status: "completed", priority: "medium" },
  ])
})

// ---------- todoProgress / todoStatusLabel ----------

test("todoProgress: conta por estado; total e done ignoram as canceladas", () => {
  const progress = todoProgress([
    uiTodo({ id: "1", status: "completed" }),
    uiTodo({ id: "2", status: "completed" }),
    uiTodo({ id: "3", status: "in_progress" }),
    uiTodo({ id: "4", status: "pending" }),
    uiTodo({ id: "5", status: "cancelled" }),
  ])
  assert.deepEqual(progress, { pending: 1, inProgress: 1, completed: 2, cancelled: 1, total: 4, done: 2 })
  assert.deepEqual(todoProgress([]), { pending: 0, inProgress: 0, completed: 0, cancelled: 0, total: 0, done: 0 })
})

test("todoStatusLabel: rótulos em português de Portugal dos quatro estados", () => {
  assert.equal(todoStatusLabel("pending"), "Pendente")
  assert.equal(todoStatusLabel("in_progress"), "Em curso")
  assert.equal(todoStatusLabel("completed"), "Concluída")
  assert.equal(todoStatusLabel("cancelled"), "Cancelada")
})
