/**
 * Host side of the project-config update (T62): reads/writes the project
 * `opencode.json` in the first workspace folder, checks the real path is
 * inside the workspace folders (`isInsideFolders` with the real-path
 * resolver, so a linked `.opencode` cannot lead outside), serialises
 * parallel calls (one read-modify-write at a time per extension host), and
 * offers a server restart after a write. The pure parse/merge/serialise
 * part is `updateProjectConfigText` in `src/core/projectConfig.ts`
 * (T65/T72 reuse both files).
 */
import * as vscode from "vscode"
import { realPathResolver } from "./fsPaths"
import { isFileNotFoundError, isInsideFolders } from "./core/paths"
import {
  updateProjectConfigText,
  type ProjectConfigChange,
} from "./core/projectConfig"

/** Serialises every project-config update in this extension host. */
let updateChain: Promise<unknown> = Promise.resolve()

function hostErrorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

/**
 * Runs `change` against the project `opencode.json` (first workspace
 * folder): reads it fresh (missing file = `{}`), refuses a real path
 * outside the workspace, a lone `opencode.jsonc`, invalid JSON, and any
 * read error other than "not found" (the file is never overwritten blind).
 * Returns whether a write happened. The `error` message (pt-PT) names the
 * refusal; `readError` reports failures that are not refusals.
 */
export function updateProjectConfig(
  folderUri: vscode.Uri,
  change: ProjectConfigChange,
): Promise<
  | { kind: "written"; path: string }
  | { kind: "noop" }
  | { kind: "error"; message: string }
  | { kind: "readError"; message: string }
> {
  const run = updateChain.then(() => updateProjectConfigNow(folderUri, change))
  updateChain = run.then(
    () => undefined,
    () => undefined,
  )
  return run
}

async function updateProjectConfigNow(
  folderUri: vscode.Uri,
  change: ProjectConfigChange,
): Promise<
  | { kind: "written"; path: string }
  | { kind: "noop" }
  | { kind: "error"; message: string }
  | { kind: "readError"; message: string }
> {
  const target = vscode.Uri.joinPath(folderUri, "opencode.json")
  const folders = vscode.workspace.workspaceFolders
  const inside =
    !!folders &&
    folders.length > 0 &&
    isInsideFolders(
      target.fsPath,
      folders.map((f) => f.uri.fsPath),
      process.platform,
      realPathResolver,
    )
  if (!inside) {
    return {
      kind: "error",
      message: "O opencode.json está fora da pasta do projeto; não vou escrever nele.",
    }
  }
  let text: string | undefined
  try {
    // `ignoreBOM: true` keeps the BOM in the decoded text, so
    // `updateProjectConfigText` can detect and preserve it.
    text = new TextDecoder("utf-8", { ignoreBOM: true }).decode(await vscode.workspace.fs.readFile(target))
  } catch (err) {
    if (isFileNotFoundError(err)) {
      text = undefined
    } else {
      return { kind: "readError", message: hostErrorMessage(err) }
    }
  }
  let hasJsonc = false
  if (text === undefined) {
    try {
      await vscode.workspace.fs.stat(vscode.Uri.joinPath(folderUri, "opencode.jsonc"))
      hasJsonc = true
    } catch {
      hasJsonc = false
    }
  }
  const update = updateProjectConfigText({ text, hasJsonc, insideWorkspace: true }, change)
  if (update.kind === "error") return { kind: "error", message: update.message }
  if (update.kind === "noop") return { kind: "noop" }
  try {
    await vscode.workspace.fs.writeFile(target, new TextEncoder().encode(update.content))
  } catch (err) {
    return { kind: "error", message: hostErrorMessage(err) }
  }
  return { kind: "written", path: target.fsPath }
}

/**
 * Offers a server restart after a project-config write (T62): the caller
 * logs the save, then this asks "Reiniciar servidor" — on yes it runs
 * `restart` and then `afterRestart`. `savedMessage` is the exact pt-PT
 * sentence shown (kept from the original MCP flow).
 */
export async function offerRestartAfterConfigWrite(
  savedMessage: string,
  restart: () => Promise<void>,
  afterRestart?: () => Promise<void>,
): Promise<void> {
  const choice = await vscode.window.showInformationMessage(savedMessage, "Reiniciar servidor")
  if (choice !== "Reiniciar servidor") return
  await restart()
  if (afterRestart) await afterRestart()
}
