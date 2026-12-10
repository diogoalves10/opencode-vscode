/**
 * Alterações no editor ao estilo Copilot (T38): a parte `vscode` fina
 * por cima do núcleo puro (`src/core/editorChanges.ts`). Pinta as linhas
 * adicionadas/alteradas com fundo e marca na régua, as removidas com
 * marca na margem (ícone) e o texto antigo no hover, e oferece
 * CodeLens — no topo do ficheiro e por bloco alterado — de **Manter**,
 * **Desfazer** e **Ver diff**. Manter/Desfazer/Ver diff de cada bloco
 * chamam o anfitrião (`ChatViewProvider`), que já tem a lógica do
 * working set (T20/T37): aqui só se guarda a fotografia corrente das
 * faixas por ficheiro, os blocos já resolvidos (mantidos/desfeitos no
 * editor) e se repinta quando o documento ou o working set mudam.
 *
 * As faixas desaparecem quando o ficheiro sai da lista visível (Manter/
 * Desfazer do ficheiro), quando muda a sessão (`clearAll`) e quando um
 * bloco já não bate no texto actual — nesse caso o núcleo nem o devolve.
 * As alterações vêm do anfitrião já juntas (`editorChanges`): as do
 * working set mais, onde este não tem entrada (workspace sem git, sem
 * `session.diff`), as do metadata das tools de edição (T38, revisão).
 */
import * as vscode from "vscode"
import { fileChangeKey, type FileChange } from "./core/diff"
import {
  editorHunksForChange,
  nextEditorChangeLine,
  type EditorHunk,
  type EditorLineRange,
} from "./core/editorChanges"

/** O que a parte VS Code precisa do controlador do chat (T38). */
export interface EditorChangesHost {
  /**
   * Alterações da sessão activa que mandam no editor, com patches: as
   * visíveis do working set (`session.diff`) mais, só onde este não tem
   * entrada, as vindas do metadata das tools (T38, revisão — workspaces
   * sem git, onde o `session.diff` vem vazio).
   */
  editorChanges(): readonly FileChange[]
  /** Resolve o `file` de uma alteração para URI do workspace (guarda de caminho incluída); `undefined` fora do projecto. */
  resolveUri(file: string): vscode.Uri | undefined
  /** "Manter" do ficheiro inteiro (T20): tira-o da lista sem tocar no disco. */
  keepFile(file: string): void
  /** "Manter" de um bloco: `true` se o bloco existia e foi resolvido. */
  keepHunk(file: string, hunkId: string): boolean
  /** "Desfazer" do ficheiro inteiro (T20/T37), com as guardas todas. */
  undoFile(file: string): Promise<void>
  /** "Desfazer" de um bloco só: `reverseApply` desse hunk, `true` se escreveu. */
  undoHunk(file: string, hunkId: string): Promise<boolean>
  /** "Ver diff" do ficheiro (T20/T37). */
  viewDiff(file: string): Promise<void>
  /** Registo opcional no canal de saída. */
  log?(message: string): void
}

/** Fotografia serializável das faixas de um ficheiro (comando `_test` da integração, T38). */
export interface EditorChangeSnapshot {
  file: string
  uri: string
  hunks: Array<{
    id: string
    firstLine: number
    addedRanges: EditorLineRange[]
    removedTexts: string[]
    removedAnchorLine?: number
  }>
  decorations: {
    added: EditorLineRange[]
    removed: Array<{ line: number; texts: string[] }>
  }
  codeLenses: Array<{
    line: number
    character: number
    title: string
    command: string
    hunkId?: string
  }>
}

interface CacheEntry {
  uri: vscode.Uri
  file: string
  hunks: EditorHunk[]
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

/** Compara caminhos ignorando separadores e, no Windows, a caixa. */
function samePath(a: string, b: string): boolean {
  const norm = (p: string): string => {
    const s = p.replace(/\\/g, "/").replace(/\/+$/, "")
    return process.platform === "win32" ? s.toLowerCase() : s
  }
  return norm(a) === norm(b)
}

export class EditorChangesManager implements vscode.CodeLensProvider {
  private readonly lensEmitter = new vscode.EventEmitter<void>()
  readonly onDidChangeCodeLenses: vscode.Event<void>

