/**
 * Host side of plugin management (T72, run 2): the `/plugins` panel over the
 * project `opencode.json` `plugin` array (add/remove through
 * `src/projectConfig.ts`, never the global config), and the Claude Code
 * plugin import flow (folder dialog → scan → per-item QuickPick → plan →
 * conflicts → plain-text and run-commands modals → writes in a fixed order:
 * files, then MCP through `updateProjectConfig`, then
 * `.opencode/chat-hooks.json`). Pure logic lives in `src/core/plugin*.ts`
 * (scan/plan/write/conversions, run 1) and `src/core/pluginList.ts`; this
 * file only touches `vscode` and the disk, with pt-PT user text.
 *
 * The import copies files from a foreign folder and some of them run
 * commands: the folder is hostile until proven otherwise. The workspace
 * must be trusted (`vscode.workspace.isTrusted`) for add and import; every
 * write goes through `updateProjectConfig` or the checked core writer.
 */
import * as fs from "node:fs/promises"
import { randomUUID } from "node:crypto"
import * as nodePath from "node:path"
import * as vscode from "vscode"
import { showModal } from "./testHooks"
import { isFileNotFoundError } from "./core/paths"
import { updateProjectConfig, offerRestartAfterConfigWrite } from "./projectConfig"
import { PROJECT_CONFIG_JSONC_ONLY_MESSAGE } from "./core/projectConfig"
import { parseProjectConfigOrEmpty } from "./core/mcp"
import {
  cleanPluginEntry,
  pluginEntryError,
  withPluginEntryAdded,
  withPluginEntryRemoved,
  type ExpectedPluginEntry,
} from "./core/plugins"
import { pluginListRows, type PluginListRow } from "./core/pluginList"
import {
  conflictSummary,
  escapedLine,
  importDetailLines,
  importNoticeText,
  needsRunDocument,
  refusedMcpEntries,
  runLines,
  runModalDetail,
  summarySentence,
  type ImportCounts,
} from "./core/pluginUi"
import {
  convertMcpJson,
  type McpConversionEntry,
} from "./core/pluginConvert"
import {
  isInside,
  planPluginImport,
  scanPluginFolder,
  writePluginImport,
  type ImportPlan,
  type PlanChoices,
  type PluginScanOk,
  type RefusedEntry,
} from "./core/pluginImport"

/** Read-only documents of the import flow (registered in `extension.ts`). */
export const PLUGIN_READONLY_SCHEME = "opencode-plugin"

/** In-memory contents served by `opencode-plugin:` (never on disk). */
const readonlyContents = new Map<string, string>()
let readonlyCounter = 0

/** Stores `text` and returns its read-only document Uri (fault 5). */
export function pluginReadonlyUri(title: string, text: string): vscode.Uri {
  readonlyCounter++
  const key = `${readonlyCounter}-${title.replace(/[^A-Za-z0-9._-]+/g, "-")}`
  readonlyContents.set(key, text)
  return vscode.Uri.parse(`${PLUGIN_READONLY_SCHEME}:///${encodeURIComponent(key)}`)
}

