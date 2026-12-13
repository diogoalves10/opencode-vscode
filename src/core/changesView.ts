/**
 * Changes view extras (T69): the pure decisions behind the multi-diff
 * ("Ver todas"), the per-file "Revisto" mark stored per session in
 * workspaceState, and the diff-comments prompt sent to the agent.
 *
 * No `vscode` import, unit-tested in Node. Imports from `./diff.ts` are
 * plain values only where the test runner resolves `./diff.ts` directly;
 * type-only imports stay as `import type` (see `src/core/inlineChat.ts`).
 *
 * This module never reads the filesystem and never builds URIs: the
 * extension (`src/conversation.ts`) resolves every path through
 * `resolveChangeUri` and rebuilds every "before" through `resolveBefore`
 * first, then hands the outcome here. The helpers only decide:
 * - which entries go into the multi-diff and which files are skipped;
 * - whether a file is a test file, and how the list is grouped;
 * - whether a stored review still matches the change it was marked on
 *   (short hash, 50-session cap, tolerant cleanup);
 * - the exact pt-PT prompt text for the pending diff comments.
 */
import { fileChangeKey, isCreatedFileChange, type FileChange } from "./diff.ts"

/** Default workspaceState key for the per-session reviewed marks (T69). */
export const REVIEWED_KEY = "opencodeChat.reviewedFiles"

/** Maximum number of sessions whose reviewed marks are kept (T69). */
export const REVIEWED_MAX_SESSIONS = 50

/** A file whose "before" could be rebuilt, ready for one `vscode.changes` entry. */
export interface ChangeViewEntry {
  /** Server path (relative to the conversation root, or absolute). */
  file: string
  /** Rebuilt "before" content; `""` for a file created by the session. */
  before: string
  /** `true` when the session created the file (original side is `undefined`). */
  isNew: boolean
  /** `true` when the session deleted the file (modified side is `undefined`). */
  isDeleted: boolean
}

/** What the extension hands to the pure decision after resolving everything. */
export interface ResolvedChange {
  change: FileChange
  /** Rebuilt "before" content (`resolveBefore`); `undefined` = cannot rebuild. */
  before: string | undefined
  /** The extension could resolve the file URI inside the conversation root. */
  resolvable: boolean
}

/** Entries for `vscode.changes` plus the files left out (pt-PT notice counts). */
export interface ChangesViewPlan {
  entries: ChangeViewEntry[]
  /** Files that were left out because their "before" cannot be rebuilt. */
  skipped: ResolvedChange[]
}

/**
 * Decides the multi-diff entries from the resolved state. A file whose
 * "before" cannot be rebuilt (`before === undefined`) is skipped — the
 * extension tells the user how many were left out and that "Ver diff" on
 * the file shows the patch. A file that is not resolvable against the
 * conversation root is left out silently (the same guard as a single
 * "Ver diff"). An entry is `isNew` when the session created the file and
 * `isDeleted` when the session deleted it (`status === "deleted"`).
 */
export function planChangesView(resolved: readonly ResolvedChange[]): ChangesViewPlan {
  const entries: ChangeViewEntry[] = []
  const skipped: ResolvedChange[] = []
  for (const item of resolved) {
    if (!item || !item.change || typeof item.change.file !== "string" || item.change.file.trim() === "") {
      continue
    }
    if (!item.resolvable) continue
    if (item.before === undefined) {
      skipped.push(item)
      continue
    }
    entries.push({
      file: item.change.file,
      before: item.before,
      isNew: isCreatedFileChange(item.change),
      isDeleted: item.change.status === "deleted",
    })
  }
  return { entries, skipped }
}

/**
 * Whether a path is a test file (T69): `*.test.*`, `*.spec.*`, or a path
 * segment exactly `test`, `tests` or `__tests__`. Both separators, case
 * insensitive. `latest/foo.ts`, `contest.ts` and `attest/x.ts` are not
 * tests — the segment/filename match is exact, not a substring.
 */
export function isTestFile(file: unknown): boolean {
  if (typeof file !== "string" || file.trim() === "") return false
  const key = file.trim().replace(/\\/g, "/")
  const segments = key.split("/").filter((s) => s !== "" && s !== ".")
  if (segments.length === 0) return false
  const base = segments[segments.length - 1].toLowerCase()
  if (base.includes(".test.") || base.includes(".spec.")) {
    return true
  }
  for (let i = 0; i < segments.length - 1; i++) {
    const seg = segments[i].toLowerCase()
    if (seg === "test" || seg === "tests" || seg === "__tests__") return true
  }
  return false
}

// ---------- reviewed marks (workspaceState, per session) ----------

/** Stored shape in workspaceState: session id -> fileKey -> {hash, updatedAt}. */
export type ReviewedStore = Record<string, Record<string, { hash: string; updatedAt: number }>>

function shortHash(text: string): string {
  // FNV-1a (32-bit) over the UTF-16 code units: short, dependency-free and
  // stable across runs — enough to tell two versions of a change apart.
  let h = 0x811c9dc5
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i)
    h = Math.imul(h, 0x01000193)
  }
  return (h >>> 0).toString(16).padStart(8, "0")
}