  private readonly addedType: vscode.TextEditorDecorationType
  private readonly removedType: vscode.TextEditorDecorationType
  /** URI do documento -> fotografia corrente (blocos nas linhas actuais). */
  private readonly cache = new Map<string, CacheEntry>()
  /** Blocos já resolvidos no editor (mantidos/desfeitos), por ficheiro. Sessão nova limpa tudo. */
  private readonly resolved = new Map<string, Set<string>>()
  /** Recálculos em curso por URI, para não se sobreporem. */
  private readonly refreshes = new Map<string, Promise<void>>()
  private readonly subs: vscode.Disposable[] = []

  constructor(
    private readonly host: EditorChangesHost,
    gutterIconPath?: vscode.Uri,
  ) {
    this.onDidChangeCodeLenses = this.lensEmitter.event
    this.addedType = vscode.window.createTextEditorDecorationType({
      backgroundColor: new vscode.ThemeColor("diffEditor.insertedLineBackground"),
      overviewRulerColor: new vscode.ThemeColor("diffEditor.insertedLineBackground"),
      overviewRulerLane: vscode.OverviewRulerLane.Right,
      isWholeLine: true,
    })
    this.removedType = vscode.window.createTextEditorDecorationType({
      ...(gutterIconPath ? { gutterIconPath } : {}),
      overviewRulerColor: new vscode.ThemeColor("diffEditor.removedLineBackground"),
      overviewRulerLane: vscode.OverviewRulerLane.Right,
      isWholeLine: true,
    })
    this.subs.push(
      vscode.commands.registerCommand("opencodeChat.editorKeepFile", (uri?: unknown) =>
        typeof uri === "string" ? this.keepFileForUri(uri) : undefined,
      ),
      vscode.commands.registerCommand("opencodeChat.editorUndoFile", (uri?: unknown) =>
        typeof uri === "string" ? this.undoFileForUri(uri) : undefined,
      ),
      vscode.commands.registerCommand("opencodeChat.editorKeepHunk", (uri?: unknown, hunkId?: unknown) =>
        typeof uri === "string" && typeof hunkId === "string"
          ? this.keepHunkForUri(uri, hunkId)
          : undefined,
      ),
      vscode.commands.registerCommand("opencodeChat.editorUndoHunk", (uri?: unknown, hunkId?: unknown) =>
        typeof uri === "string" && typeof hunkId === "string"
          ? this.undoHunkForUri(uri, hunkId)
          : undefined,
      ),
      vscode.commands.registerCommand("opencodeChat.editorViewDiff", (uri?: unknown) =>
        typeof uri === "string" ? this.viewDiffForUri(uri) : undefined,
      ),
      vscode.workspace.onDidOpenTextDocument((doc) => {
        if (doc.uri.scheme === "file") void this.refreshForUri(doc.uri)
      }),
      vscode.workspace.onDidChangeTextDocument((ev) => {
        const uri = ev.document.uri
        if (uri.scheme !== "file") return
        if (this.cache.has(uri.toString()) || this.findChangeForUri(uri)) {
          void this.refreshForUri(uri)
        }
      }),
      vscode.workspace.onDidSaveTextDocument((doc) => {
        if (doc.uri.scheme === "file" && this.cache.has(doc.uri.toString())) {
          void this.refreshForUri(doc.uri)
        }
      }),
      vscode.window.onDidChangeVisibleTextEditors((editors) => {
        for (const editor of editors) {
          if (editor.document.uri.scheme !== "file") continue
          const entry = this.cache.get(editor.document.uri.toString())
          if (entry) this.applyDecorations(entry)
          else void this.refreshForUri(editor.document.uri)
        }
      }),
    )
  }

  dispose(): void {
    for (const sub of this.subs.splice(0)) sub.dispose()
    this.addedType.dispose()
    this.removedType.dispose()
    this.lensEmitter.dispose()
  }

