/**
 * Dictation controller state machine (T71, no `vscode` import, Node-testable).
 *
 * Extracted from `src/voice.ts` so `node --test` can drive it with fake
 * deps: every vscode interaction (event subscriptions included) is a
 * `DictationDeps` entry over structural document/editor shapes.
 * `src/voice.ts` keeps only the production vscode adapter
 * (`vscodeDictationDeps`) and re-exports these types/class.
 */
import {
  DICTATION_START_COMMAND,
  DICTATION_STOP_COMMAND,
  dictationDeadline,
  dictationShouldStop,
  type DictationTiming,
} from "./voice.ts"

/** Structural text document the controller needs (`DictationDocument` shape). */
export interface DictationDocument {
  uri: { toString(): string }
  isClosed: boolean
  lineCount: number
  getText(): string
}

/** Structural text editor the controller needs (`DictationEditor` shape). */
export interface DictationEditor {
  document: DictationDocument
}

/** The conversation that started a dictation: where the text goes and how to reach it. */
export interface DictationHost {
  /** Posts a message to the starting webview; `false` when the webview is gone. */
  postToWebview(msg: { type: string; [key: string]: unknown }): boolean
  /** Focuses the host conversation's chat (sidebar or editor tab). */
  focus(): Promise<void>
  /** Whether this conversation was disposed meanwhile. */
  isDisposed(): boolean
  /**
   * `true` when the host is an editor-tab chat: the untitled dictation
   * document must open BESIDE it (same column would hide the panel).
   */
  beside?: boolean
}

/** Dictation state snapshot for the starting webview (the mic button never guesses). */
export interface DictationState {
  recording: boolean
  /** The error that stopped the dictation, pt-PT; absent on a clean stop. */
  error?: string
}

/** Runs a VS Code command (the dictation start/stop) — injectable for tests. */
export type ExecuteCommandFn = (command: string, ...args: unknown[]) => Promise<unknown>

/** A minimal disposable subscription (the `vscode` events, fakeable). */
export interface FakeDisposable {
  dispose(): void
}

/** What the controller needs from its surroundings (fakeable in tests). */
export interface DictationDeps {
  /** Is the Speech extension installed? (`getExtension` in production). */
  speechExtensionInstalled(): boolean
  /** Runs the dictation start/stop commands. */
  executeCommand: ExecuteCommandFn
  /** Opens the untitled dictation document in an editor. */
  openUntitled(beside: boolean): Promise<DictationEditor>
  /**
   * Empties `document` and closes its tab when empty. Returns `true`
   * when the document is gone (or was already closed); `false` when
   * it was left open because it could not be emptied (never a dialog,
   * never lost text). Never reopens a closed document.
   */
  closeDocument(document: DictationDocument): Promise<boolean>
  /** Clipboard fallback when the starting webview is gone. */
  writeClipboard(text: string): Promise<void>
  /** pt-PT information/error messages (`showInformationMessage`/`showErrorMessage`). */
  showInfo(message: string, ...items: string[]): Promise<string | undefined>
  showError(message: string): Promise<void>
  /** Opens the Speech extension page for the user to install from (never installs). */
  openExtensionPage(): Promise<void>
  /** Logs a line to the output channel. */
  log(line: string): void
  /** Poll interval for the silence stop (ms). */
  pollMs?: number
  /** The active text editor now, or `undefined` (re-read after the left-delay). */
  activeEditorDocument(): DictationDocument | undefined
  /** Subscribes to active-editor changes; returns a disposable. */
  onDidChangeActiveTextEditor(
    listener: (editor: DictationEditor | undefined) => void,
  ): FakeDisposable
  /** Subscribes to document closes; returns a disposable. */
  onDidCloseTextDocument(listener: (document: DictationDocument) => void): FakeDisposable
  /** Subscribes to document text changes; returns a disposable. */
  onDidChangeTextDocument(
    listener: (event: { document: DictationDocument }) => void,
  ): FakeDisposable
  /** Timer seam (fakeable in tests): one-shot timeout. */
  setTimeout(fn: () => void, ms: number): unknown
  clearTimeout(handle: unknown): void
  /** Timer seam (fakeable in tests): repeating interval. */
  setInterval(fn: () => void, ms: number): unknown
  clearInterval(handle: unknown): void
  /** Epoch ms now (fakeable in tests). */
  now(): number
}