/**
 * Short hash of a change: patches (or before/after), status and counts.
 * Two snapshots of the same change hash the same; any agent re-edit
 * changes the hash and the stored review stops matching.
 */
export function changeHash(change: FileChange): string {
  if (!change || typeof change.file !== "string") return ""
  const parts = [
    change.before ?? "",
    change.after ?? "",
    (change.patches ?? []).join("\u0001"),
    change.status ?? "",
    String(change.additions ?? 0),
    String(change.deletions ?? 0),
  ].join("\u0000")
  return shortHash(parts)
}

/**
 * The file key used for a reviewed mark: `fileChangeKey` (trimmed,
 * `/`-normalised). Comparison is case-insensitive on Windows callers by
 * lower-casing the key before lookup (see `reviewedFor`); on other
 * platforms the exact key is used.
 */
export function reviewedFileKey(file: unknown, platform?: string): string {
  const key = fileChangeKey(typeof file === "string" ? file : "")
  return platform === "win32" ? key.toLowerCase() : key
}

/** Tolerant cleanup of the stored value: malformed entries drop, nothing throws. */
export function cleanReviewedStore(raw: unknown): ReviewedStore {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {}
  const out: ReviewedStore = {}
  for (const [sessionID, perFile] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof sessionID !== "string" || sessionID.trim() === "") continue
    if (!perFile || typeof perFile !== "object" || Array.isArray(perFile)) continue
    const clean: Record<string, { hash: string; updatedAt: number }> = {}
    for (const [fileKey, mark] of Object.entries(perFile as Record<string, unknown>)) {
      if (typeof fileKey !== "string" || fileKey.trim() === "") continue
      if (!mark || typeof mark !== "object" || Array.isArray(mark)) continue
      const rec = mark as Record<string, unknown>
      const hash = typeof rec.hash === "string" ? rec.hash : ""
      if (hash === "") continue
      const updatedAt =
        typeof rec.updatedAt === "number" && Number.isFinite(rec.updatedAt) && rec.updatedAt > 0
          ? Math.floor(rec.updatedAt)
          : 0
      clean[fileKey] = { hash, updatedAt }
    }
    if (Object.keys(clean).length > 0) out[sessionID] = clean
  }
  return capReviewedSessions(out, REVIEWED_MAX_SESSIONS)
}

/** Keeps at most `max` sessions: the ones with the newest mark survive. */
export function capReviewedSessions(store: ReviewedStore, max: number = REVIEWED_MAX_SESSIONS): ReviewedStore {
  const ids = Object.keys(store ?? {})
  if (ids.length <= max) return store
  const newest = (sid: string): number => {
    let best = 0
    for (const m of Object.values(store[sid] ?? {})) best = Math.max(best, m.updatedAt ?? 0)
    return best
  }
  const sorted = [...ids].sort((a, b) => newest(b) - newest(a))
  const keep = new Set(sorted.slice(0, Math.max(0, max)))
  const out: ReviewedStore = {}
  for (const sid of ids) if (keep.has(sid)) out[sid] = store[sid]
  return out
}

/**
 * Is `file` reviewed in `sessionID`? The stored hash must match the hash
 * of the change as it is now — an agent re-edit invalidates the mark by
 * itself. Keys are compared with `fileChangeKey`; on `win32` the
 * comparison lower-cases both sides.
 */
export function isReviewed(
  store: ReviewedStore,
  sessionID: unknown,
  change: FileChange,
  platform?: string,
): boolean {
  const sid = typeof sessionID === "string" ? sessionID.trim() : ""
  if (!sid || !change || typeof change.file !== "string") return false
  const perFile = store?.[sid]
  if (!perFile) return false
  const key = reviewedFileKey(change.file, platform)
  const mark = perFile[key]
  if (!mark || typeof mark.hash !== "string") return false
  return mark.hash === changeHash(change)
}

/**
 * Sets or clears the reviewed mark of a file in a session. Returns a NEW
 * store (the input is not mutated) and whether anything changed. Setting
 * a mark stores the current `changeHash`; clearing drops the entry (and
 * the session when it becomes empty). The 50-session cap applies.
 */
export function setReviewed(
  store: ReviewedStore,
  sessionID: unknown,
  change: FileChange,
  reviewed: boolean,
  opts?: { platform?: string; now?: number },
): { store: ReviewedStore; changed: boolean } {
  const sid = typeof sessionID === "string" ? sessionID.trim() : ""
  if (!sid || !change || typeof change.file !== "string" || change.file.trim() === "") {
    return { store, changed: false }
  }
  const key = reviewedFileKey(change.file, opts?.platform)
  const next: ReviewedStore = {}
  for (const [s, perFile] of Object.entries(store ?? {})) {
    next[s] = { ...perFile }
  }
  let changed = false
  if (reviewed) {
    const hash = changeHash(change)
    const entry = { hash, updatedAt: opts?.now ?? Date.now() }
    const perFile = (next[sid] ??= {})
    const prev = perFile[key]
    if (!prev || prev.hash !== hash) {
      perFile[key] = entry
      changed = true
    }
  } else {
    const perFile = next[sid]
    if (perFile && key in perFile) {
      delete perFile[key]
      changed = true
      if (Object.keys(perFile).length === 0) delete next[sid]
    }
  }
  if (!changed) return { store, changed: false }
  return { store: capReviewedSessions(next, REVIEWED_MAX_SESSIONS), changed: true }
}

