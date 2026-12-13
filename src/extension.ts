import { execFile } from "node:child_process"
import * as vscode from "vscode"
import { ChatViewProvider } from "./chatView"
import { ChatPanelManager } from "./chatPanels"
import { ChatRuntime } from "./conversation"
import { buildCommitPrompt, pickCommitDiff, selectGitRepositoryRoot } from "./core/commit"
import { fileToPart, rangeToPart, relativePath, selectionToPart } from "./context"
import {
  agentForCodeAction,
  buildExplainPrompt,
  buildFixPrompt,
  clampRangeToLineCount,
  parseCodeActionPayload,
  planCodeActions,
  type CodeActionPayload,
  type DiagnosticLike,
  type TextRangeLike,
} from "./core/codeActions"
import { prepareInlineChat } from "./core/inlineChat"
import type { InlineAnchor } from "./core/inlineRequest"
import { buildTerminalPrompt, extractSingleCommand } from "./core/terminalAsk"
import { statusBarText, statusBarTooltip } from "./core/statusBar"
import { isInsideFolders } from "./core/paths"
import { realPathResolver } from "./fsPaths"
import { OpencodeBridge } from "./opencodeClient"
import { OpencodeServer } from "./server"
import { PLUGIN_READONLY_SCHEME, pluginReadonlyProvider } from "./plugins"
import { registerTestCommands } from "./testCommands"
import { registerCompletions, type CompletionsFeature } from "./completions"
import { queueModalAnswers } from "./testHooks"
import { DictationController, vscodeDictationDeps } from "./voice"
import { DiffCommentsManager } from "./diffComments"
// T67: conversas isoladas em worktrees (servidor dedicado por worktree).
import { WorktreeManager } from "./worktrees"

/**
 * `true` só no bundle de integração: é substituído pelo `define` do
 * esbuild (`esbuild.mjs`, `--test-commands`); no build de produção é
 * `false` e o ramo dos comandos `_test.*` nem entra no bundle (T32).
 * Declarado aqui para o `tsc`; em tempo de execução é constante do bundle.
 */
declare const __OPENCODE_TEST__: boolean

let server: OpencodeServer | undefined
// T67: gestor das worktrees (servidores dedicados); parado no deactivate.
let worktrees: WorktreeManager | undefined

