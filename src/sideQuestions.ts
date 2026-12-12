/**
 * Side questions (`/btw`, T59): the VS Code-side owner of one fork session
 * per conversation. The pure question/prompt/title logic lives in
 * `src/core/sideQuestions.ts`; this file only drives the bridge:
 *
 * - forks the whole current session with `bridge.forkSession(sid)` (no
 *   `messageID`, so the fork copies what is already stored) and renames it
 *   with the `[btw]` marker title, so the session list, the retention
 *   pruning and the crash cleanup on activation can recognise it;
 * - sends the question to the fork with the same model and the read-only
 *   `plan` agent, without touching the main session in any way (no
 *   message, no revert, no abort) — it works while the main turn is busy;
 * - consumes the fork's bridge events itself (text/reasoning parts, deltas,
 *   status, errors, permissions and questions) and forwards a compact
 *   snapshot stream to the webview card. Fork events must never reach the
 *   main transcript, the queue, the inline diff or the permission cards
 *   of the main session, so the runtime hooks `onEvent` before any routing;
 * - deletes the fork when the card is dismissed, when a new `/btw` replaces
 *   it, when the send fails, and on `dispose` (conversation closed /
 *   extension deactivation). Permission and question requests of the fork
 *   are rejected automatically (the `plan` agent is read-only) and noted
 *   in the card.
 */
import type { BridgeEvent, IOpencodeBridge, PromptPart } from "./bridgeTypes"
import {
  SIDE_QUESTION_AGENT,
  buildSideQuestionPrompt,
  cleanSideQuestion,
  isSideQuestionSession,
  parseBtwArgs,
  sideQuestionTitle,
} from "./core/sideQuestions"
import type { AgentName } from "./protocol"

/** Snapshot of the side card sent to the webview (mirrors `UiSideQuestion` in `src/protocol.ts`). */
export interface SideQuestionSnapshot {
  state: "busy" | "done" | "error"
  question: string
  text: string
  reasoning?: string
  error?: string
  /**
   * Set when the fork asked for a permission or a question and it was
   * rejected automatically (read-only `plan` agent); the card says so.
   */
  autoRejected?: string
}

/** Minimal bridge surface the owner needs (a subset of `IOpencodeBridge`, easy to fake in tests). */
export interface SideQuestionBridge {
  forkSession(sessionID: string, messageID?: string): Promise<string>
  renameSession?(sessionID: string, title: string): Promise<void>
  deleteSession(sessionID: string): Promise<void>
  prompt(sessionID: string, args: {
    parts: PromptPart[]
    providerID: string
    modelID: string
    agent: AgentName
    variant?: string
  }): Promise<void>
  replyPermission(sessionID: string, permissionID: string, response: "reject"): Promise<void>
  rejectQuestion?(questionID: string): Promise<void>
  listSessions(): Promise<Array<{ id: string; title: string }>>
  /** Messages already in the fork (copied from the main session): their parts never enter the card. */
  history?(sessionID: string): Promise<readonly unknown[]>
}

export interface SideQuestionDeps {
  /** Posts a snapshot to this conversation's webview. */
  post: (snap: SideQuestionSnapshot) => void
  /** Logs to the output channel (already prefixed by the caller). */
  log: (message: string) => void
  /** Bridge of the current connection, for the auto-reject replies. */
  bridge: () => SideQuestionBridge | undefined
}

interface ActiveSide {
  forkID: string
  question: string
  /** Text parts joined in arrival order (`part` snapshots replace, `delta` appends). */
  textByPart: Map<string, string>
  reasoningByPart: Map<string, string>
  done: boolean
  error?: string
  autoRejected?: string
  /** False until the question is sent: every part before that is a copy of the main session. */
  accepting: boolean
  /** Ids of the messages the fork copied from the main session. */
  copied: Set<string>
}

/** Session id that owns an event, in the shape `onEvent` always used. */
function eventSessionID(ev: BridgeEvent): string | undefined {
  if (ev.kind === "permission" || ev.kind === "question") return ev.request.sessionID
  if (ev.kind === "disconnected" || ev.kind === "connected") return undefined
  return ev.sessionID
}

