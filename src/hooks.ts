/**
 * Hook runner for the extension host (T62): owns the `.opencode/chat-hooks.json`
 * file in the first workspace folder — reading it fresh at every use (a stale
 * config must never run), checking the real path is inside the folder and the
 * workspace is trusted immediately before every spawn, and gating every run on
 * the user having approved the SHA-256 of the exact file content that will run.
 *
 * Safety is the point of this module: any doubt (untrusted workspace, unapproved
 * or invalid config, missing file) resolves to "no hooks", and callers fall back
 * to the normal permission card / normal send. Approving happens through the
 * modal in `reviewAndApprove`; the non-blocking notification never waits on it
 * in the send or permission path.
 */
import { existsSync } from "node:fs"
import { createHash } from "node:crypto"
import * as vscode from "vscode"
import { realPathResolver } from "./fsPaths"
import { isInsideFolders } from "./core/paths"
import {
  HOOK_EVENTS,
  HOOK_REVIEW_LINE_MAX,
  HOOK_REVIEW_MAX_ENTRIES,
  combinePreToolUseDecisions,
  escapeCommandForDisplay,
  isHooksChanged,
  matcherMatches,
  parseHooksConfig,
  preToolUseMatches,
  type HookConfig,
  type HookEntry,
  type HookEvent,
  type HookRunOutcome,
  type PreToolUseVerdict,
} from "./core/hooks"
import {
  killHooksForSession,
  runHookProcess,
  type HookProcessResult,
} from "./core/hookProcess"
import type { PermissionRequest } from "./protocol"

/** Relative path of the hooks file inside the workspace root. */
export const HOOKS_FILE_RELATIVE = ".opencode/chat-hooks.json"

/** `workspaceState` key holding the approved content hash. */
const APPROVED_HASH_KEY = "opencodeChat.hooks.approvedHash"

/** Template written by "Abrir configuração" when the file does not exist (no active hook). */
export const HOOKS_TEMPLATE = `{
  // Hooks do ciclo de vida do chat (ver a secção "Hooks" do README).
  // Cada evento é uma lista de { "matcher": "...", "command": "..." }.
  // O "matcher" é uma expressão regular do nome da tool (PreToolUse/PostToolUse).
  // "PreToolUse": [{ "matcher": "bash|edit", "command": "node .opencode/pre-tool.js" }],
  // "PostToolUse": [{ "matcher": "bash", "command": "node .opencode/post-tool.js" }],
  // "UserPromptSubmit": [{ "command": "node .opencode/prompt.js" }],
  // "Stop": [{ "command": "node .opencode/stop.js" }],
  // "SessionStart": [{ "command": "node .opencode/session-start.js" }]
}
`

/** Last-run record kept per hook entry, for the `/hooks` panel. */
export interface HookLastRun {
  /** Epoch ms of the last run. */
  at: number
  /** Process exit code; `undefined` when the run failed to start or timed out. */
  exitCode?: number
  durationMs: number
  /** Last non-empty stderr line, or `undefined`. */
  lastStderrLine?: string
  /** pt-PT state label ("concluído", "bloqueado", "erro", "tempo esgotado", "falhou"). */
  state: string
}

/** What the runner learned from the current hooks file (panel + notices). */
export interface HookFileState {
  /** Absolute path of the file, or `undefined` when there is no workspace/file. */
  path?: string
  /** The exact file content read, or `undefined` when absent/unreadable. */
  content?: string
  /** SHA-256 (hex) of `content`, when present. */
  hash?: string
  /** Validated hooks, or `undefined` when the file is absent or invalid. */
  hooks?: HookConfig
  /** Validation errors (pt-PT); non-empty means no hooks run at all. */
  errors: string[]
  /** Whether the current content hash is the approved one. */
  approved: boolean
  /** Whether the workspace is trusted right now. */
  trusted: boolean
}