  /** Blocos já resolvidos (mantidos/desfeitos) de um ficheiro, por chave normalizada. */
  resolvedIds(file: string): ReadonlySet<string> {
    return this.resolved.get(fileChangeKey(file)) ?? new Set<string>()
  }

  /** Blocos correntes (já sem os resolvidos) de um ficheiro, da fotografia em cache. */
  hunksForFile(file: string): EditorHunk[] {
    const key = fileChangeKey(file)
    for (const entry of this.cache.values()) {
      if (fileChangeKey(entry.file) === key) return entry.hunks
    }
    return []
  }

  /** Marca um bloco como resolvido: ele não volta a pintar nesta sessão. */
  markResolved(file: string, hunkId: string): void {
    const key = fileChangeKey(file)
    let set = this.resolved.get(key)
    if (!set) {
      set = new Set<string>()
      this.resolved.set(key, set)
    }
    set.add(hunkId)
  }

  /** Sessão trocada/perdida: as decorações e os resolvidos eram da anterior. */
  clearAll(): void {
    this.resolved.clear()
    this.cache.clear()
    for (const editor of vscode.window.visibleTextEditors) {
      editor.setDecorations(this.addedType, [])
      editor.setDecorations(this.removedType, [])
    }
    this.lensEmitter.fire()
  }

  /** Repinta todos os ficheiros com alterações visíveis e limpa os que saíram da lista. */
  async refreshAll(): Promise<void> {
    const wanted = new Map<string, vscode.Uri>()
    for (const change of this.host.editorChanges()) {
      const uri = this.host.resolveUri(change.file)
      if (uri) wanted.set(uri.toString(), uri)
    }
    for (const key of [...this.cache.keys()]) {
      if (wanted.has(key)) continue
      const entry = this.cache.get(key)
      this.cache.delete(key)
      if (entry) {
        this.clearDecorations(entry.uri)
        this.lensEmitter.fire()
      }
    }
    await Promise.all([...wanted.values()].map((uri) => this.refreshForUri(uri)))
  }

  /** Recalcula (encadeando com o recálculo em curso) as faixas de um documento. */
  refreshForUri(uri: vscode.Uri): Promise<void> {
    const key = uri.toString()
    const prev = this.refreshes.get(key) ?? Promise.resolve()
    const run = prev
      .then(() => this.refreshOne(uri))
      .catch((err) => this.host.log?.(`[editor] recalcular faixas falhou: ${errorText(err)}`))
      .finally(() => {
        if (this.refreshes.get(key) === run) this.refreshes.delete(key)
      })
    this.refreshes.set(key, run)
    return run
  }

  /**
   * Fotografia actual das decorações/CodeLens de um ficheiro para o
   * comando de teste da integração (T38): recalcula primeiro, para o
   * resultado ser o do texto do momento e não o de um evento que falte.
   */
  async snapshotForUri(uri: vscode.Uri): Promise<EditorChangeSnapshot> {
    await this.refreshForUri(uri)
    const cached = this.cache.get(uri.toString())
    const hunks = cached?.hunks ?? []
    const file = cached?.file ?? this.findChangeForUri(uri)?.file ?? uri.fsPath
    return {
      file,
      uri: uri.toString(),
      hunks: hunks.map((h) => ({
        id: h.id,
        firstLine: h.firstLine,
        addedRanges: h.addedRanges.map((r) => ({ ...r })),
        removedTexts: [...h.removedTexts],
        ...(h.removedAnchorLine !== undefined ? { removedAnchorLine: h.removedAnchorLine } : {}),
      })),
      decorations: {
        added: hunks.flatMap((h) => h.addedRanges.map((r) => ({ ...r }))),
        removed: hunks
          .filter((h) => h.removedAnchorLine !== undefined && h.removedTexts.length > 0)
          .map((h) => ({ line: h.removedAnchorLine as number, texts: [...h.removedTexts] })),
      },
      codeLenses: this.codeLensData(hunks),
    }
  }