/** Content provider for `opencode-plugin:` (registered in `extension.ts`). */
export const pluginReadonlyProvider: vscode.TextDocumentContentProvider = {
  provideTextDocumentContent(uri: vscode.Uri): string {
    const key = decodeURIComponent(uri.path.replace(/^\//, ""))
    return readonlyContents.get(key) ?? ""
  },
}

/**
 * Opens a read-only `opencode-plugin:` document. Returns `false` when it
 * cannot be opened (the caller stops instead of showing the modal anyway).
 */
export async function openReadonlyDocument(host: PluginsHost, title: string, text: string): Promise<boolean> {
  try {
    const doc = await vscode.workspace.openTextDocument(pluginReadonlyUri(title, text))
    await vscode.window.showTextDocument(doc, { preview: false })
    return true
  } catch (err) {
    host.log(`[chat] plugins: documento só de leitura falhou: ${err instanceof Error ? err.message : String(err)}`)
    return false
  }
}

/** Host callbacks the plugins handling needs from the conversation. */
export interface PluginsHost {
  /** Posts an error notice to the chat (pt-PT). */
  postError(message: string): void
  /** Logs a line to the output channel. */
  log(line: string): void
  /** Restarts the server (offered after a config change, like T53). */
  restartServer(): Promise<void>
  /** Recorded notice rows of the conversation (test snapshot of T62). */
  postNotice(level: "info" | "warning", text: string): void
  /** First-folder Uri for project config (opencode.json lives there). */
  baseFolderUri(): vscode.Uri | undefined
  /** Catalog of model IDs (`gateway/modelo`), or `undefined` until known. */
  modelCatalog(): readonly string[] | undefined
}

/** Joins segments of `folder` to a Uri (`path.join` root for project files). */
function joinUri(folder: vscode.Uri, ...segments: string[]): vscode.Uri {
  return vscode.Uri.joinPath(folder, ...segments)
}

/**
 * Reads the project `opencode.json` text fresh (`undefined` when missing).
 * A `readError` other than not-found throws; the caller reports it.
 */
async function readProjectConfigText(folderUri: vscode.Uri): Promise<string | undefined> {
  try {
    return new TextDecoder("utf-8", { ignoreBOM: true }).decode(
      await vscode.workspace.fs.readFile(joinUri(folderUri, "opencode.json")),
    )
  } catch (err) {
    if (isFileNotFoundError(err)) return undefined
    throw err
  }
}

function logError(host: PluginsHost, err: unknown, context: string): void {
  host.postError(err instanceof Error ? err.message : String(err))
  host.log(`[chat] plugins ${context} falhou: ${err instanceof Error ? err.message : String(err)}`)
}

/**
 * The `/plugins` panel (T72): QuickPick over the project `plugin` array
 * (style of `showMcpPanel`), with "Adicionar plugin…" and "Importar plugin
 * do Claude Code…" at the end; Enter on an entry removes it after the modal
 * confirmation (a plugin runs code inside the OpenCode server). Entries
 * that are not strings are shown and preserved unchanged. Each action
 * reopens the panel with a fresh snapshot; Esc closes. Returns nothing;
 * a refused write leaves the panel closed (the error says why).
 */
export async function showPluginsPanel(host: PluginsHost): Promise<void> {
  const folder = host.baseFolderUri()
  if (!folder) {
    host.postError("Abre uma pasta do projeto primeiro para ver os plugins.")
    return
  }
  if (!vscode.workspace.isTrusted) {
    host.postError("Esta pasta não está confiada: não dá para gerir plugins nem importar. Confia na pasta e tenta outra vez.")
    return
  }
  let config: Record<string, unknown> | undefined
  try {
    const text = await readProjectConfigText(folder)
    if (text === undefined) {
      // No opencode.json yet: a lone .jsonc is not supported (explain, change nothing).
      let hasJsonc = false
      try {
        await vscode.workspace.fs.stat(joinUri(folder, "opencode.jsonc"))
        hasJsonc = true
      } catch {
        hasJsonc = false
      }
      if (hasJsonc) {
        host.postError(PROJECT_CONFIG_JSONC_ONLY_MESSAGE)
        return
      }
      config = {}
    } else {
      config = parseProjectConfigOrEmpty(text)
    }
  } catch (err) {
    logError(host, err, "ler o opencode.json do projeto")
    return
  }
  if (config === undefined) {
    host.postError("O opencode.json do projeto não é JSON válido (comentários não são aceites aqui). Corrige-o e tenta outra vez.")
    return
  }
  const rows = pluginListRows(config)
  type PickItem = vscode.QuickPickItem & { row?: PluginListRow; add?: boolean; importCc?: boolean }
  const items: PickItem[] = [
    ...rows.map((row) => ({
      label: row.label,
      description: row.isTuple
        ? "Com opções próprias no opencode.json"
        : row.isString
          ? undefined
          : "Entrada não reconhecida: mostrada tal como está",
      row,
    })),
    {
      label: "$(add) Adicionar plugin…",
      description: "Nome npm (com versão opcional) ou caminho de um ficheiro",
      add: true,
    } as PickItem,
    {
      label: "$(folder-opened) Importar plugin do Claude Code…",
      description: "Copia agentes, comandos, skills, MCP e hooks de uma pasta local",
      importCc: true,
    } as PickItem,
  ]
  type Accept = PickItem
  const pick = await vscode.window.showQuickPick(items, {
    title: "Plugins",
    placeHolder:
      rows.length > 0
        ? `${rows.length} plugin(s) neste projeto · Enter remove um plugin`
        : "Sem plugins neste projeto · Enter adiciona um",
  })
  const selected = pick as Accept | undefined
  if (!selected) return
  if (selected.importCc) {
    await importClaudeCodePlugin(host)
    return
  }
  if (selected.add) {
    await addPlugin(host, folder)
    return
  }
  if (selected.row) {
    await removePlugin(host, folder, selected.row)
  }
}

/**
 * "Adicionar plugin…" (T72): npm name (optional version) or a file path that
 * must exist. The modal confirmation states that a plugin runs code inside
 * the OpenCode server. Saved through `updateProjectConfig` (conflict checks
 * inside `change`), then offers a restart. Never writes the global config.
 */
async function addPlugin(host: PluginsHost, folderUri: vscode.Uri): Promise<void> {
  const raw = await vscode.window.showInputBox({
    title: "Adicionar plugin",
    prompt: "Nome npm do plugin (ex.: opencode-plugin-x, @scope/pkg@1.2.3) ou caminho de um ficheiro",
    validateInput: (value) => pluginEntryError(value),
  })
  if (raw === undefined) return
  const cleaned = cleanPluginEntry(raw)
  if (!cleaned) return
  if (cleaned.kind === "path") {
    // A file path must exist (resolved against the project folder when relative).
    const candidate = nodePath.isAbsolute(cleaned.entry)
      ? cleaned.entry
      : nodePath.join(folderUri.fsPath, cleaned.entry)
    let exists = false
    try {
      const st = await fs.stat(candidate)
      exists = st.isFile()
    } catch {
      exists = false
    }
    if (!exists) {
      host.postError(`O ficheiro do plugin não existe: «${cleaned.entry}».`)
      return
    }
  }
  const entry = cleaned.entry
  const done = await addPluginEntry(host, folderUri, entry, true)
  if (done) await showPluginsPanelAgain(host)
}

/**
 * Adds one entry (shared by the panel item and `_test.plugins`): modal first
 * (unless skipped for tests), then the write. `writeError` is checked BEFORE
 * the result kind: an error inside `change` returns `undefined`, the result
 * would be "noop", and the user would see nothing (fault 2). A real noop
 * (already in the list) also gets a message. The restart notification is
 * fire-and-forget (fault 9): errors go to the log, nothing waits.
 */
export async function addPluginEntry(
  host: PluginsHost,
  folderUri: vscode.Uri,
  entry: string,
  confirm: boolean,
): Promise<boolean> {
  if (confirm) {
    const ok = await showModal(
      `Adicionar o plugin «${entry}» ao opencode.json do projeto? Um plugin corre código dentro do servidor OpenCode (com as permissões do processo do servidor).`,
      "Adicionar plugin",
    )
    if (ok !== "Adicionar plugin") return false
  }
  let writeError: string | undefined
  let result: Awaited<ReturnType<typeof updateProjectConfig>> | undefined
  try {
    result = await updateProjectConfig(folderUri, (current) => {
      const added = withPluginEntryAdded(current, entry)
      if (added.kind === "error") {
        writeError = added.message
        return undefined
      }
      return added.config === current ? undefined : added.config
    })
  } catch (err) {
    logError(host, err, "guardar o plugin no projeto")
    return false
  }
  if (writeError !== undefined) {
    host.postError(writeError)
    return false
  }
  if (result?.kind === "error") {
    host.postError(result.message)
    return false
  }
  if (result?.kind === "readError") {
    logError(host, new Error(result.message), "guardar o plugin no projeto")
    return false
  }
  if (result?.kind === "noop") {
    host.postError(`O plugin «${entry}» já está na lista do projeto: nada mudou.`)
    return false
  }
  host.log(`[chat] plugin "${entry}" adicionado ao opencode.json do projeto`)
  void offerRestartAfterConfigWrite(`Plugin "${entry}" adicionado a opencode.json.`, () => host.restartServer()).catch((err) => {
    host.log(`[chat] plugins reinício falhou: ${err instanceof Error ? err.message : String(err)}`)
  })
  return true
}

/** Reopens the panel after an add/remove (fresh snapshot), never after an error. */
async function showPluginsPanelAgain(host: PluginsHost): Promise<void> {
  try {
    await showPluginsPanel(host)
  } catch (err) {
    logError(host, err, "reabrir a lista de plugins")
  }
}

/**
 * Remove one entry (T72): the modal states that a plugin runs code inside
 * the OpenCode server; `withPluginEntryRemoved` runs inside `change` with
 * the expected entry, so a file that changed in between refuses instead of
 * removing the wrong entry. Preserves every other entry unchanged.
 */
async function removePlugin(host: PluginsHost, folderUri: vscode.Uri, row: PluginListRow): Promise<void> {
  const done = await removePluginRow(host, folderUri, row, true)
  if (done) await showPluginsPanelAgain(host)
}

/**
 * Removes one entry (shared by the panel and `_test.plugins`): modal first
 * (unless skipped for tests), then the write. Checks `writeError` BEFORE
 * the result kind (fault 2, same as add); a real noop gets a message. The
 * restart notification is fire-and-forget (fault 9).
 */
export async function removePluginRow(
  host: PluginsHost,
  folderUri: vscode.Uri,
  row: PluginListRow,
  confirm: boolean,
): Promise<boolean> {
  if (confirm) {
    const ok = await showModal(
      `Remover o plugin «${row.label}» do opencode.json do projeto? Um plugin corre código dentro do servidor OpenCode; removê-lo pára de o carregar no próximo arranque (ou reinício).`,
      "Remover plugin",
    )
    if (ok !== "Remover plugin") return false
  }
  const expected: ExpectedPluginEntry = { key: row.key }
  let writeError: string | undefined
  let result: Awaited<ReturnType<typeof updateProjectConfig>> | undefined
  try {
    result = await updateProjectConfig(folderUri, (current) => {
      const removed = withPluginEntryRemoved(current, row.index, expected)
      if (removed.kind === "error") {
        writeError = removed.message
        return undefined
      }
      return removed.config
    })
  } catch (err) {
    logError(host, err, "remover o plugin do projeto")
    return false
  }
  if (writeError !== undefined) {
    host.postError(writeError)
    return false
  }
  if (result?.kind === "error") {
    host.postError(result.message)
    return false
  }
  if (result?.kind === "readError") {
    logError(host, new Error(result.message), "remover o plugin do projeto")
    return false
  }
  if (result?.kind === "noop") {
    host.postError(`O plugin «${row.label}» não estava na lista: nada mudou.`)
    return false
  }
  host.log(`[chat] plugin "${row.label}" removido do opencode.json do projeto`)
  void offerRestartAfterConfigWrite(`Plugin "${row.label}" removido de opencode.json.`, () => host.restartServer()).catch((err) => {
    host.log(`[chat] plugins reinício falhou: ${err instanceof Error ? err.message : String(err)}`)
  })
  return true
}

// ---------- Claude Code plugin import ----------

/** One import QuickPick row (multi-select). */
interface ImportPickItem extends vscode.QuickPickItem {
  pickedKind: "agent" | "command" | "skill" | "mcp" | "hook"
  key: string
}

/**
 * The run-commands modal (step 4): shown whenever `plan.runs` is not empty
 * (also for a command with !`cmd`). A long list (or a very long line) opens
 * the read-only document with everything FIRST; the modal detail is then
 * capped at 15 lines, long lines shortened, both with a clear mark. When
 * the document cannot be opened the import stops (fault 5) — never show
 * the modal as if the full list had been read.
 */
async function confirmRuns(host: PluginsHost, plan: ImportPlan): Promise<boolean> {
  if (plan.runs.length === 0) return true
  const lines = runLines(plan.runs)
  if (needsRunDocument(lines)) {
    const opened = await openReadonlyDocument(host, "comandos-do-plugin", lines.join("\n") + "\n")
    if (!opened) {
      host.postError("Não consegui abrir a lista completa de comandos para leitura: importação parada, nada foi escrito.")
      return false
    }
    const detail = runModalDetail(lines)
    const ok = await showModal(
      "Estes comandos vão correr nesta máquina quando usares o plugin importado. A lista completa foi aberta num documento só de leitura; lê-a antes de continuar.",
      { modal: true, detail: detail.detail },
      "Importar mesmo assim",
    )
    return ok === "Importar mesmo assim"
  }
  const ok = await showModal(
    "Estes comandos vão correr nesta máquina quando usares o plugin importado:",
    { modal: true, detail: runModalDetail(lines).detail },
    "Importar mesmo assim",
  )
  return ok === "Importar mesmo assim"
}

/**
 * Plain-text secret warning (step: `plan.secretServers`): the same modal
 * `addMcpServer` shows before a secret goes into `opencode.json`, with the
 * server names — never the values. Returns `true` to continue.
 */
async function confirmSecrets(host: PluginsHost, plan: ImportPlan): Promise<boolean> {
  if (plan.secretServers.length === 0) return true
  const names = plan.secretServers.map((n) => escapedLine(n)).join(", ")
  const ok = await showModal(
    `Os servidores MCP ${names} têm valores em texto simples (parecem segredos) que vão ficar em texto simples no opencode.json do projeto. Se esse ficheiro for para o git, o segredo fica exposto. Em alternativa, usa {env:NOME_DA_VARIAVEL} como valor.`,
    "Guardar mesmo assim",
  )
  return ok === "Guardar mesmo assim"
}

/**
 * Conflict question (step 6): one modal for all conflicts. Default is skip;
 * "Substituir" replaces every conflicting target, "Ignorar" skips them all.
 * Cancel (or Esc) stops before anything is written.
 */
type ConflictAnswer = "replace" | "skip" | "cancel"

async function askConflicts(
  fileConflicts: Array<{ key: string; label: string }>,
  mcpConflicts: string[],
  skillFolderConflicts: Array<{ key: string; label: string }>,
): Promise<ConflictAnswer> {
  const hasAny = fileConflicts.length > 0 || mcpConflicts.length > 0 || skillFolderConflicts.length > 0
  if (!hasAny) return "skip"
  const detail = conflictSummary(fileConflicts, mcpConflicts, skillFolderConflicts)
  const answer = await showModal(
    "Estes destinos já existem. Substituir apaga o conteúdo actual; Ignorar mantém o que já existe. Nada é escrito sem a tua resposta.",
    { modal: true, detail },
    "Substituir",
    "Ignorar",
  )
  if (answer === "Substituir") return "replace"
  if (answer === "Ignorar") return "skip"
  return "cancel"
}

/** Relative display of a planned target inside the project. */
function targetLabel(target: string, projectRoot: string): string {
  const rel = nodePath.relative(projectRoot, target)
  return rel === "" ? target : rel.replace(/\\/g, "/")
}

/**
 * File conflicts of a first plan (step 6): non-skill items with
 * `conflict === "existing"`. Skill folders and MCP conflicts are collected
 * by the caller (on-disk folder existence, `plan.mcpConflicts`).
 */
function fileConflictsOf(
  plan: ImportPlan,
  projectRoot: string,
): Array<{ key: string; label: string }> {
  const out: Array<{ key: string; label: string }> = []
  for (const item of plan.items) {
    if (item.kind === "skill") continue
    if (item.conflict === "existing") {
      out.push({ key: item.target, label: targetLabel(item.target, projectRoot) })
    }
  }
  return out
}

/** Whether a skill folder target exists on disk (first plan conflict). */
async function skillFolderExists(folderTarget: string): Promise<boolean> {
  try {
    const st = await fs.stat(folderTarget)
    return st.isDirectory()
  } catch {
    return false
  }
}

/**
 * Display line for one importable MCP server (step 3, command line visible):
 * the converted local command line, or the remote address. Uses
 * `convertMcpJson` with `pluginRoot = scan.realRoot` so only servers that
 * can be imported are listed.
 */
function mcpPickLine(entry: McpConversionEntry): string {
  const cfg = entry.config
  if (cfg.type === "local") {
    const argv = cfg.command
    const envRec = (cfg as unknown as { environment?: Record<string, string> }).environment
    const envNames = envRec ? Object.keys(envRec) : []
    const envSuffix = envNames.length > 0 ? ` (env: ${envNames.join(", ")})` : ""
    const vars = entry.envVars.length > 0 ? ` (lê: ${entry.envVars.join(", ")})` : ""
    return `${argv.join(" ")}${envSuffix}${vars}`
  }
  const vars = entry.envVars.length > 0 ? ` (lê: ${entry.envVars.join(", ")})` : ""
  return `${escapedLine(cfg.url)}${vars}`
}

/**
 * "Importar plugin do Claude Code…" (T72): folder dialog → scan → multi
 * QuickPick (nothing with hooks/MCP picked by default) → plan → conflicts →
 * secret + runs modals → plan AGAIN with decisions → writes in order
 * (files, MCP, hooks) → summary + restart offer. Cancel at any modal stops
 * before anything is written.
 */
export async function importClaudeCodePlugin(host: PluginsHost): Promise<void> {
  const folder = host.baseFolderUri()
  if (!folder) {
    host.postError("Abre uma pasta do projeto primeiro para importar um plugin.")
    return
  }
  if (!vscode.workspace.isTrusted) {
    host.postError("Esta pasta não está confiada: não dá para importar um plugin. Confia na pasta e tenta outra vez.")
    return
  }
  await importPluginFromFolder(host, folder, undefined)
}

/** Result of an import (fault 10): data for tests, never a bare boolean. */
export type ImportPluginResult =
  | { kind: "stopped"; reason: string }
  | {
      kind: "done"
      written: string[]
      skipped: Array<{ target: string; reason: string }>
      failed: Array<{ target: string; reason: string }>
      refused: RefusedEntry[]
      warnings: string[]
      mcpWritten: string[]
      mcpSkipped: string[]
      mcpError?: string
      hooksWritten: boolean
      hooksError?: string
    }

/**
 * Testable entry: import from a given folder with given choices (no dialogs
 * when `choices` is provided). Used by the integration test commands.
 * Returns the full result object (fault 10); the notification is shown
 * fire-and-forget AFTER the result is built (fault 9), so nothing waits
 * for a click in integration tests.
 */
export async function importPluginFromFolder(
  host: PluginsHost,
  folderUri: vscode.Uri,
  pluginFolder: string | undefined,
  choices?: PlanChoices,
): Promise<ImportPluginResult> {
  const stopped = (reason: string): ImportPluginResult => ({ kind: "stopped", reason })
  // Trust is checked here as well as in `importClaudeCodePlugin` (fault 11):
  // the test command calls this entry directly.
  if (!vscode.workspace.isTrusted) {
    const reason = "Esta pasta não está confiada: não dá para importar um plugin. Confia na pasta e tenta outra vez."
    host.postError(reason)
    return stopped(reason)
  }
  const projectRoot = folderUri.fsPath
  // Real project root (junction-opened folders write from the real root).
  let projectRealRoot = projectRoot
  try {
    projectRealRoot = await fs.realpath(projectRoot)
  } catch {
    projectRealRoot = projectRoot
  }
  const picked = pluginFolder ?? (await pickPluginFolder())
  if (picked === undefined) return stopped("Escolha de pasta cancelada.")

  let scan: Awaited<ReturnType<typeof scanPluginFolder>>
  try {
    scan = await scanPluginFolder(picked)
  } catch (err) {
    logError(host, err, "ler a pasta do plugin")
    return stopped(err instanceof Error ? err.message : String(err))
  }
  if (scan.kind === "error") {
    host.postError(scan.message)
    return stopped(scan.message)
  }
  const okScan: PluginScanOk = scan

  // Convert every MCP server separately (fault 7): the warnings of each
  // refused server are ITS true reason, never a generic phrase.
  const mcpByName = new Map<string, McpConversionEntry>()
  const warningsByName = new Map<string, string[]>()
  for (const e of okScan.mcpServers) {
    const conv = convertMcpJson({ [e.name]: e.config }, { pluginRoot: okScan.realRoot })
    for (const entry of conv.entries) mcpByName.set(entry.name, entry)
    warningsByName.set(e.name, conv.warnings)
  }
  const refusedMcp: RefusedEntry[] = refusedMcpEntries(okScan.mcpServers, new Set(mcpByName.keys()), warningsByName)

  let chosen: PlanChoices
  if (choices !== undefined) {
    chosen = choices
  } else {
    const importable = okScan.agents.length + okScan.commands.length + okScan.skills.length + okScan.hooks.length + mcpByName.size
    if (importable === 0) {
      const refusedCount = okScan.refused.length + refusedMcp.length
      const reason = `Este plugin não tem nada que se possa importar (${refusedCount} item(ns) recusado(s)).`
      for (const r of [...okScan.refused, ...refusedMcp]) host.log(`[chat] plugin import recusado: ${escapedLine(r.rel || r.source)}: ${escapedLine(r.reason)}`)
      host.postError(reason)
      return stopped(reason)
    }
    const pickedChoices = await pickImportChoices(okScan, mcpByName, refusedMcp.length)
    if (pickedChoices === undefined) return stopped("Escolha cancelada.")
    chosen = pickedChoices
  }

  // The hooks file is only read when hooks are chosen (fault 6); a linked
  // `.opencode` still stops the whole import. Compared against the real
  // path of `folderUri` (the first workspace folder), NOT the conversation's
  // validation folders (a worktree conversation imports into the project
  // config folder).
  let hooksText: string | undefined
  if (chosen.hooks.length > 0) {
    const hooksInfo = await readHooksFileText(host, folderUri, projectRealRoot)
    if (hooksInfo === null) return stopped("Ficheiro de hooks recusado.")
    hooksText = hooksInfo.text
  }
  const config = await readProjectConfigForPlan(folderUri, host)
  if (config === null) return stopped("Configuração do projeto ilegível.")

  const catalog = host.modelCatalog()
  const firstPlan = await planPluginImport(
    okScan,
    { ...chosen, decisions: {}, mcpDecisions: {} },
    { root: projectRoot, realRoot: projectRealRoot, hooksText, config, catalog },
  )

  // Preflight (fault 4): an invalid hooks file or a non-object `mcp` key
  // stops the import BEFORE the first write, when hooks/servers are chosen.
  if (chosen.hooks.length > 0) {
    const probe = firstPlan.mergeHooksInto(hooksText)
    if (probe.kind === "error") {
      host.postError(probe.message)
      return stopped(probe.message)
    }
  }
  if (chosen.mcpServers.length > 0) {
    const probe = firstPlan.mergeMcpInto(config)
    if (probe.kind === "error") {
      host.postError(probe.message)
      return stopped(probe.message)
    }
  }

  // Conflicts (step 6): existing file/skill targets + MCP names.
  const fileConflicts = fileConflictsOf(firstPlan, projectRealRoot)
  const mcpConflicts = [...firstPlan.mcpConflicts]
  // A skill folder that exists counts as a conflict even when no file inside
  // it is marked existing (empty folder, or folder created after the scan).
  const skillFolderList: Array<{ key: string; label: string }> = []
  const seenFolders = new Set<string>()
  for (const item of firstPlan.items) {
    if (item.kind === "skill" && item.skillTarget !== undefined && !seenFolders.has(item.skillTarget)) {
      seenFolders.add(item.skillTarget)
      if (await skillFolderExists(item.skillTarget)) {
        skillFolderList.push({
          key: item.skillTarget,
          label: nodePath.relative(projectRealRoot, item.skillTarget).replace(/\\/g, "/"),
        })
      }
    }
  }
  const answer = await askConflicts(fileConflicts, mcpConflicts, skillFolderList)
  if (answer === "cancel") return stopped("Conflitos não resolvidos: importação parada.")

  const decisions: Record<string, "skip" | "replace"> = {}
  const mcpDecisions: Record<string, "skip" | "replace"> = {}
  if (answer === "replace") {
    for (const c of fileConflicts) decisions[c.key] = "replace"
    for (const c of skillFolderList) decisions[c.key] = "replace"
    for (const name of mcpConflicts) mcpDecisions[name] = "replace"
  }
  // Skill folders that exist but were NOT asked about here (no file conflict
  // inside them, so they never reached the modal) stay skip — the core writer
  // refuses to mix plugin files into a user's skill without an explicit
  // folder-target replace. Nothing to add: default is skip.

  // Hooks comments: ask first, before the first write of the whole import.
  const hooksMergeProbe = firstPlan.mergeHooksInto(hooksText)
  if (hooksMergeProbe.kind === "ok" && hooksMergeProbe.hadComments && chosen.hooks.length > 0) {
    const ok = await showModal(
      "O ficheiro .opencode/chat-hooks.json actual tem comentários que uma reescrita perderia. Continuar e perder os comentários?",
      "Reescrever sem comentários",
    )
    if (ok !== "Reescrever sem comentários") return stopped("Comentários nos hooks não resolvidos.")
  }

  // Plan AGAIN with the decisions; what the modal shows must be what is written.
  const secondPlan = await planPluginImport(
    okScan,
    { ...chosen, decisions, mcpDecisions },
    { root: projectRoot, realRoot: projectRealRoot, hooksText, config, catalog },
  )
  const firstRuns = firstPlan.runs.map((r) => `${r.kind}|${r.name}|${r.command}|${r.envVars.join(",")}`).join("\n")
  const secondRuns = secondPlan.runs.map((r) => `${r.kind}|${r.name}|${r.command}|${r.envVars.join(",")}`).join("\n")
  if (firstRuns !== secondRuns) {
    host.postError("A lista de comandos mudou entre a confirmação e a escrita: nada foi escrito. Tenta outra vez.")
    return stopped("A lista de comandos mudou entre a confirmação e a escrita.")
  }

  // Secret plain-text warning (names only, never values).
  if (!(await confirmSecrets(host, secondPlan))) return stopped("Segredos em texto simples não confirmados.")
  // Run-commands modal (step 4), fed by the second plan (what will be written).
  if (!(await confirmRuns(host, secondPlan))) return stopped("Comandos não confirmados.")

  const result = await executeImport(host, folderUri, projectRealRoot, chosen, secondPlan, refusedMcp)
  // Built first and returned; the notification never blocks (fault 9).
  showImportSummary(host, result, secondPlan)
  return result
}

/** Folder dialog (step 1); `undefined` when cancelled. */
async function pickPluginFolder(): Promise<string | undefined> {
  const picked = await vscode.window.showOpenDialog({
    canSelectFiles: false,
    canSelectFolders: true,
    canSelectMany: false,
    openLabel: "Escolher pasta do plugin",
    title: "Importar plugin do Claude Code",
  })
  if (!picked || picked.length === 0) return undefined
  return picked[0].fsPath
}

/**
 * Step 3 QuickPick: one entry per agent, command, skill, MCP server and
 * hook; nothing with hooks or MCP picked by default; command line visible
 * for hooks and MCP servers. Nothing chosen or Esc stops (writes nothing).
 */
async function pickImportChoices(
  scan: PluginScanOk,
  mcpByName: Map<string, McpConversionEntry>,
  refusedMcpCount: number,
): Promise<PlanChoices | undefined> {
  const items: ImportPickItem[] = []
  for (const agent of scan.agents) {
    items.push({
      label: `Agente: ${escapedLine(agent.name)}`,
      description: escapedLine(agent.rel),
      picked: true,
      pickedKind: "agent",
      key: agent.rel,
    })
  }
  for (const command of scan.commands) {
    items.push({
      label: `Comando: ${escapedLine(command.name)}`,
      description: escapedLine(command.rel),
      picked: true,
      pickedKind: "command",
      key: command.rel,
    })
  }
  for (const skill of scan.skills) {
    const scriptsNote = skill.scripts.length > 0 ? ` · ${skill.scripts.length} ficheiro(s) de script` : ""
    items.push({
      label: `Skill: ${escapedLine(skill.name)}`,
      description: `${escapedLine(skill.relFolder)}${scriptsNote}`,
      picked: true,
      pickedKind: "skill",
      key: skill.relFolder,
    })
  }
  // Refused MCP servers are OUT of the picker (fault 7): they would only
  // do nothing when selected. The count shows in the placeholder instead.
  for (const entry of scan.mcpServers) {
    const conv = mcpByName.get(entry.name)
    if (!conv) continue
    items.push({
      label: `Servidor MCP: ${escapedLine(entry.name)}`,
      detail: escapedLine(mcpPickLine(conv)),
      picked: false,
      pickedKind: "mcp",
      key: entry.name,
    })
  }
  for (const hook of scan.hooks) {
    const matcherNote = hook.matcher !== undefined ? ` (${escapedLine(hook.matcher)})` : ""
    items.push({
      label: `Hook ${escapedLine(hook.event)}${matcherNote}`,
      detail: escapedLine(hook.command),
      picked: false,
      pickedKind: "hook",
      key: hook.id,
    })
  }
  const picker = vscode.window.createQuickPick<ImportPickItem>()
  picker.title = "Importar plugin do Claude Code"
  picker.placeholder =
    refusedMcpCount > 0
      ? `Escolhe o que copiar (hooks e MCP não vêm escolhidos) · ${refusedMcpCount} servidor(es) MCP recusado(s)`
      : "Escolhe o que copiar (hooks e MCP não vêm escolhidos)"
  picker.canSelectMany = true
  picker.matchOnDescription = true
  picker.items = items
  picker.selectedItems = items.filter((i) => i.picked)
  const pickedItems = await new Promise<ImportPickItem[] | undefined>((resolve) => {
    let settled = false
    const done = (v: ImportPickItem[] | undefined): void => {
      if (settled) return
      settled = true
      picker.dispose()
      resolve(v)
    }
    picker.onDidAccept(() => done([...picker.selectedItems]))
    picker.onDidHide(() => done(undefined))
    picker.show()
  })
  if (!pickedItems || pickedItems.length === 0) return undefined
  const choices: PlanChoices = { agents: [], commands: [], skills: [], mcpServers: [], hooks: [] }
  for (const item of pickedItems) {
    if (item.pickedKind === "agent") choices.agents.push(item.key)
    else if (item.pickedKind === "command") choices.commands.push(item.key)
    else if (item.pickedKind === "skill") choices.skills.push(item.key)
    else if (item.pickedKind === "mcp") choices.mcpServers.push(item.key)
    else choices.hooks.push(item.key)
  }
  return choices
}

/**
 * Reads `.opencode/chat-hooks.json` fresh (step: hooks file). Compares
 * against the real path of `folderUri` (fault 6: the first workspace
 * folder, where the project config files live — not the conversation's
 * validation folders, which in a worktree conversation is the worktree).
 * A linked `.opencode` stops everything; `null` stops the import.
 */
async function readHooksFileText(
  host: PluginsHost,
  folderUri: vscode.Uri,
  projectRealRoot: string,
): Promise<{ text: string | undefined; path: string } | null> {
  const hooksUri = joinUri(folderUri, ".opencode", "chat-hooks.json")
  let realHooks = hooksUri.fsPath
  try {
    realHooks = await fs.realpath(hooksUri.fsPath).catch(() => hooksUri.fsPath)
  } catch {
    realHooks = hooksUri.fsPath
  }
  if (!isInside(realHooks, projectRealRoot, process.platform)) {
    host.postError("O ficheiro de hooks está fora da pasta do projeto; não vou mexer nele.")
    return null
  }
  // A `.opencode` that is itself a link is refused outright.
  try {
    const lst = await fs.lstat(joinUri(folderUri, ".opencode").fsPath)
    if (lst.isSymbolicLink()) {
      host.postError("A pasta .opencode é uma ligação (symlink/junction): importação recusada.")
      return null
    }
  } catch {
    // Missing .opencode/chat-hooks.json is fine (fresh file).
  }
  try {
    const text = new TextDecoder("utf-8", { ignoreBOM: true }).decode(await vscode.workspace.fs.readFile(hooksUri))
    return { text, path: hooksUri.fsPath }
  } catch (err) {
    if (isFileNotFoundError(err)) return { text: undefined, path: hooksUri.fsPath }
    host.postError("Não consegui ler .opencode/chat-hooks.json: importação parada, nada foi escrito.")
    host.log(`[chat] plugins ler hooks falhou: ${err instanceof Error ? err.message : String(err)}`)
    return null
  }
}

/** Reads the project config for planning (`{}` when absent; `null` stops). */
async function readProjectConfigForPlan(
  folderUri: vscode.Uri,
  host: PluginsHost,
): Promise<Record<string, unknown> | null> {
  try {
    const text = await readProjectConfigText(folderUri)
    if (text === undefined) return {}
    const parsed = parseProjectConfigOrEmpty(text)
    if (parsed === undefined) {
      host.postError("O opencode.json do projeto não é JSON válido (comentários não são aceites aqui). Corrige-o e tenta outra vez.")
      return null
    }
    return parsed
  } catch (err) {
    logError(host, err, "ler o opencode.json do projeto para o plano")
    return null
  }
}

/**
 * Writes in the fixed order (step: files, then MCP, then hooks) and builds
 * the summary. Files go through the core writer; MCP through
 * `updateProjectConfig` with `plan.mergeMcpInto` inside `change`; hooks
 * re-read fresh just before the write and go through a temp file + rename.
 */
async function executeImport(
  host: PluginsHost,
  folderUri: vscode.Uri,
  projectRealRoot: string,
  chosen: PlanChoices,
  plan: ImportPlan,
  refusedMcp: RefusedEntry[],
): Promise<Extract<ImportPluginResult, { kind: "done" }>> {
  // 1) Files.
  const outcome = await writePluginImport(plan)

  // 2) MCP through updateProjectConfig (inside `change`). Servers the
  // conversion refused are reported as refused, never as written: the
  // written names are `plan.mergeMcpInto`'s own (fault 3).
  let mcpWrittenNames: string[] = []
  let mcpSkipped: string[] = []
  let mcpError: string | undefined
  if (chosen.mcpServers.length > 0) {
    let mergeError: string | undefined
    let mergeWritten: string[] = []
    let mergeSkipped: string[] = []
    let mergeRan = false
    try {
      const result = await updateProjectConfig(folderUri, (current) => {
        const merged = plan.mergeMcpInto(current)
        if (merged.kind === "error") {
          mergeError = merged.message
          return undefined
        }
        mergeRan = true
        mergeWritten = merged.written
        mergeSkipped = merged.skipped
        return merged.written.length > 0 ? merged.config : undefined
      })
      if (mergeError !== undefined) {
        mcpError = mergeError
      } else if (result.kind === "error") {
        mcpError = result.message
      } else if (result.kind === "readError") {
        mcpError = result.message
      } else if (result.kind === "written" && mergeRan) {
        mcpWrittenNames = mergeWritten
        mcpSkipped = mergeSkipped
      } else if (result.kind === "noop") {
        // Nothing changed (all skipped or nothing to write): reported as
        // skipped, never as written (fault 3).
        mcpSkipped = mergeSkipped
        mcpWrittenNames = mergeWritten
      }
    } catch (err) {
      mcpError = err instanceof Error ? err.message : String(err)
    }
  }

  // 3) Hooks: re-read fresh directly before the write. Compared against
  // the real project root (fault 6), not the conversation's folders.
  let hooksWritten = false
  let hooksError: string | undefined
  if (chosen.hooks.length > 0) {
    const hooksPath = nodePath.join(projectRealRoot, ".opencode", "chat-hooks.json")
    const hooksUri = vscode.Uri.file(hooksPath)
    let realHooks = hooksPath
    try {
      realHooks = await fs.realpath(hooksPath).catch(() => hooksPath)
    } catch {
      realHooks = hooksPath
    }
    if (!isInside(realHooks, projectRealRoot, process.platform)) {
      hooksError = "O ficheiro de hooks está fora da pasta do projeto; não foi escrito."
    } else {
      let linkRefused = false
      try {
        const lst = await fs.lstat(nodePath.join(projectRealRoot, ".opencode"))
        if (lst.isSymbolicLink()) linkRefused = true
      } catch {
        linkRefused = false
      }
      if (linkRefused) {
        hooksError = "A pasta .opencode é uma ligação (symlink/junction): hooks não escritos."
      } else {
        // Re-read directly before the write (fresh text for the merge).
        let freshText: string | undefined
        try {
          freshText = new TextDecoder("utf-8", { ignoreBOM: true }).decode(await vscode.workspace.fs.readFile(hooksUri))
        } catch (err) {
          if (isFileNotFoundError(err)) freshText = undefined
          else hooksError = "Não consegui reler .opencode/chat-hooks.json antes de escrever: hooks não escritos."
        }
        if (hooksError === undefined) {
          const merged = plan.mergeHooksInto(freshText)
          if (merged.kind === "error") {
            hooksError = merged.message
          } else {
            const written = await writeHooksFileTempRename(host, projectRealRoot, hooksPath, merged.text)
            if (written.kind === "ok") {
              hooksWritten = true
            } else {
              hooksError = written.reason
            }
          }
        }
      }
    }
  }

  return {
    kind: "done",
    written: outcome.written,
    skipped: outcome.skipped,
    failed: outcome.failed,
    refused: [...plan.refused, ...refusedMcp],
    warnings: [...plan.warnings],
    mcpWritten: mcpWrittenNames,
    mcpSkipped,
    ...(mcpError !== undefined ? { mcpError } : {}),
    hooksWritten,
    ...(hooksError !== undefined ? { hooksError } : {}),
  }
}

/** Whether any written run line uses the plugin folder root (must stay). */
function planRunsUsePluginRoot(plan: ImportPlan): boolean {
  return plan.runs.some((r) => r.command.includes(plan.pluginRealRoot))
}

type HooksWriteResult = { kind: "ok" } | { kind: "error"; reason: string }

/**
 * Writes the hooks text via a temp file + rename in the same folder, after
 * re-checking the real path is inside the project and `.opencode` is no
 * link. Returns the refusal reason, not only false (fault 1); the inside
 * check is `isInside` from the core (fault 1: the old expression always
 * evaluated to false on Windows).
 */
async function writeHooksFileTempRename(
  host: PluginsHost,
  projectRealRoot: string,
  hooksPath: string,
  text: string,
): Promise<HooksWriteResult> {
  const dir = nodePath.join(projectRealRoot, ".opencode")
  try {
    const lst = await fs.lstat(dir).catch(() => undefined)
    if (lst?.isSymbolicLink()) {
      return { kind: "error", reason: "A pasta .opencode é uma ligação (symlink/junction): hooks não escritos." }
    }
    if (!lst) await fs.mkdir(dir, { recursive: true })
    const lstAfter = await fs.lstat(dir).catch(() => undefined)
    if (lstAfter?.isSymbolicLink()) {
      return { kind: "error", reason: "A pasta .opencode passou a ligação (symlink/junction): hooks não escritos." }
    }
    const realDir = await fs.realpath(dir)
    if (!isInside(realDir, projectRealRoot, process.platform)) {
      return { kind: "error", reason: "A pasta .opencode está fora do projeto por caminho real (symlink/junction): hooks não escritos." }
    }
    const tmp = nodePath.join(dir, `.chat-hooks-${randomUUID()}.tmp`)
    await fs.writeFile(tmp, text, { encoding: "utf8", flag: "wx" })
    try {
      await fs.rename(tmp, hooksPath)
    } catch (err) {
      await fs.unlink(tmp).catch(() => undefined)
      throw err
    }
    return { kind: "ok" }
  } catch (err) {
    host.log(`[chat] plugins escrever hooks falhou: ${err instanceof Error ? err.message : String(err)}`)
    return {
      kind: "error",
      reason: `Não consegui escrever .opencode/chat-hooks.json: ${err instanceof Error ? err.message : String(err)}`,
    }
  }
}

/**
 * Summary (step 8, faults 8+9): ONE short sentence with the counts in a
 * notification (VS Code removes line breaks, so 20 lines cannot be read);
 * when there is more to say, the button "Ver detalhes" opens the read-only
 * document with everything. The restart button is in the same notification
 * when something was written. Fire-and-forget: nothing here is awaited by
 * the caller, errors go to the log.
 */
function showImportSummary(
  host: PluginsHost,
  result: Extract<ImportPluginResult, { kind: "done" }>,
  plan: ImportPlan,
): void {
  const counts: ImportCounts = {
    filesWritten: result.written.length,
    filesSkipped: result.skipped.length,
    filesFailed: result.failed.length,
    refused: result.refused.length,
    mcpWritten: result.mcpWritten,
    mcpSkipped: result.mcpSkipped,
    ...(result.mcpError !== undefined ? { mcpError: result.mcpError } : {}),
    hooksWritten: result.hooksWritten,
    ...(result.hooksError !== undefined ? { hooksError: result.hooksError } : {}),
  }
  const sentence = summarySentence(counts)
  const usesPluginRoot = planRunsUsePluginRoot(plan)
  const detailLines = importDetailLines({
    written: result.written,
    skipped: result.skipped,
    failed: result.failed,
    refused: result.refused,
    warnings: result.warnings,
    mcpSkipped: result.mcpSkipped,
    mcpWritten: result.mcpWritten,
    ...(result.mcpError !== undefined ? { mcpError: result.mcpError } : {}),
    ...(result.hooksError !== undefined ? { hooksError: result.hooksError } : {}),
    hooksWritten: result.hooksWritten,
  })
  const hasMore = detailLines.length > 0 || result.warnings.length > 0 || usesPluginRoot
  const wroteSomething = result.written.length > 0 || result.mcpWritten.length > 0 || result.hooksWritten
  const buttons: string[] = []
  if (hasMore) buttons.push("Ver detalhes")
  if (wroteSomething) buttons.push("Reiniciar servidor")
  void (async () => {
    try {
      let choice = await vscode.window.showInformationMessage(sentence, ...buttons)
      if (choice === "Ver detalhes") {
        const opened = await openReadonlyDocument(host, "resumo-da-importacao", `${sentence}\n\n${detailLines.join("\n")}\n`)
        if (!opened) {
          for (const line of detailLines) host.log(`[chat] plugin import: ${line}`)
        }
        // The first notification is gone: offer the restart again.
        if (wroteSomething) choice = await vscode.window.showInformationMessage("Reiniciar o servidor para usar o que foi importado?", "Reiniciar servidor")
      }
      if (choice === "Reiniciar servidor") await host.restartServer()
    } catch (err) {
      host.log(`[chat] plugins resumo falhou: ${err instanceof Error ? err.message : String(err)}`)
    }
  })()
  host.postNotice(
    result.failed.length > 0 || result.mcpError !== undefined || result.hooksError !== undefined ? "warning" : "info",
    importNoticeText(sentence, { hooksWritten: result.hooksWritten, usesPluginRoot }),
  )
}
