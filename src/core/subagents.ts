/**
 * Lógica pura dos subagentes visíveis (T16, sem imports de `vscode`, testável
 * em Node): liga cada tool `task` da sessão pai à sua sessão filha
 * (`session.children`, eventos `session.created`/`session.updated` com
 * `parentID`) e junta o título da filha, o seu estado (`session.status` /
 * `session.idle`) e as tools que ela usou (parts tool da filha, ao vivo ou
 * lidas do histórico dela).
 *
 * O SDK v1 não declara como a tool `task` aponta para a filha: o
 * `state.input`/`metadata` da part são registos livres. Por isso a ligação
 * é tolerante e por camadas: primeiro a pista que vier no input/metadados
 * (`taskChildSessionID`); depois a ordem — a filha mais antiga sem ligação
 * vai para a tool `task` mais antiga sem ligação da mesma sessão pai. O que
 * não for reconhecível é ignorado, nunca lança.
 *
 * Só importa tipos do protocolo: um import de valor sem extensão não
 * resolveria quando o Node corre os testes `.ts` como ESM; as limpezas de
 * texto são locais, como em `src/core/sessions.ts`.
 */
import type { UiPart, UiSubagent, UiSubagentStatus, UiToolSummary } from "../protocol"

/** Nome da tool que lança subagentes no OpenCode. */
export const TASK_TOOL = "task"

const TITLE_MAX = 120

type UiToolPart = Extract<UiPart, { type: "tool" }>

function asRecord(v: unknown): Record<string, unknown> | undefined {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined
}

/** Lê um campo de texto não-vazio; outros tipos contam como ausente. */
function textField(rec: Record<string, unknown>, key: string): string | undefined {
  const v = rec[key]
  return typeof v === "string" && v !== "" ? v : undefined
}

/** Lê um número finito e positivo; outros valores contam como ausente. */
function positiveNumberField(rec: Record<string, unknown>, key: string): number | undefined {
  const v = rec[key]
  return typeof v === "number" && Number.isFinite(v) && v > 0 ? v : undefined
}

/** Título limpo numa linha (sem quebras), truncado; undefined se não houver texto válido. */
function cleanTitle(v: unknown): string | undefined {
  if (typeof v !== "string") return undefined
  const cleaned = v.trim().replace(/\s+/g, " ")
  if (!cleaned) return undefined
  return cleaned.length > TITLE_MAX ? cleaned.slice(0, TITLE_MAX) + "…" : cleaned
}

/** Verdadeiro só para a tool `task` (sem caixa nem espaços à volta). */
export function isTaskTool(tool: unknown): boolean {
  return typeof tool === "string" && tool.trim().toLowerCase() === TASK_TOOL
}

/** Chaves onde a ferramenta `task` pode apontar para a sessão filha. */
const CHILD_SESSION_KEYS = [
  "sessionID",
  "sessionId",
  "session_id",
  "childSessionID",
  "childSessionId",
  "child_session_id",
] as const

function sessionIDFromRecord(rec: Record<string, unknown>): string | undefined {
  for (const key of CHILD_SESSION_KEYS) {
    const v = textField(rec, key)
    if (v) return v
  }
  // Forma aninhada: um registo `session` com `id` é a filha inteira.
  const nested = asRecord(rec.session)
  if (nested) {
    const v = textField(nested, "id") ?? textField(nested, "sessionID") ?? textField(nested, "sessionId")
    if (v) return v
  }
  return undefined
}

/**
 * Pista da sessão filha deixada pela tool `task` no `state.input` ou nos
 * `metadata` da part (registos livres do SDK v1, sem forma declarada).
 * Os metadados mandam sobre o input — é lá que a execução costuma guardar
 * o resultado. Valores que não sejam texto não-vazio contam como ausentes:
 * quem chama liga então por ordem (`SubagentTracker`).
 */
export function taskChildSessionID(input: unknown, metadata?: unknown): string | undefined {
  const fromMetadata = asRecord(metadata)
  const hint = fromMetadata ? sessionIDFromRecord(fromMetadata) : undefined
  if (hint) return hint
  const fromInput = asRecord(input)
  return fromInput ? sessionIDFromRecord(fromInput) : undefined
}

/**
 * Estado da sessão filha normalizado para `UiSubagentStatus`. Aceita o
 * `type` do `session.status` do SDK v1 (`idle`/`busy`/`retry`), os estados
 * da tool e grafias próximas, sem caixa. `idle` conta como `completed`:
 * uma sessão filha que ficou parada enquanto corre a tool `task` já acabou
 * o seu trabalho. Valor desconhecido devolve `undefined` (não mexe no
 * estado guardado).
 */
