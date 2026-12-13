/**
 * Conversas isoladas em worktrees (T67): comando "Nova conversa numa
 * worktree", um servidor `opencode serve` por worktree (porta livre,
 * contador de referências) e o fecho da última conversa de cada
 * worktree (juntar ao ramo actual / manter / apagar).
 *
 * Desenho (resumo; ver o relatório T67):
 * - Por worktree existe UMA entrada com `{ server, runtime, refs }`: o
 *   servidor é um `OpencodeServer` com porta explícita (T67 em
 *   `server.ts`) e a runtime é um segundo `ChatRuntime` com
 *   `worktreeOptions` — a sua `cwd` é a raiz da worktree em vez da
 *   primeira pasta do workspace, e a validação de caminhos
 *   (`validationFolders`) é contra essa raiz.
 * - O que um segundo `ChatRuntime` registaria globalmente foi
 *   neutralizado nas opções: o gestor de decorações/CodeLens do editor
 *   é o da principal (regista comandos globais, não pode duplicar-se) e
 *   NÃO pinta as alterações da worktree — as decorações do editor são de
 *   outro track; numa conversa de worktree as alterações ficam na lista
 *   "Alterações" do chat, com Desfazer/Manter/Ver diff. A captura de
 *   saída de terminais e a barra de estado são só da principal, e os
 *   documentos virtuais `opencode-before:`/`opencode-patch:` continuam
 *   servidos só pela principal (um "Ver diff" de uma conversa de
 *   worktree mostra o patch cru, o fallback já existente).
 * - O `TracesServer` (T44) é por runtime: uma runtime de worktree tem
 *   o seu, mas só arranca se o botão "Agentes" for usado numa conversa
 *   de worktree (e é parado no dispose da runtime — nunca deixa
 *   processos para trás). O `GraphBuilder` idem: só corre se a pílula
 *   do grafo for usada lá (lê/escreve `graphify-out` à volta da
 *   worktree, que é o sítio certo para esse servidor).
 * - Fechar a última conversa de uma worktree PARA o servidor (refcount
 *   chega a zero) e pergunta em pt-PT: "Juntar ao ramo atual"
 *   (`git merge <branch>` na repo principal; conflitos ficam para o
 *   utilizador, nunca resolvidos automaticamente), "Manter worktree"
 *   (a pasta e o ramo ficam; nada mais acontece) ou "Apagar worktree".
 *   Apagar verifica `git status --porcelain` na worktree: com
 *   alterações por commitar, pergunta OUTRA VEZ com aviso modal e só
 *   então `git worktree remove --force`; limpa, `git worktree remove`.
 *   O ramo nunca é apagado em silêncio e nunca há push.
 * - `dispose()` (nas subscrições e no `deactivate`) para todos os
 *   servidores de worktree: nenhum processo `opencode` fica a correr
 *   depois de o VS Code fechar.
 */
import { showModal } from "./testHooks"
import { execFile } from "node:child_process"
import * as fs from "node:fs"
import * as net from "node:net"
import * as path from "node:path"
import { randomUUID } from "node:crypto"
import * as vscode from "vscode"
import { OpencodeBridge } from "./opencodeClient"
import { OpencodeServer } from "./server"
import { ChatRuntime, type ConversationController } from "./conversation"
import type { DictationController } from "./voice"
import type { DiffCommentsManager } from "./diffComments"
import type { FileChange } from "./core/diff"
import {
  WorktreeServers,
  hasUncommittedChanges,
  mergeArgs,
  removeMode,
  suggestFreePort,
  validateBranchName,
  worktreeAddArgs,
  worktreePanelTitle,
  worktreePath,
  worktreeRemoveArgs,
  type CloseWorktreeAction,
} from "./core/worktrees"

interface WorktreeEntry {
  /** Raiz da worktree (cwd do servidor e pasta validada). */
  root: string
  /** Repo principal (onde o merge e o remove correm). */
  repoRoot: string
  /** Ramo da worktree. */
  branch: string
  server: OpencodeServer
  runtime: ChatRuntime
  /** Porta do servidor (reservada no pool enquanto a entrada vive). */
  port: number
  /** Última conversa aberta nesta worktree (só para os testes de integração). */
  lastController?: ConversationController
}

/** Opções do gestor (tudo injectado por `extension.ts`). */
export interface WorktreeManagerDeps {
  context: vscode.ExtensionContext
  output: vscode.OutputChannel
  mainRuntime: ChatRuntime
  /** The ONE extension-wide dictation controller (T71), shared with the main runtime. */
  dictation: DictationController
  /** The ONE extension-wide diff-comments manager (T69), shared with the main runtime. */
  diffComments: DiffCommentsManager
  makeBridge: (baseUrl: string, password: string, directory: string) => OpencodeBridge
}

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