/** One hook execution outcome, plus the entry that produced it. */
export interface HookExecution {
  entry: HookEntry
  result: HookProcessResult
}

/** Payload fields of one hook run (JSON written to stdin). */
export interface HookPayload {
  hook_event_name: HookEvent
  session_id: string
  cwd: string
  tool_name?: string
  tool_input?: unknown
  tool_response?: unknown
  prompt?: string
  stop_hook_active?: boolean
}

function sha256Hex(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex")
}

/** Last non-empty line of a stderr text, capped for display. */
function lastStderrLine(stderr: string): string | undefined {
  const lines = (stderr ?? "").split(/\r?\n/).map((l) => l.trim()).filter((l) => l !== "")
  const last = lines[lines.length - 1]
  return last ? last.slice(0, 200) : undefined
}

/** pt-PT state label for a finished run. */
function runState(result: HookProcessResult): string {
  if (result.timedOut) return "tempo esgotado"
  if (result.failed || result.exitCode === undefined) return "falhou"
  if (result.exitCode === 2) return "bloqueado"
  if (result.exitCode !== 0) return "erro"
  return "concluído"
}

/**
 * Shared hook runner: one instance held by `ChatRuntime`, used by every
 * conversation. Reads the file fresh at each use; the approval check compares
 * the hash of the content that would run against `workspaceState`.
 */
