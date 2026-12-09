/**
 * Lógica pura da barra do compositor (T35, sem imports de `vscode`, testável
 * em Node): tempo da sessão ativa, contagem/lista de subagentes a correr e
 * rótulos da pílula do modelo.
 *
 * Só importa tipos do protocolo: um import de valor sem extensão não
 * resolveria quando o Node corre os testes `.ts` como ESM; as limpezas de
 * texto são locais, como em `src/core/sessions.ts`. O webview duplica estas
 * funções em JS puro (media/chat.js), como faz com as outras regras do núcleo.
 */
import type { UiPart, UiSubagentStatus } from "../protocol"

const TITLE_MAX = 120

// ---------- tempo da sessão ----------

/** Epoch válido para início de sessão: número finito e positivo; o resto conta como ausente. */
export function validStartedAt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined
}

/**
 * Tempo decorrido desde a primeira mensagem da sessão, em minutos/horas
 * (`57m`, `1h05m`): o formato da pílula de tempo do compositor. Sem início
 * válido devolve `""` (a pílula esconde-se); relógio atrás do início (skew)
 * conta como zero. Horas não viram dias — `26h` é mais claro que `1d2h`
 * nesta barra.
 */
export function formatSessionElapsed(startedAt: unknown, now: unknown): string {
  const start = validStartedAt(startedAt)
  if (start === undefined) return ""
  const at = typeof now === "number" && Number.isFinite(now) ? now : start
  const minutes = Math.max(0, Math.floor((at - start) / 60_000))
  const hours = Math.floor(minutes / 60)
  const rest = minutes % 60
  if (hours === 0) return minutes + "m"
  return rest === 0 ? hours + "h" : hours + "h" + String(rest).padStart(2, "0") + "m"
}

/**
 * Início da sessão a partir do histórico já convertido (`bridge.history`):
 * o `time.created` da primeira mensagem do utilizador com data válida, ou
 * `undefined` quando o histórico não traz nenhuma (sessão sem mensagens,
 * datas ausentes). Entradas irreconhecíveis são ignoradas.
 */
export function firstUserMessageStartedAt(
  history: readonly { role?: unknown; createdAt?: unknown }[] | null | undefined,
): number | undefined {
  if (!Array.isArray(history)) return undefined
  for (const entry of history) {
    if (!entry || entry.role !== "user") continue
    const at = validStartedAt(entry.createdAt)
    if (at !== undefined) return at
  }
  return undefined
}

// ---------- subagentes a correr ----------

type UiToolPart = Extract<UiPart, { type: "tool" }>

function isTaskToolName(tool: unknown): boolean {
  return typeof tool === "string" && tool.trim().toLowerCase() === "task"
}

function isSubagentStatus(value: unknown): value is UiSubagentStatus {
  return value === "pending" || value === "running" || value === "completed" || value === "error"
}

/** Título limpo numa linha (sem quebras), truncado; undefined se não houver texto válido. */
function cleanTitle(v: unknown): string | undefined {
  if (typeof v !== "string") return undefined
  const cleaned = v.trim().replace(/\s+/g, " ")
  if (!cleaned) return undefined
  return cleaned.length > TITLE_MAX ? cleaned.slice(0, TITLE_MAX) + "…" : cleaned
}

/**
 * Estado efetivo de uma tool `task` para a barra: o do snapshot do
 * subagente (já resolvido pela bridge — o fim da tool manda, depois o
 * estado da filha) quando existe, senão o da própria part. Valores
 * desconhecidos contam como `pending` (criada, mas ainda sem estado útil).
 */
export function effectiveSubagentStatus(part: UiToolPart): UiSubagentStatus {
  if (isSubagentStatus(part.subagent?.status)) return part.subagent.status
  return isSubagentStatus(part.status) ? part.status : "pending"
}

/** Verdadeiro só para a tool `task` cujo estado efetivo é `running`. */
export function isRunningSubagentPart(part: unknown): boolean {
  if (!part || typeof part !== "object") return false
  const rec = part as { type?: unknown; tool?: unknown }
  if (rec.type !== "tool" || !isTaskToolName(rec.tool)) return false
  return effectiveSubagentStatus(part as UiToolPart) === "running"
}

/**
 * Parts por id, com a última versão de cada uma (na ordem da primeira
 * aparição): a lista do webview e o histórico podem repetir a mesma part
 * em actualizações, e contar duas vezes inflaria a pílula.
 */
