/**
 * Runs one hook command as a child process (T62): `shell: true`, JSON on
 * stdin (UTF-8), captured stdout/stderr capped at 64 KB each (truncated
 * stdout is a `truncated` flag the caller treats as an invalid decision),
 * safe UTF-8 decoding across chunk borders, and a timeout that kills the
 * whole process tree. No `vscode` imports — the trust/approval checks live
 * in `src/hooks.ts`; this is only the process mechanics, unit-tested with
 * real short `node -e` commands.
 */
import { spawn } from "node:child_process"
import type { ChildProcess } from "node:child_process"

/** Default timeout for one hook run (30 s, as in the plan). */
export const HOOK_TIMEOUT_MS = 30_000

/** Captured stdout/stderr cap per stream (64 KB). */
export const HOOK_OUTPUT_MAX = 64 * 1024

/** Outcome of one hook process run. */
export interface HookProcessResult {
  /** Exit code, or `undefined` when the process died abnormally / failed to start. */
  exitCode?: number
  stdout: string
  stderr: string
  /** True when the run hit the timeout and the tree was killed. */
  timedOut: boolean
  /** True when spawning failed (e.g. ENOENT) or the process ended abnormally. */
  failed: boolean
  /** True when stdout/stderr exceeded the cap and was truncated. */
  truncated: boolean
  durationMs: number
}

/** Options for `runHookProcess`. */
export interface RunHookOptions {
  cwd: string
  payload: string
  timeoutMs?: number
  stdoutMax?: number
  stderrMax?: number
  env?: NodeJS.ProcessEnv
}

/** Stateful UTF-8 decoder over chunk borders (holds an incomplete tail). */
function collectStream(max: number): {
  push: (chunk: Buffer) => void
  text: () => string
  truncated: () => boolean
} {
  let bytes = 0
  let truncated = false
  let carry: Buffer = Buffer.alloc(0)
  const parts: string[] = []
  return {
    push(chunk: Buffer) {
      if (bytes >= max) {
        truncated = true
        return
      }
      let buf = chunk
      if (buf.length > max - bytes) {
        truncated = true
        buf = buf.subarray(0, max - bytes)
      }
      bytes += buf.length
      const all = carry.length > 0 ? Buffer.concat([carry, buf]) : buf
      // Hold back a trailing incomplete UTF-8 sequence (lead byte needs more).
      let end = all.length
      let look = 0
      while (look < 4 && end - look - 1 >= 0) {
        const b = all[end - look - 1]
        if ((b & 0xc0) === 0x80) {
          look++
          continue
        }
        const need = b >= 0xf0 ? 4 : b >= 0xe0 ? 3 : b >= 0xc0 ? 2 : 1
        if (all.length - (end - look - 1) < need) end = end - look - 1
        break
      }
      carry = Buffer.from(all.subarray(end))
      parts.push(all.subarray(0, end).toString("utf8"))
    },
    text: () => parts.join("") + (carry.length > 0 ? carry.toString("utf8") : ""),
    truncated: () => truncated,
  }
}

/** Kills the whole process tree rooted at `pid` (Windows `taskkill /T`, else the process group). */
function killTree(child: ChildProcess, pid: number | undefined): Promise<void> {
  if (pid === undefined) {
    child.kill("SIGKILL")
    return Promise.resolve()
  }
  if (process.platform === "win32") {
    // taskkill must read the tree BEFORE the parent shell dies: killing the
    // child straight after spawning taskkill made the shell vanish first,
    // so the real grandchildren kept running. Wait for taskkill's exit,
    // then fall back to a direct kill of the shell.
    return new Promise<void>((resolve) => {
      let settled = false
      const done = (): void => {
        if (settled) return
        settled = true
        try {
          child.kill("SIGKILL")
        } catch {
          // tree already gone
        }
        resolve()
      }
      let killer: ChildProcess
      try {
        killer = spawn("taskkill", ["/pid", String(pid), "/T", "/F"], {
          windowsHide: true,
          stdio: "ignore",
        })
      } catch {
        done()
        return
      }
      killer.on("error", done)
      killer.on("close", done)
      setTimeout(done, 5000).unref?.()
    })
  }
  try {
    process.kill(-pid, "SIGKILL")
  } catch {
    child.kill("SIGKILL")
  }
  return Promise.resolve()
}

