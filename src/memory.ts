/**
 * VS Code side of workspace rules and memory (T66): reading rule files,
 * the `/memory` QuickPick, quick memory (`#` composer messages) and
 * adding always-on rules to `instructions`. Pure logic lives in
 * `src/core/rules.ts`; this file only touches `vscode` and the disk.
 *
 * Path guards (AGENTS.md rule 5): a file is opened or read only when it is
 * inside a workspace folder (`isInsideFolders` with the real-path
 * resolver), which also excludes a rule file that is a symlink to outside
 * the workspace. The global `~/.config/opencode/AGENTS.md` is the single
 * exception: it is shown by path only — never read, never statted, never
 * opened by the extension.
 */
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import * as vscode from "vscode"
import { realPathResolver } from "./fsPaths"
import { showModal } from "./testHooks"
import {
  appendMemoryBullet,
  chipContextPaths,
  cleanRuleFileName,
  hasInstruction,
  instructionCoversRule,
  instructionsOf,
  mentionedPaths,
  mergeInstructionIntoConfig,
  normalizeGlobPath,
  parseRuleFile,
  partContextPaths,
  ruleFileNameError,
  ruleFileTemplate,
  selectRulesForPrompt,
  type ParsedRule,
  type SelectedRule,
} from "./core/rules"
import { isFileNotFoundError, isInsideFolders } from "./core/paths"
import { safeExternalUrl } from "./core/links"
import { parseProjectConfigOrEmpty, detectJsonIndent } from "./core/mcp"

/** A workspace folder plus its resolved-roots for the path guards. */
export interface MemoryFolder {
  uri: vscode.Uri
  fsPath: string
}

/** Host callbacks the memory handling needs from the conversation. */
export interface MemoryHost {
  /** Posts an error notice to the chat (pt-PT). */
  postError(message: string): void
  /** Logs a line to the output channel. */
  log(line: string): void
  /** Restarts the server (offered after a config change, like T53). */
  restartServer(): Promise<void>
  /** Snapshots of `Config.instructions` from the server (`config.get()`). */
  serverInstructions(): Promise<string[]>
  /** Roots of this conversation: the worktree root, or the workspace folders. */
  folders(): MemoryFolder[]
}

/** Relative path (with `/`) of `uri` inside the first folder, or `""`. */
export function relativeSlashPath(folder: MemoryFolder, uri: vscode.Uri): string {
  const rel = path.relative(folder.fsPath, uri.fsPath)
  return rel.replace(/\\/g, "/")
}

/** Whether `uri` stays inside some workspace folder (symlinks resolved). */
export function uriInsideWorkspace(uri: vscode.Uri, folders: readonly MemoryFolder[]): boolean {
  if (uri.scheme !== "file") return false
  if (folders.length === 0) return false
  return isInsideFolders(
    uri.fsPath,
    folders.map((f) => f.fsPath),
    process.platform,
    realPathResolver,
  )
}

/** Whether a rule file at `uri` is a symlink to outside the workspace. */
export function ruleLinkEscapes(uri: vscode.Uri, folders: readonly MemoryFolder[]): boolean {
  return uri.scheme === "file" && folders.length > 0 && !uriInsideWorkspace(uri, folders)
}

/** The always-shown global path (never read/stat/opened by the extension). */
export function globalAgentsPath(): string {
  return path.join(os.homedir(), ".config", "opencode", "AGENTS.md")
}

const RULE_GLOBS = [
  { dir: ".opencode/rules", suffix: ".md" },
  { dir: ".github/instructions", suffix: ".instructions.md" },
] as const

/** Every rule file under the rule dirs (existing files only, sorted). */
function findRuleFiles(folderUri: vscode.Uri): vscode.Uri[] {
  const out: vscode.Uri[] = []
  for (const { dir, suffix } of RULE_GLOBS) {
    const base = vscode.Uri.joinPath(folderUri, ...dir.split("/"))
    let entries: vscode.Uri[]
    try {
      const names = fs.readdirSync(base.fsPath)
      entries = names
        .filter((n) => n.toLowerCase().endsWith(suffix))
        .map((n) => vscode.Uri.joinPath(base, n))
    } catch {
      continue
    }
    out.push(...entries)
  }
  return out.sort((a, b) => (a.fsPath < b.fsPath ? -1 : a.fsPath > b.fsPath ? 1 : 0))
}

