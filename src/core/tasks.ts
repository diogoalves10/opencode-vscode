/**
 * Pure logic for background tasks (T63, no `vscode` import, testable in
 * Node): derives the list of running items of a conversation — running
 * subagents (child sessions from the `task` tool, T16) and running `bash`
 * tool parts of the parent session — plus the elapsed-time formatting
 * ("1 min 05 s") and the composer pill label ("1 tarefa"/"2 tarefas").
 *
 * Probe T63 (real server 1.19.6, harness/.tmp/probe-T63/probe.mjs, model
 * gateway/muse-ember): aborting the CHILD session with `session.abort`
 * does NOT abort the parent turn. The parent receives the `task` part in
 * `error` ("Task cancelled"), stays `busy`, gets new assistant parts and
 * finishes with its own `session.idle`; there is no parent `session.error`
 * and no parent MessageAbortedError. So the per-subagent "Parar" button
 * may be labelled plainly "Parar".
 *
 * A running `bash` tool part has no stop path in SDK v1 (there is no
 * endpoint to abort a single tool part; only `session.abort` of the whole
 * parent session exists), so bash items are view-only (`canStop: false`).
 *
 * Only imports types from the protocol, like the other core modules: a
 * value import without extension would not resolve when Node runs the
 * `.ts` tests as ESM.
 */
import type { UiPart } from "../protocol"

type UiToolPart = Extract<UiPart, { type: "tool" }>

const TITLE_MAX = 120

function isTaskToolName(tool: unknown): boolean {
  return typeof tool === "string" && tool.trim().toLowerCase() === "task"
}

function isBashToolName(tool: unknown): boolean {
  return typeof tool === "string" && tool.trim().toLowerCase() === "bash"
}

/** Status is only "running" for derivation purposes; anything else is not running. */
function isRunningStatus(status: unknown): boolean {
  return status === "running"
}

/** Effective subagent status: the snapshot of the child session wins, then the part. */
function effectiveTaskStatus(part: UiToolPart): string {
  const fromSub = part.subagent?.status
  if (fromSub === "pending" || fromSub === "running" || fromSub === "completed" || fromSub === "error") {
    return fromSub
  }
  return part.status
}

/** One-line cleaned title (no line breaks), truncated; undefined for invalid text. */
function cleanTitle(v: unknown): string | undefined {
  if (typeof v !== "string") return undefined
  const cleaned = v.trim().replace(/\s+/g, " ")
  if (!cleaned) return undefined
  return cleaned.length > TITLE_MAX ? cleaned.slice(0, TITLE_MAX) + "…" : cleaned
}

/**
 * Elapsed time of a task, pt-PT ("12 s", "1 min 05 s", "1 h 02 min"):
 * seconds under a minute; minutes and (zero-padded) seconds under an hour;
 * hours and (zero-padded) minutes from an hour on. Negative/invalid input
 * counts as zero ("0 s").
 */
export function formatTaskElapsed(ms: unknown): string {
  const totalSeconds = typeof ms === "number" && Number.isFinite(ms) && ms > 0 ? Math.floor(ms / 1000) : 0
  if (totalSeconds < 60) return `${totalSeconds} s`
  const minutes = Math.floor(totalSeconds / 60)
  const seconds = totalSeconds % 60
  if (minutes < 60) return `${minutes} min ${String(seconds).padStart(2, "0")} s`
  const hours = Math.floor(minutes / 60)
  const restMinutes = minutes % 60
  return `${hours} h ${String(restMinutes).padStart(2, "0")} min`
}

/**
 * Pill label of the composer bar (T63): "" hides the pill (no running
 * tasks), "1 tarefa" with one, "N tarefas" with more (fractions floor).
 */
export function tasksPillLabel(count: unknown): string {
  const n = typeof count === "number" && Number.isFinite(count) && count > 0 ? Math.floor(count) : 0
  if (n === 0) return ""
  return n === 1 ? "1 tarefa" : `${n} tarefas`
}

/** Kind of a running task: a subagent (child session) or a bash tool of the parent. */
export type RunningTaskKind = "subagent" | "bash"

