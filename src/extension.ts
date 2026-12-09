import * as vscode from "vscode"
import { ChatViewProvider } from "./chatView"
import { fileToPart, selectionToPart } from "./context"
import { prepareInlineChat } from "./core/inlineChat"
import { isInsideFolders } from "./core/paths"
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
    vscode.commands.registerCommand("opencodeChat.inlineChat", () => inlineChat(provider)),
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

/**
 * Chat inline (T22, `Ctrl+I`): fotografia o contexto do editor (a seleção,
 * havendo uma, ou o ficheiro inteiro) antes de a caixa roubar o foco,
 * pede a instrução numa `InputBox` e entrega tudo ao `sendInlineChat` do
 * provider — agente `build`, modelo predefinido, fila de T18 se estiver
 * ocupado e diff do ficheiro no fim da volta pelo "Ver diff" do T20.
 * Cancelar a caixa (Esc) não envia nada. Só ficheiros do workspace entram,
 * pela mesma guarda do contexto implícito (T21).
 */
async function inlineChat(provider: ChatViewProvider): Promise<void> {
  const editor = vscode.window.activeTextEditor
  if (!editor || editor.document.uri.scheme !== "file") {
    void vscode.window.showInformationMessage("Abre um ficheiro no editor primeiro.")
    return
  }
  const folders = vscode.workspace.workspaceFolders
  if (
    !folders ||
    folders.length === 0 ||
    !isInsideFolders(
      editor.document.uri.fsPath,
      folders.map((f) => f.uri.fsPath),
      process.platform,
    )
  ) {
    void vscode.window.showInformationMessage("Este ficheiro está fora do projeto.")
    return
  }
  const item = editor.selection.isEmpty ? fileToPart(editor.document.uri) : selectionToPart(editor)
  const instruction = await vscode.window.showInputBox({
    prompt: `OpenCode inline — ${item.chip.label}`,
    placeHolder: "O que queres fazer com isto?",
    validateInput: (value) =>
      prepareInlineChat(value, item.chip.kind === "selection") ? undefined : "Escreve uma instrução.",
  })
  if (instruction === undefined) return
  await provider.sendInlineChat(item, instruction, [item.chip.label, editor.document.uri.fsPath])
}

export async function deactivate(): Promise<void> {
  await server?.stop()
}