/** Reads one workspace file's bytes; `undefined` when missing/unreadable/outside. */
async function readWorkspaceBytes(uri: vscode.Uri, folders: readonly MemoryFolder[]): Promise<Uint8Array | undefined> {
  if (!uriInsideWorkspace(uri, folders)) return undefined
  try {
    return await vscode.workspace.fs.readFile(uri)
  } catch {
    return undefined
  }
}

/** Reads the rule files of one folder, skipping unreadable/escaping ones. */
export function readRulesForFolder(folder: MemoryFolder, log?: (line: string) => void): ParsedRule[] {
  const rules: ParsedRule[] = []
  for (const uri of findRuleFiles(folder.uri)) {
    if (ruleLinkEscapes(uri, [folder])) continue
    try {
      const text = fs.readFileSync(uri.fsPath, "utf8")
      rules.push(parseRuleFile(relativeSlashPath(folder, uri), text))
    } catch (err) {
      // A rule that cannot be read never blocks a send; it is logged once
      // per file per error here, not on every prompt.
      log?.(
        `[memory] regra ilegível ignorada: ${relativeSlashPath(folder, uri)}: ${err instanceof Error ? err.message : String(err)}`,
      )
    }
  }
  return rules
}

/**
 * Context paths of a prompt about to leave (T66): file/selection/folder
 * chips and file parts, the active editor file, and `@path`/plain relative
 * paths written in the user text that exist in the workspace.
 */
export function contextPathsForPrompt(input: {
  chips: readonly { kind?: unknown; label?: unknown }[]
  parts: readonly { type?: unknown; filename?: unknown; text?: unknown }[]
  userText: string
  host: MemoryHost
}): string[] {
  const folders = input.host.folders()
  const out = new Set<string>([
    ...chipContextPaths(input.chips),
    ...partContextPaths(input.parts),
  ])
  const editor = vscode.window.activeTextEditor
  if (editor && folders.length > 0 && uriInsideWorkspace(editor.document.uri, folders)) {
    const folder = folders.find((f) => isInsideFolders(editor.document.uri.fsPath, [f.fsPath], process.platform, realPathResolver))
    if (folder) out.add(normalizeGlobPath(relativeSlashPath(folder, editor.document.uri)))
  }
  const folderFs = folders.map((f) => f.fsPath)
  for (const candidate of mentionedPaths(input.userText)) {
    if (candidate === "") continue
    // Resolve the candidate to its workspace-relative form: a relative path
    // joins the first folder; a POSIX absolute path (`/src/a.ts`) and a
    // Windows absolute path (`C:/…`) are relativised against the folder
    // that contains them, so they stand a chance of matching a rule glob.
    // A candidate that is absolute but outside every folder never matches.
    let rel: string | undefined
    if (path.isAbsolute(candidate)) {
      for (const f of folders) {
        if (isInsideFolders(candidate, [f.fsPath], process.platform, realPathResolver)) {
          rel = relativeSlashPath(f, vscode.Uri.file(candidate))
          break
        }
      }
    } else if (folders[0]) {
      rel = candidate
    }
    if (rel === undefined || rel === "" || rel === "." || rel.startsWith("../") || rel === "..") continue
    const abs = path.join(folders[0].fsPath, rel)
    if (
      folders.length > 0 &&
      isInsideFolders(abs, folderFs, process.platform, realPathResolver) &&
      fs.existsSync(abs)
    ) {
      out.add(normalizeGlobPath(rel))
    }
  }
  return [...out]
}

/**
 * Selects the rules to attach to a prompt (T66): reads the rule files,
 * matches against the context paths and caps the result. Never throws —
 * a rule that cannot be read is logged and skipped.
 */
export function rulesForPrompt(input: {
  chips: readonly { kind?: unknown; label?: unknown }[]
  parts: readonly { type?: unknown; filename?: unknown; text?: unknown }[]
  userText: string
  host: MemoryHost
  alreadySent: ReadonlyMap<string, string>
}): SelectedRule[] {
  try {
    const folder = input.host.folders()[0]
    if (!folder) return []
    const rules = readRulesForFolder(folder, input.host.log)
    const contextPaths = contextPathsForPrompt(input)
    return selectRulesForPrompt(rules, contextPaths, {
      caseInsensitive: process.platform === "win32",
      alreadySent: input.alreadySent,
    })
  } catch (err) {
    input.host.log(`[memory] regras não puderam ser lidas (ignorado): ${err instanceof Error ? err.message : String(err)}`)
    return []
  }
}