function joinParts(map: Map<string, string>): string {
  return [...map.values()].filter((t) => t.trim() !== "").join("\n\n")
}

/**
 * Owns the (at most one) side-question fork of a conversation. Created by
 * the conversation controller; the runtime calls `onEvent` for every
 * bridge event before routing, and the controller disposes it when the
 * conversation closes.
 */
export class SideQuestionOwner {
  private active: ActiveSide | undefined
  private disposed = false
  /** Guards the auto-reject stamps so each request is answered once. */
  private readonly rejectedRequests = new Set<string>()
  /** The bridge of the in-flight ask, to ignore late answers after a restart/dispose. */
  private generation = 0

  constructor(private readonly deps: SideQuestionDeps) {}

  /** The fork session id of the card currently shown, if any. */
  get forkSessionID(): string | undefined {
    return this.active?.forkID
  }

  /**
   * Asks a side question: deletes the previous fork (a new `/btw` replaces
   * the card), forks the whole current session, renames it with the marker
   * title and sends the question with the same model and the `plan` agent.
   * Works while the main session is busy — the fork copies what is already
   * stored and the main turn is neither blocked nor aborted. Any failure
   * deletes the fork and reports the error in the card.
   */
  async ask(args: {
    bridge: SideQuestionBridge
    mainSessionID: string
    question: string
    providerID: string
    modelID: string
    variant?: string
  }): Promise<SideQuestionSnapshot> {
    const parsed = parseBtwArgs(args.question)
    if (parsed.kind !== "question") {
      const snap: SideQuestionSnapshot = {
        state: "error",
        question: cleanSideQuestion(args.question) ?? "",
        text: "",
        error:
          parsed.kind === "too-long"
            ? "Pergunta demasiado longa (máximo 8000 caracteres)."
            : "Escreve uma pergunta depois de /btw.",
      }
      this.deps.post(snap)
      return snap
    }
    const question = parsed.question
    const title = sideQuestionTitle(question)
    // A new /btw replaces the card: the previous fork goes away first.
    // `dismiss` bumps the generation, so take ours only after it.
    await this.dismiss(args.bridge)
    const gen = ++this.generation
    if (this.disposed || gen !== this.generation) {
      return this.snapshot(question, "error", "A pergunta lateral foi cancelada.")
    }
    let forkID: string | undefined
    try {
      forkID = await args.bridge.forkSession(args.mainSessionID)
      this.active = {
        forkID,
        question,
        textByPart: new Map(),
        reasoningByPart: new Map(),
        done: false,
        accepting: false,
        copied: new Set(),
      }
      // Marker title: recognisable by the session list filter, the
      // retention pruning and the crash cleanup on activation. Best
      // effort — a missed rename only costs the cleanup miss.
      if (args.bridge.renameSession) {
        try {
          await args.bridge.renameSession(forkID, title)
        } catch (err) {
          this.deps.log(`[btw] renomear o fork falhou: ${err instanceof Error ? err.message : String(err)}`)
        }
      }
      if (this.disposed || gen !== this.generation || this.active?.forkID !== forkID) {
        throw new Error("A pergunta lateral foi cancelada.")
      }
      // The fork replays the copied messages as part events: remember their
      // ids so only the answer to this question reaches the card.
      if (args.bridge.history) {
        try {
          for (const m of await args.bridge.history(forkID)) {
            const rec = m && typeof m === "object" ? (m as { id?: unknown; parts?: unknown }) : undefined
            if (typeof rec?.id === "string") this.active.copied.add(rec.id)
            // Assistant entries have no id: their parts carry the message id.
            for (const part of Array.isArray(rec?.parts) ? rec.parts : []) {
              const mid = part && typeof part === "object" ? (part as { messageID?: unknown }).messageID : undefined
              if (typeof mid === "string") this.active.copied.add(mid)
            }
          }
        } catch (err) {
          this.deps.log(`[btw] ler o histórico do fork falhou: ${err instanceof Error ? err.message : String(err)}`)
        }
      }
      if (this.disposed || gen !== this.generation || this.active?.forkID !== forkID) {
        throw new Error("A pergunta lateral foi cancelada.")
      }
      this.active.accepting = true
      this.emit()
      const promptText = buildSideQuestionPrompt(question)
      if (!promptText) throw new Error("Escreve uma pergunta depois de /btw.")
      await args.bridge.prompt(forkID, {
        parts: [{ type: "text", text: promptText }],
        providerID: args.providerID,
        modelID: args.modelID,
        agent: SIDE_QUESTION_AGENT,
        ...(args.variant ? { variant: args.variant } : {}),
      })
      return this.snapshot(question, this.active.done ? "done" : "busy")
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      this.deps.log(`[btw] pergunta lateral falhou: ${message}`)
      // The send failed: the fork must go away (T59).
      const gone = forkID ?? this.active?.forkID
      this.active = undefined
      if (gone) {
        try {
          await args.bridge.deleteSession(gone)
        } catch {
          // Already gone (or the server is down): the activation cleanup
          // deletes leftovers by marker title.
        }
      }
      const snap: SideQuestionSnapshot = {
        state: "error",
        question,
        text: forkID ? "" : "",
        error: message,
      }
      this.deps.post(snap)
      return snap
    }
  }