export function activate(context: vscode.ExtensionContext): void {
  const output = vscode.window.createOutputChannel("OpenCode Chat")
  server = new OpencodeServer(output)
  // Barra de estado (T26): estado do servidor e modelo activo, pintados do que
  // o provider avisa; um clique foca o chat (comando gerado para a vista).
  const statusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100)
  statusBar.command = "opencodeChat.view.focus"
  statusBar.text = statusBarText({ activity: "off" })
  statusBar.tooltip = statusBarTooltip({ activity: "off" })
  statusBar.show()
  // T71: ONE dictation controller for the whole extension (the
  // microphone is unique): created here, disposed with the context,
  // and handed to every runtime (main + worktrees, T67).
  const dictation = new DictationController(
    vscodeDictationDeps((line) => output.appendLine(line)),
  )
  context.subscriptions.push(dictation)
  // T69: ONE diff-comments manager for the whole extension (one
  // CommentController); created here, disposed with the context, and
  // handed to every runtime (main + worktrees, T67). Each conversation
  // registers its own host with the manager (see conversation.ts).
  const diffComments = new DiffCommentsManager()
  context.subscriptions.push(diffComments)
  // Runtime partilhada (T42): uma ligação/servidor para a sidebar e todos
  // os separadores; cada anfitrião tem o seu controlador por conversa.
  const runtime = new ChatRuntime(
    context,
    server,
    (baseUrl, password, directory) => new OpencodeBridge(baseUrl, password, directory, output),
    output,
    (snapshot) => {
      statusBar.text = statusBarText(snapshot)
      statusBar.tooltip = statusBarTooltip(snapshot)
      statusBar.show()
    },
    { dictation, diffComments },
  )
  // Sugestões (T61): a feature fica guardada para os comandos internos de
  // teste lerem o seu estado (`registerTestCommands`, spec 25).
  let completionsFeature: CompletionsFeature | undefined
  const provider = new ChatViewProvider(runtime, context)
  const panels = new ChatPanelManager(runtime, context)
  // T67: conversas em worktrees — um `OpencodeServer` dedicado por
  // worktree (porta livre) e um segundo `ChatRuntime` com a raiz da
  // worktree como cwd; entra nas subscrições para parar tudo no fim.
  worktrees = new WorktreeManager({
    context,
    output,
    mainRuntime: runtime,
    dictation,
    diffComments,
    makeBridge: (baseUrl, password, directory) => new OpencodeBridge(baseUrl, password, directory, output),
  })
  // Servidor do agent-traces (T44): vive na runtime (o botão "Agentes" das
  // conversas usa-o) e entra nas subscrições para parar, no deactivate, só
  // o processo que esta extensão arrancou.
  context.subscriptions.push(runtime.traces)

  context.subscriptions.push(
    output,
    server,
    runtime,
    provider,
    panels,
    statusBar,
    // T67: os servidores de worktree param com a extensão (dispose
    // abaixo + `stopAllServers` no deactivate).
    worktrees,
    vscode.window.registerWebviewViewProvider(ChatViewProvider.viewType, provider, {
      webviewOptions: { retainContextWhenHidden: true },
    }),
    // Separadores do editor (T42): o serializador repõe cada painel aberto
    // depois de um reload da janela, religado à sessão que o webview guardou.
    vscode.window.registerWebviewPanelSerializer(ChatPanelManager.viewType, panels),
    // Conteúdo de antes dos ficheiros alterados pela sessão (T20): o lado
    // esquerdo do "Ver diff" (`opencode-before:`) lê o antes reconstruído do
    // patch que o ChatViewProvider guarda no working set, e `opencode-patch:`
    // serve o patch cru quando o ficheiro já mudou depois do agente.
    // `opencode-apply:` (T24) é o irmão destes para o "Aplicar ao ficheiro":
    // o mesmo provider serve o código proposto como lado direito do diff
    // que se mostra antes de gravar.
    vscode.workspace.registerTextDocumentContentProvider("opencode-before", runtime),
    vscode.workspace.registerTextDocumentContentProvider("opencode-patch", runtime),
    vscode.workspace.registerTextDocumentContentProvider("opencode-apply", runtime),
    // T72: documentos só de leitura da importação de plugins (lista de
    // comandos e resumo) — nunca untitled editáveis.
    vscode.workspace.registerTextDocumentContentProvider(PLUGIN_READONLY_SCHEME, pluginReadonlyProvider),
    vscode.commands.registerCommand("opencodeChat.newSession", () => provider.newSession()),
    vscode.commands.registerCommand("opencodeChat.showSessions", () => provider.showSessions()),
    vscode.commands.registerCommand("opencodeChat.addSelection", () => addSelection(provider)),
    vscode.commands.registerCommand("opencodeChat.addFile", (uri?: vscode.Uri) => addFile(provider, uri)),
    vscode.commands.registerCommand("opencodeChat.inlineChat", () => inlineChat(provider)),
    // Terminal inline (T60): Ctrl+I no terminal pede um comando ao agente
    // `plan` numa sessão temporária e deixa-o escolher no QuickPick.
    vscode.commands.registerCommand("opencodeChat.terminalAsk", () => terminalAsk(provider)),
    // Quick Chat (T60): separador efémero (viewType próprio, sem serializador).
    vscode.commands.registerCommand("opencodeChat.quickChat", () => panels.openQuickChat()),
    // Acções de código (T23): comando interno, sem entrada na paleta —
    // só o `CodeActionProvider` abaixo o invoca, com o payload validado
    // pelo núcleo (`parseCodeActionPayload`).
    vscode.commands.registerCommand("opencodeChat.codeAction", (payload?: unknown) =>
      runCodeAction(provider, payload),
    ),
    vscode.languages.registerCodeActionsProvider(
      { scheme: "file" },
      new OpenCodeCodeActionProvider(),
      {
        providedCodeActionKinds: [vscode.CodeActionKind.QuickFix, vscode.CodeActionKind.Refactor],
      },
    ),
    // Alterações no editor (T38): as CodeLens (Manter/Desfazer/Ver diff
    // por ficheiro e por bloco, comandos `opencodeChat.editor*`
    // registados pelo gestor) e a navegação entre alterações, sem
    // atalho por omissão no manifesto.
    vscode.languages.registerCodeLensProvider({ scheme: "file" }, runtime.editorChanges),
    vscode.commands.registerCommand("opencodeChat.nextChange", () => provider.nextEditorChange()),
    vscode.commands.registerCommand("opencodeChat.previousChange", () =>
      provider.previousEditorChange(),
    ),
    vscode.commands.registerCommand("opencodeChat.cycleEffort", () => provider.cycleEffort()),
    vscode.commands.registerCommand("opencodeChat.showAgents", () => provider.showAgents()),
    vscode.commands.registerCommand("opencodeChat.buildGraph", () => provider.buildGraph()),
    vscode.commands.registerCommand("opencodeChat.manageMcp", () => provider.manageMcp()),
    vscode.commands.registerCommand("opencodeChat.showPlugins", () => provider.showPlugins()),
    vscode.commands.registerCommand("opencodeChat.importCcPlugin", () => provider.importCcPlugin()),
    vscode.commands.registerCommand("opencodeChat.attachPageScreenshot", () => provider.attachPageScreenshot()),
    // T71: dictation toggle for the visible conversation (the mic
    // button in the composer sends `toggleDictation` to the same path).
    vscode.commands.registerCommand("opencodeChat.toggleDictation", () =>
      runtime.activeController()?.toggleDictationFromCommand(),
    ),
    // T69: diff comments — one CommentController for the whole extension.
    // `comments/commentThread/context` passes a CommentReply (thread + the
    // text already typed); the title menus pass the thread itself. Every
    // argument is revalidated inside the manager (a keybinding can call
    // these without any argument).
    vscode.commands.registerCommand("opencodeChat.addDiffComment", (reply?: vscode.CommentReply) =>
      diffComments.addCommentCommand(reply as vscode.CommentReply),
    ),
    vscode.commands.registerCommand("opencodeChat.deleteDiffComment", (thread?: unknown) =>
      diffComments.deleteCommentCommand(thread as vscode.CommentThread | undefined),
    ),
    vscode.commands.registerCommand("opencodeChat.sendDiffComments", (thread?: unknown) =>
      diffComments.sendFromCommand(thread as vscode.CommentThread | undefined),
    ),
    vscode.commands.registerCommand("opencodeChat.openInEditor", () => panels.openInEditor()),
    // T67: nova conversa isolada numa worktree (ramo novo + servidor
    // dedicado + separador do editor).
    vscode.commands.registerCommand("opencodeChat.newWorktreeConversation", (branch?: unknown) =>
      worktrees?.newWorktreeConversation(branch),
    ),
    vscode.commands.registerCommand("opencodeChat.moveConversationToEditor", () =>
      panels.moveSidebarConversationToEditor(),
    ),
    // Navegação no transcript (T49): prompts e blocos de código, com volta
    // ao início/fim. A conversa certa é a visível/focada (runtime), e o
    // salto/highlight acontece no webview (`navigate` no protocolo).
    vscode.commands.registerCommand("opencodeChat.previousPrompt", () =>
      runtime.navigateVisible("promptPrevious"),
    ),
    vscode.commands.registerCommand("opencodeChat.nextPrompt", () =>
      runtime.navigateVisible("promptNext"),
    ),
    vscode.commands.registerCommand("opencodeChat.previousCodeBlock", () =>
      runtime.navigateVisible("codePrevious"),
    ),
    vscode.commands.registerCommand("opencodeChat.nextCodeBlock", () =>
      runtime.navigateVisible("codeNext"),
    ),
    vscode.commands.registerCommand("opencodeChat.generateCommitMessage", () =>
      generateCommitMessageCommand(provider),
    ),
    vscode.commands.registerCommand("opencodeChat.restartServer", () => provider.restart()),
    vscode.commands.registerCommand("opencodeChat.showLogs", () => output.show()),
    // Sugestões inline + próxima edição (T61): registo isolado em
    // `src/completions.ts`/`src/nextEdit.ts`; usa só os providers já lidos
    // pela runtime para o fallback de baseURL e nunca arranca o servidor.
    (() => {
      const registered = registerCompletions(context, {
        providerSummaries: () => runtime.providerSummaries(),
        activeModelID: () => runtime.activeModelID(),
        log: (line) => output.appendLine(line),
      })
      completionsFeature = registered.feature
      return registered.disposable
    })(),
  )

  // Comandos de teste (T30, `test:integration`): dupla guarda (T32).
  // `__OPENCODE_TEST__` é um `define` do esbuild (`esbuild.mjs`): falso
  // no build de produção e só verdadeiro no build com
  // `--test-commands`, que só o runner de integração faz. O registo
  // vive em `src/testCommands.ts`, referenciado só através deste
  // `define` — em produção a condição dobra para `undefined` e o
  // tree-shaking deixa o módulo (e os registos) fora do bundle. E
  // dentro do build de integração, a variável de ambiente
  // OPENCODE_CHAT_TEST ainda tem de ser exactamente "1" — que só o
  // runner define (em `extensionTestsEnv`, ver
  // `test/integration/run.mjs`). Não estão no `package.json` (sem
  // título na paleta): servem só para a suite dentro do VS Code de
  // teste arrancar o servidor e enviar um prompt pela extensão,
  // recebendo de volta a sessão e as parts do assistente.
  const testRegistrar = __OPENCODE_TEST__ ? registerTestCommands : undefined
  if (testRegistrar && process.env.OPENCODE_CHAT_TEST === "1") {
    testRegistrar(provider, runtime, panels, context, completionsFeature)
    // T67: worktrees abertas (raiz, porta, servidor a correr) para a suite.
    context.subscriptions.push(
      vscode.commands.registerCommand("opencodeChat._test.worktrees", () => worktrees?.testSnapshot() ?? []),
      vscode.commands.registerCommand("opencodeChat._test.worktreeSend", (args?: { text?: unknown; modelID?: unknown }) =>
        worktrees?.testSendPrompt(String(args?.text ?? ""), String(args?.modelID ?? "")),
      ),
      // Respostas para os próximos diálogos modais (`showModal`), por ordem.
      vscode.commands.registerCommand("opencodeChat._test.modalAnswers", (answers?: unknown) => queueModalAnswers(answers)),
    )
  }
}

