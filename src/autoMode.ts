/**
 * Auto-mode classifier host side (T65): a temporary `plan` session per
 * permission request, with tools turned off, deleted in `finally`.
 *
 * The pure parts (deny list, prompt builder, answer parser) live in
 * `src/core/autoMode.ts`. This file only drives the bridge:
 *
 * - one temporary session per request, agent `plan`, model from
 *   `opencodeChat.autoMode.model` (empty = the conversation model);
 * - the prompt carries `tools: { "*": false }` (SDK v1
 *   `SessionPromptData.body.tools`, present in `types.gen.d.ts` and
 *   proven against the real server by the T65 probe
 *   (`harness/.tmp/probe-T65/probe.mjs`, model `gateway/muse-ember`): the
 *   classifier session emits no tool parts and no permission requests of
 *   its own, and `Session.directory` is the field the deny list relies on
 *   for subagents of another directory);
 * - its own permission requests never reach a card and are never
 *   approved: events of the classifier session are consumed here and the
 *   request is rejected, so the judge can never grant itself anything;
 * - the session is deleted in `finally` (like the commit session), is
 *   titled with the `[auto]` marker so leftovers are recognisable, and
 *   never shows up in the session list or the retention count while it
 *   lives (`classifierSessionIDs` + `withoutClassifierSessions`), nor
 *   affects pruned sessions after it is deleted;
 * - total timeout is 30 s for the whole job (create + prompt + read
 *   race one timer): on expiry the session is aborted, deleted and the
 *   verdict is `ask`. Any failure (create, prompt, read, parse) is
 *   `ask` — any doubt means the normal card. The wait mirrors the commit
 *   session (`waitForCommitText` in `src/conversation.ts`): plain-text
 *   answers are trusted after `busy`→`idle`, or when the same non-empty
 *   text is stable across 3 consecutive idle reads (a fast model that
 *   finished before the first poll); three empty idle reads (after busy
 *   or 15 s) are `ask`.
 *
 * Test hook: `setClassifierOverride` (test builds only, see
 * `src/testCommands.ts`) replaces the model answer with a queued JSON
 * string so integration suites can drive both verdicts without a model.
 */
import type { BridgeEvent, IOpencodeBridge } from "./bridgeTypes.ts"
import {
  buildClassifierPrompt,
  parseClassifierAnswer,
  type ClassifierAnswer,
  CLASSIFIER_MESSAGES_MAX,
  CLASSIFIER_MESSAGE_MAX,
} from "./core/autoMode.ts"
import type { PermissionRequest } from "./protocol.ts"

/** Title marker of a classifier session (hidden from lists/pruning like `[btw]`). */
export const CLASSIFIER_MARKER = "[auto]"

/** Total budget for one classification (create + prompt + read), ms. */
export const CLASSIFIER_TIMEOUT_MS = 30_000

/** Sessions currently judging (their events must never reach a card). */
const liveClassifierSessions = new Set<string>()

/** Live classifier session ids (for pruning/cleanup exclusion). */
export function classifierSessionIDs(): ReadonlySet<string> {
  return liveClassifierSessions
}

/** `true` when a session title marks a classifier session. */
export function isClassifierSession(title: unknown): boolean {
  if (typeof title !== "string") return false
  return title.trimStart().toLowerCase().startsWith(CLASSIFIER_MARKER)
}

/** Sessions that are not classifier sessions, order preserved. */
export function withoutClassifierSessions<T extends { title: string }>(sessions: readonly T[]): T[] {
  return (sessions ?? []).filter((s) => s && !isClassifierSession(s.title) && !liveClassifierSessions.has((s as { id?: string }).id ?? ""))
}

/** Whether `sessionID` is a live classifier session (events consumed here). */
export function isLiveClassifierSession(sessionID: string | undefined): boolean {
  return sessionID !== undefined && liveClassifierSessions.has(sessionID)
}