function dedupeParts(parts: readonly UiPart[]): UiToolPart[] {
  const byID = new Map<string, UiToolPart>()
  for (const part of parts) {
    if (!part || typeof part !== "object" || part.type !== "tool") continue
    if (typeof part.id !== "string" || part.id === "") continue
    byID.set(part.id, part)
  }
  return [...byID.values()]
}

/**
 * Número de subagentes (tool `task`, T16) a correr agora: parts `task`
 * deduplicadas por id cujo estado efetivo é `running`. `pending` não
 * conta — a tool foi criada mas o subagente ainda não corre.
 */
export function countRunningSubagents(parts: readonly UiPart[]): number {
  let count = 0
  for (const part of dedupeParts(parts)) {
    if (isTaskToolName(part.tool) && effectiveSubagentStatus(part) === "running") count++
  }
  return count
}

/**
 * Rótulo da pílula de agentes: `0 subagentes` com o ponto apagado, singular
 * com um a correr (`1 subagente`) e plural nos restantes. Valores que não
 * sejam números finitos contam como zero; frações são arredondadas para
 * baixo (a contagem verdadeira é sempre inteira).
 */
export function formatRunningSubagents(count: unknown): string {
  const n = typeof count === "number" && Number.isFinite(count) && count > 0 ? Math.floor(count) : 0
  return n === 1 ? "1 subagente" : n + " subagentes"
}

/** Linha da lista de subagentes da pílula (T35): título, estado e se está a correr. */
export interface ComposerSubagentEntry {
  partID: string
  title: string
  status: UiSubagentStatus
  running: boolean
}

/**
 * Todas as tools `task` de uma lista de parts, deduplicadas por id e por
 * ordem de primeira aparição: título do snapshot da filha (com recurso ao
 * título da tool e a "Subagente", como no bloco do T16) e estado efetivo.
 */
export function subagentEntries(parts: readonly UiPart[]): ComposerSubagentEntry[] {
  const out: ComposerSubagentEntry[] = []
  for (const part of dedupeParts(parts)) {
    if (!isTaskToolName(part.tool)) continue
    const status = effectiveSubagentStatus(part)
    out.push({
      partID: part.id,
      title: cleanTitle(part.subagent?.title) ?? cleanTitle(part.title) ?? "Subagente",
      status,
      running: status === "running",
    })
  }
  return out
}

// ---------- pílula do modelo ----------

/**
 * Nome curto do modelo: o id depois do primeiro `/` (`gateway/muse-ember`
 * → `muse-ember`); sem barra, o id inteiro aparado. Entrada que não seja
 * texto não-vazio devolve `""` (quem chama mostra então o rótulo inteiro).
 */
export function shortModelName(modelID: unknown): string {
  if (typeof modelID !== "string") return ""
  const trimmed = modelID.trim()
  if (!trimmed) return ""
  const slash = trimmed.indexOf("/")
  const short = slash > 0 ? trimmed.slice(slash + 1).trim() : trimmed
  return short
}

/**
 * Variante/esforço para mostrar em cinzento ao lado do nome curto
 * (`medium` → `Medium`): texto não-vazio, com a primeira letra em maiúscula
 * e o resto tal como veio. Qualquer outro valor conta como ausente — a
 * maioria dos modelos não define variante nenhuma.
 */
export function formatModelVariant(variant: unknown): string | undefined {
  if (typeof variant !== "string") return undefined
  const trimmed = variant.trim().replace(/\s+/g, " ")
  if (!trimmed) return undefined
  return trimmed.charAt(0).toUpperCase() + trimmed.slice(1)
}

/** Rótulos da pílula do modelo (T35): nome curto e variante já formatada, quando existe. */
export interface ComposerModelLabel {
  name: string
  variant?: string
}

/**
 * Pílula do modelo a partir da opção escolhida (`ModelOption` com a
 * variante extraída de `config.providers` em `core/model.ts`): nome curto
 * do `modelID` e a variante formatada, omitida quando não existe.
 */
export function modelPillLabel(option: { modelID?: unknown; variant?: unknown } | null | undefined): ComposerModelLabel {
  const name = shortModelName(option?.modelID)
  const variant = formatModelVariant(option?.variant)
  return variant ? { name, variant } : { name }
}