async function addSelection(provider: ChatViewProvider): Promise<void> {
  const editor = vscode.window.activeTextEditor
  if (!editor || editor.selection.isEmpty) {
    void vscode.window.showInformationMessage("Seleciona algum texto no editor primeiro.")
    return
  }
  // Guarda T32: só ficheiros do workspace (esquema `file:` e caminho
  // real dentro das pastas abertas) — documentos sem título ou de
  // outros esquemas não entram como chip.
  if (editor.document.uri.scheme !== "file" || !isInWorkspace(editor.document.uri)) {
    void vscode.window.showErrorMessage(
      "Só dá para adicionar a seleção de um ficheiro dentro do projeto.",
    )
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
  // Guarda T32: a mesma de `addSelection` — `file:` dentro do workspace
  // pelo caminho real; o URI do menu de contexto pode ser de outro
  // esquema ou de fora das pastas abertas.
  if (target.scheme !== "file" || !isInWorkspace(target)) {
    void vscode.window.showErrorMessage("Só dá para adicionar ficheiros dentro do projeto.")
    return
  }
  await provider.addChip(fileToPart(target))
}

/**
 * Chat inline (T22, `Ctrl+I`): fotografia o contexto do editor (a seleção,
 * havendo uma, ou o ficheiro inteiro) antes de a caixa roubar o foco,
 * pede a instrução numa `InputBox` e entrega tudo ao `sendInlineChat` do
 * provider — agente `build`, modelo predefinido, fila de T18 se estiver
 * ocupado e, no fim da volta, as decorações do editor (T60, sem abrir o
 * separador de diff). Cancelar a caixa (Esc) não envia nada. Só ficheiros
 * do workspace entram, pela mesma guarda do contexto implícito (T21).
 *
 * Documento com alterações não guardadas (T60): antes da caixa (para não
 * perder texto já escrito), uma confirmação modal "Guardar e continuar";
 * guardar falhar ou cancelar pára tudo — o agente leria o texto antigo do
 * disco e a edição colidiria com o buffer.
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
      realPathResolver,
    )
  ) {
    void vscode.window.showInformationMessage("Este ficheiro está fora do projeto.")
    return
  }
  if (editor.document.isDirty) {
    const choice = await vscode.window.showWarningMessage(
      "Este ficheiro tem alterações não guardadas. O agente lê o texto do disco e a edição pode colidir com as tuas alterações.",
      { modal: true },
      "Guardar e continuar",
    )
    if (choice !== "Guardar e continuar") return
    try {
      await editor.document.save()
    } catch {
      void vscode.window.showErrorMessage("Não foi possível guardar o ficheiro. Continua a editar ou guarda manualmente.")
      return
    }
    if (editor.document.isDirty) {
      void vscode.window.showErrorMessage("Não foi possível guardar o ficheiro. Continua a editar ou guarda manualmente.")
      return
    }
  }
  // Fotografado antes de a caixa roubar o foco.
  const item = editor.selection.isEmpty ? fileToPart(editor.document.uri) : selectionToPart(editor)
  const anchor = inlineAnchor(editor)
  const instruction = await vscode.window.showInputBox({
    prompt: `OpenCode inline — ${item.chip.label}`,
    placeHolder: "O que queres fazer com isto?",
    validateInput: (value) =>
      prepareInlineChat(value, item.chip.kind === "selection") ? undefined : "Escreve uma instrução.",
  })
  if (instruction === undefined) return
  await provider.sendInlineChat(item, instruction, [...anchor.candidates], anchor)
}

/**
 * O envio inline a partir de um editor já aberto e com a instrução dada,
 * sem a `InputBox`: só para o comando interno de teste `_test.inlineChat`.
 */
export async function sendInlineFromEditor(
  provider: ChatViewProvider,
  editor: vscode.TextEditor,
  instruction: string,
): Promise<void> {
  const item = editor.selection.isEmpty ? fileToPart(editor.document.uri) : selectionToPart(editor)
  const anchor = inlineAnchor(editor)
  await provider.sendInlineChat(item, instruction, [...anchor.candidates], anchor)
}

/** Âncora do editor para o pedido inline (T60): ficheiro + linha/coluna do cursor. */
function inlineAnchor(editor: vscode.TextEditor): InlineAnchor {
  return {
    fsPath: editor.document.uri.fsPath,
    line: editor.selection.active.line,
    character: editor.selection.active.character,
    candidates: [relativePath(editor.document.uri), editor.document.uri.fsPath],
  }
}

/** O URI está dentro de alguma pasta do workspace pelo caminho real? (a guarda de T21/T22, com symlinks resolvidos desde a T32). */
function isInWorkspace(uri: vscode.Uri): boolean {
  const folders = vscode.workspace.workspaceFolders
  return (
    !!folders &&
    folders.length > 0 &&
    isInsideFolders(
      uri.fsPath,
      folders.map((f) => f.uri.fsPath),
      process.platform,
      realPathResolver,
    )
  )
}

function toTextRange(range: vscode.Range): TextRangeLike {
  return {
    startLine: range.start.line,
    startCharacter: range.start.character,
    endLine: range.end.line,
    endCharacter: range.end.character,
  }
}

function toVscodeRange(range: TextRangeLike): vscode.Range {
  return new vscode.Range(range.startLine, range.startCharacter, range.endLine, range.endCharacter)
}

function severityLabel(severity: vscode.DiagnosticSeverity): string {
  switch (severity) {
    case vscode.DiagnosticSeverity.Warning:
      return "Aviso"
    case vscode.DiagnosticSeverity.Information:
      return "Informação"
    case vscode.DiagnosticSeverity.Hint:
      return "Dica"
    default:
      return "Erro"
  }
}

function toDiagnosticLike(diagnostic: vscode.Diagnostic): DiagnosticLike {
  const code =
    typeof diagnostic.code === "string" || typeof diagnostic.code === "number"
      ? diagnostic.code
      : diagnostic.code?.value
  return {
    message: diagnostic.message,
    range: toTextRange(diagnostic.range),
    severity: severityLabel(diagnostic.severity),
    ...(diagnostic.source ? { source: diagnostic.source } : {}),
    ...(code !== undefined ? { code } : {}),
  }
}

/**
 * Acções de código (T23): na lâmpada do editor, "Corrigir com OpenCode"
 * para os diagnósticos do contexto (quick fix, com os diagnósticos
 * anexados para aparecer também na vista de Problemas) e "Explicar com
 * OpenCode" para a seleção pedida (refactor). Quem decide o que oferecer
 * é o núcleo puro (`planCodeActions`); aqui só se converte entre as
 * formas do VS Code e as do núcleo e se embrulha o payload no comando —
 * executar é `runCodeAction`. Só ficheiros do workspace (`scheme: file`
 * no registo e a mesma guarda do contexto implícito): nem a lâmpada
 * aparece fora do projeto. A extensão activa também em
 * `onStartupFinished` (ver `package.json`) para registar este provider
 * antes de a vista ser aberta: sem isso, a lâmpada só existia depois
 * de abrir o painel pela primeira vez.
 */
class OpenCodeCodeActionProvider implements vscode.CodeActionProvider {
  provideCodeActions(
    document: vscode.TextDocument,
    range: vscode.Range | vscode.Selection,
    context: vscode.CodeActionContext,
  ): vscode.CodeAction[] {
    if (document.uri.scheme !== "file" || !isInWorkspace(document.uri)) return []
    const fileLabel = relativePath(document.uri)
    const planned = planCodeActions({
      diagnostics: context.diagnostics.map(toDiagnosticLike),
      range: toTextRange(range),
      only: context.only?.value,
    })
    return planned.map((action) => {
      const kind =
        action.intent === "fix" ? vscode.CodeActionKind.QuickFix : vscode.CodeActionKind.Refactor
      const codeAction = new vscode.CodeAction(action.title, kind)
      if (action.intent === "fix") codeAction.diagnostics = [...context.diagnostics]
      const payload: CodeActionPayload = {
        intent: action.intent,
        uri: document.uri.toString(),
        fileLabel,
        range: action.range,
        diagnostics: action.diagnostics,
      }
      codeAction.command = {
        title: action.title,
        command: "opencodeChat.codeAction",
        arguments: [payload],
      }
      return codeAction
    })
  }
}

/**
 * Executa a acção escolhida na lâmpada (T23): valida o payload pelo
 * núcleo, confirma outra vez que o ficheiro está no workspace (o menu
 * pode ter ficado aberto enquanto o documento mudava de sítio), reabre
 * o documento e manda o prompt já montado pelo núcleo ao chat
 * (`sendCodeAction`: agente `build` para corrigir — com a gama do erro
 * como contexto, ou o ficheiro inteiro havendo vários diagnósticos —
 * e `plan` para explicar, com a seleção fotografada). As gamas são
 * aparadas ao documento actual antes de ler texto: entre oferecer e
 * executar, o ficheiro pode ter encolhido. Payload inválido (o comando
 * invocado à mão, sem acção nenhuma) não faz nada.
 */
async function runCodeAction(provider: ChatViewProvider, raw: unknown): Promise<void> {
  const payload = parseCodeActionPayload(raw)
  if (!payload) return
  const uri = vscode.Uri.parse(payload.uri)
  if (uri.scheme !== "file" || !isInWorkspace(uri)) {
    void vscode.window.showInformationMessage("Este ficheiro está fora do projeto.")
    return
  }
  let document: vscode.TextDocument
  try {
    document = await vscode.workspace.openTextDocument(uri)
  } catch {
    void vscode.window.showInformationMessage(`Ficheiro não encontrado: ${payload.fileLabel}.`)
    return
  }
  const agent = agentForCodeAction(payload.intent)
  if (payload.intent === "explain") {
    const clamped = clampRangeToLineCount(payload.range, document.lineCount)
    if (!clamped) return
    const range = toVscodeRange(clamped)
    if (range.isEmpty) {
      void vscode.window.showInformationMessage("A seleção já não existe no ficheiro.")
      return
    }
    const text = buildExplainPrompt(payload.fileLabel, clamped)
    if (!text) return
    await provider.sendCodeAction(rangeToPart(document, range), text, agent, [])
    return
  }
  const text = buildFixPrompt(payload.fileLabel, payload.diagnostics)
  if (!text) return
  const [first] = payload.diagnostics
  const clampedFirst = first ? clampRangeToLineCount(first.range, document.lineCount) : undefined
  const item =
    payload.diagnostics.length === 1 && clampedFirst
      ? rangeToPart(document, toVscodeRange(clampedFirst))
      : fileToPart(uri)
  // A mesma pré-visualização no editor do inline (T60): âncora = o cursor
  // (ou o início do diagnóstico, sem selecção) no ficheiro do payload.
  const active = vscode.window.visibleTextEditors.find(
    (e) => e.document.uri.fsPath === uri.fsPath,
  )
  const anchor: InlineAnchor = {
    fsPath: uri.fsPath,
    line: active?.selection.active.line ?? clampedFirst?.startLine ?? 0,
    character: active?.selection.active.character ?? clampedFirst?.startCharacter ?? 0,
    candidates: [payload.fileLabel, uri.fsPath],
  }
  await provider.sendCodeAction(item, text, agent, [payload.fileLabel, uri.fsPath], anchor)
}

/**
 * Terminal inline (T60): `Ctrl+I` com o terminal em foco. Captura o terminal
 * activo ANTES da caixa; pede o pedido numa InputBox; gera um comando com o
 * agente `plan` numa sessão temporária (modelo activo do chat e variante,
 * apagada no fim, progresso cancelável) e deixa escolher no QuickPick:
 * inserir (sem executar), executar (com confirmação modal do comando
 * completo) ou copiar. Cancelar em qualquer passo pára tudo.
 */
async function terminalAsk(provider: ChatViewProvider): Promise<void> {
  const terminal = vscode.window.activeTerminal
  if (!terminal) {
    void vscode.window.showInformationMessage("Abre um terminal primeiro.")
    return
  }
  const request = await vscode.window.showInputBox({
    prompt: "OpenCode: pedir comando para o terminal",
    placeHolder: "O que queres correr?",
    validateInput: (value) => (value.trim() === "" ? "Escreve um pedido." : undefined),
  })
  if (request === undefined) return
  const text = request.trim()
  if (text === "") return
  // `shellPath` só existe em `TerminalOptions` (o `ExtensionTerminalOptions`
  // não o tem): estreita com `in` antes de ler.
  const creationOptions = terminal.creationOptions
  const shellPath = "shellPath" in creationOptions ? creationOptions.shellPath : undefined
  const shellBase = shellPath ? shellPath.replace(/[\\/]+$/, "").split(/[\\/]/).pop() : undefined
  const shell =
    (shellBase && shellBase.trim() !== "" ? shellBase.trim() : undefined) ??
    (terminal.name && terminal.name.trim() !== "" ? terminal.name.trim() : undefined) ??
    vscode.env.shell
  const cwd =
    terminal.shellIntegration?.cwd?.fsPath ?? vscode.workspace.workspaceFolders?.[0]?.uri.fsPath
  const prompt = buildTerminalPrompt(text, { shell, platform: process.platform, cwd })

  let command: string | undefined
  let cancelled = false
  try {
    command = await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: "OpenCode: a pedir o comando…",
        cancellable: true,
      },
      async (_progress, token) => {
        const controller = new AbortController()
        const sub = token.onCancellationRequested(() => {
          cancelled = true
          controller.abort()
        })
        try {
          const raw = await provider.generateTerminalCommand(prompt, controller.signal)
          return extractSingleCommand(raw)
        } finally {
          sub.dispose()
        }
      },
    )
  } catch (err) {
    // Cancelar é silencioso, qualquer que seja o erro que daí venha.
    if (cancelled) return
    void vscode.window.showErrorMessage(
      `Não foi possível pedir o comando: ${err instanceof Error ? err.message : String(err)}`,
    )
    return
  }
  if (cancelled) return
  if (command === undefined) {
    void vscode.window.showErrorMessage(
      "O modelo não devolveu um único comando numa linha. Tenta outra vez com um pedido mais directo.",
    )
    return
  }

  const stillOpen = (): boolean => vscode.window.terminals.includes(terminal)
  type TerminalPick = vscode.QuickPickItem & { choice: "insert" | "run" | "copy" }
  const picks: TerminalPick[] = stillOpen()
    ? [
        { label: "Inserir no terminal", detail: command, choice: "insert" },
        { label: "Executar", detail: command, choice: "run" },
        { label: "Copiar", detail: command, choice: "copy" },
      ]
    : [{ label: "Copiar", detail: command, choice: "copy" }]
  const pick = await vscode.window.showQuickPick(picks, {
    title: "Comando para o terminal",
    placeHolder: command,
    matchOnDetail: true,
  })
  if (!pick) return
  if (pick.choice === "copy") {
    await vscode.env.clipboard.writeText(command)
    void vscode.window.showInformationMessage("Comando copiado.")
    return
  }
  if (!stillOpen()) {
    void vscode.window.showInformationMessage("O terminal fechou. O comando foi copiado para o clipboard.")
    await vscode.env.clipboard.writeText(command)
    return
  }
  if (pick.choice === "insert") {
    terminal.show(true)
    terminal.sendText(command, false)
    return
  }
  // Executar: confirmação modal com o comando completo antes de qualquer envio.
  const confirm = await vscode.window.showWarningMessage(
    `Executar este comando no terminal?\n\n${command}`,
    { modal: true },
    "Executar",
  )
  if (confirm !== "Executar") return
  if (!stillOpen()) {
    void vscode.window.showInformationMessage("O terminal fechou. O comando foi copiado para o clipboard.")
    await vscode.env.clipboard.writeText(command)
    return
  }
  terminal.show(true)
  terminal.sendText(command, true)
}