/** Corre um comando git sem shell (array de argumentos, nunca string). */
function git(cwd: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      "git",
      ["-C", cwd, ...args],
      { cwd, windowsHide: true, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 },
      (err, stdout, stderr) => {
        if (err) {
          const detail = (stderr || "").trim().split(/\r?\n/).pop() ?? ""
          reject(new Error(detail || errText(err)))
        } else {
          resolve(stdout)
        }
      },
    )
  })
}

/** Porta livre de verdade? (ligação de teste — o "real check with net" do briefing). */
function portFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const sock = net.connect({ port, host: "127.0.0.1" })
    sock.once("connect", () => {
      sock.destroy()
      resolve(false)
    })
    sock.once("error", () => resolve(true))
  })
}

export class WorktreeManager implements vscode.Disposable {
  private readonly entries = new Map<string, WorktreeEntry>()
  private readonly refs = new WorktreeServers()
  private disposed = false
  private readonly mediaRoot: vscode.Uri
  private readonly iconPath: vscode.Uri

  constructor(private readonly deps: WorktreeManagerDeps) {
    this.mediaRoot = vscode.Uri.joinPath(deps.context.extensionUri, "media")
    this.iconPath = vscode.Uri.joinPath(deps.context.extensionUri, "media", "icon.svg")
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    for (const entry of [...this.entries.values()]) {
      entry.runtime.dispose()
      void entry.server.stop()
    }
    this.entries.clear()
    this.refs.clear()
  }

  /** Integration tests only: open worktrees, their ports and whether the server runs. */
  testSnapshot(): { root: string; branch: string; port: number; running: boolean }[] {
    return [...this.entries.values()].map((e) => ({ root: e.root, branch: e.branch, port: e.port, running: e.server.running }))
  }

  /** Integration tests only: send a prompt through the last conversation of the first worktree. */
  async testSendPrompt(text: string, modelID: string): Promise<unknown> {
    const entry = [...this.entries.values()][0]
    if (!entry?.lastController) throw new Error("Nenhuma conversa de worktree aberta.")
    return entry.lastController.testSendPrompt(text, modelID)
  }

  /** Pára todos os servidores de worktree (chamado no `deactivate`). */
  async stopAllServers(): Promise<void> {
    const stops = [...this.entries.values()].map((e) => e.server.stop())
    await Promise.allSettled(stops)
  }

  // ---------- comando: nova conversa numa worktree ----------

  /**
   * "OpenCode: Nova conversa numa worktree": ramo → `git worktree add`
   * → servidor dedicado → separador do editor ligado a ele. Qualquer
   * falha pelo caminho mostra erro em pt-PT e não continua (nada de
   * passos seguintes depois de cancelar/falhar).
   */
  async newWorktreeConversation(branchArg?: unknown): Promise<void> {
    const repoRoot = await this.repoRootOfFirstFolder()
    if (!repoRoot) {
      void vscode.window.showErrorMessage(
        "Esta pasta não está num repositório git. Abre a raíz do repositório (ou uma pasta dentro dele) e tenta outra vez.",
      )
      return
    }

    let existing: string[] = []
    try {
      const out = await git(repoRoot, ["branch", "--list", "--format=%(refname:short)"])
      existing = out.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)
    } catch {
      existing = []
    }

    // Um ramo passado ao comando (testes de integração) salta a pergunta;
    // a mesma validação corre a seguir.
    const branchRaw = typeof branchArg === "string" ? branchArg : await vscode.window.showInputBox({
      title: "OpenCode: Nova conversa numa worktree",
      prompt: "Nome do ramo novo para a worktree",
      placeHolder: "ex.: feat/minha-funcionalidade",
      validateInput: (value) => {
        const v = validateBranchName(value, existing)
        return v.ok ? undefined : v.reason
      },
    })
    // Cancelar (Esc) pára aqui: nada é criado.
    if (branchRaw === undefined) return
    const validation = validateBranchName(branchRaw, existing)
    if (!validation.ok) {
      void vscode.window.showErrorMessage(validation.reason)
      return
    }
    const branch = validation.branch
    const root = worktreePath(repoRoot, branch, process.platform)

