/**
 * Separadores do chat no editor (T42): cada painel é uma conversa
 * independente — controlador próprio sobre a runtime partilhada, mesmo
 * CSP/nonce/raízes de recursos da sidebar, título da sessão. Vários
 * separadores podem coexistir com a sidebar; o encaminhamento por sessão
 * (nunca pintar a sessão A no separador B) é da runtime/`conversations.ts`.
 * Fechar um separador desliga só o controlador dele: a sessão no servidor
 * e as permissões pendentes ficam intactas (não são rejeitadas) e voltam
 * a aparecer se a sessão for reaberta — ver o README.
 */
import { randomUUID } from "node:crypto"
import * as vscode from "vscode"
import { panelTitle, parsePanelState, type PanelState } from "./core/conversations"
import { ConversationController, type ChatRuntime } from "./conversation"

interface OpenPanel {
  panel: vscode.WebviewPanel
  controller: ConversationController
}

/** Fotografia de uma conversa para os comandos internos de teste (T42). */
export interface ConversationTestSnapshot {
  id: string
  kind: string
  sessionID?: string
  renderedMessageIDs: string[]
}

export class ChatPanelManager implements vscode.WebviewPanelSerializer<PanelState>, vscode.Disposable {
  static readonly viewType = "opencodeChat.panel"
  /** Quick Chat (T60): viewType próprio, SEM serializador — um reload da
   *  janela não traz de volta um separador efémero como conversa normal. */
  static readonly quickViewType = "opencodeChat.quickPanel"

  private readonly panels = new Map<string, OpenPanel>()

  constructor(
    private readonly runtime: ChatRuntime,
    context: vscode.ExtensionContext,
  ) {
    this.mediaRoot = vscode.Uri.joinPath(context.extensionUri, "media")
    this.iconPath = vscode.Uri.joinPath(context.extensionUri, "media", "icon.svg")
    // Título do separador = título da sessão: sempre que a conversa do
    // painel muda de sessão ou aprende o título, refresca-se o título dele.
    this.runtime.onSessionChanged = (controller) => {
      if (controller.kind === "panel" || controller.kind === "quick") void this.refreshTitle(controller)
    }
    // T47: um ramo ("Ramificar aqui"/ao fim do fork) pode abrir num separador.
    this.runtime.openSessionInEditor = (sessionID, title) =>
      this.openSessionInEditor(sessionID, title)
  }

  private readonly mediaRoot: vscode.Uri
  private readonly iconPath: vscode.Uri

  /**
   * Abre uma conversa nova num separador (`opencodeChat.openInEditor`):
   * ao lado do editor activo (`Beside`), ou na coluna activa se não houver
   * editor de texto. Devolve o controlador criado.
   */
  async openInEditor(): Promise<ConversationController> {
    const column = vscode.window.activeTextEditor
      ? vscode.ViewColumn.Beside
      : vscode.ViewColumn.Active
    const panel = vscode.window.createWebviewPanel(
      ChatPanelManager.viewType,
      panelTitle(),
      column,
      {
        enableScripts: true,
        localResourceRoots: [this.mediaRoot],
        retainContextWhenHidden: true,
      },
    )
    const controller = this.adoptPanel(panel, {})
    panel.reveal(column, false)
    return controller
  }

  /**
   * Abre uma sessão já existente (ex.: o ramo do /fork ou de "Ramificar
   * aqui", T47) num separador novo, sem tocar na conversa de origem: o
   * painel adopta a sessão, repõe o histórico e toma a propriedade dela.
   * Se outra conversa já a tem, não disputa — avisa e não abre nada.
   */
  async openSessionInEditor(sessionID: string, title?: string): Promise<void> {
    const bridge = this.runtime.bridge
    if (!bridge) {
      void vscode.window.showErrorMessage("Sem ligação ao servidor OpenCode.")
      return
    }
    const owner = this.runtime.registry.ownerOf(sessionID)
    if (owner !== undefined) {
      void vscode.window.showInformationMessage(
        "Esta sessão já está aberta noutra conversa (sidebar ou separador).",
      )
      return
    }
    const column = vscode.window.activeTextEditor ? vscode.ViewColumn.Beside : vscode.ViewColumn.Active
    const panel = vscode.window.createWebviewPanel(
      ChatPanelManager.viewType,
      panelTitle(title, sessionID),
      column,
      {
        enableScripts: true,
        localResourceRoots: [this.mediaRoot],
        retainContextWhenHidden: true,
      },
    )
    const controller = this.adoptPanel(panel, { sessionID })
    if (title) controller.noteSessionTitle(title)
    void controller.adoptSession(bridge, sessionID, true, title)
    panel.reveal(column, false)
  }