/** Minimal bridge surface the classifier needs (a subset of `IOpencodeBridge`). */
export interface ClassifierBridge {
  createSession(title?: string): Promise<string>
  deleteSession(sessionID: string): Promise<void>
  abort(sessionID: string): Promise<void>
  prompt(
    sessionID: string,
    args: {
      parts: Array<{ type: "text"; text: string }>
      providerID: string
      modelID: string
      agent: string
      tools?: Record<string, boolean>
    },
  ): Promise<void>
  getStatus(sessionID: string): Promise<"busy" | "idle">
  history(sessionID: string): Promise<Array<{ role: string; parts?: Array<{ type?: string; text?: string }> } | { role: string; text?: string }>>
  replyPermission(sessionID: string, permissionID: string, response: "reject"): Promise<void>
  rejectQuestion?(questionID: string): Promise<void>
}

export interface ClassifyArgs {
  bridge: ClassifierBridge
  request: PermissionRequest
  providerID: string
  modelID: string
  cwd: string
  /** Last typed user messages (assistant/tool output is never passed). */
  recentUserMessages: readonly string[]
  /** Injectable clock/budget for tests; defaults to {@link CLASSIFIER_TIMEOUT_MS}. */
  timeoutMs?: number
  /** Random nonce for the prompt; generated when absent. */
  nonce?: string
}

/**
 * Test-only overrides (integration suites): a FIFO of queued JSON texts.
 * Each classification consumes one entry; when the queue is empty the real
 * model answers (or a sticky `setClassifierOverride(text)` applies).
 */
type ClassifierOverride = { text: string } | undefined
let override: ClassifierOverride
const overrideQueue: string[] = []

/**
 * Test-only override (integration suites): sets the sticky classifier answer
 * (or clears it with `undefined`). A queued answer from
 * `queueClassifierAnswer` takes precedence and is consumed once.
 */
export function setClassifierOverride(text: string | undefined): void {
  override = text === undefined ? undefined : { text }
}

/** Test-only: queues one classifier answer (consumed by the next classification). */
export function queueClassifierAnswer(text: string): void {
  overrideQueue.push(text)
}

/** Test-only: how many queued classifier answers are still waiting. */
export function classifierQueueLength(): number {
  return overrideQueue.length
}

/** Assistant text of a converted history (text parts joined; user text ignored). */
export function assistantTextOf(history: readonly unknown[]): string {
  const out: string[] = []
  for (const entry of history ?? []) {
    const rec = entry && typeof entry === "object" ? (entry as Record<string, unknown>) : undefined
    if (!rec || rec.role !== "assistant") continue
    const parts = Array.isArray(rec.parts) ? rec.parts : []
    for (const part of parts) {
      const p = part && typeof part === "object" ? (part as Record<string, unknown>) : undefined
      if (p?.type === "text" && typeof p.text === "string") out.push(p.text)
    }
    if (out.length === 0 && typeof rec.text === "string") out.push(rec.text)
  }
  return out.join("\n")
}

/**
 * Consumes bridge events of live classifier sessions: their permission and
 * question requests are rejected (never approved, never shown) and every
 * other event of the judge session is swallowed so it cannot leak into a
 * transcript, a card or a queue. Returns `true` when consumed.
 */
export function consumeClassifierEvent(
  ev: BridgeEvent,
  bridge: () => ClassifierBridge | undefined,
  log: (message: string) => void,
): boolean {
  const sessionID =
    ev.kind === "permission" || ev.kind === "question"
      ? ev.request.sessionID
      : "sessionID" in ev
        ? (ev as { sessionID?: string }).sessionID
        : undefined
  if (!sessionID || !liveClassifierSessions.has(sessionID)) {
    // A leftover classifier session after a crash keeps the `[auto]` title
    // but is no longer in the live set: a bare sessionID cannot prove it
    // here, so the title-bearing listing path
    // (`cleanupClassifierSessions`, on connect) deletes it; an event that
    // still arrives for it is simply not consumed as a classifier event.
    return false
  }
  if (ev.kind === "permission") {
    const request = ev.request
    void (async () => {
      try {
        await bridge()?.replyPermission(request.sessionID, request.id, "reject")
      } catch (err) {
        log(`[auto] recusar permissão do classificador falhou: ${err instanceof Error ? err.message : String(err)}`)
      }
    })()
  } else if (ev.kind === "question" && bridge()?.rejectQuestion) {
    void bridge()?.rejectQuestion?.(ev.request.id).catch((err: unknown) => {
      log(`[auto] recusar pergunta do classificador falhou: ${err instanceof Error ? err.message : String(err)}`)
    })
  }
  return true
}

