/**
 * Inline-request tracking (T60, part 1): pure decision logic for delivered
 * inline requests (Ctrl+I or the "Corrigir" code action) — when the
 * "a trabalhar" decoration ends, when the first edit of THIS request lands,
 * whether a snapshot changed the target based on the delivery baseline,
 * which changed block is nearest the original cursor, and whether the
 * cursor was moved since delivery. No `vscode` imports, testable in Node.
 *
 * The extension (src/conversation.ts) owns the vscode objects; here only
 * the rules live:
 * - a request begins when it is delivered (`deliverPrompt`), not when it is
 *   queued — edits from earlier turns in the same file never count;
 * - requests resolve oldest-first with `idle` semantics (as the removed
 *   `InlineDiffWaiter` did): `onIdle` marks the oldest request, and a diff
 *   snapshot resolves only the oldest request that has seen its idle —
 *   snapshots mid-turn never resolve anything;
 * - the working decoration ends at the first edit of the request, at its
 *   idle, on failure/abort, or when the session changes;
 * - `session.diff` is cumulative for the session, so "changed by this
 *   request" compares the snapshot's patches per file against the baseline
 *   captured at delivery;
 * - every file edited during the request (from metadata diffs) is recorded,
 *   so the "não alterou" notice is suppressed even when the snapshot is
 *   empty (workspaces without git);
 * - the reveal of the changed block nearest the original cursor happens
 *   once per request, and never moves a cursor the user has since moved
 *   (tracked by explicit selection events, not by position comparison —
 *   an edit inserting lines above shifts the cursor without the user
 *   moving it).
 *
 * Path matching reuses the same normalisation as `inlineChat.ts`/`diff.ts`
 * (trim, `\` → `/`, drop leading `./`, lowercase for Windows) — duplicated
 * here because core modules only import each other with types (see the
 * comment in src/core/inlineChat.ts).
 */
import type { FileChange } from "./diff"

/** Where the user was when the inline request was delivered (0-based lines). */
export interface InlineAnchor {
  /** Absolute fs path of the target document. */
  fsPath: string
  /** Cursor line (0-based) at delivery time. */
  line: number
  /** Cursor column (0-based) at delivery time. */
  character: number
  /**
   * Candidate paths for matching server-returned files (relative chip label
   * without `#L..` suffix, and the absolute path) — the same candidates the
   * done-of-turn decision uses (`inlineDiffFile` in inlineChat.ts).
   */
  candidates: readonly string[]
}

/** Safety cap: at most this many inline requests are tracked at once per conversation. */
export const MAX_PENDING_INLINE_REQUESTS = 8

/** Normalisation shared with inlineChat.ts (`fileKey`). */
function fileKey(file: string): string {
  let key = (typeof file === "string" ? file : "").trim().replace(/\\/g, "/")
  while (key.startsWith("./")) key = key.slice(2)
  return key.toLowerCase()
}

function isAbsoluteKey(key: string): boolean {
  return key.startsWith("/") || /^[a-z]:\//.test(key)
}

/** Whether a server-returned file path matches the anchor's candidates. */
export function anchorMatchesFile(anchor: InlineAnchor, file: string): boolean {
  const fk = fileKey(file)
  if (fk === "") return false
  for (const c of anchor.candidates) {
    const t = fileKey(c)
    if (t === "") continue
    if (fk === t) return true
    if (
      (isAbsoluteKey(fk) || isAbsoluteKey(t)) &&
      (fk.endsWith("/" + t) || t.endsWith("/" + fk))
    ) {
      return true
    }
  }
  return false
}

/**
 * The `FileChange` that corresponds to the anchor among a snapshot, or
 * `undefined`. Exact matches win; a suffix match counts only when it is
 * unique (the same ambiguity rule as `inlineDiffFile`).
 */
export function anchorChange(
  changes: readonly FileChange[],
  anchor: InlineAnchor,
): FileChange | undefined {
  if (!Array.isArray(changes) || changes.length === 0) return undefined
  for (const c of changes) {
    if (c && typeof c.file === "string" && anchor.candidates.some((cand) => fileKey(cand) === fileKey(c.file))) {
      return c
    }
  }
  const suffix = changes.filter((c) => c && typeof c.file === "string" && anchorMatchesFile(anchor, c.file))
  return suffix.length === 1 ? suffix[0] : undefined
}

/** Whether a file change carries visible content (additions or deletions). */
export function changeHasContent(change: FileChange | undefined): boolean {
  if (!change) return false
  const adds = typeof change.additions === "number" ? change.additions : 0
  const dels = typeof change.deletions === "number" ? change.deletions : 0
  if (adds > 0 || dels > 0) return true
  const patches = Array.isArray(change.patches) ? change.patches : []
  return patches.some((p) => typeof p === "string" && /[+-][^\s+-]/.test(p.replace(/\n[+-]{3}.*$/gm, "\n")))
}

