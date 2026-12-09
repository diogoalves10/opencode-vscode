import * as vscode from "vscode"
import { ChatViewProvider } from "./chatView"
import { fileToPart, selectionToPart } from "./context"
import { OpencodeBridge } from "./opencodeClient"
import { OpencodeServer } from "./server"

let server: OpencodeServer | undefined

export function activate(context: vscode.ExtensionContext): void {
  const output = vscode.window.createOutputChannel("OpenCode Chat")
  server = new OpencodeServer(output)
  const provider = new ChatViewProvider(
    context,
    server,
    (baseUrl, password, directory) => new OpencodeBridge(baseUrl, password, directory, output),
    output,
  )

  context.subscriptions.push(
    output,
    server,
    provider,
    vscode.window.registerWebviewViewProvider(ChatViewProvider.viewType, provider, {
      webviewOptions: { retainContextWhenHidden: true },
    }),
    // Conteúdo de antes dos ficheiros alterados pela sessão (T20): o lado
    // esquerdo do "Ver diff" (`opencode-before:`) lê o antes reconstruído do
    // patch que o ChatViewProvider guarda no working set, e `opencode-patch:`
    // serve o patch cru quando o ficheiro já mudou depois do agente.
    vscode.workspace.registerTextDocumentContentProvider("opencode-before", provider),
    vscode.workspace.registerTextDocumentContentProvider("opencode-patch", provider),
    vscode.commands.registerCommand("opencodeChat.newSession", () => provider.newSession()),
    vscode.commands.registerCommand("opencodeChat.showSessions", () => provider.showSessions()),
    vscode.commands.registerCommand("opencodeChat.addSelection", () => addSelection(provider)),
    vscode.commands.registerCommand("opencodeChat.addFile", (uri?: vscode.Uri) => addFile(provider, uri)),
    vscode.commands.registerCommand("opencodeChat.restartServer", () => provider.restart()),
    vscode.commands.registerCommand("opencodeChat.showLogs", () => output.show()),
  )
}

async function addSelection(provider: ChatViewProvider): Promise<void> {
  const editor = vscode.window.activeTextEditor
  if (!editor || editor.selection.isEmpty) {
    void vscode.window.showInformationMessage("Seleciona algum texto no editor primeiro.")
    return
  }
  await provider.addChip(selectionToPart(editor))
}

async function addFile(provider: ChatViewProvider, uri?: vscode.Uri): Promise<void> {
  const target = uri ?? vscode.window.activeTextEditor?.document.uri
  if (!target) {
    void vscode.window.showInformationMessage("Abre um ficheiro primeiro.")
    return
  }
  await provider.addChip(fileToPart(target))
}

export async function deactivate(): Promise<void> {
  await server?.stop()
}
