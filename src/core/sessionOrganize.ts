/**
 * Lógica pura da organização de sessões (T57, sem imports de `vscode`,
 * testável em Node): metadados do cliente guardados no `workspaceState`
 * (fixada/arquivada por id de sessão), junção com a lista do servidor, a
 * ordem do QuickPick de sessões (Fixadas, Recentes e o item "Mostrar
 * arquivadas (N)"), a retenção para além do limite (arquivar em vez de
 * apagar, por omissão) e o arquivamento automático por inatividade.
 *
 * Os metadados são tolerantes ao que estiver guardado (como nos restantes
 * ficheiros do núcleo): campos em falta ou de outro tipo contam como
 * ausentes e nada lança. As sessões são a forma `SessionSummary` já
 * convertida; a ordenação por atividade e a formatação da data reusam
 * `sessions.ts` (import com extensão `.ts`, como os testes do Node exigem).
 */
import type { SessionSummary } from "../protocol"
import { formatSessionDate, sortSessions } from "./sessions.ts"

/** Metadados do cliente de uma sessão (guardados no `workspaceState`). */
export interface SessionMeta {
  archived?: boolean
  pinned?: boolean
  group?: string
  /** Quando foi desarquivada à mão (ms): conta como actividade na retenção. */
  restoredAt?: number
}

/** Chave em `workspaceState` dos metadados de organização das sessões. */
export const SESSION_META_KEY = "opencodeChat.sessionMeta"

/** Sessão do servidor já fundida com os seus metadados do cliente. */
export interface OrganizedSession extends SessionSummary {
  archived: boolean
  pinned: boolean
  group?: string
  restoredAt?: number
}

/** Última actividade para a retenção: o uso ou o desarquivar à mão. */
function retentionTime(s: OrganizedSession): number {
  const at = Number.isFinite(s.updatedAt) && s.updatedAt > 0 ? s.updatedAt : 0
  return at === 0 ? at : Math.max(at, s.restoredAt ?? 0)
}

/** Uma linha do QuickPick: separador de secção ou sessão concreta. */
export type SessionPickRow =
  | { kind: "separator"; label: string }
  | { kind: "session"; sessionID: string; label: string; description: string; detail?: string }

const GROUP_MAX = 60

// ---------- utilitários tolerantes ----------

function asRecord(v: unknown): Record<string, unknown> | undefined {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined
}

/** Título limpo numa linha (mesma regra de `sessions.ts`). */
function cleanTitle(v: unknown): string {
  if (typeof v !== "string") return "Sem título"
  const cleaned = v.trim().replace(/\s+/g, " ")
  if (!cleaned) return "Sem título"
  return cleaned.length > 120 ? cleaned.slice(0, 120) + "…" : cleaned
}

/** Grupo limpo numa linha; `undefined` sem texto útil. */
function cleanGroup(v: unknown): string | undefined {
  if (typeof v !== "string") return undefined
  const cleaned = v.trim().replace(/\s+/g, " ")
  if (!cleaned) return undefined
  return cleaned.length > GROUP_MAX ? cleaned.slice(0, GROUP_MAX) : cleaned
}

// ---------- metadados guardados ----------

/**
 * Metadados limpos a partir do que estiver guardado no `workspaceState`:
 * só ids não-vazios, só booleanos verdadeiros contam, `group` limpo.
 * Entradas sem nada útil saem; entrada que não seja um registo vale `{}`.
 */
export function cleanSessionMeta(raw: unknown): Record<string, SessionMeta> {
  const rec = asRecord(raw)
  const out: Record<string, SessionMeta> = {}
  if (!rec) return out
  for (const [id, value] of Object.entries(rec)) {
    if (id.trim() === "") continue
    const meta = asRecord(value)
    if (!meta) continue
    const clean: SessionMeta = {}
    if (meta.archived === true) clean.archived = true
    if (meta.pinned === true) clean.pinned = true
    const group = cleanGroup(meta.group)
    if (group) clean.group = group
    if (!clean.archived && typeof meta.restoredAt === "number" && meta.restoredAt > 0) {
      clean.restoredAt = meta.restoredAt
    }
    if (clean.archived || clean.pinned || clean.group || clean.restoredAt) out[id] = clean
  }
  return out
}

/**
 * Metadados depois de aplicar `patch` a uma sessão: `archived`/`pinned` a
 * `false` removem a chave (não guardam `false`), `group` vazio/""/`null`
 * remove o grupo. Nada de útil depois da alteração = entrada removida do
 * mapa (não deixa residuais mortos no `workspaceState`).
 */