// ---------- /memory QuickPick ----------

type MemoryEntryKind = "project" | "claude" | "rules" | "instructions" | "global" | "new" | "loadRule"

interface MemoryPickItem extends vscode.QuickPickItem {
  entryKind: MemoryEntryKind
  uri?: vscode.Uri
  displayPath: string
  entry?: string
  /** Workspace-relative rule file for a `loadRule` item. */
  ruleFile?: string
}

function expandHome(entry: string): string {
  if (entry === "~") return os.homedir()
  if (entry.startsWith("~/") || entry.startsWith("~\\")) return path.join(os.homedir(), entry.slice(2))
  return entry
}

function isUrlEntry(entry: string): boolean {
  return /^https?:\/\//i.test(entry.trim())
}

/**
 * The `/memory` QuickPick (T66): project `AGENTS.md`/`CLAUDE.md` when they
 * exist, rule files, one explicit "Carregar sempre" item per always-on rule
 * that neither the project config nor the server loads yet (choosing it —
 * and only it — runs the `instructions` offer), `Config.instructions`
 * entries and the global `~/.config/opencode/AGENTS.md` shown by path only,
 * plus "Novo ficheiro de regra…". Choosing a workspace file opens it
 * (`showTextDocument`); choosing the global path offers copying the path
 * (never opened); URLs open externally, everything else is shown as
 * information only. Nothing is offered after the picker: pressing Esc or
 * merely opening a file never triggers a modal.
 */
export async function showMemoryPicker(host: MemoryHost): Promise<void> {
  const folders = host.folders()
  const folder = folders[0]
  const items: MemoryPickItem[] = []
  const serverEntries = await safeServerInstructions(host)
  const projectEntries = await projectInstructions(folder, host)

  if (folder) {
    for (const name of ["AGENTS.md", "CLAUDE.md"]) {
      const uri = vscode.Uri.joinPath(folder.uri, name)
      try {
        if (await fileExists(uri)) {
          items.push({
            entryKind: name === "AGENTS.md" ? "project" : "claude",
            label: name,
            description: "Projeto",
            uri,
            displayPath: relativeSlashPath(folder, uri),
          })
        }
      } catch (err) {
        host.log(`[memory] ${name} não pôde ser verificado: ${err instanceof Error ? err.message : String(err)}`)
      }
    }
    for (const uri of findRuleFiles(folder.uri)) {
      if (ruleLinkEscapes(uri, folders)) continue
      const rel = relativeSlashPath(folder, uri)
      items.push({
        entryKind: "rules",
        label: rel,
        description: uri.fsPath.includes(`${path.sep}.github${path.sep}`) ? "Instruções" : "Regra",
        uri,
        displayPath: rel,
      })
    }
    // One explicit item per always-on rule (no globs) that is not loaded
    // yet — a rule counts as loaded when an `instructions` entry of the
    // project config or of the server matches it, also as a glob.
    for (const rule of readRulesForFolder(folder, host.log)) {
      if (rule.globs.length > 0) continue
      const ci = process.platform === "win32"
      const loaded =
        instructionCoversRule(projectEntries, rule.file, ci) ||
        instructionCoversRule(serverEntries, rule.file, ci)
      if (loaded) continue
      items.push({
        entryKind: "loadRule",
        label: `$(add) Carregar sempre: ${rule.file}`,
        description: "sem globs: adicionar às instructions",
        displayPath: rule.file,
        ruleFile: rule.file,
      })
    }
  }

  for (const entry of serverEntries) {
    items.push({
      entryKind: "instructions",
      label: entry,
      description: "instructions",
      displayPath: entry,
      entry,
    })
  }

  items.push({
    entryKind: "global",
    label: "$(person) Global (~/.config/opencode/AGENTS.md)",
    description: "só leitura: não é aberto",
    displayPath: globalAgentsPath(),
  })
  items.push({
    entryKind: "new",
    label: "$(add) Novo ficheiro de regra…",
    description: ".opencode/rules/<nome>.md",
    displayPath: "",
  })

  const pick = await vscode.window.showQuickPick(items, {
    title: "Memória e regras do projeto",
    placeHolder: "Escolhe um ficheiro para abrir",
  })
  if (!pick) return

  if (pick.entryKind === "new") {
    await createNewRuleFile(host, folder)
    return
  }
  if (pick.entryKind === "loadRule" && pick.ruleFile) {
    await offerAddRuleToInstructions(host, folder, pick.ruleFile)
    return
  }
  if (pick.entryKind === "global") {
    const answer = await vscode.window.showInformationMessage(
      `Global: ${pick.displayPath} (a extensão não o abre).`,
      "Copiar caminho",
    )
    if (answer === "Copiar caminho") {
      await vscode.env.clipboard.writeText(pick.displayPath)
    }
    return
  }
  if (pick.entryKind === "instructions") {
    const entry = pick.entry ?? ""
    if (isUrlEntry(entry)) {
      const url = safeExternalUrl(entry)
      if (url) await vscode.env.openExternal(vscode.Uri.parse(url))
      else host.postError("URL inválido.")
      return
    }
    const expanded = expandHome(entry)
    const uri = path.isAbsolute(expanded)
      ? vscode.Uri.file(expanded)
      : folder
        ? vscode.Uri.joinPath(folder.uri, expanded)
        : undefined
    if (uri && uriInsideWorkspace(uri, folders)) {
      let exists = false
      try {
        exists = await fileExists(uri)
      } catch (err) {
        host.log(`[memory] instructions ${entry} não pôde ser verificado: ${err instanceof Error ? err.message : String(err)}`)
        await vscode.window.showInformationMessage(`instructions: ${entry}`)
        return
      }
      if (exists) {
        await openWorkspaceFile(uri)
        return
      }
    }
    await vscode.window.showInformationMessage(`instructions: ${entry}`)
    return
  }
  if (pick.uri) await openWorkspaceFile(pick.uri)
}

