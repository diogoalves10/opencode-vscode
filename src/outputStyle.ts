/**
 * Loader of custom output styles (T70): reads `.opencode/styles/*.md` from
 * the workspace folder (VS Code side — the parsing is pure, in
 * `src/core/outputStyle.ts`).
 *
 * Guards: only files directly inside `.opencode/styles/` are listed; a file
 * whose real path resolves outside every workspace folder (symlink to
 * outside) is ignored, like the other filesystem guards (`isInsideFolders`
 * with `realPathResolver` in `src/fsPaths.ts`). Unreadable files are skipped
 * and logged by the caller. The custom body is re-read on every prompt, so
 * an edit applies at once; a disappearing file falls back to "Padrão" with a
 * pt-PT notice in the chat (see `ConversationController.deliverPrompt`).
 */
import * as fs from "node:fs/promises"
import * as path from "node:path"
import * as vscode from "vscode"
import { isInsideFolders } from "./core/paths"
import { realPathResolver } from "./fsPaths"
import {
  allOutputStyles,
  customStyleFileName,
  parseCustomStyleFile,
  type CustomStyleFile,
  type OutputStyleInfo,
} from "./core/outputStyle"

/** Folder (inside the workspace) holding custom style files. */
export const STYLES_DIR = path.join(".opencode", "styles")

/** Names of the `.md` files directly inside `dir` (empty when unreadable). */
async function listStyleFileNames(dir: string): Promise<string[]> {
  try {
    const entries = await fs.readdir(dir, { withFileTypes: true })
    return entries
      .filter((e) => e.isFile() && /\.md$/i.test(e.name))
      .map((e) => e.name)
      .sort((a, b) => a.localeCompare(b, "pt-PT"))
  } catch {
    return []
  }
}

/**
 * A custom style file is usable when it lives inside a workspace folder even
 * after resolving symlinks (`realPathResolver`): a symlink to outside the
 * workspace is ignored.
 */
function styleFileUsable(fsPath: string, folders: readonly string[]): boolean {
  if (folders.length === 0) return false
  return isInsideFolders(fsPath, folders, process.platform, realPathResolver)
}

/**
 * Reads `${workspaceFolder}/.opencode/styles/<fileName>` as a custom style,
 * or `undefined` when the file is missing, unreadable, or resolves outside
 * the workspace. `fileName` must already be a plain base name (no path
 * separators) — enforced here as well.
 */
export async function readCustomStyleFile(
  workspaceFolderFsPath: string,
  folders: readonly string[],
  fileName: string,
): Promise<CustomStyleFile | undefined> {
  if (!fileName || fileName.includes("/") || fileName.includes("\\")) return undefined
  const fsPath = path.join(workspaceFolderFsPath, STYLES_DIR, fileName)
  if (!styleFileUsable(fsPath, folders)) return undefined
  try {
    const content = await fs.readFile(fsPath, "utf8")
    return parseCustomStyleFile(fileName, content)
  } catch {
    return undefined
  }
}

/** Reads one custom style by its `custom:<file>` id (undefined when gone). */
export async function readCustomStyleByID(
  workspaceFolderFsPath: string,
  folders: readonly string[],
  styleID: string,
): Promise<CustomStyleFile | undefined> {
  const fileName = customStyleFileName(styleID)
  if (!fileName) return undefined
  return readCustomStyleFile(workspaceFolderFsPath, folders, fileName)
}

/**
 * All custom styles of the first workspace folder, sorted by name: only
 * `.md` files directly inside `.opencode/styles/` that resolve inside the
 * workspace. Unreadable files are skipped (logged to `output`).
 */
export async function listCustomStyles(
  workspaceFolderFsPath: string,
  folders: readonly string[],
  output: vscode.OutputChannel,
): Promise<CustomStyleFile[]> {
  const dir = path.join(workspaceFolderFsPath, STYLES_DIR)
  const names = await listStyleFileNames(dir)
  const styles: CustomStyleFile[] = []
  for (const name of names) {
    const fsPath = path.join(dir, name)
    if (!styleFileUsable(fsPath, folders)) {
      output.appendLine(`[output-style] ficheiro de estilo ignorado (fora do workspace): ${fsPath}`)
      continue
    }
    try {
      const content = await fs.readFile(fsPath, "utf8")
      styles.push(parseCustomStyleFile(name, content))
    } catch (err) {
      output.appendLine(`[output-style] não foi possível ler ${name}: ${err instanceof Error ? err.message : String(err)}`)
    }
  }
  styles.sort((a, b) => a.name.localeCompare(b.name, "pt-PT") || a.id.localeCompare(b.id, "pt-PT"))
  return styles
}

/**
 * Full catalogue for the picker: built-ins ("Padrão", "Conciso",
 * "Explicativo", "Aprendizagem") followed by the custom styles. Without a
 * workspace folder (or with none readable) only the built-ins are listed.
 */
export async function listOutputStyles(
  output: vscode.OutputChannel,
  folders: readonly string[],
): Promise<OutputStyleInfo[]> {
  const folder = folders[0]
  if (!folder) return allOutputStyles([])
  return allOutputStyles(await listCustomStyles(folder, folders, output))
}