/** Active dictation state (at most one in the whole extension). */
interface ActiveDictation {
  host: DictationHost
  document?: DictationDocument
  timing: DictationTiming
  /** A stop is already running (second request ignored). */
  stopping: boolean
  /** The reserved slot is held only by the install notice (no document yet). */
  noticeOnly?: boolean
}

const ERROR_START = "Não foi possível iniciar o ditado por voz."
const ERROR_STOP = "Não foi possível parar o ditado por voz."
const ERROR_LEFT_OPEN =
  "O texto do ditado ficou num documento sem título que não foi possível fechar; guarda-o ou apaga-o manualmente."
const NOTICE_INSTALL =
  "Para ditar por voz, instala a extensão de voz do VS Code (Speech)."
const NOTICE_CLIPBOARD_OK =
  "A conversa fechou durante o ditado: o texto foi para o clipboard."
const NOTICE_CLIPBOARD_FAIL =
  "A conversa fechou durante o ditado e não deu para pôr o texto no clipboard: o texto ficou no documento sem título."
/** Action offered by the install notice (the ONLY way the page opens). */
export const INSTALL_ACTION = "Instalar"

/** Delay before deciding the user really left the dictation document (ms). */
export const LEFT_DECIDE_DELAY_MS = 150
/** Silence after the stop command before reading the text (ms). */
export const SETTLE_QUIET_MS = 300
/** Hard cap on the settle wait after the stop command (ms). */
export const SETTLE_MAX_MS = 1500
/** Poll for the settle wait (ms). */
const SETTLE_POLL_MS = 50


export class DictationController {
  private active: ActiveDictation | undefined
  private poll: unknown
  private leftTimer: unknown
  private disposables: FakeDisposable[] = []
  private disposed = false

  private readonly deps: DictationDeps

  constructor(deps: DictationDeps) {
    this.deps = deps
    this.disposables.push(
      // Leaving the dictation document stops the dictation. The event
      // also fires with `undefined` while editors change, so decide
      // after a short delay by looking at the active editor THEN —
      // and only if this same dictation is still active.
      deps.onDidChangeActiveTextEditor((editor) => {
        const a = this.active
        if (!a || a.stopping || !a.document) return
        if (editor && editor.document === a.document) return
        this.scheduleLeftCheck(a)
      }),
      // Closing the document so does too — but the event also fires
      // when a document's language changes, so count it as a close
      // only when `document.isClosed` after a tick.
      deps.onDidCloseTextDocument((document) => {
        const a = this.active
        if (!a || a.stopping || !a.document || document !== a.document) return
        void this.afterCloseTick(a)
      }),
      deps.onDidChangeTextDocument((event) => {
        const a = this.active
        if (!a || a.stopping || !a.document) return
        if (event.document !== a.document) return
        const now = this.deps.now()
        if (event.document.getText().trim() !== "") {
          if (a.timing.firstTextAt === undefined) a.timing.firstTextAt = now
          a.timing.lastChangeAt = now
        }
      }),
    )
  }

  /** Is a dictation recording right now (any conversation)? */
  get recording(): boolean {
    return this.active !== undefined && !this.active.noticeOnly
  }

  /** The host that started the active dictation, when any. */
  get owner(): DictationHost | undefined {
    return this.active?.host
  }

  /**
   * Mic button / palette toggle for `host`. With `want` (the webview
   * sends the state its button shows) the extension starts only when
   * asked to start and stops only when asked to stop — a stop request
   * with nothing active (or owned by another conversation) does
   * nothing. Without `want` (the palette command) it toggles. A
   * dictation owned by another conversation gets an info notice (one
   * at a time); a request while a stop is running is ignored.
   */
  async toggle(host: DictationHost, want?: boolean): Promise<void> {
    if (this.disposed) return
    // Only an install notice is pending: this click starts over (the
    // user may have installed the extension in the meantime).
    if (this.active?.noticeOnly) this.active = undefined
    const current = this.active
    if (want === undefined) {
      // Palette toggle: no button state to trust, just toggle.
      if (current) {
        if (current.host !== host) {
          void this.deps.showInfo("Já está um ditado a decorrer noutra conversa.")
          return
        }
        if (current.stopping) return
        await this.stop("click")
        return
      }
      await this.start(host)
      return
    }
    if (want) {
      if (current) {
        if (current.host !== host) {
          void this.deps.showInfo("Já está um ditado a decorrer noutra conversa.")
        }
        return
      }
      await this.start(host)
      return
    }
    // Explicit stop request.
    if (!current || current.host !== host || current.stopping) return
    await this.stop("click")
  }