  /** Navegação entre alterações (`opencodeChat.nextChange`/`previousChange`, sem atalho por omissão). */
  async moveToChange(direction: 1 | -1): Promise<void> {
    const editor = vscode.window.activeTextEditor
    if (!editor || editor.document.uri.scheme !== "file") {
      void vscode.window.showInformationMessage("Abre um ficheiro no editor primeiro.")
      return
    }
    await this.refreshForUri(editor.document.uri)
    const entry = this.cache.get(editor.document.uri.toString())
    if (!entry || entry.hunks.length === 0) {
      void vscode.window.showInformationMessage("Não há alterações do OpenCode neste ficheiro.")
      return
    }
    const target = nextEditorChangeLine(entry.hunks, editor.selection.active.line, direction)
    if (target === undefined) return
    const line = Math.min(Math.max(target, 0), editor.document.lineCount - 1)
    const range = new vscode.Range(line, 0, line, 0)
    editor.selection = new vscode.Selection(range.start, range.start)
    editor.revealRange(range, vscode.TextEditorRevealType.InCenterIfOutsideViewport)
  }

  provideCodeLenses(document: vscode.TextDocument): vscode.CodeLens[] {
    const entry = this.cache.get(document.uri.toString())
    if (!entry || entry.hunks.length === 0) return []
    const uri = document.uri.toString()
    const at = (line: number): vscode.Range =>
      new vscode.Range(line, 0, line, 0)
    const lens = (line: number, title: string, command: string, ...args: string[]): vscode.CodeLens =>
      new vscode.CodeLens(at(line), { title, command, arguments: args })
    const out: vscode.CodeLens[] = [
      lens(0, "Manter", "opencodeChat.editorKeepFile", uri),
      lens(0, "Desfazer", "opencodeChat.editorUndoFile", uri),
      lens(0, "Ver diff", "opencodeChat.editorViewDiff", uri),
    ]
    for (const hunk of this.sortedHunks(entry.hunks)) {
      const line = Math.min(Math.max(hunk.firstLine, 0), Math.max(document.lineCount - 1, 0))
      out.push(
        lens(line, "Manter", "opencodeChat.editorKeepHunk", uri, hunk.id),
        lens(line, "Desfazer", "opencodeChat.editorUndoHunk", uri, hunk.id),
        lens(line, "Ver diff", "opencodeChat.editorViewDiff", uri),
      )
    }
    return out
  }

  private sortedHunks(hunks: readonly EditorHunk[]): EditorHunk[] {
    return [...hunks].sort((a, b) => a.firstLine - b.firstLine || a.id.localeCompare(b.id))
  }

  private codeLensData(
    hunks: readonly EditorHunk[],
  ): EditorChangeSnapshot["codeLenses"] {
    if (hunks.length === 0) return []
    const out: EditorChangeSnapshot["codeLenses"] = [];
    out.push(
      { line: 0, character: 0, title: "Manter", command: "opencodeChat.editorKeepFile" },
      { line: 0, character: 0, title: "Desfazer", command: "opencodeChat.editorUndoFile" },
      { line: 0, character: 0, title: "Ver diff", command: "opencodeChat.editorViewDiff" },
    )
    for (const hunk of this.sortedHunks(hunks)) {
      out.push(
        { line: hunk.firstLine, character: 0, title: "Manter", command: "opencodeChat.editorKeepHunk", hunkId: hunk.id },
        { line: hunk.firstLine, character: 0, title: "Desfazer", command: "opencodeChat.editorUndoHunk", hunkId: hunk.id },
        { line: hunk.firstLine, character: 0, title: "Ver diff", command: "opencodeChat.editorViewDiff" },
      )
    }
    return out
  }

  private findChangeForUri(uri: vscode.Uri): FileChange | undefined {
    if (uri.scheme !== "file") return undefined
    for (const change of this.host.editorChanges()) {
      const resolved = this.host.resolveUri(change.file)
      if (resolved && samePath(resolved.fsPath, uri.fsPath)) return change
    }
    return undefined
  }