export function toSubagentStatus(raw: unknown): UiSubagentStatus | undefined {
  if (typeof raw !== "string") return undefined
  switch (raw.trim().toLowerCase()) {
    case "idle":
    case "completed":
    case "complete":
    case "done":
      return "completed"
    case "busy":
    case "retry":
    case "running":
      return "running"
    case "pending":
      return "pending"
    case "error":
    case "failed":
      return "error"
    default:
      return undefined
  }
}

/** Rótulo em português de Portugal de cada estado da sessão filha. */
export function subagentStatusLabel(status: UiSubagentStatus): string {
  switch (status) {
    case "running":
      return "a correr"
    case "completed":
      return "concluída"
    case "error":
      return "erro"
    default:
      return "pendente"
  }
}

const TOOL_ERROR_MAX = 500

/**
 * Resumo de uma part tool para a lista de tools da filha; título só quando
 * vem. Numa tool em erro guarda o texto do erro (a `output` da part),
 * truncado, para o erro do subagente não aparecer só como "erro".
 */
export function toUiToolSummary(part: UiToolPart): UiToolSummary {
  const summary: UiToolSummary = { id: part.id, tool: part.tool, status: part.status }
  if (part.title) summary.title = part.title
  if (part.status === "error" && typeof part.output === "string") {
    const text = part.output.trim()
    if (text) summary.error = text.length > TOOL_ERROR_MAX ? text.slice(0, TOOL_ERROR_MAX) + "…" : text
  }
  return summary
}

/**
 * Tools usadas numa lista de parts (o histórico da filha convertido):
 * só as parts `tool`, por ordem de primeira aparição; uma part repetida
 * (mesmo `id`, estado mais novo) actualiza nome/título/estado no sítio dela.
 */
export function toUiSubagentTools(parts: readonly UiPart[]): UiToolSummary[] {
  const byID = new Map<string, UiToolSummary>()
  for (const part of parts) {
    if (part.type !== "tool") continue
    byID.set(part.id, toUiToolSummary(part))
  }
  return [...byID.values()]
}

interface TaskEntry {
  partID: string
  parentSessionID: string
  /** Estado da própria tool `task` na sessão pai, da última part vista. */
  taskStatus: UiSubagentStatus
  /** Título da tool `task`, de reserva enquanto a filha não tem título. */
  title?: string
  /** Pista de `taskChildSessionID` (input/metadados), quando veio alguma. */
  hintSessionID?: string
  childSessionID?: string
  /** Ordem de primeira aparição: desempate da ligação por ordem. */
  seq: number
}

interface ChildEntry {
  sessionID: string
  parentSessionID?: string
  title?: string
  /** Estado explícito da filha (`session.status`/`session.idle`), quando conhecido. */
  status?: UiSubagentStatus
  tools: Map<string, UiToolSummary>
  /** `time.created` da sessão; 0 quando desconhecido (manda a ordem de chegada). */
  createdAt: number
  seq: number
}

/**
 * Liga tools `task` às sessões filhas e guarda, por filha, título, estado e
 * tools usadas. É alimentado pela bridge com as parts da sessão pai, as
 * sessões que chegam (`session.created`/`session.updated` e a resposta de
 * `session.children`) e as parts/estados das filhas.
 *
 * Ligação: a pista do input/metadados ganha sempre; sem pista, casa-se por
 * ordem dentro da mesma sessão pai (tool `task` mais antiga sem ligação
 * com a filha mais antiga sem ligação). Uma ligação feita não muda de
 * filha depois: só `forgetChild` (sessão apagada) a desfaz.
 */
export class SubagentTracker {
  private readonly tasks = new Map<string, TaskEntry>()
  private readonly children = new Map<string, ChildEntry>()
  private counter = 0

  /**
   * Regista (ou actualiza) a tool `task` de uma sessão pai. Parts que não
   * sejam a tool `task` são ignoradas. Devolve o snapshot da filha ligada,
   * se já houver uma; senão `undefined`.
   */
  observeTaskPart(part: UiPart, parentSessionID: string, hintSessionID?: string): UiSubagent | undefined {
    if (part.type !== "tool" || !isTaskTool(part.tool)) return undefined
    let entry = this.tasks.get(part.id)
    if (!entry) {
      entry = { partID: part.id, parentSessionID, taskStatus: part.status, seq: this.counter++ }
      this.tasks.set(part.id, entry)
    }
    entry.parentSessionID = parentSessionID
    entry.taskStatus = part.status
    const title = cleanTitle(part.title)
    if (title) entry.title = title
    if (hintSessionID) entry.hintSessionID = hintSessionID
    if (!entry.childSessionID) this.reconcileLinks(parentSessionID)
    return this.snapshotFor(entry.partID)
  }

