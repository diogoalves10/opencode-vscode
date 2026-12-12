/**
 * Pure process part of the custom status line (T70, no `vscode` import,
 * unit-tested in Node with real child processes):
 *
 * - {@link gitBranchOf} reads the branch of a workspace folder without
 *   processes (worktree-safe via `path.resolve`).
 * - {@link runStatusLineCommand} spawns `command` with `shell: true`, writes
 *   the JSON payload on stdin (EPIPE ignored), caps stdout at
 *   {@link STATUS_LINE_STDOUT_MAX_BYTES} bytes and enforces
 *   {@link STATUS_LINE_TIMEOUT_MS}: on timeout the whole process tree is
 *   killed (`taskkill /pid <pid> /T /F` on Windows, detached-group kill on
 *   POSIX) and the promise rejects. The caller can kill the running process
 *   through the returned handle — the runner clears its child reference on
 *   timeout, so `dispose()` can never kill a reused pid.
 * - stdout chunks are collected as Buffers and decoded once at the end, so a
 *   multi-byte character split between two chunks is never broken.
 * - {@link statusLineEnv}: the environment handed to the command, minus
 *   `OPENCODE_SERVER_PASSWORD` and `OPENCODE_CONFIG_CONTENT` (any case) —
 *   nothing secret ever reaches the status line command.
 * - {@link firstStatusLine} / {@link stripAnsi}: ANSI stripping (CSI, OSC
 *   including hyperlinks, other controls) and first-line extraction capped
 *   at {@link STATUS_LINE_MAX} chars without cutting a surrogate pair.
 */
import { execFile, spawn, type ChildProcess } from "node:child_process"
import * as fsSync from "node:fs"
import * as path from "node:path"
import { parseGitBranch } from "./outputStyle.ts"

/** Maximum length of the status line text shown in the composer bar. */
export const STATUS_LINE_MAX = 120

/** Maximum stdout bytes kept from the status line command (64 KB). */
export const STATUS_LINE_STDOUT_MAX_BYTES = 64 * 1024

/** Wall-clock limit of one status line run before killing the process tree. */
export const STATUS_LINE_TIMEOUT_MS = 2_000

/**
 * Git branch of a workspace folder, without processes (T70): reads
 * `.git/HEAD`; in a worktree `.git` is a file holding `gitdir: <dir>`
 * (absolute or relative — `path.resolve` handles both; `path.join` with an
 * absolute segment would produce a wrong path outside the folder).
 * Detached HEAD and any unreadable/missing `.git` give `undefined`.
 */
export function gitBranchOf(folderFsPath: string): string | undefined {
  try {
    const gitPath = path.join(folderFsPath, ".git")
    const stat = fsSync.statSync(gitPath)
    const headPath = stat.isDirectory()
      ? path.join(gitPath, "HEAD")
      : path.join(
          path.resolve(
            path.dirname(gitPath),
            fsSync.readFileSync(gitPath, "utf8").trim().replace(/^gitdir:\s*/, ""),
          ),
          "HEAD",
        )
    return parseGitBranch(fsSync.readFileSync(headPath, "utf8"))
  } catch {
    return undefined
  }
}

/** Environment names removed (any case) before the status line command runs. */
const STATUS_LINE_ENV_DENYLIST = new Set(["OPENCODE_SERVER_PASSWORD", "OPENCODE_CONFIG_CONTENT"])

/**
 * Environment for the status line command: the given environment minus
 * `OPENCODE_SERVER_PASSWORD` and `OPENCODE_CONFIG_CONTENT` (any case; the
 * latter can hold provider credentials), so secrets never leak into the
 * command's environment.
 */
export function statusLineEnv(
  env: Record<string, string | undefined>,
): Record<string, string> {
  const out: Record<string, string> = {}
  for (const key of Object.keys(env ?? {})) {
    if (STATUS_LINE_ENV_DENYLIST.has(key.toUpperCase())) continue
    const value = env[key]
    if (value === undefined) continue
    out[key] = value
  }
  return out
}

/**
 * Truncates to at most `max` UTF-16 code units without cutting a surrogate
 * pair in half (a trailing high surrogate is dropped with its pair).
 */
export function truncateChars(text: string, max: number): string {
  if (max < 0) return ""
  if (text.length <= max) return text
  let cut = max
  const code = text.charCodeAt(cut - 1)
  if (code >= 0xd800 && code <= 0xdbff) cut--
  return text.slice(0, cut)
}

/**
 * Strips terminal escape sequences from `text`: OSC sequences (including
 * hyperlinks, terminated by BEL or ST — unterminated ones run to the next
 * escape or end of line), CSI sequences (`ESC [ … final`), other ESC
 * sequences (character-set designations and single-character Fe sequences),
 * and C0/C1 control characters. Tab, CR and LF are kept.
 */
export function stripAnsi(text: string): string {
  if (typeof text !== "string" || !text.includes("\x1b")) {
    // Still drop stray control characters (including without any ESC).
    return typeof text === "string" ? text.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g, "") : ""
  }
  const stripped = text
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)?/g, "")
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/\x1b[()#%*+][A-Za-z0-9]/g, "")
    .replace(/\x1b[@-Z\\-_]|\x1b./g, "")
    .replace(/\x1b/g, "")
  return stripped.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g, "")
}

/**
 * First line of the status line command's stdout, ANSI-stripped, trimmed
 * and capped at {@link STATUS_LINE_MAX} characters (surrogate-safe).
 * Empty stdout (or a blank first line) gives `""` — the line hides.
 */