async function safeServerInstructions(host: MemoryHost): Promise<string[]> {
  try {
    const entries = await host.serverInstructions()
    return Array.isArray(entries) ? entries.filter((e) => typeof e === "string" && e.trim() !== "") : []
  } catch (err) {
    host.log(`[memory] instructions do servidor falharam: ${err instanceof Error ? err.message : String(err)}`)
    return []
  }
}

/**
 * `true` only when `uri` is an existing regular file. A missing file is
 * `false`; any other error (permissions, unavailable provider, …) throws —
 * treating those as "does not exist" would let a later write replace a file
 * that is actually there, unreadable. A directory (or a symlink to one) is
 * not a file: `false`.
 */
async function fileExists(uri: vscode.Uri): Promise<boolean> {
  try {
    const stat = await vscode.workspace.fs.stat(uri)
    return (stat.type & vscode.FileType.File) !== 0
  } catch (err) {
    if (isFileNotFoundError(err)) return false
    throw err
  }
}

/** `true` when the path stays inside a workspace folder (symlinks resolved). */
function pathInsideWorkspace(fsPath: string, folders: readonly MemoryFolder[]): boolean {
  if (folders.length === 0) return false
  return isInsideFolders(fsPath, folders.map((f) => f.fsPath), process.platform, realPathResolver)
}

async function openWorkspaceFile(uri: vscode.Uri): Promise<void> {
  const doc = await vscode.workspace.openTextDocument(uri)
  await vscode.window.showTextDocument(doc, { preview: false })
}

/**
 * "Novo ficheiro de regra…": asks a name and the globs (may be empty),
 * validates the name (no separators/`..`/Windows reserved names), never
 * overwrites an existing file, creates `.opencode/rules/<name>.md` and
 * opens it.
 */