  /**
   * Move a conversa actual da sidebar para um separador novo (botão da
   * sidebar, T42): a propriedade da sessão transfere-se atomicamente para
   * o controlador do painel, a sidebar larga a sessão e cria logo uma
   * nova. A conversa continua a mesma no servidor; só muda quem a pinta.
   */
  async moveSidebarConversationToEditor(): Promise<ConversationController | undefined> {
    const sidebar = this.runtime
      .allControllers()
      .find((c) => c.kind === "sidebar")
    if (!sidebar) return undefined
    try {
      await sidebar.testEnsureConnected()
    } catch (err) {
      void vscode.window.showErrorMessage(
        `Não foi possível ligar ao servidor: ${err instanceof Error ? err.message : String(err)}`,
      )
      return undefined
    }
    const sid = sidebar.activeSessionID
    const bridge = this.runtime.bridge
    if (!sid || !bridge) return this.openInEditor()
    const knownTitle = sidebar.sessionTitle
    const column = vscode.window.activeTextEditor
      ? vscode.ViewColumn.Beside
      : vscode.ViewColumn.Active
    const panel = vscode.window.createWebviewPanel(
      ChatPanelManager.viewType,
      panelTitle(knownTitle, sid),
      column,
      {
        enableScripts: true,
        localResourceRoots: [this.mediaRoot],
        retainContextWhenHidden: true,
      },
    )
    const controller = this.adoptPanel(panel, { sessionID: sid })
    // Transferência síncrona (sem awaits no meio): o registo passa a sessão
    // ao painel, a sidebar larga-a e o painel toma-a — nunca há duas
    // conversas a reclamar a mesma sessão nem um vazio de encaminhamento
    // entre elas. O `adoptSession` só repõe depois pelo histórico.
    this.runtime.registry.transfer(sid, controller.id)
    sidebar.detachSessionForMove()
    if (knownTitle) controller.noteSessionTitle(knownTitle)
    void controller.adoptSession(bridge, sid, true, knownTitle)
    panel.reveal(column, false)
    await sidebar.newSessionFromScratch()
    return controller
  }

  /**
   * Quick Chat (T60): abre uma conversa efémera nova num separador próprio
   * (`opencodeChat.quickPanel`, sem serializador — um reload não a repõe).
   * O controlador difere só no `kind`: nasce efémero e a sessão que criar é
   * apagada ao fechar, a menos que o utilizador clique "Manter".
   */
  async openQuickChat(): Promise<ConversationController> {
    const column = vscode.window.activeTextEditor
      ? vscode.ViewColumn.Beside
      : vscode.ViewColumn.Active
    const panel = vscode.window.createWebviewPanel(
      ChatPanelManager.quickViewType,
      "Chat rápido",
      column,
      {
        enableScripts: true,
        localResourceRoots: [this.mediaRoot],
        retainContextWhenHidden: true,
      },
    )
    const controller = this.adoptPanel(panel, {})
    panel.reveal(column, false)
    return controller
  }

  /** Último separador aberto (para os comandos internos de teste). */
  latestPanelController(): ConversationController | undefined {
    let latest: ConversationController | undefined
    for (const entry of this.panels.values()) latest = entry.controller
    return latest
  }

  /** O controlador do separador com este id (para os comandos internos de teste, T60). */
  panelController(id: string): ConversationController | undefined {
    return this.panels.get(id)?.controller
  }

  /** Fecha um separador pelo id (para os comandos internos de teste, T60). */
  closePanel(id: string): void {
    this.panels.get(id)?.panel.dispose()
  }

  /** Fotografia das quick chats abertas (comandos internos de teste, T60). */
  quickChatsSnapshot(): Array<{ id: string; sessionID?: string; created: string[]; kept: boolean }> {
    const out: Array<{ id: string; sessionID?: string; created: string[]; kept: boolean }> = []
    for (const entry of this.panels.values()) {
      if (entry.panel.viewType !== ChatPanelManager.quickViewType) continue
      out.push({
        id: entry.controller.id,
        ...(entry.controller.activeSessionID ? { sessionID: entry.controller.activeSessionID } : {}),
        created: entry.controller.quickCreatedSessionIDs(),
        kept: !entry.controller.quickEphemeral,
      })
    }
    return out
  }