export function firstStatusLine(stdout: unknown, max: number = STATUS_LINE_MAX): string {
  if (typeof stdout !== "string") return ""
  const first = stripAnsi(stdout).split(/\r\n|\r|\n/)[0] ?? ""
  return truncateChars(first.trim(), max)
}

/** Options of {@link runStatusLineCommand}. */
export interface RunStatusLineOptions {
  /** Working directory of the command. */
  cwd?: string
  /** Wall-clock limit in ms before the process tree is killed. */
  timeoutMs?: number
  /** Maximum stdout bytes kept. */
  maxBytes?: number
  /** Environment passed to the child (already filtered by the caller). */
  env?: Record<string, string>
  /** Platform override for tests; defaults to `process.platform`. */
  platform?: NodeJS.Platform
}

/** Handle of a running status line command. */
export interface StatusLineRunHandle {
  /** Kills the running process (and its tree); no-op once it has ended. */
  kill: () => void
  /** Resolves with the cleaned first line ("" hides); rejects on spawn/timeout failure. */
  done: Promise<string>
  /** The child process, while it runs (undefined after it ends). */
  readonly child: ChildProcess | undefined
}

/**
 * Spawns the status line `command` once: JSON `stdinText` on stdin (EPIPE
 * ignored), stdout collected as Buffers and capped by bytes (decoded once
 * at the end, so multi-byte characters split between chunks survive),
 * timeout killing the whole process tree. Resolves with the cleaned first
 * line; rejects only on spawn/timeout failure. After the promise settles
 * (timeout included) the handle's child is gone, so a late `kill()` can
 * never hit a reused pid.
 */
export function runStatusLineCommand(
  command: string,
  stdinText: string,
  options: RunStatusLineOptions = {},
): StatusLineRunHandle {
  const timeoutMs = options.timeoutMs ?? STATUS_LINE_TIMEOUT_MS
  const maxBytes = options.maxBytes ?? STATUS_LINE_STDOUT_MAX_BYTES
  const platform = options.platform ?? process.platform
  let child: ChildProcess | undefined
  let settled = false
  let timer: ReturnType<typeof setTimeout> | undefined
  let resolveDone: (line: string) => void = () => undefined
  let rejectDone: (err: Error) => void = () => undefined
  const done = new Promise<string>((resolve, reject) => {
    resolveDone = resolve
    rejectDone = reject
  })

  const clearChild = () => {
    child = undefined
  }
  const finish = (line: string) => {
    if (settled) return
    settled = true
    if (timer) clearTimeout(timer)
    clearChild()
    resolveDone(line)
  }
  const fail = (err: Error) => {
    if (settled) return
    settled = true
    if (timer) clearTimeout(timer)
    clearChild()
    rejectDone(err)
  }

  try {
    child = spawn(command, {
      shell: true,
      cwd: options.cwd,
      windowsHide: true,
      env: options.env ?? statusLineEnv(process.env),
      // POSIX: own process group, so `process.kill(-pid)` reaches the tree.
      detached: platform !== "win32",
    })
  } catch (err) {
    fail(err instanceof Error ? err : new Error(String(err)))
    return { kill: () => undefined, done, child: undefined }
  }
  const running: ChildProcess = child

  timer = setTimeout(() => {
    if (settled) return
    killTree(running, platform)
    // Clear the child reference before settling: dispose() (or a second
    // kill) must never act on a pid the OS may already have reused.
    clearChild()
    fail(new Error(`o comando excedeu ${timeoutMs / 1000} s`))
  }, timeoutMs)

  const chunks: Buffer[] = []
  let bytes = 0
  running.stdout?.on("data", (chunk: Buffer) => {
    if (bytes >= maxBytes) return
    const room = maxBytes - bytes
    const part = chunk.length <= room ? chunk : chunk.subarray(0, room)
    chunks.push(part)
    bytes += part.length
  })
  running.stderr?.on("data", () => undefined)
  running.on("error", (err) => fail(err))
  running.on("close", () => finish(firstStatusLine(Buffer.concat(chunks).toString("utf8"))))
  running.stdin?.on("error", () => undefined)
  try {
    running.stdin?.end(stdinText)
  } catch {
    // stdin já fechado: o comando lê o que houver (nada).
  }

  const handle: StatusLineRunHandle = {
    kill: () => {
      // Already ended: the pid may belong to another process by now.
      if (!child) return
      killTree(running, platform)
      clearChild()
    },
    done,
    get child() {
      return child
    },
  }
  return handle
}

/**
 * Kills a spawned command's whole tree: on Windows `shell: true` starts
 * `cmd.exe`, so `taskkill /pid <pid> /T /F`; on POSIX the child was spawned
 * in its own group (`detached`), so kill the group. Falls back to a plain
 * kill when the tree kill is unavailable.
 */
export function killTree(child: ChildProcess, platform: NodeJS.Platform = process.platform): void {
  const pid = child.pid
  if (pid === undefined) {
    child.kill()
    return
  }
  if (platform === "win32") {
    execFile("taskkill", ["/pid", String(pid), "/T", "/F"], { windowsHide: true }, (err) => {
      if (err) {
        try {
          child.kill()
        } catch {
          // já não existe
        }
      }
    })
    return
  }
  try {
    process.kill(-pid, "SIGKILL")
  } catch {
    try {
      child.kill()
    } catch {
      // já não existe
    }
  }
}