  /**
   * Starts a dictation for `host` (Speech extension gate first). The
   * slot is reserved BEFORE the first await — including while the
   * install notice is unanswered — so two quick clicks cannot open
   * two documents. An unanswered notice never blocks: `toggle` drops
   * its reservation (VS Code replaces an identical notification).
   */
  async start(host: DictationHost): Promise<void> {
    if (this.active || this.disposed) return
    const reserved: ActiveDictation = {
      host,
      timing: { startedAt: this.deps.now() },
      stopping: false,
      noticeOnly: true,
    }
    this.active = reserved
    if (!this.deps.speechExtensionInstalled()) {
      // Never install silently, never run the commands: offer the
      // page, and only that choice opens it.
      try {
        const choice = await this.deps.showInfo(NOTICE_INSTALL, INSTALL_ACTION)
        if (choice === INSTALL_ACTION) await this.deps.openExtensionPage()
      } catch (err) {
        this.deps.log(`[voice] aviso de instalação falhou: ${errorText(err)}`)
      } finally {
        if (this.active === reserved) this.active = undefined
      }
      return
    }
    reserved.noticeOnly = false
    let document: DictationDocument
    try {
      const editor = await this.deps.openUntitled(host.beside === true)
      document = editor.document
    } catch (err) {
      this.deps.log(`[voice] abrir o documento de ditado falhou: ${errorText(err)}`)
      if (this.active === reserved) this.active = undefined
      this.reportError(host, ERROR_START)
      return
    }
    if (this.active !== reserved || this.disposed) {
      // Stopped (or disposed) while the document was opening: nothing
      // owns it — close it quietly and never start the microphone.
      await this.closeQuietly(document)
      return
    }
    reserved.document = document
    reserved.timing.startedAt = this.deps.now()
    this.notify(host, { recording: true })
    this.startPoll()
    try {
      await this.deps.executeCommand(DICTATION_START_COMMAND)
    } catch (err) {
      this.deps.log(`[voice] iniciar o ditado falhou: ${errorText(err)}`)
      await this.stop("error", ERROR_START)
      return
    }
    // The user may have pressed stop (or the controller was disposed)
    // while the start command was still running: if this dictation
    // is not the active one any more, run the stop command so the
    // microphone does not stay on with no document. Delivery then
    // goes through `stop`/`dispose`, never lost.
    if (this.active !== reserved) {
      await this.stopQuietly(document)
    }
  }

