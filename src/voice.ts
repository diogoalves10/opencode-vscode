/**
 * Dictation controller (T71, VS Code side): ONE controller for the
 * whole extension, created in `extension.ts` `activate()` and given
 * to every runtime (including worktree runtimes, T67). Disposing a
 * runtime or a conversation never disposes it; disposing a
 * conversation only stops a dictation that conversation owns.
 *
 * Starting opens an untitled document (`language: "plaintext"`, so VS
 * Code does not re-detect its language as text arrives), beside the
 * chat when the conversation is an editor tab (so the document does
 * not hide the chat panel in the same column), runs
 * `workbench.action.editorDictation.start` (the VS Code Speech
 * extension, `ms-vscode.vscode-speech`) and listens to the document's
 * changes. It stops on an explicit stop request from the owning
 * webview, on 2 s without text changes counted from the first
 * dictated text (15 s when nothing was said), when the user closes or
 * leaves the document, and on an error. The pure silence rule lives
 * in `src/core/voice.ts` (`dictationShouldStop`).
 *
 * "Left the document" is decided after ~150 ms by re-reading
 * `vscode.window.activeTextEditor` (the event fires with `undefined`
 * while editors change); a close event counts only when
 * `document.isClosed` after a tick (language changes also fire it).
 *
 * On stop the controller calls the stop command, waits until the
 * text has not changed for 300 ms (at most 1.5 s — late words from
 * the speech engine), sends the settled text to the starting
 * webview (inserted at the END of the selection, never replacing,
 * never sent automatically), empties the document through a
 * `WorkspaceEdit` and closes ONLY this tab when empty (no "save?"
 * dialog, never reopens a closed document). When the webview is gone
 * the text goes to the clipboard; if that fails too the document is
 * left open with the text and the truth is reported — dictated text
 * is never silently lost. `dispose()` runs the stop command and puts
 * non-empty text in the clipboard before cleaning up.
 *
 * The Speech extension is never installed silently: when it is
 * missing, a pt-PT message offers "Instalar", and only that choice
 * opens the extension page — the user installs it there. The
 * dictation commands are never invoked without the extension present.
 * The slot is reserved before the first await, so a second click
 * cannot stack notices or open a second document; an unanswered
 * notice is dismissed after a short timeout so it cannot block
 * dictation forever.
 *
 * Testability: every `vscode` interaction — including the event
 * subscriptions and timers — is a `DictationDeps` entry, so the
 * controller runs under `node --test` with fakes (see
 * `test/unit/dictationController.test.ts`). The integration bundle
 * additionally replaces the "is the Speech extension installed"
 * check and the start/stop commands (`src/testHooks.ts`).
 */
import * as vscode from "vscode"
import { SPEECH_EXTENSION_ID } from "./core/voice"
import type { DictationDeps, DictationEditor } from "./core/dictation"
import { testDictationOverrides } from "./testHooks"

export {
  DictationController,
  INSTALL_ACTION,
  LEFT_DECIDE_DELAY_MS,
  SETTLE_MAX_MS,
  SETTLE_QUIET_MS,
  type DictationDeps,
  type DictationDocument,
  type DictationEditor,
  type DictationHost,
  type DictationState,
  type ExecuteCommandFn,
  type FakeDisposable,
} from "./core/dictation"

/** Production dependencies backed by the real `vscode` API. */
export function vscodeDictationDeps(log: (line: string) => void): DictationDeps {
  return {
    speechExtensionInstalled: () =>
      testDictationOverrides?.speechInstalled ?? !!vscode.extensions.getExtension(SPEECH_EXTENSION_ID),
    executeCommand: async (command, ...args) => {
      const override = testDictationOverrides?.executeCommand
      if (override) return override(command, ...args)
      return vscode.commands.executeCommand(command, ...args)
    },
    openUntitled: async (beside) => {
      const document = await vscode.workspace.openTextDocument({ content: "", language: "plaintext" })
      const column = beside
        ? vscode.ViewColumn.Beside
        : (vscode.window.activeTextEditor?.viewColumn ?? vscode.ViewColumn.Active)
      const editor = await vscode.window.showTextDocument(document, {
        preview: false,
        preserveFocus: false,
        viewColumn: column,
      })
      // Structural shape for the core controller (see core/dictation.ts).
      return editor as unknown as DictationEditor
    },
    closeDocument: async (document) => {
      // Empty through a WorkspaceEdit (works even when the tab is in
      // the background — `visibleTextEditors` does not), then close
      // this exact tab only. Skip a closed document entirely: never
      // reopen it. Empty untitled documents close without a dialog.
      if (document.isClosed) return true
      const uri = document.uri as unknown as vscode.Uri
      const full = new vscode.Range(0, 0, document.lineCount, 0)
      if (!full.isEmpty) {
        const edit = new vscode.WorkspaceEdit()
        edit.replace(uri, full, "")
        const applied = await vscode.workspace.applyEdit(edit)
        if (!applied || document.getText() !== "") return false
      }
      if (document.getText() !== "") return false
      for (const group of vscode.window.tabGroups.all) {
        const tabs = group.tabs.filter(
          (tab) => tab.input instanceof vscode.TabInputText && tab.input.uri.toString() === document.uri.toString(),
        )
        if (tabs.length > 0) await vscode.window.tabGroups.close(tabs)
      }
      return true
    },
    writeClipboard: async (text) => {
      await vscode.env.clipboard.writeText(text)
    },
    showInfo: async (message, ...items) => vscode.window.showInformationMessage(message, ...items),
    showError: async (message) => {
      void vscode.window.showErrorMessage(message)
    },
    openExtensionPage: async () => {
      await vscode.commands.executeCommand("workbench.extensions.search", SPEECH_EXTENSION_ID)
    },
    log,
    activeEditorDocument: () =>
      vscode.window.activeTextEditor?.document as unknown as DictationEditor["document"] | undefined,
    onDidChangeActiveTextEditor: (listener) =>
      vscode.window.onDidChangeActiveTextEditor((editor) =>
        listener(editor as unknown as DictationEditor | undefined),
      ),
    onDidCloseTextDocument: (listener) =>
      vscode.workspace.onDidCloseTextDocument((document) =>
        listener(document as unknown as DictationEditor["document"]),
      ),
    onDidChangeTextDocument: (listener) =>
      vscode.workspace.onDidChangeTextDocument((event) =>
        listener({ document: event.document as unknown as DictationEditor["document"] }),
      ),
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
    setInterval: (fn, ms) => setInterval(fn, ms),
    clearInterval: (handle) => clearInterval(handle as ReturnType<typeof setInterval>),
    now: () => Date.now(),
  }
}