/** API `vscode.git` (só a parte usada aqui): repositórios e a caixa de input de cada um. */
interface GitRepositoryLike {
  rootUri: vscode.Uri
  inputBox: { value: string }
}
interface GitApiLike {
  repositories: readonly GitRepositoryLike[]
}

/**
 * O repositório git que cobre `cwd` (a primeira pasta do workspace), pela
 * API `vscode.git`: o que tiver a raiz à volta de `cwd`
 * (`selectGitRepositoryRoot` em `core/commit.ts`). O primeiro repositório
 * da lista só vale como reserva quando há exactamente um (T33); com vários
 * sem correspondência (ou nenhum), lança erro em português de Portugal em
 * vez de escrever a mensagem na caixa do repositório errado — quem chama
 * mostra esse erro e não gera nada. Sem extensão git (ou sem a sua API),
 * devolve `undefined` e quem chama usa `cwd` para o `git diff` e outra
 * saída para a mensagem. A API não está nos tipos de `@types/vscode`, por
 * isso os tipos estruturais locais.
 */
async function gitRepositoryFor(cwd: string): Promise<GitRepositoryLike | undefined> {
  const ext = vscode.extensions.getExtension<{ getAPI(version: number): GitApiLike }>("vscode.git")
  if (!ext) return undefined
  const api = ext.exports ?? (await ext.activate())
  const gitApi = api.getAPI(1)
  if (!gitApi) return undefined
  const repositories = gitApi.repositories ?? []
  const root = selectGitRepositoryRoot(
    repositories.map((r) => r.rootUri.fsPath),
    cwd,
    process.platform,
  )
  return repositories.find((r) => r.rootUri.fsPath === root)
}