  /**
   * Regista uma sessão do servidor (`session.created`/`session.updated` ou
   * um item de `session.children`). Sem `id` válido é ignorada; sem
   * `parentID` só vale para actualizar uma filha já conhecida (o título,
   * por exemplo) — uma sessão normal nunca entra no mapa como filha.
   * Devolve a part `task` ligada à filha (a que deve ser reemitida), se
   * alguma.
   */
  observeSession(raw: unknown): string | undefined {
    const child = this.upsertChild(raw, undefined)
    if (!child) return undefined
    if (child.parentSessionID) this.reconcileLinks(child.parentSessionID)
    return this.tasksByChild(child.sessionID)
  }

  /**
   * Reconcilia a lista de `session.children` de uma sessão pai: regista
   * todas as filhas sem ligar nenhuma logo (a lista pode não vir por ordem
   * de criação) e só depois as casa com as tools `task` dessa sessão.
   * Itens sem `parentID` contam como filhas desta sessão — é o endpoint
   * quem o garante. Devolve as parts `task` dessa sessão que estão ligadas
   * (as candidatas a reemitir).
   */
  setChildren(parentSessionID: string, raw: unknown): string[] {
    if (Array.isArray(raw)) {
      for (const item of raw) this.upsertChild(item, parentSessionID)
    }
    this.reconcileLinks(parentSessionID)
    return this.taskIDsForSession(parentSessionID).filter((id) => this.tasks.get(id)?.childSessionID)
  }

  /**
   * Tools usadas por uma filha, vindas do histórico dela já convertido
   * (`toUiSubagentTools`): entram por `id`, na posição da primeira vez,
   * sem apagar as que a via ao vivo já tinha visto e esta leitura não traz.
   * Devolve a part `task` ligada, se alguma.
   */
  setChildTools(sessionID: string, tools: readonly UiToolSummary[]): string | undefined {
    const child = this.childOrStub(sessionID)
    if (!child) return undefined
    for (const tool of tools) {
      if (!tool || typeof tool.id !== "string" || tool.id === "" || typeof tool.tool !== "string") continue
      child.tools.set(tool.id, { ...tool })
    }
    return this.tasksByChild(sessionID)
  }

  /**
   * Uma part tool da filha vista ao vivo (`message.part.updated` da sessão
   * filha): actualiza a lista de tools dela. Parts que não sejam tool são
   * ignoradas. Devolve a part `task` ligada, se alguma.
   */
  observeChildPart(sessionID: string, part: UiPart): string | undefined {
    if (part.type !== "tool") return undefined
    const child = this.childOrStub(sessionID)
    if (!child) return undefined
    child.tools.set(part.id, toUiToolSummary(part))
    return this.tasksByChild(sessionID)
  }

  /**
   * Estado explícito de uma filha (`session.status`/`session.idle`/
   * `session.error`): desconhecido não mexe no guardado. Devolve a part
   * `task` ligada, se alguma.
   */
  setChildStatus(sessionID: string, rawStatus: unknown): string | undefined {
    const status = toSubagentStatus(rawStatus)
    if (!status) return this.tasksByChild(sessionID)
    const child = this.childOrStub(sessionID)
    if (!child) return undefined
    child.status = status
    return this.tasksByChild(sessionID)
  }

  /** Esquece uma filha apagada no servidor e desfaz a ligação da sua tool. */
  forgetChild(sessionID: string): string | undefined {
    const partID = this.tasksByChild(sessionID)
    this.children.delete(sessionID)
    if (partID) {
      const task = this.tasks.get(partID)
      if (task) task.childSessionID = undefined
    }
    return partID
  }

  /** Verdadeiro se a sessão é uma filha já conhecida (ligada ou registada). */
  isChildSession(sessionID: string): boolean {
    return this.children.has(sessionID)
  }

  /** Part `task` ligada a esta filha, se alguma. */
  partIDForChild(sessionID: string): string | undefined {
    return this.tasksByChild(sessionID)
  }

  /**
   * Sessões filhas ligadas às tools `task` de uma sessão pai (T44, "Ver no
   * trace"): os ids já resolvidos pelo tracker, por ordem de primeira
   * aparição da tool. É o que a extensão valida antes de abrir a página do
   * agent-traces com o id que o webview pede.
   */
  childSessionIDsFor(parentSessionID: string): string[] {
    const out: string[] = []
    for (const id of this.taskIDsForSession(parentSessionID)) {
      const child = this.tasks.get(id)?.childSessionID
      if (child && !out.includes(child)) out.push(child)
    }
    return out
  }