  /**
   * Dismisses the card: deletes the fork and forgets it. Idempotent and
   * safe with no active card; a failure to delete is only logged (the
   * activation cleanup catches leftovers by marker title).
   */
  async dismiss(bridge?: Pick<SideQuestionBridge, "deleteSession">): Promise<void> {
    const active = this.active
    this.active = undefined
    this.generation++
    if (!active) return
    if (!bridge) return
    try {
      await bridge.deleteSession(active.forkID)
    } catch (err) {
      this.deps.log(
        `[btw] apagar o fork ${active.forkID} ao fechar falhou: ${err instanceof Error ? err.message : String(err)}`,
      )
    }
  }

  /**
   * Closes the card (conversation/window closes, extension deactivates):
   * the fork is deleted. Synchronous entry point for `dispose()`: the
   * deletion is fired and forgotten (the bridge may already be going
   * away); a leftover is caught by the activation cleanup.
   */
  dispose(bridge?: Pick<SideQuestionBridge, "deleteSession">): void {
    this.disposed = true
    void this.dismiss(bridge)
  }

  /**
   * Bridge events of the fork session. Returns `true` when the event was
   * consumed by the card (the caller must not route it any further).
   * Events of any other session return `false` untouched. Repeated
   * `idle`/`error` events are handled idempotently.
   */
  onEvent(ev: BridgeEvent): boolean {
    const active = this.active
    if (!active || this.disposed) return false
    const sid = eventSessionID(ev)
    if (sid !== active.forkID) {
      // A permission/question resolution without session that belongs to a
      // request we auto-rejected: consume it so it cannot leak either.
      if (
        (ev.kind === "permissionResolved" && this.rejectedRequests.has(ev.permissionID)) ||
        (ev.kind === "questionResolved" && this.rejectedRequests.has(ev.questionID))
      ) {
        return true
      }
      return false
    }
    switch (ev.kind) {
      case "part": {
        if (!active.accepting || active.copied.has(ev.part.messageID)) return true
        const part = ev.part
        if (part.type === "text") active.textByPart.set(part.id, part.text || "")
        else if (part.type === "reasoning") active.reasoningByPart.set(part.id, part.text || "")
        else return true // tool/step-finish/patch parts never enter the card
        this.emit()
        return true
      }
      case "delta": {
        if (!active.accepting || active.copied.has(ev.messageID)) return true
        const map = ev.partType === "reasoning" ? active.reasoningByPart : active.textByPart
        map.set(ev.partID, (map.get(ev.partID) ?? "") + ev.delta)
        this.emit()
        return true
      }
      case "status": {
        if (ev.state === "idle") {
          if (!active.done) {
            active.done = true
            this.emit()
          }
        } else {
          active.done = false
        }
        return true
      }
      case "error": {
        if (ev.aborted) return true
        this.finishWithError(active, ev.message)
        return true
      }
      case "permission": {
        const request = ev.request
        if (this.rejectedRequests.has(request.id)) return true
        this.rejectedRequests.add(request.id)
        active.autoRejected = "Permissão recusada automaticamente: a pergunta lateral usa o agente plan, só de leitura."
        this.emit()
        void this.rejectPermission(request.sessionID, request.id)
        return true
      }
      case "question": {
        const request = ev.request
        if (this.rejectedRequests.has(request.id)) return true
        this.rejectedRequests.add(request.id)
        active.autoRejected = "Pergunta recusada automaticamente: a pergunta lateral usa o agente plan, só de leitura."
        this.emit()
        void this.rejectQuestion(request.id)
        return true
      }
      case "userMessage":
      case "todos":
      case "diff":
        return true // fork bookkeeping never reaches the main transcript
      case "permissionResolved":
      case "questionResolved":
        return true
      default:
        return true
    }
  }