export async function createNewRuleFile(host: MemoryHost, folder?: MemoryFolder): Promise<void> {
  const target = folder ?? host.folders()[0]
  if (!target) {
    host.postError("Abre uma pasta primeiro para criar um ficheiro de regra.")
    return
  }
  const nameInput = await vscode.window.showInputBox({
    title: "Novo ficheiro de regra",
    prompt: "Nome do ficheiro (cria .opencode/rules/<nome>.md)",
    placeHolder: "ex.: testes",
    validateInput: (value) => ruleFileNameError(value),
  })
  if (nameInput === undefined) return
  const clean = cleanRuleFileName(nameInput)
  if (!clean) return
  const globsInput = await vscode.window.showInputBox({
    title: "Novo ficheiro de regra",
    prompt: "Globs dos ficheiros a que se aplica (vazio = sempre activo; ex.: src/**/*.ts)",
    placeHolder: "src/**/*.ts",
  })
  if (globsInput === undefined) return
  const dir = vscode.Uri.joinPath(target.uri, ".opencode", "rules")
  const uri = vscode.Uri.joinPath(dir, `${clean}.md`)
  if (!uriInsideWorkspace(uri, [target])) {
    host.postError("O novo ficheiro de regra ficaria fora da pasta aberta: não foi criado.")
    return
  }
  try {
    await vscode.workspace.fs.createDirectory(dir)
  } catch (err) {
    host.log(`[memory] criar pasta de regras falhou: ${err instanceof Error ? err.message : String(err)}`)
    host.postError("Não foi possível criar a pasta .opencode/rules.")
    return
  }
  if (!uriInsideWorkspace(uri, [target])) {
    host.postError("O novo ficheiro de regra ficaria fora da pasta aberta: não foi criado.")
    return
  }
  try {
    // `wx`: exclusive create — an existing file is never replaced, whatever
    // a previous `stat` said.
    await fs.promises.writeFile(uri.fsPath, ruleFileTemplate(globsInput), { encoding: "utf8", flag: "wx" })
  } catch (err) {
    if ((err as { code?: unknown } | undefined)?.code === "EEXIST") {
      host.postError(`Já existe um ficheiro de regra com este nome: ${clean}.md`)
      return
    }
    host.log(`[memory] criar ficheiro de regra falhou: ${err instanceof Error ? err.message : String(err)}`)
    host.postError("Não foi possível criar o ficheiro de regra.")
    return
  }
  await openWorkspaceFile(uri)
}

// ---------- always-on rules -> instructions ----------

/**
 * Offers adding an always-on rule (no globs) to `instructions` in the
 * project `opencode.json` (T66), with an explicit confirmation. Reuses the
 * `saveMcpToProject` approach: JSON only, other keys and indentation kept,
 * invalid JSON refused with a pt-PT error. When only `opencode.jsonc`
 * exists, no second config file is created — an error is shown instead.
 * Duplicates are not added. After the change, offers a server restart.
 * The rule is never attached to a prompt as a part.
 */
export async function offerAddRuleToInstructions(
  host: MemoryHost,
  folder: MemoryFolder | undefined,
  relPath: string,
): Promise<void> {
  if (!folder) {
    host.postError("Abre uma pasta primeiro para adicionar a regra às instructions.")
    return
  }
  const entry = relPath.trim()
  if (entry === "") return
  const { cfgText, cfgExists, jsoncExists } = await readProjectConfig(folder)
  const cfgUri = vscode.Uri.joinPath(folder.uri, "opencode.json")
  if (!cfgExists && jsoncExists) {
    host.postError(
      "Só existe opencode.jsonc neste projeto: a extensão não cria um segundo ficheiro de config. Adiciona a regra à mão às instructions do opencode.jsonc.",
    )
    return
  }
  const parsed = parseProjectConfigOrEmpty(cfgExists ? cfgText : "")
  if (!parsed) {
    host.postError(
      "O opencode.json do projeto não é JSON válido (comentários não são aceites aqui). Corrige-o e tenta outra vez.",
    )
    return
  }
  if (hasInstruction(parsed, entry)) {
    void vscode.window.showInformationMessage(`"${entry}" já está nas instructions do projeto.`)
    return
  }
  const confirm = await showModal(
    `Adicionar "${entry}" às instructions do opencode.json do projeto? A regra sem globs passa a valer sempre.`,
    "Adicionar",
  )
  if (confirm !== "Adicionar") return
  const merged = mergeInstructionIntoConfig(parsed, entry)
  const indent = cfgExists ? detectJsonIndent(cfgText) : "  "
  const content = JSON.stringify(merged, null, indent) + "\n"
  if (!uriInsideWorkspace(cfgUri, [folder])) {
    host.postError("O opencode.json ficaria fora da pasta aberta: nada foi escrito.")
    return
  }
  try {
    await vscode.workspace.fs.writeFile(cfgUri, new TextEncoder().encode(content))
  } catch (err) {
    host.log(`[memory] guardar instructions falhou: ${err instanceof Error ? err.message : String(err)}`)
    host.postError("Não foi possível guardar o opencode.json do projeto.")
    return
  }
  host.log(`[memory] "${entry}" adicionado às instructions do projeto`)
  const restart = await vscode.window.showInformationMessage(
    `Regra adicionada às instructions.`,
    "Reiniciar servidor",
  )
  if (restart === "Reiniciar servidor") await host.restartServer()
}