const PATCH_SEPARATOR = String.fromCharCode(1)

/**
 * Fingerprint of a change's patches (the text that actually differs between
 * snapshots of the cumulative `session.diff`).
 */
export function patchesFingerprint(change: FileChange): string {
  return (Array.isArray(change.patches) ? change.patches : []).join(PATCH_SEPARATOR)
}

/**
 * Patches per file (normalised key → fingerprint) of a snapshot/baseline:
 * the delivery baseline a request compares its end-of-turn snapshot against.
 */
export function patchesByFile(changes: readonly FileChange[]): Map<string, string> {
  const out = new Map<string, string>()
  if (!Array.isArray(changes)) return out
  for (const c of changes) {
    if (!c || typeof c.file !== "string") continue
    const key = fileKey(c.file)
    if (key !== "") out.set(key, patchesFingerprint(c))
  }
  return out
}

/** A tracked inline request: the anchor plus the session it was delivered in. */
export interface PendingInlineRequest {
  id: number
  sessionID: string
  anchor: InlineAnchor
  /** The first edit of THIS request has landed (from a metadata diff). */
  firstEditSeen: boolean
  /** The turn that carries this request has ended (the session went idle). */
  idleSeen: boolean
  /** The request was dropped by a failing/aborted/error turn. */
  dropped: boolean
  /**
   * The user explicitly moved the cursor in the target document since
   * delivery (selection event of kind Keyboard/Mouse/Command) — tracked by
   * event, not by position, so an edit above the cursor shifting it does
   * not look like a user move.
   */
  cursorMoved: boolean
  /** A reveal has been performed for this request (never repeated). */
  revealAttempted: boolean
  /** Every file edited during this request (metadata diffs), normalised keys. */
  metadataFiles: string[]
  /** Patches per file at delivery time, to tell this request's changes apart. */
  baseline: Map<string, string>
}

/** Unique across conversations: the editor decorations are shared by all of them. */
let nextRequestID = 1

/**
 * Ordered inline requests of one conversation (delivered order). The
 * extension starts one in `deliverPrompt` and resolves them oldest-first:
 * `onIdle` marks the oldest request of the session, and `takeOnSnapshot`
 * resolves (and removes) only the oldest request that has seen its idle —
 * a snapshot mid-turn resolves nothing, and a second request delivered by
 * the queue drain never ends together with the first.
 */
export class InlineRequestTracker {
  private pending: PendingInlineRequest[] = []

  /** Requests still being tracked. */
  get size(): number {
    return this.pending.length
  }

  /** The request by id, or `undefined`. */
  get(id: number): PendingInlineRequest | undefined {
    return this.pending.find((p) => p.id === id)
  }

  /** Ids of all tracked requests, in delivery order. */
  ids(): number[] {
    return this.pending.map((p) => p.id)
  }

  /** The oldest tracked request of a session (delivery order), or `undefined`. */
  oldest(sessionID: string): PendingInlineRequest | undefined {
    return this.pending.find((p) => p.sessionID === sessionID)
  }

  /**
   * Starts tracking a delivered request, capturing `baseline` (the patches
   * per file known at delivery). With no session, no usable candidate or
   * the cap reached, nothing is tracked (`undefined`).
   */
  start(
    sessionID: string,
    anchor: InlineAnchor,
    baseline: readonly FileChange[] = [],
  ): number | undefined {
    if (!sessionID || !anchor || typeof anchor.fsPath !== "string" || anchor.fsPath.trim() === "") {
      return undefined
    }
    const usable = (anchor.candidates ?? []).filter((c) => typeof c === "string" && fileKey(c) !== "")
    if (usable.length === 0) return undefined
    if (this.pending.length >= MAX_PENDING_INLINE_REQUESTS) return undefined
    const id = nextRequestID++
    this.pending.push({
      id,
      sessionID,
      anchor: { ...anchor, candidates: [...usable] },
      firstEditSeen: false,
      idleSeen: false,
      dropped: false,
      cursorMoved: false,
      revealAttempted: false,
      metadataFiles: [],
      baseline: patchesByFile(baseline),
    })
    return id
  }

  /** Cancels one request (delivery failed before the server accepted it). */
  cancel(id: number): boolean {
    const idx = this.pending.findIndex((p) => p.id === id)
    if (idx < 0) return false
    this.pending.splice(idx, 1)
    return true
  }

  /** Drops every tracked request (session change, connection lost, dispose). */
  clear(): void {
    this.pending = []
  }

  /**
   * Records a metadata edit (`file`) against the oldest live request of the
   * session whose turn is still running: the file joins that request's
   * edited files, and when it is the anchor's file the request is returned
   * (its first edit just landed — also flagged via `firstEditSeen`).
   * Returns `undefined` when no request is running or the file is not the
   * current request's target.
   */
  noteMetadataEdit(sessionID: string, file: string): PendingInlineRequest | undefined {
    const req = this.pending.find(
      (p) => p.sessionID === sessionID && !p.dropped && !p.idleSeen,
    )
    if (!req) return undefined
    const key = fileKey(file)
    if (key !== "" && !req.metadataFiles.includes(key)) req.metadataFiles.push(key)
    if (!req.firstEditSeen && key !== "" && anchorMatchesFile(req.anchor, file)) {
      req.firstEditSeen = true
      return req
    }
    return undefined
  }