/** Corre `git -C cwd …` e devolve o stdout; buffer grande porque um diff pode passar o limite por omissão. */
function gitOutput(cwd: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      "git",
      ["-C", cwd, ...args],
      { windowsHide: true, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 },
      (err, stdout) => (err ? reject(err) : resolve(stdout))
    )
  })
}

/**
 * Mensagem de commit (T25, botão no Source Control e comando homónimo):
 * lê o diff do repositório — `git diff --cached` quando há algo em stage,
 * senão o diff total contra `HEAD` (com fallback para `git diff` simples
 * num repositório ainda sem commits) — monta o prompt pelo núcleo
 * (`buildCommitPrompt`, diff cortado a 30 000 caracteres com aviso) e
 * pede a mensagem a uma sessão temporária com o agente `plan` e o modelo
 * `opencodeChat.commitModel` (predefinido `gateway/muse-ember`), via
 * `ChatViewProvider.generateCommitMessage`, que apaga a sessão no fim.
 * O resultado limpo vai para a caixa de input do repositório
 * (`vscode.git`); sem extensão git acessível por essa API, vai para o
 * clipboard com um aviso, para não se perder (com a API presente mas
 * repositório ambíguo, erro em pt-PT e nada é gerado — T33). Sem
 * alterações, avisa e não gasta um pedido.
 */