/**
 * Reads the project config: whether `opencode.json` exists (with its text)
 * and whether `opencode.jsonc` exists. A read error that is not "not
 * found" throws — it must never be read as "no config".
 */
async function readProjectConfig(folder: MemoryFolder): Promise<{
  cfgText: string
  cfgExists: boolean
  jsoncExists: boolean
}> {
  const cfgUri = vscode.Uri.joinPath(folder.uri, "opencode.json")
  const jsoncUri = vscode.Uri.joinPath(folder.uri, "opencode.jsonc")
  let cfgText = ""
  let cfgExists = true
  try {
    cfgText = new TextDecoder().decode(await vscode.workspace.fs.readFile(cfgUri))
  } catch (err) {
    if (isFileNotFoundError(err)) cfgExists = false
    else throw err
  }
  return { cfgText, cfgExists, jsoncExists: await fileExists(jsoncUri) }
}

/** `instructions` entries of the project config (empty without a folder/config). */
async function projectInstructions(
  folder: MemoryFolder | undefined,
  host: MemoryHost,
): Promise<string[]> {
  if (!folder) return []
  try {
    const { cfgText, cfgExists } = await readProjectConfig(folder)
    if (!cfgExists) return []
    const parsed = parseProjectConfigOrEmpty(cfgText)
    return parsed ? instructionsOf(parsed) : []
  } catch (err) {
    host.log(`[memory] instructions do projeto falharam: ${err instanceof Error ? err.message : String(err)}`)
    return []
  }
}

// ---------- quick memory ----------

export type QuickMemoryTarget = "project" | "notes"

/** Relative path of each quick-memory target (T66). */
export const QUICK_MEMORY_PATHS: Record<QuickMemoryTarget, string> = {
  project: "AGENTS.md",
  notes: ".opencode/rules/notes.md",
}

/** Result of a quick-memory run: saved target, cancelled, or failed. */
export type QuickMemoryResult =
  | { kind: "saved"; target: QuickMemoryTarget; createdNotes: boolean }
  | { kind: "cancelled" }
  /** `noteInDocument`: the note is already in the open document; a retry would duplicate it. */
  | { kind: "failed"; message: string; noteInDocument?: true }

/**
 * Saves one quick-memory note (`#` composer message, T66): asks where
 * (`AGENTS.md` do projeto / `.opencode/rules/notes.md`) and appends
 * `- <text>` at the end of the file, append-only: the existing bytes are
 * read only to find the newline style and the final newline, and only the
 * new bytes are written (`fs.promises.appendFile`) — a whole-file rewrite
 * would drop a BOM and replace invalid bytes. An open dirty document gets
 * an insert at its end only and is then saved; a `save()` that returns
 * `false` is a failure, but the note is already in the document by then,
 * and the message says so (the draft is not restored: a retry would
 * duplicate the note). Nothing is sent to the agent; the caller decides
 * the composer restore on cancel/failure.
 */