/**
 * Deletes a classifier session and only THEN removes it from the live
 * set (review B3): while `deleteSession` is still in flight, late
 * events of the session must still be consumed as classifier events,
 * never leaked into a card/transcript. `abortFirst` (every path that
 * did not end normally) stops the judge before the delete. Best
 * effort throughout: a leftover keeps the `[auto]` marker and is
 * cleaned on activation like the `[btw]` forks.
 */
async function deleteClassifierSession(
  bridge: ClassifierBridge,
  tempID: string,
  abortFirst: boolean,
): Promise<void> {
  if (abortFirst) {
    try {
      await bridge.abort(tempID)
    } catch {
      // Already gone or server down: deletion below is best effort too.
    }
  }
  try {
    await bridge.deleteSession(tempID)
  } catch {
    // Leftover with the `[auto]` marker: hidden from lists, cleaned on
    // activation like the `[btw]` forks.
  } finally {
    liveClassifierSessions.delete(tempID)
  }
}

/**
 * Judges one permission request with a fresh temporary session. Always
 * resolves: any failure, timeout or unparsable answer is `ask`. The
 * WHOLE job (create + prompt + read) races ONE timer (review B1): a
 * bridge call that never resolves cannot hang the request past the
 * budget, and a session created after the timeout is deleted too. The
 * session is deleted in `finally`; every path that did not end
 * normally aborts it first (B3).
 */
