/**
 * Lógica pura da lista de tarefas do agente (sem imports de `vscode`,
 * testável em Node): conversão dos `Todo` do SDK v1
 * (`{content, status, priority, id}`, do evento `todo.updated` e do
 * `GET /session/{id}/todo`) para `UiTodo`, contagem de progresso e rótulos
 * em português.
 *
 * Só importa tipos do protocolo: um import de valor sem extensão não
 * resolveria quando o Node corre os testes `.ts` como ESM.
 */
import type { UiTodo, UiTodoStatus } from "../protocol"

/** Comprimento máximo do texto de uma tarefa já limpo (com a reticência incluída). */
export const TODO_CONTENT_MAX = 500

function asRecord(v: unknown): Record<string, unknown> | undefined {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined
}

/** Lê um campo de texto não-vazio; outros tipos contam como ausente. */
function textField(rec: Record<string, unknown>, key: string): string | undefined {
  const v = rec[key]
  return typeof v === "string" && v !== "" ? v : undefined
}

/** Texto da tarefa numa linha (espaços e quebras colapsados), truncado a TODO_CONTENT_MAX. */
function cleanContent(v: unknown): string | undefined {
  if (typeof v !== "string") return undefined
  const cleaned = v.trim().replace(/\s+/g, " ")
  if (!cleaned) return undefined
  return cleaned.length > TODO_CONTENT_MAX ? cleaned.slice(0, TODO_CONTENT_MAX) + "…" : cleaned
}

/**
 * Estado normalizado de uma tarefa. O SDK v1 documenta `pending`,
 * `in_progress`, `completed` e `cancelled`; aceita também as grafias
 * `in-progress`/`running` e `done`/`canceled`, sem distinguir maiúsculas.
 * Qualquer outro valor (ou a falta dele) conta como `pending`: é melhor
 * mostrar a tarefa do que perdê-la por um estado novo.
 */
export function toTodoStatus(raw: unknown): UiTodoStatus {
  if (typeof raw !== "string") return "pending"
  switch (raw.trim().toLowerCase()) {
    case "in_progress":
    case "in-progress":
    case "inprogress":
    case "running":
      return "in_progress"
    case "completed":
    case "complete":
    case "done":
      return "completed"
    case "cancelled":
    case "canceled":
      return "cancelled"
    default:
      return "pending"
  }
}

/** Prioridade normalizada; valores não reconhecidos são omitidos (undefined). */
function toTodoPriority(raw: unknown): UiTodo["priority"] {
  if (typeof raw !== "string") return undefined
  const p = raw.trim().toLowerCase()
  return p === "high" || p === "medium" || p === "low" ? p : undefined
}

/**
 * Converte um `Todo` do SDK v1 para `UiTodo`. Sem texto válido devolve
 * `undefined` (a tarefa não se consegue mostrar); sem `id` válido usa um id
 * sintético determinístico a partir do índice (`todo-<índice>`), para a
 * chave não ficar vazia. Os itens `cancelled` são mantidos — quem decide
 * mostrar ou não é `visibleTodos`.
 */
export function toUiTodo(raw: unknown, index = 0): UiTodo | undefined {
  const rec = asRecord(raw)
  if (!rec) return undefined
  const content = cleanContent(rec.content)
  if (!content) return undefined
  const todo: UiTodo = {
    id: textField(rec, "id") ?? "todo-" + index,
    content,
    status: toTodoStatus(rec.status),
  }
  const priority = toTodoPriority(rec.priority)
  if (priority) todo.priority = priority
  return todo
}

/**
 * Converte a lista de tarefas (`todo.updated` ou `session.todo`) para a UI:
 * descarta itens sem texto válido, mantém a ordem do servidor e, havendo
 * ids repetidos, fica a última ocorrência (na posição dela). Entrada que
 * não seja uma lista vale por lista vazia.
 */
export function toUiTodos(raw: unknown): UiTodo[] {
  if (!Array.isArray(raw)) return []
  const byID = new Map<string, UiTodo>()
  raw.forEach((item, index) => {
    const todo = toUiTodo(item, index)
    if (!todo) return
    // Apagar antes de pôr: a última ocorrência ganha também na posição.
    byID.delete(todo.id)
    byID.set(todo.id, todo)
  })
  return [...byID.values()]
}

/**
 * Tarefas a mostrar acima do input: as `cancelled` saem, o resto fica por
 * ordem. É este filtro (e não a conversão) que esconde as canceladas.
 */
export function visibleTodos(todos: readonly UiTodo[]): UiTodo[] {
  return todos.filter((t) => t.status !== "cancelled")
}

/** Contagem por estado; `total`/`done` contam só as não canceladas. */
export interface TodoProgress {
  pending: number
  inProgress: number
  completed: number
  cancelled: number
  /** Não canceladas (pending + inProgress + completed). */
  total: number
  /** Concluídas entre as não canceladas. */
  done: number
}

/** Conta as tarefas por estado, para o cabeçalho "Concluídas x de y". */
export function todoProgress(todos: readonly UiTodo[]): TodoProgress {
  const progress: TodoProgress = { pending: 0, inProgress: 0, completed: 0, cancelled: 0, total: 0, done: 0 }
  for (const t of todos) {
    switch (t.status) {
      case "in_progress":
        progress.inProgress++
        break
      case "completed":
        progress.completed++
        break
      case "cancelled":
        progress.cancelled++
        break
      default:
        progress.pending++
        break
    }
  }
  progress.total = progress.pending + progress.inProgress + progress.completed
  progress.done = progress.completed
  return progress
}

/** Rótulo em português de Portugal de cada estado, para a lista acima do input. */
export function todoStatusLabel(status: UiTodoStatus): string {
  switch (status) {
    case "in_progress":
      return "Em curso"
    case "completed":
      return "Concluída"
    case "cancelled":
      return "Cancelada"
    default:
      return "Pendente"
  }
}