export async function runQuickMemory(host: MemoryHost, noteText: string): Promise<QuickMemoryResult> {
  const folder = host.folders()[0]
  if (!folder) {
    return { kind: "failed", message: "Abre uma pasta primeiro para guardar a nota." }
  }
  const pick = await vscode.window.showQuickPick(
    [
      { label: "$(file-text) AGENTS.md do projeto", description: "valem sempre na sessão", target: "project" as const },
      { label: "$(notebook) Regras locais (.opencode/rules/notes.md)", description: "sem globs: não carrega sozinha", target: "notes" as const },
    ],
    { title: "Guardar nota de memória", placeHolder: "Onde guardar a nota" },
  )
  if (!pick) return { kind: "cancelled" }
  const target = pick.target
  const rel = QUICK_MEMORY_PATHS[target]
  const uri = vscode.Uri.joinPath(folder.uri, ...rel.split("/"))

  // Before ANY write or createDirectory: the target (also when it does not
  // exist yet) must stay in the workspace — `.opencode/rules` may be a link
  // to outside, and the nearest existing ancestor decides.
  if (!uriInsideWorkspace(uri, [folder])) {
    return { kind: "failed", message: "O ficheiro de memória ficaria fora da pasta aberta: nota não guardada." }
  }

  try {
    // Distinguish "not found" from any other error (a failure), and fail
    // when the target is not a regular file.
    let existed = false
    try {
      existed = await fileExists(uri)
    } catch (err) {
      host.log(`[memory] verificar ficheiro de memória falhou: ${err instanceof Error ? err.message : String(err)}`)
      return { kind: "failed", message: "Não foi possível verificar o ficheiro de memória." }
    }
    if (!existed) {
      try {
        const st = await vscode.workspace.fs.stat(uri)
        if ((st.type & vscode.FileType.Directory) !== 0) {
          return { kind: "failed", message: "O destino da nota é uma pasta, não um ficheiro." }
        }
      } catch (err) {
        if (!isFileNotFoundError(err)) {
          host.log(`[memory] verificar ficheiro de memória falhou: ${err instanceof Error ? err.message : String(err)}`)
          return { kind: "failed", message: "Não foi possível verificar o ficheiro de memória." }
        }
      }
    }

    // Match the open document in a way that works with Windows casing.
    const openDoc = vscode.workspace.textDocuments.find(
      (d) =>
        d.uri.scheme === "file" &&
        (process.platform === "win32"
          ? d.uri.fsPath.toLowerCase() === uri.fsPath.toLowerCase()
          : d.uri.fsPath === uri.fsPath),
    )
    if (openDoc && openDoc.isDirty) {
      const current = openDoc.getText()
      const atEnd = new vscode.Position(openDoc.lineCount - 1, openDoc.lineAt(openDoc.lineCount - 1).text.length)
      const appendText = appendMemoryBullet(Buffer.from(current, "utf8"), noteText)
      if (appendText !== "") {
        const edit = new vscode.WorkspaceEdit()
        edit.insert(uri, atEnd, appendText)
        const applied = await vscode.workspace.applyEdit(edit)
        if (!applied) return { kind: "failed", message: "Não foi possível aplicar a nota no documento aberto." }
        const saved = await openDoc.save()
        if (!saved) {
          // The note is already in the document: say so, and do not restore
          // the draft (a retry would duplicate the note).
          return {
            kind: "failed",
            noteInDocument: true,
            message: "A nota já foi escrita no documento aberto, mas não deu para guardar o ficheiro. Continua no editor: guarda manualmente.",
          }
        }
      }
    } else {
      let existingBytes: Uint8Array | undefined
      if (existed) {
        existingBytes = await readWorkspaceBytes(uri, host.folders())
        if (existingBytes === undefined) {
          return { kind: "failed", message: "Não foi possível ler o ficheiro de memória." }
        }
      }
      const appendText = appendMemoryBullet(existingBytes ?? Buffer.alloc(0), noteText)
      if (appendText === "") {
        return { kind: "failed", message: "Nota vazia: nada foi guardado." }
      }
      const dir = vscode.Uri.joinPath(folder.uri, ...rel.split("/").slice(0, -1))
      if (!pathInsideWorkspace(dir.fsPath, [folder])) {
        return { kind: "failed", message: "A pasta da nota ficaria fora da pasta aberta: nota não guardada." }
      }
      if (dir.path !== folder.uri.path) {
        try {
          await vscode.workspace.fs.createDirectory(dir)
        } catch (err) {
          host.log(`[memory] criar pasta da nota falhou: ${err instanceof Error ? err.message : String(err)}`)
          return { kind: "failed", message: "Não foi possível criar a pasta da nota." }
        }
      }
      if (!uriInsideWorkspace(uri, [folder])) {
        return { kind: "failed", message: "O ficheiro de memória ficaria fora da pasta aberta: nota não guardada." }
      }
      try {
        await fs.promises.appendFile(uri.fsPath, appendText, "utf8")
      } catch (err) {
        host.log(`[memory] acrescentar nota falhou: ${err instanceof Error ? err.message : String(err)}`)
        return { kind: "failed", message: "Não foi possível guardar a nota." }
      }
    }
    void vscode.window.showInformationMessage(`Nota guardada em ${rel}.`)
    host.log(`[memory] nota rápida guardada em ${rel}`)
    return { kind: "saved", target, createdNotes: target === "notes" && !existed }
  } catch (err) {
    host.log(`[memory] guardar nota rápida falhou: ${err instanceof Error ? err.message : String(err)}`)
    return { kind: "failed", message: "Não foi possível guardar a nota." }
  }
}