  private async refreshOne(uri: vscode.Uri): Promise<void> {
    const key = uri.toString()
    if (uri.scheme !== "file") return
    const change = this.findChangeForUri(uri)
    if (!change) {
      this.cache.delete(key)
      this.clearDecorations(uri)
      this.lensEmitter.fire()
      return
    }
    let text: string | undefined
    const open = vscode.workspace.textDocuments.find((d) => samePath(d.uri.fsPath, uri.fsPath))
    if (open) {
      text = open.getText()
    } else {
      try {
        text = new TextDecoder().decode(await vscode.workspace.fs.readFile(uri))
      } catch {
        // Um ficheiro apagado pela sessão lê-se como vazio para os blocos
        // de remoção; nos outros casos não há texto para localizar.
        text = change.status === "deleted" ? "" : undefined
      }
    }
    const hunks =
      text === undefined
        ? []
        : editorHunksForChange(change, text, { excludeIds: this.resolvedIds(change.file) })
    const entry: CacheEntry = { uri, file: change.file, hunks }
    this.cache.set(key, entry)
    this.applyDecorations(entry)
    this.lensEmitter.fire()
  }

  private clearDecorations(uri: vscode.Uri): void {
    for (const editor of vscode.window.visibleTextEditors) {
      if (!samePath(editor.document.uri.fsPath, uri.fsPath)) continue
      editor.setDecorations(this.addedType, [])
      editor.setDecorations(this.removedType, [])
    }
  }

  private applyDecorations(entry: CacheEntry): void {
    for (const editor of vscode.window.visibleTextEditors) {
      if (!samePath(editor.document.uri.fsPath, entry.uri.fsPath)) continue
      const lineCount = Math.max(editor.document.lineCount, 1)
      const added: vscode.Range[] = []
      for (const hunk of entry.hunks) {
        for (const range of hunk.addedRanges) {
          const start = Math.min(Math.max(range.startLine, 0), lineCount - 1)
          const end = Math.min(Math.max(range.endLine - 1, start), lineCount - 1)
          added.push(
            new vscode.Range(start, 0, end, editor.document.lineAt(end).range.end.character),
          )
        }
      }
      const removed: vscode.DecorationOptions[] = []
      for (const hunk of entry.hunks) {
        if (hunk.removedAnchorLine === undefined || hunk.removedTexts.length === 0) continue
        const line = Math.min(Math.max(hunk.removedAnchorLine, 0), lineCount - 1)
        removed.push({
          range: new vscode.Range(line, 0, line, editor.document.lineAt(line).range.end.character),
          hoverMessage:
            "Linhas removidas pelo OpenCode:\n" +
            hunk.removedTexts.map((t) => `- ${t}`).join("\n"),
        })
      }
      editor.setDecorations(this.addedType, added)
      editor.setDecorations(this.removedType, removed)
    }
  }

  private async entryForUriString(uriString: string): Promise<CacheEntry | undefined> {
    let uri: vscode.Uri
    try {
      uri = vscode.Uri.parse(uriString)
    } catch {
      return undefined
    }
    await this.refreshForUri(uri)
    return this.cache.get(uri.toString())
  }

  private async keepFileForUri(uriString: string): Promise<void> {
    const entry = await this.entryForUriString(uriString)
    if (!entry) return
    this.host.keepFile(entry.file)
    await this.refreshForUri(entry.uri)
  }

  private async undoFileForUri(uriString: string): Promise<void> {
    const entry = await this.entryForUriString(uriString)
    if (!entry) return
    await this.host.undoFile(entry.file)
    await this.refreshForUri(entry.uri)
  }

  private async keepHunkForUri(uriString: string, hunkId: string): Promise<void> {
    const entry = await this.entryForUriString(uriString)
    if (!entry) return
    if (this.host.keepHunk(entry.file, hunkId)) await this.refreshForUri(entry.uri)
  }

  private async undoHunkForUri(uriString: string, hunkId: string): Promise<void> {
    const entry = await this.entryForUriString(uriString)
    if (!entry) return
    if (await this.host.undoHunk(entry.file, hunkId)) await this.refreshForUri(entry.uri)
  }

  private async viewDiffForUri(uriString: string): Promise<void> {
    const entry = await this.entryForUriString(uriString)
    if (!entry) return
    await this.host.viewDiff(entry.file)
  }
}