/** Removes every mark of a session (deleted session keeps nothing). New store. */
export function withoutSession(store: ReviewedStore, sessionID: unknown): ReviewedStore {
  const sid = typeof sessionID === "string" ? sessionID.trim() : ""
  if (!sid || !store || !(sid in store)) return store ?? {}
  const next: ReviewedStore = {}
  for (const [s, perFile] of Object.entries(store)) {
    if (s !== sid) next[s] = perFile
  }
  return next
}

// ---------- diff comments prompt ----------

/** One pending diff comment, as the extension collects it at send time. */
export interface DiffCommentItem {
  /** Relative path shown to the agent (never a `file:` URI). */
  file: string
  /** 1-based start line at send time. */
  startLine: number
  /** 1-based end line at send time; omitted or equal to start for one line. */
  endLine?: number
  /** The comment body (may contain line breaks). */
  text: string
}

/**
 * Builds the single prompt that sends the pending diff comments to the
 * agent (T69): first line `Comentários às alterações:`, then one item per
 * comment `ficheiro:linha — comentário`, ordered by file and line.
 * Relative paths, 1-based lines at send time; a multi-line range gives
 * `ficheiro:10-14`. Line breaks inside a comment become continuation
 * lines prefixed with two spaces, so each comment stays one item.
 * Comments without text (or an unusable path/line) drop out; no usable
 * comment gives `""` (nothing to send).
 */
export function buildDiffCommentsPrompt(comments: readonly DiffCommentItem[]): string {
  const items: (DiffCommentItem & { fileKey: string })[] = []
  for (const c of comments ?? []) {
    if (!c || typeof c.file !== "string" || c.file.trim() === "") continue
    if (typeof c.text !== "string" || c.text.trim() === "") continue
    const start = typeof c.startLine === "number" && Number.isFinite(c.startLine) ? Math.floor(c.startLine) : 0
    if (start < 1) continue
    let end = start
    if (c.endLine !== undefined && typeof c.endLine === "number" && Number.isFinite(c.endLine)) {
      end = Math.max(start, Math.floor(c.endLine))
    }
    const file = c.file.trim().replace(/\\/g, "/")
    items.push({ file, fileKey: fileChangeKey(file), startLine: start, endLine: end, text: c.text })
  }
  if (items.length === 0) return ""
  items.sort((a, b) => {
    if (a.fileKey !== b.fileKey) return a.fileKey < b.fileKey ? -1 : 1
    if (a.file !== b.file) return a.file < b.file ? -1 : 1
    if (a.startLine !== b.startLine) return a.startLine - b.startLine
    return (a.endLine ?? a.startLine) - (b.endLine ?? b.startLine)
  })
  const lines: string[] = ["Comentários às alterações:"]
  for (const item of items) {
    const where =
      item.endLine !== undefined && item.endLine > item.startLine
        ? `${item.file}:${item.startLine}-${item.endLine}`
        : `${item.file}:${item.startLine}`
    const body = item.text.replace(/\r\n/g, "\n").replace(/\r/g, "\n")
    const bodyLines = body.split("\n")
    lines.push(`${where} — ${bodyLines[0] ?? ""}`)
    for (let i = 1; i < bodyLines.length; i++) {
      lines.push(`  ${bodyLines[i]}`)
    }
  }
  return lines.join("\n")
}

// ---------- comment ranges ----------

/** Lines of a comment, 0-based and inclusive. */
export interface LineRange {
  start: number
  end: number
}

/** One text edit, in the coordinates of the document before the edit (0-based). */
export interface TextEditLines {
  startLine: number
  endLine: number
  endCharacter: number
  text: string
}

/**
 * Where the lines of a comment are after the document changed. VS Code moves
 * the comment marker in the editor but never updates `CommentThread.range`,
 * so the line sent to the agent would be the old one.
 */
export function shiftLineRange(range: LineRange, edits: readonly TextEditLines[]): LineRange {
  let { start, end } = range
  // Bottom up: an edit does not move the coordinates of the edits above it.
  for (const e of [...edits].sort((a, b) => b.startLine - a.startLine)) {
    const delta = e.text.split("\n").length - 1 - (e.endLine - e.startLine)
    if (e.endLine < start || (e.endLine === start && e.endCharacter === 0)) {
      // Above the comment.
      start += delta
      end += delta
    } else if (e.startLine < end) {
      // Over it: keep the part that is left, at least one line.
      start = Math.min(start, e.startLine)
      end = Math.max(start, end + delta)
    }
    // From its last line down: the comment stays where it is.
  }
  return { start, end }
}