export function withSessionMeta(
  meta: Readonly<Record<string, SessionMeta>> | null | undefined,
  sessionID: string,
  patch: SessionMeta,
): Record<string, SessionMeta> {
  const out = cleanSessionMeta(meta)
  const id = typeof sessionID === "string" ? sessionID.trim() : ""
  if (!id) return out
  const next: SessionMeta = { ...out[id] }
  if (typeof patch.archived === "boolean") {
    if (patch.archived) next.archived = true
    else delete next.archived
  }
  if (typeof patch.pinned === "boolean") {
    if (patch.pinned) next.pinned = true
    else delete next.pinned
  }
  if ("group" in patch) {
    const group = cleanGroup(patch.group)
    if (group) next.group = group
    else delete next.group
  }
  if (typeof patch.restoredAt === "number" && patch.restoredAt > 0) next.restoredAt = patch.restoredAt
  if (next.archived) delete next.restoredAt
  if (next.archived || next.pinned || next.group || next.restoredAt) out[id] = next
  else delete out[id]
  return out
}

/**
 * Metadados só para as sessões que ainda existem no servidor (limpeza dos
 * ids mortos que se foram acumulando no `workspaceState`).
 */
export function pruneSessionMeta(
  meta: Readonly<Record<string, SessionMeta>> | null | undefined,
  existingIDs: Iterable<string>,
): Record<string, SessionMeta> {
  const keep = new Set(existingIDs)
  const out: Record<string, SessionMeta> = {}
  for (const [id, value] of Object.entries(cleanSessionMeta(meta))) {
    if (keep.has(id)) out[id] = value
  }
  return out
}

// ---------- junção e ordem ----------

/**
 * Junta a lista do servidor com os metadados do cliente. Devolve cópias
 * (nunca mexe nas entradas): `archived`/`pinned` sempre booleanos,
 * `group` só quando há grupo limpo.
 */
export function mergeSessionMeta(
  sessions: readonly SessionSummary[],
  meta: Readonly<Record<string, SessionMeta>> | null | undefined,
): OrganizedSession[] {
  if (!Array.isArray(sessions)) return []
  const clean = cleanSessionMeta(meta)
  return sessions.map((s) => {
    const m = clean[s.id] ?? {}
    const merged: OrganizedSession = {
      id: s.id,
      title: s.title,
      updatedAt: s.updatedAt,
      archived: m.archived === true,
      pinned: m.pinned === true && m.archived !== true,
    }
    if (m.group) merged.group = m.group
    if (m.restoredAt) merged.restoredAt = m.restoredAt
    return merged
  })
}

/**
 * Ordena OrganizedSession com a mesma regra de `sortSessions` (mais
 * recente primeiro, desempate título/id) sem perder os metadados — a
 * `sortSessions` de `sessions.ts` devolve `SessionSummary[]`.
 */
function sortOrganized(sessions: readonly OrganizedSession[]): OrganizedSession[] {
  const sorted = sortSessions(sessions)
  const byID = new Map(sessions.map((s) => [s.id, s]))
  return sorted.map((s) => byID.get(s.id) ?? s).filter(
    (s): s is OrganizedSession => s !== undefined && "archived" in s,
  )
}

/**
 * Sessões visíveis por omissão no QuickPick: as não-arquivadas, fixadas
 * primeiro (dentro de cada grupo, a mais recente primeiro).
 */
export function visibleSessions(sessions: readonly OrganizedSession[]): OrganizedSession[] {
  const active = (sessions ?? []).filter((s) => s && !s.archived)
  const pinned = sortOrganized(active.filter((s) => s.pinned))
  const rest = sortOrganized(active.filter((s) => !s.pinned))
  return [...pinned, ...rest]
}

/** Sessões arquivadas, a mais recente primeiro. */
export function archivedSessions(sessions: readonly OrganizedSession[]): OrganizedSession[] {
  return sortOrganized((sessions ?? []).filter((s) => s && s.archived))
}

// ---------- linhas do QuickPick ----------

function pickDetail(s: OrganizedSession, activeSessionID?: string): string | undefined {
  const marks: string[] = []
  if (s.pinned) marks.push("Fixada")
  if (activeSessionID !== undefined && s.id === activeSessionID) marks.push("Sessão ativa")
  return marks.length > 0 ? marks.join(" · ") : undefined
}

/**
 * Linhas do QuickPick de sessões (T57): separador "Fixadas" com as fixadas
 * (se houver), separador "Recentes" com as restantes não-arquivadas, e por
 * fim o item de ação "Mostrar arquivadas (N)" quando há arquivadas. Dentro
 * de cada secção, a mais recente primeiro. As arquivadas não aparecem
 * senão quando se pede para as mostrar (o chamador volta a chamar com
 * `showArchived: true`, e nesse caso vão todas depois das recentes, sob o
 * separador "Arquivadas").
 */
