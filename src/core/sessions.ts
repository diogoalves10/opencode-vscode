/**
 * Lógica pura da lista de sessões (sem imports de `vscode`, testável em Node):
 * conversão das sessões do SDK v1 para `SessionSummary`, ordenação por
 * atividade recente e formatação da data/título para o QuickPick.
 */
import type { SessionSummary } from "../protocol"

// Sem import de "./events" (só tipos externos): em Node, teste corre o .ts
// como ESM e um import sem extensão não resolve; a truncagem é local.

const TITLE_MAX = 120

/** Entrada pronta a mostrar no QuickPick: título, data e marca da sessão activa. */
export interface SessionListEntry {
  sessionID: string
  label: string
  description: string
  detail?: string
}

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

/** Título limpo numa linha (sem quebras), com fallback e tamanho limitado. */
function cleanTitle(v: unknown): string {
  if (typeof v !== "string") return "Sem título"
  const cleaned = v.trim().replace(/\s+/g, " ")
  if (!cleaned) return "Sem título"
  return cleaned.length > TITLE_MAX ? cleaned.slice(0, TITLE_MAX) + "…" : cleaned
}

/**
 * Converte uma sessão do SDK v1 (`{id, title, time:{created, updated},
 * parentID?}`) para `SessionSummary`. Sem `id` válido devolve `undefined`;
 * sem título usa "Sem título"; a data é `time.updated` (com recurso a
 * `time.created`) e vale 0 quando nenhuma é conhecida. Não filtra sessões
 * filhas — isso é trabalho de `toSessionSummaries`.
 */
export function toSessionSummary(raw: unknown): SessionSummary | undefined {
  const rec = asRecord(raw)
  const id = rec ? textField(rec, "id") : undefined
  if (!rec || !id) return undefined
  const time = asRecord(rec.time) ?? {}
  const updatedAt =
    positiveNumberField(time, "updated") ??
    positiveNumberField(time, "created") ??
    positiveNumberField(rec, "updatedAt") ??
    0
  return { id, title: cleanTitle(rec.title), updatedAt }
}

/**
 * Converte a lista do `session.list` do SDK v1: descarta itens sem `id` e
 * sessões filhas (`parentID`, subagentes — não são sessões do utilizador) e
 * devolve as restantes por atividade mais recente (`sortSessions`).
 * Entrada que não seja uma lista vale por lista vazia.
 */
export function toSessionSummaries(raw: unknown): SessionSummary[] {
  if (!Array.isArray(raw)) return []
  const out: SessionSummary[] = []
  for (const item of raw) {
    const rec = asRecord(item)
    if (rec && textField(rec, "parentID")) continue
    const summary = toSessionSummary(item)
    if (summary) out.push(summary)
  }
  return sortSessions(out)
}

/**
 * Ordena por atividade mais recente primeiro (desempate pelo título e depois
 * pelo `id`, para uma ordem estável). Devolve uma cópia: a lista de entrada
 * não é mexida. Datas inválidas contam como 0.
 */
export function sortSessions(sessions: readonly SessionSummary[]): SessionSummary[] {
  const at = (s: SessionSummary): number => (Number.isFinite(s.updatedAt) && s.updatedAt > 0 ? s.updatedAt : 0)
  return [...sessions].sort((a, b) => {
    if (at(b) !== at(a)) return at(b) - at(a)
    const byTitle = a.title.localeCompare(b.title, "pt-PT")
    if (byTitle !== 0) return byTitle
    return a.id.localeCompare(b.id)
  })
}

/** Data da última atividade em `dd/mm/yyyy hh:mm` (hora local); "sem data" se desconhecida/inválida. */
export function formatSessionDate(updatedAt: number): string {
  if (typeof updatedAt !== "number" || !Number.isFinite(updatedAt) || updatedAt <= 0) return "sem data"
  const d = new Date(updatedAt)
  if (Number.isNaN(d.getTime())) return "sem data"
  const pad = (n: number): string => String(n).padStart(2, "0")
  const day = pad(d.getDate())
  const month = pad(d.getMonth() + 1)
  const hours = pad(d.getHours())
  const minutes = pad(d.getMinutes())
  return day + "/" + month + "/" + d.getFullYear() + " " + hours + ":" + minutes
}

/**
 * Entradas do QuickPick de sessões: ordenadas por atividade recente, com o
 * título limpo como `label`, a data formatada como `description` e a marca
 * "Sessão ativa" em `detail` apenas na sessão indicada.
 */
export function sessionListItems(
  sessions: readonly SessionSummary[],
  activeSessionID?: string,
): SessionListEntry[] {
  return sortSessions(sessions).map((s) => {
    const entry: SessionListEntry = {
      sessionID: s.id,
      label: cleanTitle(s.title),
      description: formatSessionDate(s.updatedAt),
    }
    if (activeSessionID !== undefined && s.id === activeSessionID) entry.detail = "Sessão ativa"
    return entry
  })
}

/** Número de sessões guardadas por omissão (`opencodeChat.maxSessions`). */
export const DEFAULT_MAX_SESSIONS = 5

/**
 * Limite de sessões a partir da definição: inteiro >= 0; 0 desliga o limite
 * (lista completa, nada é apagado). Valores inválidos valem o predefinido.
 */
export function cleanMaxSessions(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return DEFAULT_MAX_SESSIONS
  return Math.floor(value)
}

/** Título predefinido de um ramo (T47): `<original> (ramo)`; sem título conhecido, "Sem título (ramo)". */
export function forkTitle(originalTitle: string | undefined): string {
  const base = cleanTitle(originalTitle)
  const withSuffix = `${base} (ramo)`
  return withSuffix.length > TITLE_MAX ? withSuffix.slice(0, TITLE_MAX) + "…" : withSuffix
}

/**
 * Título limpo para renomear uma sessão (T47): uma linha, sem extras de
 * espaço, cortado ao limite habitual. `undefined` quando não resta nada
 * utilizável (vazio, só espaços/quebras, ou não-texto) — quem chama
 * decide o que fazer com isso (avisar e não chamar o servidor).
 */
export function cleanRenameTitle(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined
  const cleaned = value.trim().replace(/\s+/g, " ")
  if (!cleaned) return undefined
  return cleaned.length > TITLE_MAX ? cleaned.slice(0, TITLE_MAX) + "…" : cleaned
}

/**
 * Sessões a apagar para ficarem só as `keep` mais recentes. As protegidas
 * (abertas numa conversa) nunca são apagadas e contam para o limite; o resto
 * das vagas vai para as mais recentes. `keep` <= 0 desliga a limpeza.
 * Devolve os ids pela ordem da lista (mais recente primeiro).
 */
export function sessionsToPrune(
  sessions: readonly SessionSummary[],
  keep: number,
  protectedIDs: Iterable<string> = [],
): string[] {
  if (!Number.isFinite(keep) || keep <= 0) return []
  const sorted = sortSessions(sessions)
  const guarded = new Set(protectedIDs)
  let slots = Math.max(0, Math.floor(keep) - sorted.filter((s) => guarded.has(s.id)).length)
  const out: string[] = []
  for (const s of sorted) {
    if (guarded.has(s.id)) continue
    if (slots > 0) {
      slots--
      continue
    }
    out.push(s.id)
  }
  return out
}