export async function classifyPermission(args: ClassifyArgs): Promise<ClassifierAnswer> {
  const queued = overrideQueue.shift()
  if (queued !== undefined) {
    return parseClassifierAnswer(queued)
  }
  if (override !== undefined) {
    return parseClassifierAnswer(override.text)
  }
  const { bridge, request } = args
  const timeoutMs = args.timeoutMs ?? CLASSIFIER_TIMEOUT_MS
  const messages = (args.recentUserMessages ?? [])
    .filter((m) => typeof m === "string" && m.trim() !== "")
    .slice(-CLASSIFIER_MESSAGES_MAX)
    .map((m) => m.slice(0, CLASSIFIER_MESSAGE_MAX))
  const prompt = buildClassifierPrompt({
    type: request.type,
    title: request.title,
    patterns: request.patterns ?? [],
    command: request.command,
    filepath: request.filepath,
    cwd: args.cwd,
    recentUserMessages: messages,
    nonce: args.nonce,
  })
  let tempID: string | undefined
  let finishedNormally = false
  let timedOut = false
  const job = (async (): Promise<ClassifierAnswer> => {
    tempID = await bridge.createSession(`${CLASSIFIER_MARKER} ${request.type}`)
    liveClassifierSessions.add(tempID)
    // The budget ended while the session was being created: send nothing.
    if (timedOut) return { decision: "ask" }
    await bridge.prompt(tempID, {
      parts: [{ type: "text", text: prompt }],
      providerID: args.providerID,
      modelID: args.modelID,
      agent: "plan",
      tools: { "*": false },
    })
    // Wait like the commit session (`waitForCommitText`): plain-text answers
    // are only trusted once the turn is over (`idle` after `busy`), so a
    // half-streamed answer is never parsed as the verdict.
    // Review B2: a fast model can finish BEFORE the first poll, so
    // `busy` is never seen. In that case the same non-empty text in 3
    // consecutive idle reads is accepted too — the stability check
    // replaces the busy sighting, so a half-streamed answer still
    // cannot settle (it changes between reads).
    let seenBusy = false
    let emptyIdlePolls = 0
    let stableText: string | undefined
    let stableIdlePolls = 0
    const startedAt = Date.now()
    while (!timedOut) {
      const status = await bridge.getStatus(tempID)
      if (status === "busy") {
        seenBusy = true
        emptyIdlePolls = 0
        stableText = undefined
        stableIdlePolls = 0
      } else {
        const text = assistantTextOf(await bridge.history(tempID))
        if (text.trim() !== "") {
          if (seenBusy) {
            finishedNormally = true
            return parseClassifierAnswer(text)
          }
          if (text === stableText) {
            stableIdlePolls++
          } else {
            stableText = text
            stableIdlePolls = 1
          }
          if (stableIdlePolls >= 3) {
            finishedNormally = true
            return parseClassifierAnswer(text)
          }
        } else if (seenBusy || Date.now() - startedAt > 15_000) {
          emptyIdlePolls++
          stableText = undefined
          stableIdlePolls = 0
          if (emptyIdlePolls >= 3) {
            finishedNormally = true
            return { decision: "ask" }
          }
        }
      }
      await new Promise((resolve) => {
        const t = setTimeout(resolve, 250)
        // A lost race (timeout) must not hold the process open on this sleep.
        if (typeof t === "object" && t !== null && "unref" in t) (t as { unref: () => void }).unref()
      })
    }
    return { decision: "ask" }
  })()
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<"__timeout__">((resolve) => {
    timer = setTimeout(() => resolve("__timeout__"), timeoutMs)
    if (typeof timer === "object" && timer !== null && "unref" in timer) {
      ;(timer as { unref: () => void }).unref()
    }
  })
  try {
    const raced = await Promise.race([job, timeout])
    if (timer) clearTimeout(timer)
    if (raced === "__timeout__") {
      timedOut = true
      // `createSession` may still be pending: delete a session that it
      // creates later. A session known now is deleted in `finally`.
      if (!tempID) {
        void job
          .catch(() => undefined)
          .then(() => (tempID ? deleteClassifierSession(bridge, tempID, true) : undefined))
      }
      return { decision: "ask" }
    }
    return raced
  } catch {
    if (timer) clearTimeout(timer)
    return { decision: "ask" }
  } finally {
    if (timer) clearTimeout(timer)
    // Not awaited: the verdict (or the card) must not wait for an abort or
    // a delete that a hung server never answers. The id stays in the live
    // set until the delete settles, so late events are still consumed.
    if (tempID) void deleteClassifierSession(bridge, tempID, !finishedNormally)
  }
}

/**
 * Crash cleanup (T65): deletes leftover classifier sessions on the server
 * (title with the `[auto]` marker) — e.g. after a crash where `finally`
 * never ran. Called on activation, once per connection. Best effort.
 */
export async function cleanupClassifierSessions(
  bridge: Pick<ClassifierBridge, "createSession"> & {
    listSessions(): Promise<Array<{ id: string; title: string }>>
    deleteSession(sessionID: string): Promise<void>
  },
  log: (message: string) => void,
): Promise<number> {
  let deleted = 0
  try {
    const sessions = await bridge.listSessions()
    for (const s of sessions) {
      if (!isClassifierSession(s.title) || liveClassifierSessions.has(s.id)) continue
      try {
        await bridge.deleteSession(s.id)
        deleted++
      } catch (err) {
        log(`[auto] limpar sessão do classificador antiga ${s.id} falhou: ${err instanceof Error ? err.message : String(err)}`)
      }
    }
    if (deleted > 0) log(`[auto] ${deleted} sessão(ões) de classificador antiga(s) apagada(s).`)
  } catch (err) {
    log(`[auto] limpeza de sessões do classificador falhou: ${err instanceof Error ? err.message : String(err)}`)
  }
  return deleted
}