interface RunningHook {
  child: ChildProcess
  /** `session_id` of the payload, or `undefined` when the payload names none. */
  sessionID?: string
}

const running = new Map<ChildProcess, RunningHook>()
const runningKillers = new Set<Promise<void>>()

/** Kills every hook process still running (called on extension dispose). */
export function killRunningHooks(): void {
  for (const entry of [...running.values()]) {
    runningKillers.add(killTree(entry.child, entry.child.pid))
  }
  running.clear()
}

/**
 * Kills the running hooks of one session (T62, "Parar"): the submit/Stop
 * hook of this conversation dies with the press, other conversations'
 * hooks keep running. Hooks without a session in the payload are left
 * alone (they belong to no conversation to stop).
 */
export function killHooksForSession(sessionID: string): void {
  if (!sessionID) return
  for (const entry of [...running.values()]) {
    if (entry.sessionID === sessionID) {
      trackKill(killTree(entry.child, entry.child.pid))
      running.delete(entry.child)
    }
  }
}

function trackKill(promise: Promise<void>): Promise<void> {
  runningKillers.add(promise)
  void promise.finally(() => runningKillers.delete(promise))
  return promise
}

/**
 * Runs `command` through the shell (`shell: true`) in `cwd`, writing
 * `payload` to stdin as UTF-8. Resolves with the captured outcome; never
 * rejects for exit codes, spawn errors, timeouts or stdin EPIPE — those are
 * reported in the result (`failed` / `timedOut`), so a caller can fall back
 * to asking the user. Tool and prompt text only ever travels in stdin, never
 * in the command line.
 */
export function runHookProcess(command: string, options: RunHookOptions): Promise<HookProcessResult> {
  const started = Date.now()
  const timeoutMs = options.timeoutMs ?? HOOK_TIMEOUT_MS
  const stdoutCap = options.stdoutMax ?? HOOK_OUTPUT_MAX
  const stderrCap = options.stderrMax ?? HOOK_OUTPUT_MAX
  return new Promise<HookProcessResult>((resolve) => {
    let child: ChildProcess
    try {
      child = spawn(command, {
        shell: true,
        cwd: options.cwd,
        windowsHide: true,
        stdio: ["pipe", "pipe", "pipe"],
        env: options.env,
        detached: process.platform !== "win32",
      })
    } catch {
      resolve({ stdout: "", stderr: "", timedOut: false, failed: true, truncated: false, durationMs: Date.now() - started })
      return
    }
    const out = collectStream(stdoutCap)
    const err = collectStream(stderrCap)
    child.stdout?.on("data", (chunk: Buffer) => out.push(chunk))
    child.stderr?.on("data", (chunk: Buffer) => err.push(chunk))
    let payloadSession: string | undefined
    try {
      const parsed = JSON.parse(options.payload) as { session_id?: unknown }
      if (typeof parsed.session_id === "string" && parsed.session_id !== "") {
        payloadSession = parsed.session_id
      }
    } catch {
      // payload sem sessão: o kill por sessão ignora-o
    }
    running.set(child, { child, sessionID: payloadSession })

    let timedOut = false
    let failed = false
    let settled = false
    const finish = (exitCode: number | undefined): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      running.delete(child)
      resolve({
        exitCode,
        stdout: out.text(),
        stderr: err.text(),
        timedOut,
        failed: failed || exitCode === undefined,
        truncated: out.truncated() || err.truncated(),
        durationMs: Date.now() - started,
      })
    }

    const timer = setTimeout(() => {
      timedOut = true
      trackKill(killTree(child, child.pid))
      // A killed tree still holds the pipes through grandchildren; closing our
      // side lets `close` fire promptly. The 2 s bound covers the rest.
      child.stdout?.destroy()
      child.stderr?.destroy()
      setTimeout(() => finish(undefined), 2000).unref?.()
    }, timeoutMs)
    timer.unref?.()

    child.on("error", () => {
      failed = true
      finish(undefined)
    })
    child.on("close", (code) => {
      finish(code === null ? undefined : code)
    })
    // stdin: a hook that exits early makes this EPIPE — that is not a failure
    // of the run itself, the exit code decides; just stop writing.
    child.stdin?.on("error", () => {
      // ignored: EPIPE is handled by the close/exit path
    })
    try {
      child.stdin?.end(options.payload, "utf8")
    } catch {
      // the close handler reports the outcome
    }
  })
}
