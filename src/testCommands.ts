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

export function registerTestCommands(
  provider: ChatViewProvider,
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
  )
}