export class HookRunner implements vscode.Disposable {
  private readonly notifiedHashes = new Set<string>()
  /** Hashes of invalid config contents already warned about (once per hash). */
  private readonly warnedInvalidHashes = new Set<string>()
  private readonly lastRun = new Map<string, HookLastRun>()
  /** Sessions that ran hooks here, to kill only these on dispose. */
  private readonly sessionIDs = new Set<string>()

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly output: vscode.OutputChannel,
    /**
     * Root of a worktree runtime (T67). The config file and its approval are
     * always those of the main folder; only the `cwd` of the hooks changes.
     */
    private readonly worktreeRoot?: string,
  ) {}

  /**
   * Synchronous gate used by the permission hot paths: true only when the
   * hooks file exists on disk. A cold cache must never skip a hook (the
   * first permission after start used to, and `acceptEdits` mode then
   * approved without it), so presence — a stat, no file read — decides the
   * async hook path; the async path re-reads fresh and falls back to ask
   * on any doubt. Absent file = today's synchronous path, unchanged.
   */
  hasMatchingHookSync(): boolean {
    const path = this.hooksPath()
    return path !== undefined && existsSync(path)
  }

  /** Kills the hooks of this runtime that still run; other runtimes (T67) keep theirs. */
  dispose(): void {
    for (const sessionID of this.sessionIDs) killHooksForSession(sessionID)
  }

  /** Parar (T62): kills the running submit/Stop hook of this session. */
  killForSession(sessionID: string | undefined): void {
    if (sessionID) killHooksForSession(sessionID)
  }

  /** Absolute path of the hooks file in the first workspace folder, or `undefined`. */
  private hooksPath(): string | undefined {
    const folder = vscode.workspace.workspaceFolders?.[0]
    if (!folder) return undefined
    return vscode.Uri.joinPath(folder.uri, ...HOOKS_FILE_RELATIVE.split("/")).fsPath
  }

  /** Workspace root (first folder) used as the hooks `cwd`. */
  workspaceRoot(): string | undefined {
    return this.worktreeRoot ?? vscode.workspace.workspaceFolders?.[0]?.uri.fsPath
  }

  /** The approved content hash from `workspaceState`, or `undefined`. */
  approvedHash(): string | undefined {
    const value = this.context.workspaceState.get(APPROVED_HASH_KEY)
    return typeof value === "string" && value !== "" ? value : undefined
  }

  /** Stores the approved hash of the given exact content. */
  async approveContent(content: string): Promise<void> {
    await this.context.workspaceState.update(APPROVED_HASH_KEY, sha256Hex(content))
  }

  /**
   * Reads the hooks file fresh and validates it. The real path must be inside
   * the workspace folders (`isInsideFolders` with the real-path resolver), or
   * the file is treated as absent. Validation errors are reported, and any
   * error means no hooks at all.
   */
  async readState(): Promise<HookFileState> {
    const folders = vscode.workspace.workspaceFolders
    const trusted = vscode.workspace.isTrusted
    const path = this.hooksPath()
    if (!path || !folders || folders.length === 0) {
      return { errors: [], approved: false, trusted }
    }
    if (!isInsideFolders(path, folders.map((f) => f.uri.fsPath), process.platform, realPathResolver)) {
      this.output.appendLine(`[chat] hooks: ficheiro fora do workspace ignorado: ${path}`)
      return { path, errors: [], approved: false, trusted }
    }
    let content: string
    try {
      content = Buffer.from(await vscode.workspace.fs.readFile(vscode.Uri.file(path))).toString("utf8")
    } catch {
      return { path, errors: [], approved: false, trusted }
    }
    const hash = sha256Hex(content)
    const parsed = parseHooksConfig(content)
    if (!parsed.ok) {
      if (!this.warnedInvalidHashes.has(hash)) {
        this.warnedInvalidHashes.add(hash)
        void this.notifyInvalid(parsed.errors[0] ?? "inválida")
      }
      return { path, content, hash, errors: parsed.errors, approved: false, trusted }
    }
    return { path, content, hash, hooks: parsed.hooks, errors: [], approved: hash === this.approvedHash(), trusted }
  }

  /**
   * Whether hooks may run now: trusted workspace, valid file, approved hash.
   * When the content exists but is not approved, shows the non-blocking
   * "A configuração de hooks mudou…" notice once per content hash (never
   * blocks the caller) and returns false.
   */
  async canRun(): Promise<boolean> {
    const state = await this.readState()
    return this.canRunState(state)
  }

  private async canRunState(state: HookFileState): Promise<boolean> {
    if (!state.hooks || state.errors.length > 0) return false
    if (!state.trusted) return false
    if (state.approved) return true
    if (state.hash && !this.notifiedHashes.has(state.hash)) {
      this.notifiedHashes.add(state.hash)
      void this.notifyChanged(state)
    }
    return false
  }

  /**
   * Warning notification for an invalid hooks file (once per content
   * hash): an invalid file disables every hook silently otherwise, and a
   * user relying on a deny hook would never notice.
   */
  private async notifyInvalid(firstError: string): Promise<void> {
    const choice = await vscode.window.showWarningMessage(
      `A configuração de hooks é inválida e os hooks estão desligados: ${firstError}`,
      "Abrir configuração",
    )
    if (choice === "Abrir configuração") await this.openConfig()
  }

  /** Non-blocking notice that the hooks config changed; the modal does the approving. */
  private async notifyChanged(state: HookFileState): Promise<void> {
    const choice = await vscode.window.showInformationMessage(
      "A configuração de hooks mudou e ainda não foi aprovada. Os hooks não vão correr até aprovares o conteúdo actual.",
      "Rever hooks",
    )
    if (choice === "Rever hooks") await this.reviewAndApprove(state.content)
  }

  /**
   * Modal review of the exact content that was displayed: lists the events and
   * commands and asks "Permitir estes hooks". Only that button approves, and it
   * approves the hash of the displayed content — never whatever the file holds
   * at click time. Cancelling stops everything.
   */
  async reviewAndApprove(displayedContent?: string): Promise<boolean> {
    const content = displayedContent ?? (await this.readState()).content
    if (content === undefined) return false
    const parsed = parseHooksConfig(content)
    if (!parsed.ok) {
      this.output.appendLine(`[chat] hooks: configuração inválida: ${parsed.errors.join("; ")}`)
      void vscode.window.showErrorMessage(
        `Não dá para aprovar esta configuração de hooks: ${parsed.errors[0] ?? "inválida"}`,
      )
      return false
    }
    // One line per entry, with line breaks/control/bidi characters escaped,
    // so a command cannot imitate other lines of the list. A command too
    // long to show in full is never shortened silently: approval is refused
    // and the user is asked to shorten the file. The list goes in `detail`.
    const entries: string[] = []
    for (const event of HOOK_EVENTS) {
      for (const entry of parsed.hooks[event]) {
        entries.push(
          `${event}${entry.matcher ? ` (matcher: ${escapeCommandForDisplay(entry.matcher)})` : ""}: ${escapeCommandForDisplay(entry.command)}`,
        )
      }
    }
    if (entries.length === 0) {
      void vscode.window.showInformationMessage("Não há hooks configurados para aprovar.")
      return false
    }
    if (entries.length > HOOK_REVIEW_MAX_ENTRIES || entries.some((line) => line.length > HOOK_REVIEW_LINE_MAX)) {
      void vscode.window.showWarningMessage(
        "A configuração de hooks é demasiado longa para rever aqui. Abre o ficheiro e torna-o mais curto.",
        "Abrir configuração",
      ).then((choice) => {
        if (choice === "Abrir configuração") void this.openConfig()
      })
      return false
    }
    const choice = await vscode.window.showWarningMessage(
      "Estes hooks vão correr comandos do projeto:",
      { modal: true, detail: entries.join("\n") },
      "Permitir estes hooks",
    )
    if (choice !== "Permitir estes hooks") return false
    await this.approveContent(content)
    this.output.appendLine("[chat] hooks aprovados pelo utilizador")
    return true
  }

  /** Last-run record for one entry key, when it has run. */
  lastRunFor(event: HookEvent, entry: HookEntry): HookLastRun | undefined {
    return this.lastRun.get(this.keyFor(event, entry))
  }

  private keyFor(event: HookEvent, entry: HookEntry): string {
    return `${event}|${entry.matcher ?? ""}|${entry.command}`
  }

  private recordRun(event: HookEvent, entry: HookEntry, result: HookProcessResult): void {
    this.lastRun.set(this.keyFor(event, entry), {
      at: Date.now(),
      exitCode: result.exitCode,
      durationMs: result.durationMs,
      lastStderrLine: lastStderrLine(result.stderr),
      state: runState(result),
    })
  }

  /**
   * Runs one hook entry with the given payload through the shell in the
   * workspace root. The caller must have approved via `canRun` (or the file
   * state check inside); trust is re-checked immediately before the spawn.
   * Never puts tool or prompt text in the command line — only in stdin — and
   * never adds the server password or any key to the environment or payload.
   */
  async runOne(event: HookEvent, entry: HookEntry, payload: HookPayload): Promise<HookProcessResult> {
    const cwd = this.workspaceRoot()
    if (!cwd || !vscode.workspace.isTrusted) {
      this.output.appendLine(`[chat] hook ${event} não corrido: workspace não confiado`)
      return { stdout: "", stderr: "", timedOut: false, failed: true, truncated: false, durationMs: 0 }
    }
    this.sessionIDs.add(payload.session_id)
    const result = await runHookProcess(entry.command, {
      cwd,
      payload: JSON.stringify(payload),
      // Sem chaves nem a senha do servidor: o ambiente herdado, sem extras.
      env: { ...process.env },
    })
    this.recordRun(event, entry, result)
    this.output.appendLine(
      `[chat] hook ${event} (exit ${result.exitCode ?? "?"}, ${result.durationMs} ms): ${entry.command}`,
    )
    return result
  }

  /** Entries of `event` whose matcher applies to `toolName` (or every entry without a tool). */
  private matchingEntries(hooks: HookConfig, event: HookEvent, toolName?: string): HookEntry[] {
    return hooks[event].filter((entry) => toolName === undefined || matcherMatches(entry.matcher, toolName))
  }

  /**
   * Runs one event's hooks for a tool name and returns the executions. With no
   * matching hook (or hooks not runnable), returns `[]` without spawning.
   */
  async runToolEvent(event: Extract<HookEvent, "PreToolUse" | "PostToolUse">, payload: HookPayload): Promise<HookExecution[]> {
    const entries = await this.toolEntries(event, payload.tool_name)
    if (entries.length === 0) return []
    const out: HookExecution[] = []
    for (const entry of entries) {
      out.push({ entry, result: await this.runOne(event, entry, payload) })
    }
    return out
  }

  private async toolEntries(event: HookEvent, toolName?: string): Promise<HookEntry[]> {
    const state = await this.readState()
    if (!(await this.canRunState(state))) return []
    return state.hooks ? this.matchingEntries(state.hooks, event, toolName) : []
  }

  /**
   * Runs all hooks of one event (no matcher filtering) and returns the
   * executions. With no hooks at all returns `[]` without spawning.
   */
  async runEvent(event: HookEvent, payload: HookPayload): Promise<HookExecution[]> {
    const state = await this.readState()
    if (!(await this.canRunState(state))) return []
    const entries = state.hooks ? state.hooks[event] : []
    const out: HookExecution[] = []
    for (const entry of entries) {
      out.push({ entry, result: await this.runOne(event, entry, payload) })
    }
    return out
  }

  /**
   * PreToolUse verdict for a permission request: runs the matching hooks and
   * combines their decisions. `"nohook"` means no hook matched or may run:
   * the caller takes the AfterHook path either way, but the distinction is
   * kept explicit (no hook ran to answer with). A hook that ran and spoke
   * nothing resolves to `ask` (the normal card). `"changed"` (T62 round 3):
   * hooks were approved before and the file exists but its present content is
   * unapproved or invalid — the caller shows the normal card directly,
   * skipping autoReply and inherited grants, so the agent cannot switch off
   * a deny hook by editing the file in "Aceitar edições".
   */
  async preToolUseVerdict(request: PermissionRequest): Promise<PreToolUseVerdict> {
    const state = await this.readState()
    if (isHooksChanged({
      approvedHashExists: this.approvedHash() !== undefined,
      trusted: state.trusted,
      fileExists: state.content !== undefined,
      contentApproved: state.approved,
      fileValid: state.errors.length === 0,
    })) {
      return { kind: "changed" }
    }
    if (!(await this.canRunState(state))) return { kind: "nohook" }
    const entries = (state.hooks?.PreToolUse ?? []).filter((entry) =>
      preToolUseMatches(entry, { permissionType: request.type }),
    )
    if (entries.length === 0) return { kind: "nohook" }
    const cwd = this.workspaceRoot() ?? ""
    const outcomes: HookRunOutcome[] = []
    for (const entry of entries) {
      const result = await this.runOne("PreToolUse", entry, {
        hook_event_name: "PreToolUse",
        session_id: request.sessionID,
        cwd,
        tool_name: request.type,
        tool_input: {
          patterns: request.patterns ?? [],
          ...(request.command ? { command: request.command } : {}),
          ...(request.filepath ? { filepath: request.filepath } : {}),
        },
      })
      outcomes.push({
        exitCode: result.exitCode,
        stdout: result.truncated ? "" : result.stdout,
        stderr: result.stderr,
        timedOut: result.timedOut,
        failed: result.failed || result.truncated,
        truncated: result.truncated,
      })
    }
    return combinePreToolUseDecisions(outcomes)
  }

  /**
   * Opens (creating from the template when absent) the hooks configuration
   * file. Never overwrites. The real path must be inside the workspace
   * folders first: a linked `.opencode` may lead outside, and creating or
   * opening there must be refused.
   */
  async openConfig(): Promise<void> {
    const path = this.hooksPath()
    const folder = vscode.workspace.workspaceFolders?.[0]
    const folders = vscode.workspace.workspaceFolders
    if (!path || !folder || !folders || folders.length === 0) {
      void vscode.window.showErrorMessage("Abre uma pasta do projeto primeiro.")
      return
    }
    if (!isInsideFolders(path, folders.map((f) => f.uri.fsPath), process.platform, realPathResolver)) {
      void vscode.window.showErrorMessage("A configuração de hooks está fora da pasta do projeto.")
      return
    }
    const uri = vscode.Uri.file(path)
    let exists = true
    try {
      await vscode.workspace.fs.stat(uri)
    } catch {
      exists = false
    }
    if (!exists) {
      await vscode.workspace.fs.createDirectory(vscode.Uri.joinPath(folder.uri, ".opencode"))
      await vscode.workspace.fs.writeFile(uri, new TextEncoder().encode(HOOKS_TEMPLATE))
      this.output.appendLine(`[chat] configuração de hooks criada: ${path}`)
    }
    const doc = await vscode.workspace.openTextDocument(uri)
    await vscode.window.showTextDocument(doc, { preview: false })
  }

  /**
   * `/hooks` panel (QuickPick, same shape as the MCP panel): approval state,
   * each hook with its last result, file errors, "Abrir configuração" and
   * "Rever e permitir hooks".
   */
  async showHooksPanel(): Promise<void> {
    const state = await this.readState()
    type PickItem = vscode.QuickPickItem & { action?: "open" | "review" }
    const items: PickItem[] = []
    if (state.path === undefined) {
      items.push({ label: "$(info) Sem pasta do projeto aberta", description: "Os hooks precisam de uma pasta" })
    } else if (state.content === undefined) {
      items.push({ label: "$(info) Sem ficheiro de hooks", description: HOOKS_FILE_RELATIVE })
    } else {
      items.push({
        label: state.approved
          ? "$(check) Hooks aprovados"
          : "$(warning) Hooks por aprovar",
        description: state.approved
          ? "O conteúdo actual foi aprovado"
          : "Não correm até aprovares o conteúdo actual",
      })
      const hooks = state.hooks
      if (hooks) {
        for (const event of HOOK_EVENTS) {
          for (const entry of hooks[event]) {
            const last = this.lastRunFor(event, entry)
            const lastText = last
              ? `última: ${last.state}${last.lastStderrLine ? ` — ${last.lastStderrLine}` : ""}`
              : "ainda não correu"
            items.push({
              label: `${event}${entry.matcher ? ` (matcher: ${entry.matcher})` : ""}`,
              description: entry.command,
              detail: lastText,
            })
          }
        }
        if (items.length === 1) {
          items.push({ label: "$(info) Nenhum hook configurado", description: "O ficheiro existe mas não tem entradas" })
        }
      }
      for (const error of state.errors) {
        items.push({ label: "$(error) Erro na configuração", description: error })
      }
    }
    if (!state.trusted) {
      items.push({ label: "$(lock) Workspace não confiado", description: "Os hooks só correm em workspaces confiados" })
    }
    items.push({
      label: "$(file-code) Abrir configuração",
      description: state.path ?? HOOKS_FILE_RELATIVE,
      action: "open",
    })
    items.push({
      label: "$(check) Rever e permitir hooks",
      description: state.approved ? "Este conteúdo já está aprovado" : "Mostra os comandos e pede aprovação",
      action: "review",
    })
    const picker = vscode.window.createQuickPick<PickItem>()
    picker.title = "Hooks"
    picker.placeholder = "Hooks do ciclo de vida (.opencode/chat-hooks.json)"
    picker.items = items
    picker.onDidAccept(() => {
      const selected = picker.selectedItems[0]
      picker.hide()
      if (!selected) return
      if (selected.action === "open") void this.openConfig()
      else if (selected.action === "review") void this.reviewAndApprove()
    })
    picker.onDidHide(() => picker.dispose())
    picker.show()
  }
}