  /**
   * Marks the oldest request of the session as idle (its turn ended) and
   * returns it — the working decoration ends here, without waiting for a
   * snapshot (which may never come, e.g. the diff read fails).
   */
  onIdle(sessionID: string): PendingInlineRequest | undefined {
    const req = this.pending.find((p) => p.sessionID === sessionID && !p.idleSeen && !p.dropped)
    if (!req) return undefined
    req.idleSeen = true
    return req
  }

  /**
   * Resolves the oldest request of the session that has seen its idle:
   * removes it and returns it for end-of-turn handling. Without one,
   * returns `undefined` and touches nothing (a mid-turn snapshot).
   */
  takeOnSnapshot(sessionID: string): PendingInlineRequest | undefined {
    const idx = this.pending.findIndex((p) => p.sessionID === sessionID && p.idleSeen && !p.dropped)
    if (idx < 0) return undefined
    const [req] = this.pending.splice(idx, 1)
    return req
  }

  /** Drops the oldest live request of the session (failing/aborted turn). */
  dropOldest(sessionID: string): PendingInlineRequest | undefined {
    const idx = this.pending.findIndex((p) => p.sessionID === sessionID && !p.dropped)
    if (idx < 0) return undefined
    const [req] = this.pending.splice(idx, 1)
    req.dropped = true
    return req
  }

  /**
   * Marks every live request of the anchor's file as cursor-moved (the user
   * selected/moved with keyboard, mouse or command in that document). An
   * event on the anchor line is not a move: the one for the selection that
   * placed the cursor there can arrive after the delivery.
   */
  noteCursorMoved(fsPath: string, line: number): void {
    const key = fileKey(fsPath)
    if (key === "") return
    for (const req of this.pending) {
      if (!req.dropped && fileKey(req.anchor.fsPath) === key && line !== req.anchor.line) req.cursorMoved = true
    }
  }

  /** Whether a snapshot change is new for this request (differs from its baseline). */
  private changedSinceBaseline(req: PendingInlineRequest, change: FileChange): boolean {
    const key = fileKey(change.file)
    if (key === "") return false
    const base = req.baseline.get(key)
    return base === undefined || base !== patchesFingerprint(change)
  }

  /**
   * What THIS request changed in the anchor's file, or `undefined`: the
   * anchor's change of the snapshot with only the patches that the delivery
   * baseline did not have (a file changed in an earlier turn sits in the
   * cumulative snapshot with the baseline patches and does not count).
   */
  snapshotTargetChange(req: PendingInlineRequest, changes: readonly FileChange[]): FileChange | undefined {
    if (!req || !Array.isArray(changes)) return undefined
    const change = anchorChange(changes, req.anchor)
    if (!change || !changeHasContent(change) || !this.changedSinceBaseline(req, change)) return undefined
    const known = new Set((req.baseline.get(fileKey(change.file)) ?? "").split(PATCH_SEPARATOR))
    const fresh = (change.patches ?? []).filter((p) => !known.has(p))
    return fresh.length > 0 ? { ...change, patches: fresh } : change
  }

  /**
   * Whether THIS request changed any file in the snapshot (baseline-relative,
   * with content): suppresses the "não alterou" notice together with
   * metadata edits (`firstEditSeen`/`metadataFiles`).
   */
  snapshotChangedAny(req: PendingInlineRequest, changes: readonly FileChange[]): boolean {
    if (!req || !Array.isArray(changes)) return false
    return changes.some(
      (c) => c && typeof c.file === "string" && changeHasContent(c) && this.changedSinceBaseline(req, c),
    )
  }
}

/**
 * The changed block line nearest `anchorLine`: the smallest distance wins;
 * ties go to the earlier line, and a block on the anchor line itself wins
 * over any other. `undefined` when there are no changed lines.
 */
export function nearestChangedLine(
  changedLines: readonly number[],
  anchorLine: number,
): number | undefined {
  if (!Array.isArray(changedLines) || changedLines.length === 0) return undefined
  const anchor = typeof anchorLine === "number" && Number.isFinite(anchorLine) ? anchorLine : 0
  let best: number | undefined
  let bestDist = Number.POSITIVE_INFINITY
  for (const line of changedLines) {
    if (typeof line !== "number" || !Number.isFinite(line)) continue
    const dist = Math.abs(line - anchor)
    if (dist < bestDist || (dist === bestDist && best !== undefined && line < best)) {
      best = line
      bestDist = dist
    }
  }
  return best
}