export function sessionPickRows(
  sessions: readonly OrganizedSession[],
  options?: { activeSessionID?: string; showArchived?: boolean },
): SessionPickRow[] {
  const activeSessionID = options?.activeSessionID
  const showArchived = options?.showArchived === true
  const rows: SessionPickRow[] = []
  const pushSession = (s: OrganizedSession): void => {
    const row: Extract<SessionPickRow, { kind: "session" }> = {
      kind: "session",
      sessionID: s.id,
      label: cleanTitle(s.title),
      description: formatSessionDate(s.updatedAt),
    }
    const detail = pickDetail(s, activeSessionID)
    if (detail) row.detail = detail
    rows.push(row)
  }
  const visible = visibleSessions(sessions)
  const pinned = visible.filter((s) => s.pinned)
  const recent = visible.filter((s) => !s.pinned)
  if (pinned.length > 0) {
    rows.push({ kind: "separator", label: "Fixadas" })
    for (const s of pinned) pushSession(s)
  }
  if (recent.length > 0) {
    rows.push({ kind: "separator", label: "Recentes" })
    for (const s of recent) pushSession(s)
  }
  const archived = archivedSessions(sessions)
  if (archived.length > 0) {
    if (showArchived) {
      rows.push({ kind: "separator", label: "Arquivadas" })
      for (const s of archived) pushSession(s)
    } else {
      rows.push({
        kind: "session",
        sessionID: "",
        label: `Mostrar arquivadas (${archived.length})`,
        description: "",
      })
    }
  }
  return rows
}

// ---------- retenção ----------

/** Modo de retenção para além do limite (`opencodeChat.sessionRetention`). */
export type SessionRetentionMode = "archive" | "delete"

/**
 * Modo de retenção a partir da definição: `"delete"` mantém o comportamento
 * antigo (apagar no servidor); qualquer outro valor — incluindo o
 * predefinido `"archive"` — arquiva só no cliente, nunca apaga.
 */
export function cleanSessionRetention(value: unknown): SessionRetentionMode {
  return value === "delete" ? "delete" : "archive"
}

/**
 * Sessões a RETER para além do limite `keep` (as mais antigas não-fixadas e
 * não-abertas): em modo `"archive"` ficam só arquivadas no cliente (nunca
 * apagadas no servidor); em modo `"delete"` são as que o comportamento
 * antigo apagava. Fixadas, arquivadas e abertas nunca entram: uma fixada
 * ou aberta nunca é retida, e uma já arquivada já está fora de vista.
 * As vagas contam como em `sessionsToPrune`: as abertas contam para o
 * limite; as fixadas (visíveis) também contam — são sessões que o
 * utilizador escolheu manter à vista. `keep` <= 0 desliga a retenção.
 * Devolve ids pela ordem da lista (mais recente primeiro).
 */
export function sessionsToRetain(
  sessions: readonly OrganizedSession[],
  keep: number,
  protectedIDs: Iterable<string> = [],
): string[] {
  if (!Number.isFinite(keep) || keep <= 0 || !Array.isArray(sessions)) return []
  const guarded = new Set(protectedIDs)
  const visible = (sessions ?? []).filter((s) => s && !s.archived)
  const slots0 = Math.max(
    0,
    Math.floor(keep) -
      visible.filter((s) => guarded.has(s.id) || s.pinned).length,
  )
  let slots = slots0
  const ordered = sortOrganized(visible.map((s) => ({ ...s, updatedAt: retentionTime(s) })))
  const out: string[] = []
  for (const s of ordered) {
    if (guarded.has(s.id) || s.pinned) continue
    if (slots > 0) {
      slots--
      continue
    }
    out.push(s.id)
  }
  return out
}

// ---------- arquivamento automático ----------

/** Dias de inatividade a partir da definição (`opencodeChat.autoArchiveDays`); 0 = desligado. */
export function cleanAutoArchiveDays(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return 0
  return Math.floor(value)
}

/**
 * Sessões a arquivar automaticamente: sem atividade há pelo menos
 * `days` dias (`updatedAt` de há `days` dias ou mais antigo; sem data
 * conhecida nunca arquiva), que não estejam já arquivadas, fixadas nem
 * abertas. `days` <= 0 desliga. `now` costuma ser `Date.now()`.
 */
export function sessionsToAutoArchive(
  sessions: readonly OrganizedSession[],
  days: number,
  protectedIDs: Iterable<string> = [],
  now: number = Date.now(),
): string[] {
  if (!Number.isFinite(days) || days <= 0 || !Array.isArray(sessions)) return []
  if (typeof now !== "number" || !Number.isFinite(now)) return []
  const guarded = new Set(protectedIDs)
  const cutoff = now - Math.floor(days) * 86_400_000
  const out: string[] = []
  for (const s of sessions) {
    if (!s || s.archived || s.pinned || guarded.has(s.id)) continue
    const at = retentionTime(s)
    if (at === 0 || at > cutoff) continue
    out.push(s.id)
  }
  return out
}