/**
 * One running item of a conversation (T63): everything the extension and
 * the webview need to render it and act on it, without the webview ever
 * inventing ids — `sessionID` (subagents only) is the child id the
 * extension validated, `partID` locates the block in the chat ("Ver").
 */
export interface RunningTask {
  kind: RunningTaskKind
  /** Part id of the tool in the parent session (the block that renders it). */
  partID: string
  /** Message the part belongs to (scroll target of "Ver"). */
  messageID: string
  /** Display title (subagent title / bash command, one line, truncated). */
  title: string
  /** Child session id (subagents only; the stop target, validated by the extension). */
  sessionID?: string
  /** When the task was first seen running (epoch ms); undefined when unknown. */
  startedAt?: number
  /** True only for subagents with a known child session (the only stoppable kind). */
  canStop: boolean
}

/**
 * Parts by id, with the last version of each (in first-appearance order):
 * the webview map and the history can repeat the same part on updates, and
 * counting twice would inflate the pill.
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
 * Running tasks of a parts list: `task` tools whose effective status is
 * `running` (subagent snapshot wins over the part) and `bash` tools whose
 * own status is `running`. Other tools, completed/error/pending parts and
 * repeated ids never produce items. `startedAtByPart` maps part id ->
 * epoch ms when the part was first seen running (the webview's
 * `toolFirstSeen`, or undefined when unknown — the extension also derives
 * starts from that same map when it has one).
 */
export function runningTasks(
  parts: readonly UiPart[],
  startedAtByPart?: ReadonlyMap<string, number>,
): RunningTask[] {
  const out: RunningTask[] = []
  for (const part of dedupeParts(parts)) {
    const startedAt = startedAtByPart?.get(part.id)
    const startEpoch =
      typeof startedAt === "number" && Number.isFinite(startedAt) && startedAt > 0 ? startedAt : undefined
    if (isTaskToolName(part.tool)) {
      if (!isRunningStatus(effectiveTaskStatus(part))) continue
      const sessionID =
        typeof part.subagent?.sessionID === "string" && part.subagent.sessionID.trim() !== ""
          ? part.subagent.sessionID.trim()
          : undefined
      out.push({
        kind: "subagent",
        partID: part.id,
        messageID: part.messageID,
        title: cleanTitle(part.subagent?.title) ?? cleanTitle(part.title) ?? "Subagente",
        ...(sessionID ? { sessionID } : {}),
        ...(startEpoch !== undefined ? { startedAt: startEpoch } : {}),
        canStop: sessionID !== undefined,
      })
    } else if (isBashToolName(part.tool)) {
      if (!isRunningStatus(part.status)) continue
      out.push({
        kind: "bash",
        partID: part.id,
        messageID: part.messageID,
        title: cleanTitle(part.title) ?? "bash",
        ...(startEpoch !== undefined ? { startedAt: startEpoch } : {}),
        // SDK v1 has no endpoint to abort a single bash tool part: view-only.
        canStop: false,
      })
    }
  }
  return out
}

/** Number of running tasks (subagents + bash) in a parts list. */
export function countRunningTasks(parts: readonly UiPart[]): number {
  return runningTasks(parts).length
}

/**
 * Elapsed label of a task at `now` (pt-PT, via `formatTaskElapsed`), or
 * "" when the start is unknown (the row then shows no time).
 */
export function taskElapsedLabel(task: { startedAt?: number }, now: unknown): string {
  const start = task?.startedAt
  if (typeof start !== "number" || !Number.isFinite(start) || start <= 0) return ""
  const at = typeof now === "number" && Number.isFinite(now) ? now : start
  return formatTaskElapsed(at - start)
}

/**
 * True when `sessionID` is a known running child session of this parts
 * list: a `task` part in running state whose linked subagent session is
 * exactly this id. This is the guard the extension applies to a stop
 * request coming from the webview/QuickPick before calling
 * `bridge.abort` — an arbitrary id never passes.
 */
export function isRunningChildSession(parts: readonly UiPart[], sessionID: unknown): boolean {
  if (typeof sessionID !== "string" || sessionID.trim() === "") return false
  const wanted = sessionID.trim()
  return runningTasks(parts).some((t) => t.kind === "subagent" && t.sessionID === wanted)
}