  private async rejectPermission(sessionID: string, permissionID: string): Promise<void> {
    const bridge = this.deps.bridge()
    if (!bridge) return
    try {
      await bridge.replyPermission(sessionID, permissionID, "reject")
    } catch (err) {
      this.deps.log(
        `[btw] recusar permissão ${permissionID} falhou: ${err instanceof Error ? err.message : String(err)}`,
      )
    }
  }

  private async rejectQuestion(questionID: string): Promise<void> {
    const bridge = this.deps.bridge()
    if (!bridge?.rejectQuestion) return
    try {
      await bridge.rejectQuestion(questionID)
    } catch (err) {
      this.deps.log(`[btw] recusar pergunta ${questionID} falhou: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  private finishWithError(active: ActiveSide, message: string): void {
    if (active.error === message) return
    active.error = message
    active.done = true
    this.emit()
  }

  private emit(): void {
    const active = this.active
    if (!active) return
    const snap = this.snapshot(
      active.question,
      active.error ? "error" : active.done ? "done" : "busy",
      active.error,
    )
    this.deps.post(snap)
  }

  private snapshot(question: string, state: SideQuestionSnapshot["state"], error?: string): SideQuestionSnapshot {
    const active = this.active
    const text = active ? joinParts(active.textByPart) : ""
    const reasoning = active ? joinParts(active.reasoningByPart) : ""
    const snap: SideQuestionSnapshot = { state, question, text }
    if (reasoning) snap.reasoning = reasoning
    if (error !== undefined) snap.error = error
    else if (active?.error) snap.error = active.error
    if (active?.autoRejected) snap.autoRejected = active.autoRejected
    return snap
  }

}

/**
 * Crash cleanup (T59): deletes every leftover side-question fork on the
 * server (title with the `[btw]` marker) — e.g. after a crash or a forced
 * quit where `dispose` never ran. Called on activation, once the first
 * connection exists. Best effort: a failure is logged, never thrown.
 */
export async function cleanupSideQuestionSessions(
  bridge: Pick<SideQuestionBridge, "listSessions" | "deleteSession">,
  log: (message: string) => void,
  keep: ReadonlySet<string> = new Set(),
): Promise<number> {
  let deleted = 0
  try {
    const sessions = await bridge.listSessions()
    for (const s of sessions) {
      if (!isSideQuestionSession(s.title) || keep.has(s.id)) continue
      try {
        await bridge.deleteSession(s.id)
        deleted++
      } catch (err) {
        log(`[btw] limpar fork antigo ${s.id} falhou: ${err instanceof Error ? err.message : String(err)}`)
      }
    }
    if (deleted > 0) log(`[btw] ${deleted} fork(s) de pergunta lateral antigo(s) apagado(s).`)
  } catch (err) {
    log(`[btw] limpeza de forks antigos falhou: ${err instanceof Error ? err.message : String(err)}`)
  }
  return deleted
}