    const existingEntry = this.findEntry(root)
    if (existingEntry && existingEntry.branch === branch) {
      // Worktree já aberta nesta janela: nova conversa no mesmo servidor.
      await this.openConversation(existingEntry)
      return
    }
    if (fs.existsSync(root)) {
      // A pasta já existe mas não é uma worktree nossa (ou foi apagada
      // do registo): não se apaga nem se regista por cima.
      void vscode.window.showErrorMessage(
        `A pasta ${root} já existe. Liberta-a ou escolhe outro nome de ramo.`,
      )
      return
    }

    try {
      await git(repoRoot, worktreeAddArgs(root, branch))
    } catch (err) {
      void vscode.window.showErrorMessage(
        `Não foi possível criar a worktree: ${errText(err)}`,
      )
      return
    }

    let entry: WorktreeEntry
    try {
      entry = await this.ensureEntry(repoRoot, branch, root)
    } catch (err) {
      void vscode.window.showErrorMessage(
        `Worktree criada, mas o servidor não arrancou: ${errText(err)}`,
      )
      return
    }
    await this.openConversation(entry)
  }

  /** Raiz do repo git que contém a primeira pasta aberta, ou `undefined`. */
  private async repoRootOfFirstFolder(): Promise<string | undefined> {
    const folder = vscode.workspace.workspaceFolders?.[0]
    if (!folder) return undefined
    try {
      const out = await git(folder.uri.fsPath, ["rev-parse", "--show-toplevel"])
      const root = out.trim().split(/\r?\n/).pop()?.trim()
      return root && fs.existsSync(root) ? root : undefined
    } catch {
      return undefined
    }
  }

  private findEntry(root: string): WorktreeEntry | undefined {
    const key = rootKey(root)
    for (const entry of this.entries.values()) {
      if (rootKey(entry.root) === key) return entry
    }
    return undefined
  }

  /**
   * Garante servidor + runtime desta worktree (um por raiz, porta
   * livre real). O refcount sobe por CONVERSA (em `openConversation`),
   * não aqui — uma entrada sem conversas pára no fecho da última.
   */
  private async ensureEntry(repoRoot: string, branch: string, root: string): Promise<WorktreeEntry> {
    const existing = this.findEntry(root)
    if (existing) return existing

    const reserved = new Set([...this.entries.values()].map((e) => e.port))
    const mainPort = this.deps.mainRuntime.server.fixedPort
    // Porta livre de verdade: sugere do intervalo e confirma com net.
    let port: number | undefined
    const inUse = new Set<number>()
    if (mainPort !== undefined) inUse.add(mainPort)
    for (let attempt = 0; attempt < 8 && port === undefined; attempt++) {
      const candidate = suggestFreePort(inUse, reserved)
      if (candidate === undefined) break
      if (await portFree(candidate)) {
        port = candidate
      } else {
        inUse.add(candidate)
      }
    }
    if (port === undefined) {
      throw new Error("Não foi possível encontrar uma porta livre para o servidor da worktree.")
    }

    const server = new OpencodeServer(this.deps.output, port)
    const runtime = new ChatRuntime(
      this.deps.context,
      server,
      (baseUrl, password, directory) => this.deps.makeBridge(baseUrl, password, directory),
      this.deps.output,
      undefined, // sem barra de estado (a da principal manda)
      {
        worktreeRoot: root,
        sharedEditorChanges: this.deps.mainRuntime.editorChanges,
        sharedTerminalCapture: true,
        dictation: this.deps.dictation,
        diffComments: this.deps.diffComments,
      },
    )
    const entry: WorktreeEntry = { root, repoRoot, branch, server, runtime, port }
    this.entries.set(rootKey(root), entry)
    return entry
  }

  /**
   * Abre uma conversa (separador do editor) ligada ao servidor desta
   * worktree: título `[<branch>] ...`, refcount sobe, e ao fechar o
   * separador a última conversa dispara a pergunta de fecho.
   */
  private async openConversation(entry: WorktreeEntry): Promise<void> {
    const branch = entry.branch
    const column = vscode.window.activeTextEditor ? vscode.ViewColumn.Beside : vscode.ViewColumn.Active
    const panel = vscode.window.createWebviewPanel(
      "opencodeChat.panel",
      worktreePanelTitle(branch),
      column,
      {
        enableScripts: true,
        localResourceRoots: [this.mediaRoot],
        retainContextWhenHidden: true,
      },
    )
    panel.iconPath = this.iconPath
    const id = `worktree-panel-${randomUUID()}`
    const controller: ConversationController = entry.runtime.createController(id, {
      kind: "panel",
      focus: () => panel.reveal(panel.viewColumn, false),
      isVisible: () => panel.visible,
      onFocused: () => entry.runtime.noteFocusedController(id),
    })
    // Título `[<branch>] …`: o anfitrião repinta quando a sessão o aprende.
    // Encadeia: cada conversa desta worktree repinta só o seu separador.
    const previous = entry.runtime.onSessionChanged
    entry.runtime.onSessionChanged = (c) => {
      previous?.(c)
      if (c === controller) {
        panel.title = worktreePanelTitle(branch, c.sessionTitle)
      }
    }
    entry.lastController = controller
    this.refs.acquire(entry.root, process.platform)
    panel.webview.html = controller.renderHtml(panel.webview, this.mediaRoot)
    controller.attachWebview(panel.webview)
    panel.onDidChangeViewState(() => {
      if (panel.active) controller.noteFocused()
    })
    panel.webview.onDidReceiveMessage((msg: { type?: string }) => {
      if (msg && msg.type === "ready") controller.noteFocused()
    })
    panel.onDidDispose(() => {
      controller.dispose()
      void this.onConversationClosed(entry)
    })
    panel.reveal(column, false)
  }

  /**
   * Última conversa de uma worktree fechada: pára o servidor e pede o
   * destino da worktree (juntar / manter / apagar). Cancelar a
   * pergunta (Esc) equivale a "Manter" (a pasta fica; o servidor já
   * parou — reabrir o comando volta a arrancá-lo).
   */
  private async onConversationClosed(entry: WorktreeEntry): Promise<void> {
    const last = this.refs.release(entry.root, process.platform)
    if (!last) return
    const key = rootKey(entry.root)
    this.entries.delete(key)
    entry.runtime.dispose()
    await entry.server.stop()

    const action = await showModal(
      `A conversa da worktree "${entry.branch}" fechou. O que queres fazer com a worktree (${entry.root})?`,
      "Juntar ao ramo atual",
      "Manter worktree",
      "Apagar worktree",
    )
    if (action === undefined || action === "Manter worktree") return

    const closeAction: CloseWorktreeAction = action === "Apagar worktree" ? "delete" : "merge"
    if (closeAction === "merge") {
      await this.mergeIntoCurrentBranch(entry)
      return
    }
    await this.deleteWorktree(entry)
  }

  /**
   * "Juntar ao ramo atual": `git merge <branch>` na repo principal.
   * Conflitos ficam para o utilizador (nunca resolvidos aqui); a
   * worktree e o ramo ficam onde estão depois do merge.
   */
  private async mergeIntoCurrentBranch(entry: WorktreeEntry): Promise<void> {
    try {
      await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: `OpenCode: a juntar "${entry.branch}" ao ramo atual…`,
          cancellable: false,
        },
        () => git(entry.repoRoot, mergeArgs(entry.branch)),
      )
      void vscode.window.showInformationMessage(
        `Ramo "${entry.branch}" juntado ao ramo atual. A worktree continua em ${entry.root} (apaga-a quando quiseres).`,
      )
    } catch (err) {
      void vscode.window.showErrorMessage(
        `Não deu para juntar o ramo "${entry.branch}": ${errText(err)} Resolve os conflitos no repositório principal e tenta outra vez; nada foi resolvido automaticamente.`,
      )
    }
  }

  /** "Apagar worktree": remove simples se limpa; senão, aviso e `--force`. */
  private async deleteWorktree(entry: WorktreeEntry): Promise<void> {
    let dirty = false
    try {
      const porcelain = await git(entry.root, ["status", "--porcelain"])
      dirty = hasUncommittedChanges(porcelain)
    } catch {
      dirty = false
    }
    if (removeMode(dirty) === "remove-force-after-warning") {
      const confirmed = await showModal(
        `A worktree "${entry.branch}" tem alterações por commitar. Apagar mesmo assim? As alterações perdem-se (o ramo "${entry.branch}" NÃO é apagado).`,
        "Apagar mesmo assim",
      )
      if (confirmed !== "Apagar mesmo assim") return
    }
    try {
      await git(entry.repoRoot, worktreeRemoveArgs(entry.root, dirty))
      void vscode.window.showInformationMessage(
        `Worktree "${entry.branch}" apagada. O ramo "${entry.branch}" continua no repositório.`,
      )
    } catch (err) {
      void vscode.window.showErrorMessage(
        `Não foi possível apagar a worktree: ${errText(err)}`,
      )
    }
  }
}

function rootKey(root: string): string {
  const normalized = path.normalize(root)
  return process.platform === "win32" ? normalized.toLowerCase() : normalized
}
