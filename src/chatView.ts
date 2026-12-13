/**
 * Anfitrião da sidebar (T42): a `WebviewView` é só uma casca — liga o
 * `vscode.Webview` da vista ao controlador da conversa da sidebar
 * (`src/conversation.ts`) e expõe a API que os comandos e os testes já
 * usavam no provider antigo, delegando sempre nesse controlador. O estado
 * por conversa, a ligação partilhada e o encaminhamento vivem na runtime.
 */
import * as vscode from "vscode"
import type { ChipWithPart } from "./context"
import type { AgentName } from "./protocol"
import {
  ConversationController,
  type ChatRuntime,
  type TestPromptResult,
  type TestServerResult,
} from "./conversation"
import type { EditorChangeSnapshot } from "./editorDecorations"
import type { InlineAnchor } from "./core/inlineRequest"

/**
 * `ChatViewProvider` depois da extracção (T42): já não é o controlador —
 * é a casca da sidebar e a fachada estável para `extension.ts` e para os
 * comandos internos de teste, que continuam a falar com a conversa da
 * sidebar como antes. Sem estado próprio além do controlador.
 */
export class ChatViewProvider implements vscode.WebviewViewProvider, vscode.Disposable {
  static readonly viewType = "opencodeChat.view"

  /** A conversa da sidebar (a principal da runtime). */
  readonly controller: ConversationController
  /** A vista resolvida, para saber se está no ecrã (`retainContextWhenHidden` mantém o webview vivo escondido). */
  private view: vscode.WebviewView | undefined

  constructor(
    private readonly runtime: ChatRuntime,
    private readonly context: vscode.ExtensionContext,
  ) {
    this.controller = runtime.createController("sidebar", {
      kind: "sidebar",
      focus: () => vscode.commands.executeCommand("opencodeChat.view.focus"),
      isVisible: () => this.view?.visible ?? false,
      openSessionInEditor: (sessionID, title) =>
        this.runtime.openSessionInEditor?.(sessionID, title) ?? Promise.resolve(),
      onFocused: () => runtime.noteFocusedController("sidebar"),
    })
  }

  resolveWebviewView(view: vscode.WebviewView): void {
    this.view = view
    view.onDidChangeVisibility(() => {
      if (view.visible) this.controller.noteFocused()
    })
    view.onDidDispose(() => {
      if (this.view === view) this.view = undefined
    })
    const mediaRoot = vscode.Uri.joinPath(this.context.extensionUri, "media")
    view.webview.options = { enableScripts: true, localResourceRoots: [mediaRoot] }
    view.webview.html = this.controller.renderHtml(view.webview, mediaRoot)
    this.controller.attachWebview(view.webview)
    view.onDidDispose(() => this.controller.detachWebview(view.webview))
  }

  /** O controlador da sidebar já vive na runtime; aqui não há nada a largar. */
  dispose(): void {
    /* a runtime é quem desliga tudo, uma vez */
  }

  // ---------- API para os comandos (delegação na conversa da sidebar) ----------

  addChip(item: ChipWithPart): Promise<void> {
    return this.controller.addChip(item)
  }

  sendInlineChat(
    item: ChipWithPart,
    instruction: string,
    candidates: readonly string[],
    anchor?: InlineAnchor,
  ): Promise<void> {
    return this.controller.sendInlineChat(item, instruction, candidates, anchor)
  }

  sendCodeAction(
    item: ChipWithPart,
    text: string,
    agent: AgentName,
    candidates?: readonly string[],
    anchor?: InlineAnchor,
  ): Promise<void> {
    return this.controller.sendCodeAction(item, text, agent, candidates, anchor)
  }

  generateCommitMessage(promptText: string, modelID: string): Promise<string> {
    return this.controller.generateCommitMessage(promptText, modelID)
  }

  /** Comando do terminal (T60): sessão temporária `plan` com o modelo activo. */
  generateTerminalCommand(promptText: string, signal?: AbortSignal): Promise<string> {
    return this.controller.generateTerminalCommand(promptText, signal)
  }

  newSession(): Promise<void> {
    return this.controller.newSession()
  }

  showSessions(): Promise<void> {
    return this.controller.showSessions()
  }

  cycleEffort(): Promise<void> {
    return this.controller.cycleEffort()
  }

  /** Botão "Agentes" / comando `showAgents` (T44): página do agent-traces da conversa da sidebar. */
  showAgents(sessionID?: string): Promise<void> {
    return this.controller.showAgents(sessionID)
  }

  /** Comando/pílula do grafo (T45): gerar/actualizar o grafo da conversa da sidebar. */
  buildGraph(): Promise<void> {
    return this.controller.buildGraph()
  }

  /** Comando/pílula MCP (T53): painel de servidores MCP da conversa da sidebar. */
  manageMcp(): Promise<void> {
    return this.controller.manageMcp()
  }

  /** Painel `/plugins` (T72): lista, adiciona e remove plugins do projeto. */
  showPlugins(): Promise<void> {
    return this.controller.showPlugins()
  }

  /** Comando "Importar plugin do Claude Code…" (T72). */
  importCcPlugin(): Promise<void> {
    return this.controller.importCcPlugin()
  }

  /** Comando "Anexar captura de página" (T68): captura como chip de imagem da sidebar. */
  attachPageScreenshot(): Promise<void> {
    return this.controller.attachPageScreenshotCommand()
  }

  restart(): Promise<void> {
    return this.runtime.restart()
  }

  nextEditorChange(): Promise<void> {
    return this.controller.nextEditorChange()
  }

  previousEditorChange(): Promise<void> {
    return this.controller.previousEditorChange()
  }

  /** Decorações/CodeLens do editor: o gestor único da runtime (T38/T42). */
  get editorChanges() {
    return this.runtime.editorChanges
  }

  // ---------- Comandos internos de teste (T30/T38, delegação directa) ----------

  testEnsureConnected(): Promise<TestServerResult> {
    return this.controller.testEnsureConnected()
  }

  testSendPrompt(text: string, modelID: string, agent?: AgentName): Promise<TestPromptResult> {
    return this.controller.testSendPrompt(text, modelID, agent)
  }

  testEditorChanges(file?: string): Promise<EditorChangeSnapshot> {
    return this.controller.testEditorChanges(file)
  }
}
