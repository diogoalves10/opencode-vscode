/**
 * Comandos internos de teste da integração (T30/T32): módulo separado
 * de propósito. `src/extension.ts` só o referencia através do
 * `define` `__OPENCODE_TEST__` do esbuild — falso no build de produção,
 * por isso o tree-shaking do bundle deixa este módulo (e os registos
 * dentro dele) fora de `dist/extension.js`; só o build com
 * `--test-commands`, feito pelo runner de integração, o inclui.
 */
import * as vscode from "vscode"
import type { ChatViewProvider } from "./chatView"
import type { ChatPanelManager } from "./chatPanels"
import type { ChatRuntime } from "./conversation"
import type { CompletionsFeature } from "./completions"
import { sendInlineFromEditor } from "./extension"
import type { FromWebview } from "./protocol"
import { setTestDictationOverrides } from "./testHooks"
import { classifierQueueLength, queueClassifierAnswer, setClassifierOverride } from "./autoMode"

/** The partial PermissionRequest shape `testInjectPermission` accepts. */
type PermissionRequestLike = Parameters<
  ChatViewProvider["controller"]["testInjectPermission"]
>[0]

export function registerTestCommands(
  provider: ChatViewProvider,
  runtime: ChatRuntime,
  panels: ChatPanelManager,
  context: vscode.ExtensionContext,
  completions?: CompletionsFeature,
): void {
  context.subscriptions.push(
    vscode.commands.registerCommand("opencodeChat._test.ensureServer", () =>
      provider.testEnsureConnected(),
    ),
    vscode.commands.registerCommand("opencodeChat._test.sendPrompt", (args?: unknown) => {
      const input = (args ?? {}) as { text?: unknown; modelID?: unknown; agent?: unknown }
      const text = typeof input.text === "string" ? input.text : ""
      const modelID = typeof input.modelID === "string" ? input.modelID : ""
      if (!text.trim() || !modelID.trim()) {
        throw new Error(
          'opencodeChat._test.sendPrompt quer {text, modelID} não vazios (ex.: {text: "Responde só: ok", modelID: "gateway/muse-ember"}).',
        )
      }
      const agent = input.agent === "plan" ? "plan" : "build"
      return provider.testSendPrompt(text, modelID, agent)
    }),
    vscode.commands.registerCommand("opencodeChat._test.editorChanges", (args?: unknown) => {
      const input = (args ?? {}) as { file?: unknown }
      const file = typeof input.file === "string" ? input.file : undefined
      return provider.testEditorChanges(file)
    }),
    // T42: separador novo pela mesma via do comando real, com a sessão já
    // resolvida, para a suite poder comparar sidebar e separador.
    vscode.commands.registerCommand("opencodeChat._test.openPanel", async () => {
      const controller = await panels.openInEditor()
      const ensured = await controller.testEnsureConnected()
      return { id: controller.id, sessionID: ensured.sessionID, kind: controller.kind }
    }),
    // T42: prompt pela entrega do separador mais recente (a mesma do chat).
    vscode.commands.registerCommand("opencodeChat._test.sendToPanel", (args?: unknown) => {
      const input = (args ?? {}) as { text?: unknown; modelID?: unknown; agent?: unknown }
      const text = typeof input.text === "string" ? input.text : ""
      const modelID = typeof input.modelID === "string" ? input.modelID : ""
      if (!text.trim() || !modelID.trim()) {
        throw new Error(
          'opencodeChat._test.sendToPanel quer {text, modelID} não vazios (ex.: {text: "Responde só: ok", modelID: "gateway/muse-ember"}).',
        )
      }
      const agent = input.agent === "plan" ? "plan" : "build"
      const controller = panels.latestPanelController()
      if (!controller) throw new Error("Nenhum separador aberto para enviar o prompt.")
      return controller.testSendPrompt(text, modelID, agent)
    }),
    // T42: fotografia por conversa (sessão e ids pintados) de todas as
    // conversas registadas na runtime — sidebar incluída.
    vscode.commands.registerCommand("opencodeChat._test.conversations", () => {
      return panels.conversationsSnapshot()
    }),
    // T46: perguntas da tool `question` na conversa da sidebar (abertas,
    // eventos mostrada/avisada/resolvida, webview pronto e visível).
    vscode.commands.registerCommand("opencodeChat._test.questions", () => {
      return provider.controller.testQuestionState()
    }),
    // Fila, chips, modo, plano e histórico da conversa da sidebar (T55-T58).
    vscode.commands.registerCommand("opencodeChat._test.state", () => provider.controller.testState()),
    // T46: mensagem como se viesse do webview da sidebar (ex.: questionReply).
    vscode.commands.registerCommand("opencodeChat._test.webviewMessage", (msg?: unknown) => {
      if (!msg || typeof msg !== "object" || typeof (msg as { type?: unknown }).type !== "string") {
        throw new Error("opencodeChat._test.webviewMessage quer uma mensagem {type, …} do webview.")
      }
      return provider.controller.testWebviewMessage(msg as FromWebview)
    }),
    // T61 (spec 25): estado das sugestões sem chave nem texto de prompt.
    vscode.commands.registerCommand("opencodeChat._test.completionsState", () => {
      if (!completions) throw new Error("As sugestões não estão registadas.")
      const s = completions.completionsState()
      return {
        enabled: s.enabled,
        statusText: s.statusText,
        paused: s.paused,
        nextEdit: s.nextEdit,
        atCursor: s.atCursor,
        lastGhost: s.lastGhost,
      }
    }),
    // T61 (spec 25): consentimento como a notificação o guardaria.
    vscode.commands.registerCommand("opencodeChat._test.completionsConsent", (args?: unknown) => {
      const input = (args ?? {}) as { origin?: unknown; allow?: unknown }
      const origin = typeof input.origin === "string" ? input.origin : ""
      if (!origin || typeof input.allow !== "boolean") {
        throw new Error('opencodeChat._test.completionsConsent quer {origin, allow}.')
      }
      if (!completions) throw new Error("As sugestões não estão registadas.")
      return completions.setCompletionsConsentForTest(origin, input.allow)
    }),
    // T60: abre uma quick chat, espera pela sessão dela e devolve id+sessionID.
    vscode.commands.registerCommand("opencodeChat._test.quickChat", async () => {
      const controller = await panels.openQuickChat()
      const sessionID = await controller.testWaitForSessionID()
      return { id: controller.id, sessionID }
    }),
    // T60: fotografia das quick chats abertas e dos pendentes de apagamento.
    vscode.commands.registerCommand("opencodeChat._test.quickState", () => {
      return { open: panels.quickChatsSnapshot(), pending: runtime.pendingQuickDeletes() }
    }),
    // T60: mensagem como se viesse do webview de um separador (ex.: keepQuickChat).
    vscode.commands.registerCommand("opencodeChat._test.panelMessage", (args?: unknown) => {
      const input = (args ?? {}) as { id?: unknown; msg?: unknown }
      const id = typeof input.id === "string" ? input.id : ""
      const msg = input.msg as FromWebview | undefined
      if (!id || !msg || typeof msg !== "object" || typeof (msg as { type?: unknown }).type !== "string") {
        throw new Error('opencodeChat._test.panelMessage quer {id, msg} com a mensagem {type, …} do webview.')
      }
      const controller = panels.panelController(id)
      if (!controller) throw new Error(`Nenhum separador aberto com o id "${id}".`)
      return controller.testWebviewMessage(msg)
    }),
    // T60: fecha um separador pelo id (dispara o dispose da quick chat).
    vscode.commands.registerCommand("opencodeChat._test.closePanel", (args?: unknown) => {
      const input = (args ?? {}) as { id?: unknown }
      const id = typeof input.id === "string" ? input.id : ""
      if (!id) throw new Error('opencodeChat._test.closePanel quer {id}.')
      const controller = panels.panelController(id)
      if (!controller) throw new Error(`Nenhum separador aberto com o id "${id}".`)
      panels.closePanel(id)
    }),
    // T60: abre o ficheiro, mete o cursor na linha e envia o inline pela
    // mesma via do comando depois da InputBox (sem caixa nem guarda de sujo).
    vscode.commands.registerCommand("opencodeChat._test.inlineChat", async (args?: unknown) => {
      const input = (args ?? {}) as { file?: unknown; line?: unknown; instruction?: unknown }
      const file = typeof input.file === "string" ? input.file : ""
      const instruction = typeof input.instruction === "string" ? input.instruction : ""
      if (!file.trim() || !instruction.trim()) {
        throw new Error('opencodeChat._test.inlineChat quer {file, line, instruction} não vazios.')
      }
      const line = typeof input.line === "number" && Number.isFinite(input.line) ? Math.max(Math.floor(input.line), 0) : 0
      const uri = vscode.Uri.file(file)
      const document = await vscode.workspace.openTextDocument(uri)
      const editor = await vscode.window.showTextDocument(document, { preview: false })
      const target = Math.min(line, Math.max(document.lineCount - 1, 0))
      editor.selection = new vscode.Selection(target, 0, target, 0)
      editor.revealRange(new vscode.Range(target, 0, target, 0))
      await sendInlineFromEditor(provider, editor, instruction)
    }),
    // T60: os pedidos inline com "a trabalhar…" mostrados agora (id, ficheiro, linha).
    vscode.commands.registerCommand("opencodeChat._test.inlineState", () => {
      return runtime.editorChanges.inlineWorkingSnapshot()
    }),
    // T60: ids e títulos das sessões no servidor.
    vscode.commands.registerCommand("opencodeChat._test.serverSessions", () => {
      return provider.controller.testServerSessions()
    }),
    // T62: aprova o conteúdo actual de `.opencode/chat-hooks.json` (hash do ficheiro tal qual está).
    vscode.commands.registerCommand("opencodeChat._test.approveHooks", async () => {
      const state = await runtime.hookRunner.readState()
      if (!state.content) throw new Error("Sem conteúdo de hooks para aprovar.")
      await runtime.hookRunner.approveContent(state.content)
      return { hash: state.hash, approved: true }
    }),
    // T62: últimas linhas de aviso (`noticeRow`) da conversa da sidebar.
    vscode.commands.registerCommand("opencodeChat._test.notices", () => {
      return provider.controller.testNotices()
    }),
    // T65: inject a permission request into the sidebar conversation
    // (as if the server had sent it) without a real turn running.
    vscode.commands.registerCommand("opencodeChat._test.injectPermission", (args?: unknown) => {
      const input = (args ?? {}) as { request?: unknown }
      const request = input.request
      if (!request || typeof request !== "object") {
        throw new Error("opencodeChat._test.injectPermission quer {request} com um PermissionRequest.")
      }
      return provider.controller.testInjectPermission(request as PermissionRequestLike)
    }),
    // T65: replace the classifier answer with a queued JSON text (or clear it).
    vscode.commands.registerCommand("opencodeChat._test.classifierAnswer", (args?: unknown) => {
      const input = (args ?? {}) as { text?: unknown }
      const text = typeof input.text === "string" ? input.text : undefined
      setClassifierOverride(text)
      return { override: text ?? null }
    }),
    // T65: queue one classifier answer (consumed by the next classification).
    vscode.commands.registerCommand("opencodeChat._test.queueClassifierAnswer", (args?: unknown) => {
      const input = (args ?? {}) as { text?: unknown }
      if (typeof input.text !== "string") {
        throw new Error("opencodeChat._test.queueClassifierAnswer quer {text} com o JSON da resposta.")
      }
      queueClassifierAnswer(input.text)
      return { queued: classifierQueueLength() }
    }),
    // T71: replace the Speech-extension check and the dictation
    // start/stop commands, so the suite plays the part of the Speech
    // extension by editing the dictation document itself. `{}` clears.
    vscode.commands.registerCommand("opencodeChat._test.dictation", (args?: unknown) => {
      return setTestDictationOverrides(args ?? {})
    }),
    // T71: dictation snapshot of the sidebar conversation (recording?
    // document left behind? dictated text so far?).
    vscode.commands.registerCommand("opencodeChat._test.dictationState", () => {
      return provider.controller.testDictationState()
    }),
    // T69: reopens a session in the sidebar, as the session picker does.
    vscode.commands.registerCommand("opencodeChat._test.switchSession", (sessionID?: unknown) => {
      if (typeof sessionID !== "string" || !sessionID) throw new Error("opencodeChat._test.switchSession quer um id de sessão.")
      return provider.controller.switchSession(sessionID)
    }),
    // T69: changes-view snapshot of the sidebar conversation.
    vscode.commands.registerCommand("opencodeChat._test.changesView", () => {
      return provider.controller.testChangesView()
    }),
    // T69: creates a diff comment as the UI would (same path after the reply).
    vscode.commands.registerCommand("opencodeChat._test.addDiffComment", (args?: unknown) => {
      const input = (args ?? {}) as { file?: unknown; line?: unknown; text?: unknown }
      return provider.controller.testAddDiffComment(input)
    }),
  )
}

