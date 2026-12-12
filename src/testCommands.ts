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
import type { FromWebview } from "./protocol"

export function registerTestCommands(
  provider: ChatViewProvider,
  runtime: ChatRuntime,
  panels: ChatPanelManager,
  context: vscode.ExtensionContext,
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
  )
}

