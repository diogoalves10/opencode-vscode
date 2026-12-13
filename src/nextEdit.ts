/**
 * Next-edit suggestions (T61, VS Code side): after a user edit or an
 * accepted ghost-text completion we ask the completions endpoint for the
 * most likely next edit near the cursor and show it as a gutter arrow
 * plus a ghost diff. Tab jumps to it, Tab again applies it, Esc dismisses.
 *
 * Pure prompt/validation logic lives in `src/core/completions.ts`; this
 * file owns only VS Code state: decorations, the context keys
 * `opencodeChat.nextEditVisible` / `opencodeChat.nextEditAtCursor`, the
 * jump/accept/dismiss commands and the 800 ms debounce. It never fires
 * after its own apply (no request chains, spec n). Every document that
 * could be sent is checked by the completions feature's `canSuggestFor`
 * (spec 1/18): this manager only asks.
 */
import * as vscode from "vscode"
import {
  buildNextEditPrompt,
  parseNextEdit,
  validateNextEdit,
  type ResolvedNextEdit,
} from "./core/completions"

export interface NextEditRequester {
  /** The document guard: same checks as ghost text (spec 1). */
  canSuggest(document: vscode.TextDocument): boolean
  requestNextEdit(
    prompt: { system: string; user: string },
    signal?: AbortSignal,
  ): Promise<string>
}

interface PendingEdit {
  uriKey: string
  version: number
  edit: ResolvedNextEdit
}

const DEBOUNCE_MS = 800
const WINDOW_LINES = 30

export class NextEditManager implements vscode.Disposable {
  private readonly disposables: vscode.Disposable[] = []
  private gutter: vscode.TextEditorDecorationType | undefined
  private ghost: vscode.TextEditorDecorationType | undefined
  private pending: PendingEdit | undefined
  private timer: ReturnType<typeof setTimeout> | undefined
  private generating = 0
  /** In-flight request, aborted when a newer schedule() supersedes it (spec 19). */
  private inflight: AbortController | undefined
  /** True while our own accept() edit is landing: do not re-ask (spec n). */
  private applying = false
  /** Document edited while VS Code still reported it clean, see {@link maybeSchedule}. */
  private editedWhileClean: string | undefined

  /** Called by the completions feature when a ghost completion is accepted. */
  notifyCompletionAccepted(editor: vscode.TextEditor): void {
    if (this.enabled) this.schedule(editor)
  }

  /**
   * Ghost text wins (spec 21): when the provider offers a ghost item for a
   * document, any pending next edit for that document is cleared, and no
   * next edit is shown while the last ghost item is still offered there.
   */
  noteGhostOffered(uriKey: string): void {
    if (this.pending && this.pending.uriKey === uriKey) this.clear()
  }

