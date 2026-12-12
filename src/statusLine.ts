/**
 * Custom status line runner (T70): runs the user-configured
 * `opencodeChat.statusLine.command` with a JSON payload on stdin and keeps
 * the first line of stdout (ANSI-stripped, max 120 chars) for the composer
 * bar.
 *
 * Rules (from the T70 brief):
 * - Trusted workspaces only: the extension declares `supported: false`
 *   for untrusted workspaces in `package.json` (top-level `capabilities`),
 *   so VS Code keeps it disabled there (the OpenCode server runs shell and
 *   file tools). `vscode.workspace.isTrusted` is still checked at each
 *   run, and the setting is `machine-overridable` + restricted, so a
 *   workspace `.vscode` setting alone can never make the extension run a
 *   command.
 * - Coalesced: repeated `idle` events give one run (short debounce); a run
 *   in progress is never doubled — at most one more run after it. The
 *   snapshot is built when the run starts (not when the trigger fires), so
 *   the pending second run also uses fresh model/title/usage data.
 * - Never blocks or delays a turn: everything is fire-and-forget, failures
 *   go to the output channel at most once per distinct error, never to the
 *   chat as an error.
 * - The spawn/timeout/kill/cap logic lives in `src/core/statusLineProcess.ts`
 *   (`runStatusLineCommand`): JSON on stdin (EPIPE handled), 2 s limit
 *   killing the whole tree, stdout capped at 64 KB and decoded once.
 *   The environment never contains `OPENCODE_SERVER_PASSWORD` or
 *   `OPENCODE_CONFIG_CONTENT` (`statusLineEnv` there filters by name; the
 *   server password is never in `process.env`, so no secret reaches the
 *   command).
 * - `hide()` invalidates the current generation and kills any running
 *   process, so a late line can never reappear after the setting was
 *   emptied. Empty result (or empty setting) hides the line.
 */
import * as vscode from "vscode"
import {
  gitBranchOf,
  runStatusLineCommand,
  statusLineEnv,
  type StatusLineRunHandle,
} from "./core/statusLineProcess"
import type { StatusLinePayload } from "./core/outputStyle"

/** Re-exported for callers (the walk itself is pure, in the process module). */
export { gitBranchOf }

/** Debounce between a trigger and the run (coalesces repeated `idle`). */
const STATUS_LINE_DEBOUNCE_MS = 300

/** What one conversation needs to build its payload: everything optional. */
export interface StatusLineSnapshot {
  payload: StatusLinePayload
  cwd: string
}

/**
 * Runs (at most) one status line command at a time, coalescing triggers.
 * One runner per conversation; it only ever shows the current value through
 * `onLine` ("" hides the line in the webview). The snapshot is built by
 * `buildSnapshot` when a run starts, never captured at trigger time.
 */
export class StatusLineRunner implements vscode.Disposable {
  private timer: ReturnType<typeof setTimeout> | undefined
  private running = false
  /** A trigger arrived while a run was in progress: run once more after it. */
  private pendingAgain = false
  private disposed = false
  /** Bumped per run/hide/dispose: results of stale runs/sessions are dropped. */
  private generation = 0
  private child: StatusLineRunHandle | undefined
  private lastError = ""

  constructor(
    private readonly output: vscode.OutputChannel,
    private readonly onLine: (line: string) => void,
    private readonly buildSnapshot: () => StatusLineSnapshot,
  ) {}

  /**
   * Asks for a run. Collapses bursts (debounce), never doubles a run in
   * progress (at most one more afterwards, with a snapshot built when that
   * run starts). Empty setting or untrusted workspace hides the line
   * without spawning.
   */
  trigger(): void {
    if (this.disposed) return
    const runGeneration = ++this.generation
    if (this.timer) clearTimeout(this.timer)
    this.timer = setTimeout(() => {
      this.timer = undefined
      if (this.disposed || runGeneration !== this.generation) return
      void this.run(runGeneration)
    }, STATUS_LINE_DEBOUNCE_MS)
  }

  /**
   * Hides the line (empty setting / untrusted / disposed): invalidates the
   * current generation and kills any running process, so its late output
   * can never reappear.
   */
  hide(): void {
    this.generation++
    if (this.timer) {
      clearTimeout(this.timer)
      this.timer = undefined
    }
    this.child?.kill()
    this.child = undefined
    this.onLine("")
  }

  private async run(runGeneration: number): Promise<void> {
    if (this.disposed || runGeneration !== this.generation) return
    if (this.running) {
      this.pendingAgain = true
      return
    }
    const command = this.commandSetting()
    if (!command || !vscode.workspace.isTrusted) {
      this.onLine("")
      return
    }
    // Snapshot built now (also for the pending second run), so model,
    // title, usage and catalog of the current session are already loaded.
    const snapshot = this.buildSnapshot()
    this.running = true
    let handle: StatusLineRunHandle | undefined
    try {
      handle = runStatusLineCommand(command, JSON.stringify(snapshot.payload), {
        cwd: snapshot.cwd,
        env: statusLineEnv(process.env),
      })
      this.child = handle
      const line = await handle.done
      if (this.disposed || runGeneration !== this.generation) return
      this.onLine(line)
    } catch (err) {
      // No failure reaches the chat as an error: log once per distinct error.
      const message = err instanceof Error ? err.message : String(err)
      if (message !== this.lastError) {
        this.lastError = message
        this.output.appendLine(`[status-line] falhou: ${message}`)
      }
      if (!this.disposed && runGeneration === this.generation) this.onLine("")
    } finally {
      if (this.child === handle) this.child = undefined
      this.running = false
      if (this.pendingAgain && !this.disposed) {
        this.pendingAgain = false
        void this.run(this.generation)
      }
    }
  }

  private commandSetting(): string {
    const value = vscode.workspace.getConfiguration("opencodeChat.statusLine").get<string>("command", "")
    return typeof value === "string" ? value.trim() : ""
  }

  /** Kills the running process (and its tree) and drops pending triggers. */
  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.generation++
    if (this.timer) {
      clearTimeout(this.timer)
      this.timer = undefined
    }
    this.child?.kill()
    this.child = undefined
  }
}
