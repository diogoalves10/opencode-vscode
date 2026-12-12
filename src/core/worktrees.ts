/**
 * Pure worktree logic (T67, no `vscode` import): branch-name and path
 * validation, worktree folder naming, free-port suggestion, the
 * ref-counted lifecycle of one server per worktree, and the decision
 * helpers behind the "close the last conversation" prompt. The VS Code
 * side lives in `src/worktrees.ts` and calls these helpers.
 *
 * Path helpers take a `platform` ("win32" vs anything else, mirroring
 * `core/paths.ts`) so the Windows rules are testable anywhere.
 */
import * as path from "node:path"

/** A branch name that fails validation, with the pt-PT reason to show. */
export interface BranchValidation {
  ok: boolean
  /** pt-PT reason when `ok` is false (empty string when it is true). */
  reason: string
  /** The trimmed branch name (the value the caller should use). */
  branch: string
}

function fail(branch: string, reason: string): BranchValidation {
  return { ok: false, reason, branch }
}

/**
 * Validates a branch name for `git worktree add -b <branch>`:
 * non-empty after trimming, `git check-ref-format` rules adapted to an
 * InputBox (no spaces or control chars, no "..", no trailing "/" or ".",
 * no leading "-" or "/", no ".lock" suffix, no "@{", no component
 * starting with "." — a component is the text between "/"), and not an
 * existing branch. `existing` is the set of branch names already known
 * (e.g. from `git branch --list`); it is compared exactly, which is how
 * git's own case-sensitive ref namespace compares too.
 */