  /** Fotografia de todas as conversas (só testes de integração T42). */
  conversationsSnapshot(): ConversationTestSnapshot[] {
    return this.runtime.allControllers().map((c) => ({
      id: c.id,
      kind: c.kind,
      sessionID: c.activeSessionID,
      renderedMessageIDs: c.testRenderedMessageIDs(),
    }))
  }

  dispose(): void {
    for (const entry of [...this.panels.values()]) entry.panel.dispose()
    this.panels.clear()
  }

  // ---------- Serialização (tabs sobrevivem a um reload da janela) ----------

  deserializeWebviewPanel(
    panel: vscode.WebviewPanel,
    state: PanelState,
  ): Thenable<void> {
    // O estado vem do `setState` do webview (`sessionReset` guarda a
    // sessão): sem sessão válida, o separador arranca com uma nova.
    this.adoptPanel(panel, parsePanelState(state))
    return Promise.resolve()
  }

  // ---------- Internos ----------

  /**
   * Liga um painel (novo ou restaurado) a um controlador seu: mesmas
   * opções de webview da sidebar, HTML pelo controlador e subscrição do
   * fecho — fechar o painel desliga o controlador (a runtime liberta a
   * propriedade da sessão; nada mais é tocado).
   */
  private adoptPanel(panel: vscode.WebviewPanel, state: PanelState): ConversationController {
    const mediaRoot = this.mediaRoot
    panel.webview.options = { enableScripts: true, localResourceRoots: [mediaRoot] }
    panel.iconPath = this.iconPath
    const id = `panel-${randomUUID()}`
    const isQuick = panel.viewType === ChatPanelManager.quickViewType
    const controller = this.runtime.createController(id, {
      kind: isQuick ? "quick" : "panel",
      // (o kind "quick" só existe para este viewType; os outros painéis
      // continuam "panel" e nunca são efémeros)
      initialSessionID: state.sessionID,
      focus: () => panel.reveal(panel.viewColumn, false),
      isVisible: () => panel.visible,
      openSessionInEditor: (sessionID, title) => this.openSessionInEditor(sessionID, title),
      onFocused: () => this.runtime.noteFocusedController(id),
    })
    this.panels.set(id, { panel, controller })
    // Quick Chat (T60): título fixo "Chat rápido" (não o da sessão efémera).
    panel.title = isQuick
      ? "Chat rápido"
      : panelTitle(controller.sessionTitle, state.sessionID)
    panel.webview.html = controller.renderHtml(panel.webview, mediaRoot)
    controller.attachWebview(panel.webview)
    panel.onDidChangeViewState(() => {
      if (panel.active) controller.noteFocused()
    })
    // Foco dentro da webview do separador (T49): o utilizador a escrever/
    // a procurar aqui é quem manda na navegação, não o separador ao lado.
    panel.webview.onDidReceiveMessage((msg: { type?: string }) => {
      if (msg && msg.type === "ready") controller.noteFocused()
    })
    panel.onDidDispose(() => {
      this.panels.delete(id)
      controller.dispose()
    })
    void this.refreshTitle(controller)
    return controller
  }

  /** Título do painel a partir da sessão dele, aprendendo-o se preciso. */
  private async refreshTitle(controller: ConversationController): Promise<void> {
    const entry = this.panels.get(controller.id)
    if (!entry) return
    // Quick Chat (T60): enquanto efémera, o título é fixo; depois do
    // "Manter" (`quickEphemeral` false) passa a ser o título da sessão,
    // como nos outros separadores.
    if (entry.panel.viewType === ChatPanelManager.quickViewType && controller.quickEphemeral) {
      entry.panel.title = "Chat rápido"
      return
    }
    if (!controller.sessionTitle) {
      const sid = controller.activeSessionID ?? controller.desiredInitialSession()
      if (sid) {
        const title = await this.runtime.findSessionTitle(sid)
        if (title) controller.noteSessionTitle(title)
      }
    }
    if (this.panels.get(controller.id) !== entry) return
    entry.panel.title = panelTitle(
      controller.sessionTitle,
      controller.activeSessionID ?? controller.desiredInitialSession(),
    )
  }
}