async function generateCommitMessageCommand(provider: ChatViewProvider): Promise<void> {
  const folder = vscode.workspace.workspaceFolders?.[0]
  if (!folder) {
    void vscode.window.showInformationMessage("Abre uma pasta primeiro.")
    return
  }
  let repository: GitRepositoryLike | undefined
  try {
    repository = await gitRepositoryFor(folder.uri.fsPath)
  } catch (err) {
    // Repositório ambíguo/ausente pela API git (T33): erro em pt-PT e nada
    // de mensagem gerada para a caixa de outro repositório.
    void vscode.window.showErrorMessage(err instanceof Error ? err.message : String(err))
    return
  }
  const cwd = repository?.rootUri.fsPath ?? folder.uri.fsPath
  let diff: string
  try {
    const cached = await gitOutput(cwd, ["diff", "--cached"])
    let total = ""
    if (cached.trim() === "") {
      try {
        total = await gitOutput(cwd, ["diff", "HEAD"])
      } catch {
        total = await gitOutput(cwd, ["diff"])
      }
    }
    diff = pickCommitDiff(cached, total)
  } catch (err) {
    void vscode.window.showErrorMessage(
      `Não foi possível ler o diff do git: ${err instanceof Error ? err.message : String(err)}`,
    )
    return
  }
  if (diff.trim() === "") {
    void vscode.window.showInformationMessage("Não há alterações para gerar uma mensagem de commit.")
    return
  }
  const modelID =
    vscode.workspace.getConfiguration("opencodeChat").get<string>("commitModel")?.trim() ||
    "gateway/muse-ember"
  let message: string
  try {
    message = await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: "OpenCode: a gerar mensagem de commit…",
        cancellable: false,
      },
      () => provider.generateCommitMessage(buildCommitPrompt(diff), modelID),
    )
  } catch (err) {
    void vscode.window.showErrorMessage(
      `Não foi possível gerar a mensagem de commit: ${err instanceof Error ? err.message : String(err)}`,
    )
    return
  }
  if (repository) {
    repository.inputBox.value = message
    void vscode.commands.executeCommand("workbench.view.scm")
  } else {
    await vscode.env.clipboard.writeText(message)
    void vscode.window.showInformationMessage(
      "Mensagem de commit gerada e copiada para o clipboard (caixa do Source Control indisponível).",
    )
  }
}

export async function deactivate(): Promise<void> {
  // T44: para também o servidor do agent-traces se foi esta extensão que o
  // arrancou (o gestor está nas subscrições da runtime; aqui só o explicitamos
  // para a ordem ser clara — o `dispose` dele é o mesmo `stop`).
  // T59: os forks de pergunta lateral são apagados no dispose de cada
  // conversa (runtime nas subscrições) e os esquecidos na activação seguinte.
  // T67: TODOS os servidores de worktree param aqui (e no dispose das
  // subscrições) — nenhum `opencode serve` fica a correr após fechar.
  await worktrees?.stopAllServers()
  await server?.stop()
}