export function validateBranchName(raw: string, existing: readonly string[] = []): BranchValidation {
  const branch = typeof raw === "string" ? raw.trim() : ""
  if (branch === "") return fail(branch, "Escreve um nome para o ramo.")
  if (/[\s\x00-\x1f\x7f]/.test(branch)) {
    return fail(branch, "O nome do ramo não pode ter espaços nem caracteres de controlo.")
  }
  if (branch.startsWith("-")) {
    return fail(branch, 'O nome do ramo não pode começar por "-" (seria lido como uma opção do git).')
  }
  if (branch.startsWith("/") || branch.endsWith("/")) {
    return fail(branch, 'O nome do ramo não pode começar nem acabar com "/".')
  }
  if (branch.includes("..")) return fail(branch, 'O nome do ramo não pode conter "..".')
  if (branch.includes("@{")) return fail(branch, 'O nome do ramo não pode conter "@{".')
  if (branch.endsWith(".")) return fail(branch, 'O nome do ramo não pode acabar com ".".')
  if (branch.endsWith(".lock")) return fail(branch, 'O nome do ramo não pode acabar com ".lock".')
  if (branch.includes("//")) return fail(branch, 'O nome do ramo não pode conter "//".')
  if (branch.split("/").some((part) => part.startsWith("."))) {
    return fail(branch, 'Nenhuma parte do nome do ramo pode começar por ".".')
  }
  // Characters git itself forbids in refs (check-ref-format): space ~ ^ : ? * [ \
  if (/[~^:?*\[\\]/.test(branch)) {
    return fail(branch, "O nome do ramo contém caracteres que o git não aceita: ~ ^ : ? * [ \\")
  }
  if (existing.includes(branch)) return fail(branch, `O ramo "${branch}" já existe.`)
  return { ok: true, reason: "", branch }
}

/**
 * Folder name for a branch: `feat/x` becomes `feat-x` (slashes become
 * "-", then any other filesystem-hostile leftovers are dashed too).
 * The branch itself stays untouched — only the folder name changes.
 */
export function worktreeFolderName(branch: string): string {
  const clean = branch
    .replace(/[\\/]/g, "-")
    .replace(/[<>:"|?*\x00-\x1f\x7f]/g, "-")
    .replace(/[. ]+$/, "")
  return clean === "" ? "worktree" : clean
}

/**
 * The `../<repo>-wt/<branch>` layout (T67): sibling of the main repo
 * root, in a `<repo>-wt` folder, one subfolder per branch (folder name
 * per `worktreeFolderName`). `repoRoot` is the main checkout root.
 * Returns the normalized absolute path of the new worktree.
 */
export function worktreePath(repoRoot: string, branch: string, platform: string): string {
  const p = platform === "win32" ? path.win32 : path.posix
  const root = p.normalize(repoRoot)
  const parent = p.dirname(root)
  const repoName = worktreeFolderName(p.basename(root))
  return p.join(parent, `${repoName}-wt`, worktreeFolderName(branch))
}

/**
 * Editor-tab title for a worktree conversation: `[<branch>] <session
 * title>`, or just `[<branch>]` before the session has a title (never
 * an empty title, never the raw session id).
 */
export function worktreePanelTitle(branch: string, sessionTitle?: string): string {
  const b = branch.trim()
  const t = sessionTitle?.trim()
  if (!b) return t ?? ""
  return t ? `[${b}] ${t}` : `[${b}]`
}

/**
 * Suggests a free TCP port for a worktree server: the first port in
 * `[start, end)` that is neither in use nor already reserved by another
 * worktree server of this extension. `start` defaults to a high,
 * rarely-used range (it still honours a busy main port by skipping it).
 */
export interface PortRange {
  start: number
  end: number
}

export const DEFAULT_PORT_RANGE: PortRange = { start: 41_024, end: 41_152 }

export function suggestFreePort(
  inUse: ReadonlySet<number>,
  reserved: ReadonlySet<number>,
  range: PortRange = DEFAULT_PORT_RANGE,
): number | undefined {
  const start = Math.max(1, Math.min(65_535, Math.floor(range.start)))
  const end = Math.max(start, Math.min(65_536, Math.floor(range.end)))
  for (let port = start; port < end; port++) {
    if (!inUse.has(port) && !reserved.has(port)) return port
  }
  return undefined
}

/**
 * Ref-counted lifecycle of one server per worktree (pure state; the
 * server processes themselves live in `src/worktrees.ts`). One entry
 * per worktree root path; `acquire` creates or bumps it, `release`
 * drops or decrements, and `shouldStop` is true exactly when the last
 * conversation using that worktree's server has just closed.
 */
export class WorktreeServers {
  private readonly refs = new Map<string, number>()

  /** Normalised key for a worktree root (case-insensitive on win32). */
  private key(root: string, platform: string): string {
    const p = platform === "win32" ? path.win32 : path.posix
    const normalized = p.normalize(root)
    return platform === "win32" ? normalized.toLowerCase() : normalized
  }

  /** Current ref count for a worktree root (0 = no server tracked). */
  count(root: string, platform: string): number {
    return this.refs.get(this.key(root, platform)) ?? 0
  }

  /** Adds one conversation on this worktree; returns the new count. */
  acquire(root: string, platform: string): number {
    const k = this.key(root, platform)
    const next = (this.refs.get(k) ?? 0) + 1
    this.refs.set(k, next)
    return next
  }

  /**
   * Drops one conversation. Returns true when that was the last one
   * (the caller stops the server and drops the entry), false while
   * others remain. Releasing an unknown root is a no-op `true` — there
   * is nothing to stop.
   */
  release(root: string, platform: string): boolean {
    const k = this.key(root, platform)
    const current = this.refs.get(k)
    if (current === undefined) return true
    if (current <= 1) {
      this.refs.delete(k)
      return true
    }
    this.refs.set(k, current - 1)
    return false
  }

  /** Roots with a live ref count (for shutdown sweeps and tests). */
  roots(): string[] {
    return [...this.refs.keys()]
  }

  /** Drops all state (extension shutdown). */
  clear(): void {
    this.refs.clear()
  }
}

/** The three choices of the "last conversation closed" prompt (T67). */
export type CloseWorktreeAction = "merge" | "keep" | "delete"

/**
 * What the close prompt offers for `git worktree remove` (T67): the
 * plain remove is offered only when the worktree is clean (no
 * uncommitted changes); with uncommitted changes the caller must ask
 * again with a warning modal before `git worktree remove --force`.
 */
export function removeMode(hasUncommittedChanges: boolean): "remove" | "remove-force-after-warning" {
  return hasUncommittedChanges ? "remove-force-after-warning" : "remove"
}

/**
 * Reads `git status --porcelain` output: any non-empty line means
 * uncommitted changes (tracked modifications, staged files, untracked
 * files). Pure text check — git itself decides what counts as dirty.
 */
export function hasUncommittedChanges(porcelain: string): boolean {
  return porcelain.split(/\r?\n/).some((line) => line.trim() !== "")
}

/**
 * The merge that "Juntar ao ramo atual" runs (T67): `git merge
 * <branch>` in the MAIN repo. Pure argument building (the caller runs
 * it with execFile, array args); conflicts are left to the user and
 * never auto-resolved here.
 */
export function mergeArgs(branch: string): string[] {
  return ["merge", branch]
}

/** `git worktree add <path> -b <branch>` arguments (array form, no shell). */
export function worktreeAddArgs(worktreePathValue: string, branch: string): string[] {
  return ["worktree", "add", worktreePathValue, "-b", branch]
}

/** `git worktree remove [--force] <path>` arguments (array form, no shell). */
export function worktreeRemoveArgs(worktreePathValue: string, force: boolean): string[] {
  return force ? ["worktree", "remove", "--force", worktreePathValue] : ["worktree", "remove", worktreePathValue]
}