  constructor(
    ctx: vscode.ExtensionContext,
    private readonly requester: NextEditRequester,
  ) {
    this.gutter = vscode.window.createTextEditorDecorationType({
      gutterIconPath: vscode.Uri.joinPath(ctx.extensionUri, "media", "next-edit.svg"),
      gutterIconSize: "contain",
      overviewRulerColor: new vscode.ThemeColor("editorGutter.modifiedBackground"),
      overviewRulerLane: vscode.OverviewRulerLane.Center,
    })
    this.disposables.push(
      vscode.workspace.onDidChangeTextDocument((e) => {
        if (this.pending && e.document.uri.toString() === this.pending.uriKey) {
          if (e.document.version !== this.pending.version) this.clear()
        }
        if (!this.applying) this.maybeSchedule(e)
      }),
      vscode.window.onDidChangeActiveTextEditor((editor) => {
        if (!editor || !this.pending || editor.document.uri.toString() !== this.pending.uriKey) {
          this.clear()
        }
        this.refreshContextKeys()
      }),
      // The Tab-apply context key must follow the cursor: after a jump,
      // moving away and pressing Tab must not apply from far away (spec 20).
      vscode.window.onDidChangeTextEditorSelection((e) => {
        if (e.textEditor === vscode.window.activeTextEditor) this.refreshContextKeys()
      }),
      vscode.workspace.onDidCloseTextDocument((doc) => {
        if (this.pending && doc.uri.toString() === this.pending.uriKey) this.clear()
      }),
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (e.affectsConfiguration("opencodeChat.completions")) {
          if (!this.enabled) this.clear()
          this.refreshContextKeys()
        }
      }),
      vscode.commands.registerCommand("opencodeChat.nextEditJump", () => this.jump()),
      vscode.commands.registerCommand("opencodeChat.nextEditAccept", () => void this.accept()),
      vscode.commands.registerCommand("opencodeChat.nextEditDismiss", () => this.dismiss()),
    )
  }

  private get enabled(): boolean {
    const cfg = vscode.workspace.getConfiguration("opencodeChat.completions")
    return cfg.get<boolean>("enabled", false) && cfg.get<boolean>("nextEdit", false)
  }

  /**
   * Schedule a next-edit request 800 ms after the last trigger. Every
   * schedule() raises the generation and aborts any in-flight request, so
   * a change while a request is in flight always invalidates it (spec 19).
   */
  schedule(editor: vscode.TextEditor): void {
    if (!this.enabled) return
    ++this.generating
    if (this.inflight) {
      this.inflight.abort()
      this.inflight = undefined
    }
    if (this.timer) clearTimeout(this.timer)
    const gen = this.generating
    this.timer = setTimeout(() => {
      this.timer = undefined
      void this.generate(editor, gen)
    }, DEBOUNCE_MS)
  }

  /**
   * Trigger guard (spec 18): only real user typing in the ACTIVE editor —
   * the document is the active editor's, with content changes, not
   * undo/redo (`reason` undefined), dirty (a disk reload is not), and not
   * our own apply.
   *
   * The first edit of a saved document arrives with `isDirty` still false;
   * a second event, without content changes, then reports it dirty. So that
   * edit is remembered and scheduled by the second event.
   */
  private maybeSchedule(e: vscode.TextDocumentChangeEvent): void {
    if (!this.enabled) return
    if (this.applying) return
    const uriKey = e.document.uri.toString()
    if (e.contentChanges.length === 0) {
      if (!e.document.isDirty || this.editedWhileClean !== uriKey) return
      this.editedWhileClean = undefined
    } else {
      this.editedWhileClean = undefined
      if (e.reason !== undefined) return
      if (!e.document.isDirty) {
        this.editedWhileClean = uriKey
        return
      }
    }
    const active = vscode.window.activeTextEditor
    if (!active || active.document !== e.document) return
    this.schedule(active)
  }

  private async generate(editor: vscode.TextEditor, gen: number): Promise<void> {
    if (!this.enabled || editor.document.isClosed) return
    const doc = editor.document
    // The same guard as ghost text (spec 1): enabled, trusted, workspace,
    // not sensitive, language rules.
    if (!this.requester.canSuggest(doc)) return
    const versionAtRequest = doc.version
    const cursorLine = editor.selection.active.line
    const lo = Math.max(0, cursorLine - WINDOW_LINES)
    const hi = Math.min(doc.lineCount - 1, cursorLine + WINDOW_LINES)
    const lines = Array.from({ length: hi - lo + 1 }, (_, i) => ({
      line: lo + i + 1,
      text: doc.lineAt(lo + i).text,
    }))
    const { system, user } = buildNextEditPrompt({
      lines,
      cursorLine: cursorLine + 1,
      languageId: doc.languageId,
    })
    const controller = new AbortController()
    this.inflight = controller
    let reply: string
    try {
      reply = await this.requester.requestNextEdit({ system, user }, controller.signal)
    } catch {
      return // silently discarded (spec l)
    } finally {
      if (this.inflight === controller) this.inflight = undefined
    }
    // Require the same generation, document version and active editor as
    // at request time (spec 19).
    if (gen !== this.generating || !this.enabled || doc.isClosed) return
    if (doc.version !== versionAtRequest) return
    if (vscode.window.activeTextEditor !== editor) return
    const candidate = parseNextEdit(reply)
    if (!candidate) return
    const docLines = Array.from({ length: doc.lineCount }, (_, i) => doc.lineAt(i).text)
    const resolved = validateNextEdit(candidate, docLines, cursorLine, WINDOW_LINES)
    if (!resolved) return
    this.clear()
    this.pending = {
      uriKey: doc.uri.toString(),
      version: doc.version,
      edit: resolved,
    }
    this.decorate(editor)
    this.refreshContextKeys()
  }

  private decorate(editor: vscode.TextEditor): void {
    const p = this.pending
    if (!p || !this.gutter) return
    const doc = editor.document
    const startLine = p.edit.lineIndex
    const oldCount = p.edit.oldText.replace(/\r\n/g, "\n").split("\n").length
    const endLine = startLine + oldCount - 1
    if (startLine < 0 || endLine >= doc.lineCount) {
      this.clear()
      return
    }
    // Gutter arrow only on the FIRST line of the edit (spec 23).
    const firstLine = new vscode.Range(startLine, 0, startLine, doc.lineAt(startLine).text.length)
    editor.setDecorations(this.gutter, [
      { range: firstLine, hoverMessage: "Próxima edição sugerida (Tab para saltar/aplicar, Esc para dispensar)" },
    ])
    // Ghost diff: the old text struck through on the removed background,
    // the new text after it (cut to 200 chars). A deletion (empty newText)
    // shows only the removed style (spec 23).
    const range = new vscode.Range(startLine, 0, endLine, doc.lineAt(endLine).text.length)
    this.ghost?.dispose()
    const newFlat = p.edit.newText.replace(/\r\n/g, "\n").replace(/\n/g, " ⏎ ")
    const newCut = newFlat.length > 200 ? newFlat.slice(0, 200) : newFlat
    this.ghost = vscode.window.createTextEditorDecorationType({
      textDecoration: "line-through",
      backgroundColor: new vscode.ThemeColor("diffEditor.removedTextBackground"),
      after: newCut
        ? {
            contentText: ` → ${newCut}`,
            fontStyle: "italic",
            color: new vscode.ThemeColor("editorGhostText.foreground"),
          }
        : undefined,
    })
    editor.setDecorations(this.ghost, [{ range }])
  }

  private refreshContextKeys(): void {
    void vscode.commands.executeCommand(
      "setContext",
      "opencodeChat.nextEditVisible",
      !!this.pending,
    )
    void vscode.commands.executeCommand(
      "setContext",
      "opencodeChat.nextEditAtCursor",
      this.atCursor(),
    )
  }

  /** Is the active editor's cursor on the pending edit? (spec 20/25) */
  atCursor(): boolean {
    const editor = vscode.window.activeTextEditor
    const p = this.pending
    if (!editor || !p || editor.document.uri.toString() !== p.uriKey) return false
    return editor.selection.active.line === p.edit.lineIndex
  }

  /** Test-support snapshot (spec 25): the pending edit, or null. */
  stateSnapshot(): { line: number; oldText: string; newText: string } | null {
    if (!this.pending) return null
    return {
      line: this.pending.edit.lineIndex,
      oldText: this.pending.edit.oldText,
      newText: this.pending.edit.newText,
    }
  }

  /** Tab (not at the edit): jump to it. */
  jump(): void {
    const editor = vscode.window.activeTextEditor
    const p = this.pending
    if (!editor || !p || editor.document.uri.toString() !== p.uriKey) return
    const pos = new vscode.Position(p.edit.lineIndex, 0)
    editor.selection = new vscode.Selection(pos, pos)
    editor.revealRange(new vscode.Range(pos, pos), vscode.TextEditorRevealType.InCenter)
    this.refreshContextKeys()
  }

  /**
   * Tab at the edit: apply it, but only if still on it (spec 20 — moving
   * away must jump, not apply from far away) and the document version is
   * unchanged or the old text still matches exactly (spec m).
   */
  async accept(): Promise<void> {
    const editor = vscode.window.activeTextEditor
    const p = this.pending
    if (!editor || !p || editor.document.uri.toString() !== p.uriKey) return
    if (editor.selection.active.line !== p.edit.lineIndex) {
      this.jump()
      return
    }
    const doc = editor.document
    const startLine = p.edit.lineIndex
    const oldLines = p.edit.oldText.replace(/\r\n/g, "\n").split("\n")
    const endLine = startLine + oldLines.length - 1
    if (endLine >= doc.lineCount) {
      this.clear()
      return
    }
    const stillMatches =
      doc.version === p.version ||
      oldLines.every((l, i) => doc.lineAt(startLine + i).text === l)
    if (!stillMatches) {
      this.clear()
      return
    }
    const range = new vscode.Range(startLine, 0, endLine, doc.lineAt(endLine).text.length)
    this.clear()
    this.applying = true
    try {
      await editor.edit((builder) => builder.replace(range, p.edit.newText))
    } finally {
      this.applying = false
    }
  }

  /** Esc: dismiss. */
  dismiss(): void {
    this.clear()
  }

  clear(): void {
    this.pending = undefined
    this.clearInflight()
    if (this.timer) {
      clearTimeout(this.timer)
      this.timer = undefined
    }
    for (const editor of vscode.window.visibleTextEditors) {
      if (this.gutter) editor.setDecorations(this.gutter, [])
      if (this.ghost) editor.setDecorations(this.ghost, [])
    }
    this.ghost?.dispose()
    this.ghost = undefined
    void vscode.commands.executeCommand("setContext", "opencodeChat.nextEditVisible", false)
    void vscode.commands.executeCommand("setContext", "opencodeChat.nextEditAtCursor", false)
  }

  private clearInflight(): void {
    this.generating++
    if (this.inflight) {
      this.inflight.abort()
      this.inflight = undefined
    }
  }

  dispose(): void {
    this.clear()
    for (const d of this.disposables) d.dispose()
    this.gutter?.dispose()
    this.gutter = undefined
  }
}