  /**
   * Stops the active dictation owned by `host`: stop command, settle
   * wait, read the text, deliver it to the starting webview (or the
   * clipboard when gone — leaving the document open when even that
   * fails), empty and close only this document when empty, and
   * refocus the chat (never on a disposed host). `reason` says what
   * ended it ("click" | "silence" | "left" | "closed"); `error` is
   * the pt-PT error shown in the chat (and logged) on failure.
   * Errors surface ONCE: in the webview when it exists, otherwise
   * with `showErrorMessage`.
   */
  async stop(
    reason: "click" | "silence" | "left" | "closed" | "error",
    error?: string,
  ): Promise<void> {
    const current = this.active
    if (!current || current.stopping) return
    current.stopping = true
    this.stopPoll()
    this.clearLeftTimer()
    const { host, document } = current
    let text = ""
    let stopError = error
    if (document) {
      try {
        await this.deps.executeCommand(DICTATION_STOP_COMMAND)
      } catch (err) {
        this.deps.log(`[voice] parar o ditado falhou: ${errorText(err)}`)
        stopError ??= ERROR_STOP
      }
      text = await this.readSettledText(document)
    }
    const trimmed = text.trim()
    if (this.active === current) this.active = undefined
    const notified = this.notify(host, { recording: false, ...(stopError ? { error: stopError } : {}) })
    if (stopError) {
      // The `dictationState` message carries the error: a popup only
      // when that webview is gone, so that it is shown once.
      if (!notified) void this.deps.showError(stopError)
      this.deps.log(`[voice] ditado parado (${reason}): ${stopError}`)
    }
    let closed = true
    if (trimmed !== "") {
      // The words are kept even when the stop command failed: losing
      // dictated text is worse than showing the error next to it.
      const delivered = host.postToWebview({ type: "dictatedText", text: trimmed })
      if (!delivered) {
        try {
          await this.deps.writeClipboard(trimmed)
          this.deps.showInfo(NOTICE_CLIPBOARD_OK)
        } catch (err) {
          this.deps.log(`[voice] texto ditado para o clipboard falhou: ${errorText(err)}`)
          // Say the truth and leave the document open — never claim
          // the text is in the clipboard when it is not.
          closed = false
          this.deps.showInfo(NOTICE_CLIPBOARD_FAIL)
          if (document) await this.reportLeftOpen(host)
        }
      }
    }
    if (!closed) {
      // Clipboard failed: the document stays open with the text.
    } else if (document) {
      closed = await this.closeQuietly(document)
      if (!closed && trimmed !== "") await this.reportLeftOpen(host)
    }
    if (!host.isDisposed()) {
      try {
        await host.focus()
        // Only now the view has the focus: an earlier `input.focus()` in
        // the webview does not bring the caret back to the composer.
        host.postToWebview({ type: "focusComposer" })
      } catch (err) {
        this.deps.log(`[voice] focar o chat após o ditado falhou: ${errorText(err)}`)
      }
    }
  }

  /**
   * Stops a dictation owned by `host` because that conversation is
   * going away (its runtime/conversation dispose). The shared
   * controller keeps running for the others; only this host's
   * dictation ends — with the stop command and the text preserved
   * (clipboard, since the webview is gone). No-op when `host` owns
   * nothing (or a stop is already running).
   */
  async stopForHost(host: DictationHost): Promise<void> {
    const current = this.active
    if (!current || current.host !== host || current.stopping) return
    await this.stop("closed")
  }

  /** Is this URI the document of the running dictation? */
  ownsDocument(uri: string): boolean {
    return this.active?.document?.uri.toString() === uri
  }

  /** Snapshot of the controller for the `dictationState` test command. */
  testState(): { recording: boolean; hasDocument: boolean; uri?: string; text?: string } {
    const a = this.active
    return {
      recording: a !== undefined && !a.noticeOnly,
      hasDocument: a !== undefined && !!a.document,
      ...(a?.document
        ? { uri: a.document.uri.toString(), text: a.document.getText() }
        : {}),
    }
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.stopPoll()
    this.clearLeftTimer()
    for (const d of this.disposables.splice(0)) d.dispose()
    const current = this.active
    this.active = undefined
    if (current) {
      // Never drop dictated text on dispose: run the stop command and
      // put non-empty text in the clipboard before closing.
      void this.finishDisposed(current)
    }
  }

  // ---------- internals ----------

  private async finishDisposed(current: ActiveDictation): Promise<void> {
    const { host, document } = current
    this.notify(host, { recording: false })
    if (!document) return
    try {
      await this.deps.executeCommand(DICTATION_STOP_COMMAND)
    } catch {
      // Quiet: the text is what matters, not the command.
    }
    let text = ""
    try {
      text = document.getText()
    } catch {
      text = ""
    }
    const trimmed = text.trim()
    if (trimmed !== "") {
      const delivered = host.postToWebview({ type: "dictatedText", text: trimmed })
      if (!delivered) {
        try {
          await this.deps.writeClipboard(trimmed)
        } catch (err) {
          this.deps.log(`[voice] texto ditado para o clipboard falhou: ${errorText(err)}`)
          // Leave the document open with the text; never lose it.
          return
        }
      }
    }
    await this.closeQuietly(document)
  }

  private async afterCloseTick(a: ActiveDictation): Promise<void> {
    // One tick: a language change fires this event too, with
    // `isClosed` false right after. Only a truly closed document
    // stops the dictation — and only if this is still the same one.
    await Promise.resolve()
    if (this.active !== a || a.stopping || !a.document) return
    if (!a.document.isClosed) return
    await this.stop("closed")
  }