  /** Parts `task` de uma sessão pai, por ordem de primeira aparição. */
  taskIDsForSession(parentSessionID: string): string[] {
    return [...this.tasks.values()]
      .filter((t) => t.parentSessionID === parentSessionID)
      .sort((a, b) => a.seq - b.seq)
      .map((t) => t.partID)
  }

  /**
   * Snapshot da filha ligada a uma tool `task`, pronto para a part: título
   * da filha (ou o da tool, ou "Subagente"), estado resolvido e cópia das
   * tools. Sem filha ligada devolve `undefined`. O estado resolve-se: o
   * fim da tool (`completed`/`error`) manda; depois o estado explícito da
   * filha; por fim o estado da tool enquanto corre.
   */
  snapshotFor(partID: string): UiSubagent | undefined {
    const task = this.tasks.get(partID)
    if (!task?.childSessionID) return undefined
    const child = this.children.get(task.childSessionID)
    if (!child) return undefined
    const status: UiSubagentStatus =
      task.taskStatus === "completed" || task.taskStatus === "error"
        ? task.taskStatus
        : (child.status ?? task.taskStatus)
    return {
      sessionID: child.sessionID,
      title: child.title ?? task.title ?? "Subagente",
      status,
      tools: [...child.tools.values()].map((t) => ({ ...t })),
    }
  }

  // ---------- internos ----------

  private tasksByChild(sessionID: string): string | undefined {
    for (const task of this.tasks.values()) {
      if (task.childSessionID === sessionID) return task.partID
    }
    return undefined
  }

  private childOrStub(sessionID: string): ChildEntry | undefined {
    if (typeof sessionID !== "string" || sessionID === "") return undefined
    let child = this.children.get(sessionID)
    if (!child) {
      child = { sessionID, tools: new Map(), createdAt: 0, seq: this.counter++ }
      this.children.set(sessionID, child)
    }
    return child
  }

  /**
   * Regista/actualiza uma sessão como filha. `forcedParentID` (de
   * `setChildren`) vale quando a sessão não traz o seu. Sem pai nenhum e
   * sem filha já conhecida com esse id, devolve `undefined` e não guarda
   * nada: sessões normais do projecto não são filhas.
   */
  private upsertChild(raw: unknown, forcedParentID: string | undefined): ChildEntry | undefined {
    const rec = asRecord(raw)
    const id = rec ? textField(rec, "id") : undefined
    if (!rec || !id) return undefined
    const parentID = textField(rec, "parentID") ?? forcedParentID
    let child = this.children.get(id)
    if (!child && !parentID) return undefined
    if (!child) {
      child = { sessionID: id, tools: new Map(), createdAt: 0, seq: this.counter++ }
      this.children.set(id, child)
    }
    if (parentID) child.parentSessionID = parentID
    const title = cleanTitle(rec.title)
    if (title) child.title = title
    const time = asRecord(rec.time)
    const createdAt = time ? positiveNumberField(time, "created") : undefined
    if (createdAt) child.createdAt = createdAt
    return child
  }

  /**
   * Casa tasks e filhas sem ligação de uma sessão pai: primeiro as pistas
   * (`hintSessionID` que aponta para uma filha registada); depois, por
   * ordem — task mais antiga com filha mais antiga (por `time.created`,
   * depois ordem de chegada).
   */
  private reconcileLinks(parentSessionID: string): void {
    const waitingTasks = [...this.tasks.values()]
      .filter((t) => t.parentSessionID === parentSessionID && !t.childSessionID)
      .sort((a, b) => a.seq - b.seq)
    if (!waitingTasks.length) return
    const waitingChildren = [...this.children.values()]
      .filter((c) => c.parentSessionID === parentSessionID && !this.tasksByChild(c.sessionID))
      .sort((a, b) => a.createdAt - b.createdAt || a.seq - b.seq)
    if (!waitingChildren.length) return

    const taken = new Set<string>()
    for (const task of waitingTasks) {
      if (!task.hintSessionID) continue
      const child = waitingChildren.find((c) => c.sessionID === task.hintSessionID)
      if (child && !taken.has(child.sessionID)) {
        task.childSessionID = child.sessionID
        taken.add(child.sessionID)
      }
    }
    const freeChildren = waitingChildren.filter((c) => !taken.has(c.sessionID))
    let next = 0
    for (const task of waitingTasks) {
      if (task.childSessionID) continue
      const child = freeChildren[next++]
      if (!child) break
      task.childSessionID = child.sessionID
    }
  }
}