  private scheduleLeftCheck(a: ActiveDictation): void {
    this.clearLeftTimer()
    this.leftTimer = this.deps.setTimeout(() => {
      this.leftTimer = undefined
      const current = this.active
      if (!current || current !== a || current.stopping || !current.document) return
      const activeDoc = this.deps.activeEditorDocument()
      if (!activeDoc || activeDoc !== current.document) {
        void this.stop("left")
      }
    }, LEFT_DECIDE_DELAY_MS)
  }

  private clearLeftTimer(): void {
    if (this.leftTimer !== undefined) {
      this.deps.clearTimeout(this.leftTimer)
      this.leftTimer = undefined
    }
  }

  /**
   * After the stop command, waits until the text has not changed for
   * {@link SETTLE_QUIET_MS} (at most {@link SETTLE_MAX_MS}): the
   * speech engine can deliver the last words just after stopping.
   */
  private async readSettledText(document: DictationDocument): Promise<string> {
    let text = ""
    try {
      text = document.getText()
    } catch (err) {
      this.deps.log(`[voice] ler o texto ditado falhou: ${errorText(err)}`)
      return ""
    }
    const started = this.deps.now()
    let lastChange = started
    let lastText = text
    while (this.deps.now() - started < SETTLE_MAX_MS) {
      await this.sleepSettle()
      let next = ""
      try {
        next = document.getText()
      } catch {
        return lastText
      }
      const now = this.deps.now()
      if (next !== lastText) {
        lastText = next
        lastChange = now
      }
      if (now - lastChange >= SETTLE_QUIET_MS) break
    }
    return lastText
  }

  private sleepSettle(): Promise<void> {
    return new Promise((resolve) => {
      this.deps.setTimeout(resolve, SETTLE_POLL_MS)
    })
  }

  private async stopQuietly(document: DictationDocument): Promise<void> {
    try {
      await this.deps.executeCommand(DICTATION_STOP_COMMAND)
    } catch {
      // Quiet: the document is what matters, not the command.
    }
    await this.closeQuietly(document)
  }

  private async closeQuietly(document: DictationDocument): Promise<boolean> {
    try {
      return await this.deps.closeDocument(document)
    } catch (err) {
      this.deps.log(`[voice] fechar o documento de ditado falhou: ${errorText(err)}`)
      return false
    }
  }

  /** Posts the state; `false` when the webview is gone. */
  private notify(host: DictationHost, state: DictationState): boolean {
    if (host.isDisposed()) return false
    return host.postToWebview({ type: "dictationState", recording: state.recording, ...(state.error ? { error: state.error } : {}) })
  }

  /** Shows `message` once: in the webview when it exists, else a popup. */
  private reportError(host: DictationHost, message: string): void {
    if (!host.isDisposed() && host.postToWebview({ type: "error", message })) return
    void this.deps.showError(message)
  }

  private async reportLeftOpen(host: DictationHost): Promise<void> {
    this.deps.log(`[voice] ${ERROR_LEFT_OPEN}`)
    if (!host.isDisposed() && host.postToWebview({ type: "error", message: ERROR_LEFT_OPEN })) return
    void this.deps.showError(ERROR_LEFT_OPEN)
  }

  private startPoll(): void {
    this.stopPoll()
    const interval = this.deps.pollMs ?? 250
    const tick = () => {
      const current = this.active
      if (!current || current.stopping) {
        this.stopPoll()
        return
      }
      const now = this.deps.now()
      if (dictationShouldStop(current.timing, now)) {
        void this.stop("silence")
        return
      }
      // Tighten the next tick to land on the deadline (2 s of silence
      // after text, 15 s without any): one timeout, no drift.
      const remaining = dictationDeadline(current.timing) - now
      if (remaining < interval) {
        this.stopPoll()
        this.poll = this.deps.setTimeout(() => {
          const again = this.active
          if (!again || again.stopping) {
            this.stopPoll()
            return
          }
          if (dictationShouldStop(again.timing, this.deps.now())) {
            void this.stop("silence")
            return
          }
          this.startPoll()
        }, Math.max(20, remaining))
        return
      }
    }
    this.poll = this.deps.setInterval(tick, interval)
  }

  private stopPoll(): void {
    if (this.poll !== undefined) {
      this.deps.clearInterval(this.poll)
      this.deps.clearTimeout(this.poll)
      this.poll = undefined
    }
  }
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}
