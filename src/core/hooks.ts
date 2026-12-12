/**
 * Pure logic for lifecycle hooks (T62): config parsing/validation, matcher
 * evaluation, PreToolUse decision parsing/combination, and the Stop loop
 * counter plus its prompt text. No `vscode` imports and no process spawning —
 * the runner lives in `src/core/hookProcess.ts`, the VS Code side in
 * `src/hooks.ts`. Error strings shown to the user are pt-PT (AGENTS.md).
 */

/** Hook events recognised in `.opencode/chat-hooks.json`. */
export type HookEvent =
  | "PreToolUse"
  | "PostToolUse"
  | "UserPromptSubmit"
  | "Stop"
  | "SessionStart"

/** All recognised events, in display order. */
export const HOOK_EVENTS: readonly HookEvent[] = [
  "PreToolUse",
  "PostToolUse",
  "UserPromptSubmit",
  "Stop",
  "SessionStart",
]

/** The five tools covered by an OpenCode permission of type `"edit"`. */
export const EDIT_TOOL_NAMES: readonly string[] = ["edit", "write", "patch", "multiedit", "apply_patch"]

/** Edit permission type; a matcher naming any edit tool matches it, and vice versa. */
const EDIT_PERMISSION = "edit"

/** Maximum consecutive Stop-hook re-entries per turn (reset by a user message). */
export const STOP_MAX_IN_ROW = 3

/** Instruction sent back to the agent when a Stop hook blocks with exit 2. */
export function stopHookPrompt(stderr: string): string {
  const detail = (stderr ?? "").trim()
  return detail
    ? `Um hook Stop pediu para continuares: ${detail}`
    : "Um hook Stop pediu para continuares a partir do ponto onde a volta acabou."
}

/** A single validated hook entry: a command with an optional matcher. */
export interface HookEntry {
  matcher?: string
  command: string
}

/** Validated hooks by event; always carries every event (empty arrays by default). */
export type HookConfig = Record<HookEvent, HookEntry[]>

/** Result of parsing a hooks file: either usable entries, or errors that disable all hooks. */
export type HookConfigParse =
  | { ok: true; hooks: HookConfig }
  | { ok: false; errors: string[] }

function isRecord(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v)
}

/**
 * Strips `//` line comments and block comments from JSON text, respecting
 * string literals (and escapes) so a `//` inside a command survives. Block
 * comments become one space; an unterminated block comment swallows the rest.
 */
export function stripJsonComments(text: string): string {
  let out = ""
  let i = 0
  let inString = false
  while (i < text.length) {
    const ch = text[i]
    const next = text[i + 1]
    if (inString) {
      out += ch
      if (ch === "\\" && next !== undefined) {
        out += next
        i += 2
        continue
      }
      if (ch === '"') inString = false
      i++
      continue
    }
    if (ch === '"') {
      inString = true
      out += ch
      i++
      continue
    }
    if (ch === "/" && next === "/") {
      while (i < text.length && text[i] !== "\n") i++
      continue
    }
    if (ch === "/" && next === "*") {
      i += 2
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i++
      i += 2
      out += " "
      continue
    }
    out += ch
    i++
  }
  return out
}

/**
 * Whether a matcher string is a usable regular expression (or matches-all).
 * Missing, empty and `"*"` match everything and are always valid.
 */
export function isValidMatcher(matcher: string | undefined): boolean {
  if (matcher === undefined) return true
  const m = matcher.trim()
  if (m === "" || m === "*") return true
  try {
    new RegExp(`^(?:${m})$`, "i")
    return true
  } catch {
    return false
  }
}

/**
 * Parses and validates a `chat-hooks.json` file (JSON with `//` and block
 * comments allowed). Every invalid entry yields one pt-PT error, and any
 * error at all makes the whole file unusable (`ok: false`): an invalid file
 * runs no hooks. Unknown events and entries without a non-empty string
 * `command` are errors; an invalid matcher regex is an error.
 */
export function parseHooksConfig(text: string): HookConfigParse {
  const empty: HookConfig = { PreToolUse: [], PostToolUse: [], UserPromptSubmit: [], Stop: [], SessionStart: [] }
  let parsed: unknown
  try {
    parsed = JSON.parse(stripJsonComments(text ?? ""))
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err)
    return { ok: false, errors: [`Configuração de hooks inválida: ${detail}`] }
  }
  if (!isRecord(parsed)) {
    return { ok: false, errors: ["Configuração de hooks inválida: o ficheiro tem de ser um objeto JSON."] }
  }
  const errors: string[] = []
  for (const key of Object.keys(parsed)) {
    if (!(HOOK_EVENTS as readonly string[]).includes(key)) {
      errors.push(`Evento desconhecido "${key}" na configuração de hooks.`)
    }
  }
  const hooks: HookConfig = { ...empty }
  for (const event of HOOK_EVENTS) {
    const raw = parsed[event]
    if (raw === undefined) continue
    if (!Array.isArray(raw)) {
      errors.push(`O evento ${event} tem de ser uma lista de hooks.`)
      continue
    }
    raw.forEach((entry, index) => {
      const where = `${event} #${index + 1}`
      if (!isRecord(entry)) {
        errors.push(`Entrada ${where} inválida: tem de ser um objeto com "command".`)
        return
      }
      const command = entry.command
      if (typeof command !== "string" || command.trim() === "") {
        errors.push(`Entrada ${where} inválida: falta um "command" não vazio.`)
        return
      }
      const rawMatcher = entry.matcher
      if (rawMatcher !== undefined && typeof rawMatcher !== "string") {
        errors.push(`Entrada ${where}: o "matcher" tem de ser texto.`)
        return
      }
      const matcher = typeof rawMatcher === "string" && rawMatcher !== "" ? rawMatcher : undefined
      if (matcher !== undefined && !isValidMatcher(matcher)) {
        errors.push(`Entrada ${where}: expressão "matcher" inválida: ${matcher}`)
        return
      }
      hooks[event].push(matcher !== undefined ? { matcher, command } : { command })
    })
  }
  if (errors.length > 0) return { ok: false, errors }
  return { ok: true, hooks }
}

/**
 * Whether a hook `matcher` matches `name`. The matcher is a case-insensitive,
 * whole-name regular expression (`^(?:matcher)$`); missing, empty or `"*"`
 * matches everything. An uncompilable regex never matches (validation
 * already rejects it, so this is only a safety net).
 */
export function matcherMatches(matcher: string | undefined, name: string): boolean {
  if (matcher === undefined) return true
  const m = matcher.trim()
  if (m === "" || m === "*") return true
  try {
    return new RegExp(`^(?:${m})$`, "i").test(name)
  } catch {
    return false
  }
}

/**
 * Whether a PreToolUse hook entry applies to a permission request. The
 * matcher is tested against the tool name when known; the `"edit"` permission
 * is special: permission type `"edit"` covers the tools `edit`, `write`,
 * `patch`, `multiedit` and `apply_patch`, so a matcher naming any of those
 * (whole-name, case-insensitive) also matches a permission of type `"edit"` —
 * and, symmetrically, a matcher naming `"edit"` matches those tools.
 */
export function preToolUseMatches(
  entry: HookEntry,
  input: { toolName?: string; permissionType?: string },
): boolean {
  const matcher = entry.matcher
  if (matcher === undefined) return true
  const m = matcher.trim()
  if (m === "" || m === "*") return true
  const tool = (input.toolName ?? "").trim()
  if (tool !== "" && matcherMatches(m, tool)) return true
  if (tool !== "" && toolIsEditTool(tool) && matcherMatches(m, EDIT_PERMISSION)) return true
  const type = (input.permissionType ?? "").trim()
  if (type === "") return false
  if (matcherMatches(m, type)) return true
  if (type.toLowerCase() === EDIT_PERMISSION) {
    return EDIT_TOOL_NAMES.some((n) => matcherMatches(m, n))
  }
  if (EDIT_TOOL_NAMES.includes(type.toLowerCase())) {
    return matcherMatches(m, EDIT_PERMISSION)
  }
  return false
}

/** Tools that a permission of type `"edit"` covers; the toolName counterpart of `preToolUseMatches`. */
function toolIsEditTool(toolName: string): boolean {
  return EDIT_TOOL_NAMES.includes(toolName.trim().toLowerCase())
}

/** Decision parsed from a PreToolUse hook's stdout, or `invalid` when it is not exactly one JSON object. */
export type HookDecision =
  | { kind: "none" }
  | { kind: "allow"; reason?: string }
  | { kind: "deny"; reason?: string }
  | { kind: "invalid" }

/**
 * Parses a PreToolUse decision from exit-0 stdout: exactly one JSON object
 * with `decision` either `"allow"` or `"deny"` (an optional string `reason`
 * is kept). Empty stdout is "no opinion". Everything else — invalid JSON, a
 * different shape, extra text — is invalid, which the caller treats as "ask".
 */
export function parseHookDecision(stdout: string): HookDecision {
  const trimmed = (stdout ?? "").trim()
  if (trimmed === "") return { kind: "none" }
  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed)
  } catch {
    return { kind: "invalid" }
  }
  if (!isRecord(parsed)) return { kind: "invalid" }
  const reason = typeof parsed.reason === "string" && parsed.reason.trim() !== "" ? parsed.reason.trim() : undefined
  if (parsed.decision === "allow") return { kind: "allow", ...(reason !== undefined ? { reason } : {}) }
  if (parsed.decision === "deny") return { kind: "deny", ...(reason !== undefined ? { reason } : {}) }
  return { kind: "invalid" }
}

/** Outcome of one hook run that any PreToolUse answer must account for. */
export interface HookRunOutcome {
  /** Process exit code; `undefined` when the run failed to start or timed out. */
  exitCode?: number
  stdout: string
  stderr?: string
  timedOut?: boolean
  failed?: boolean
  truncated?: boolean
}

/** Combined PreToolUse verdict from several matching hooks. */
export type PreToolUseVerdict =
  | { kind: "allow"; reason?: string }
  | { kind: "deny"; reason?: string }
  | { kind: "ask" }
  | { kind: "nohook" }
  | { kind: "changed" }

/**
 * Combines several matching PreToolUse results: any deny wins; otherwise any
 * invalid, failed or timed-out run means ask; otherwise at least one allow
 * allows; otherwise ask (no opinion anywhere, or no hooks at all).
 */
export function combinePreToolUseDecisions(outcomes: readonly HookRunOutcome[]): PreToolUseVerdict {
  let sawAllow = false
  let allowReason: string | undefined
  let sawInvalid = false
  for (const outcome of outcomes) {
    if (outcome.failed || outcome.timedOut) {
      sawInvalid = true
      continue
    }
    if (outcome.exitCode !== 0) {
      // Non-zero with exit 0 stdout is not a decision at all: it asks.
      sawInvalid = true
      continue
    }
    const decision = parseHookDecision(outcome.stdout)
    if (decision.kind === "deny") {
      return { kind: "deny", ...(decision.reason !== undefined ? { reason: decision.reason } : {}) }
    }
    if (decision.kind === "allow") {
      sawAllow = true
      if (allowReason === undefined && decision.reason !== undefined) allowReason = decision.reason
    } else if (decision.kind === "invalid") {
      sawInvalid = true
    }
  }
  if (sawInvalid) return { kind: "ask" }
  if (sawAllow) return { kind: "allow", ...(allowReason !== undefined ? { reason: allowReason } : {}) }
  return { kind: "ask" }
}

/**
 * Whether a Stop-hook re-entry is still allowed: at most `STOP_MAX_IN_ROW`
 * consecutive Stop prompts in a row; every user message resets the count.
 */
export function stopLoopAllows(countInRow: number): boolean {
  return countInRow < STOP_MAX_IN_ROW
}

/** Next Stop-loop count after a Stop hook blocks (exit 2), or the counter unchanged otherwise. */
export function nextStopCount(countInRow: number, blocked: boolean): number {
  return blocked ? countInRow + 1 : countInRow
}

/** One-line display cap for a hook command in the approval modal (never shortened silently). */
export const HOOK_REVIEW_LINE_MAX = 2000

/** Hard cap on listed hooks in the approval modal; beyond it approval is refused. */
export const HOOK_REVIEW_MAX_ENTRIES = 25

/**
 * Escapes a hook command (or matcher) for one-line display in the approval
 * modal: line breaks, control characters and bidirectional controls become
 * visible escapes (`\n`, `\u0001`, …) so a command cannot imitate other
 * lines of the list. Pure and total: never throws.
 */
export function escapeCommandForDisplay(text: string): string {
  let out = ""
  for (const ch of text ?? "") {
    const code = ch.codePointAt(0) ?? 0
    if (ch === "\n") out += "\\n"
    else if (ch === "\r") out += "\\r"
    else if (ch === "\t") out += "\\t"
    else if (code < 0x20 || code === 0x7f) out += `\\u${code.toString(16).padStart(4, "0")}`
    else if ((code >= 0x202a && code <= 0x202e) || (code >= 0x2066 && code <= 0x2069) || code === 0x200e || code === 0x200f) {
      out += `\\u${code.toString(16).padStart(4, "0")}`
    } else out += ch
  }
  return out
}

/** Whether a run counts as "hook blocked with exit 2" (a timed-out run's exit code never does). */
export function isBlockingRun(outcome: { exitCode?: number; timedOut?: boolean; failed?: boolean }): boolean {
  return outcome.timedOut !== true && outcome.failed !== true && outcome.exitCode === 2
}

/** Last non-empty stderr line, trimmed, or `undefined`. */
export function lastStderrLine(stderr: string): string | undefined {
  const lines = (stderr ?? "").split(/\r?\n/).map((l) => l.trim()).filter((l) => l !== "")
  return lines[lines.length - 1]
}

/** Outcome of interpreting one submit-hook pass (UserPromptSubmit + SessionStart). */
export interface SubmitHooksInterpretation {
  /** Whether any hook blocked the submission with a real exit 2. */
  blocked: boolean
  /** Block message (last stderr line of the blocking hook), when blocked. */
  blockMessage?: string
  /** Whether any hook warned (failed/timed out/non-zero other exit). */
  warned: boolean
  /** SessionStart stdout context (kept apart: it survives a blocked submit). */
  sessionContext: string
  /** UserPromptSubmit stdout context. */
  submitContext: string
}

/** Context slice kept from one hook's stdout: trimmed and capped. */
function hookContextText(stdout: string, truncated: boolean): string {
  const trimmed = (stdout ?? "").trim()
  if (trimmed === "") return ""
  return truncated ? trimmed.slice(0, 4096) : trimmed.slice(0, 4096)
}

/**
 * Interprets the executions of the submit hooks (T62, pure): SessionStart
 * runs first and its exit 2 is only a warning — it never blocks the
 * message — while a UserPromptSubmit exit 2 blocks. A timed-out or failed
 * run warns and never blocks (its exit code is not an exit 2). On a block
 * the SessionStart context is still reported apart, so the caller can keep
 * it for the next prompt without the UserPromptSubmit stdout that ran too.
 */
export function interpretSubmitHooks(input: {
  sessionExecutions: readonly HookRunOutcome[]
  submitExecutions: readonly HookRunOutcome[]
}): SubmitHooksInterpretation {
  let warned = false
  let blocked = false
  let blockMessage: string | undefined
  const sessionParts: string[] = []
  const submitParts: string[] = []
  const visit = (outcomes: readonly HookRunOutcome[], bucket: string[], blocking: boolean): void => {
    for (const outcome of outcomes) {
      if (outcome.timedOut === true || outcome.failed === true) {
        warned = true
        continue
      }
      if (isBlockingRun(outcome)) {
        if (blocking) {
          blocked = true
          const last = lastStderrLine(outcome.stderr ?? "")
          blockMessage = last ? `Mensagem bloqueada por um hook: ${last}` : "Mensagem bloqueada por um hook."
        } else {
          warned = true
        }
        continue
      }
      if (outcome.exitCode !== 0) {
        warned = true
        continue
      }
      const ctx = hookContextText(outcome.stdout, outcome.truncated === true)
      if (ctx !== "") bucket.push(ctx)
    }
  }
  visit(input.sessionExecutions, sessionParts, false)
  visit(input.submitExecutions, submitParts, true)
  return {
    blocked,
    ...(blockMessage ? { blockMessage } : {}),
    warned,
    sessionContext: sessionParts.join("\n\n"),
    submitContext: submitParts.join("\n\n"),
  }
}

/** Outcome of interpreting one Stop-hook pass. */
export interface StopHookInterpretation {
  /** Whether a real (non-timed-out) exit 2 asked the agent to continue. */
  blocked: boolean
  /** stderr of the blocking hook, for the retry prompt. */
  stderr: string
}

/**
 * Whether a submission may still go out after its submit hooks (T62 round 3,
 * pure): the session value taken at submission decides. No session at
 * submission (first message, before connecting) accepts the session the
 * connection gave; a defined session that is now a different one (or missing)
 * drops; a defined session that is still the same goes out. The `bridge`
 * change is checked separately by the caller against the bridge after
 * connecting. A second submission while a hook runs does NOT drop the first
 * (only the Stop counter does that — `stoppedSinceSubmission`), and a queue
 * drain does not either.
 */
export function maySubmissionGoOut(input: {
  submittedSessionID: string | undefined
  currentSessionID: string | undefined
  stoppedSinceSubmission: boolean
}): boolean {
  if (input.stoppedSinceSubmission) return false
  if (input.submittedSessionID === undefined) return input.currentSessionID !== undefined
  return input.currentSessionID === input.submittedSessionID
}

/** What to do with a PreToolUse verdict obtained while a hook ran (T62 round 3, pure). */
export type PermissionAfterHookDecision = "answerAllow" | "answerDeny" | "showCard" | "normalPath"

/**
 * Decides the fate of a PreToolUse verdict (pure): when the user pressed Stop
 * during the hook, a deny is still answered (reject is safe — the agent must
 * never hang waiting), and everything else (allow/ask/nohook/changed) shows
 * the normal card and must not go through autoReply, inherited grants or the
 * changed-file card path. Without a Stop, allow/deny are answered and the
 * rest falls to the normal post-hook path.
 */
export function decidePermissionAfterHook(input: {
  verdict: { kind: string }
  stoppedDuringHook: boolean
  stillPending: boolean
}): PermissionAfterHookDecision {
  if (input.stoppedDuringHook) {
    if (input.verdict.kind === "deny") return "answerDeny"
    return input.stillPending ? "showCard" : "normalPath"
  }
  if (input.verdict.kind === "allow") return "answerAllow"
  if (input.verdict.kind === "deny") return "answerDeny"
  return "normalPath"
}

/**
 * Whether the hooks file state must be treated as "changed" (T62 round 3,
 * pure): the user approved hooks before, the file exists, but its present
 * content is not the approved one or is invalid. The caller shows the normal
 * card directly, skipping autoReply and inherited grants — in "Aceitar
 * edições" the agent could change the hooks file itself and switch off a
 * deny hook. An untrusted workspace or a project that never approved hooks
 * stays "nohook".
 */
export function isHooksChanged(input: {
  approvedHashExists: boolean
  trusted: boolean
  fileExists: boolean
  contentApproved: boolean
  fileValid: boolean
}): boolean {
  if (!input.approvedHashExists) return false
  if (!input.trusted) return false
  if (!input.fileExists) return false
  return !input.contentApproved || !input.fileValid
}

/**
 * Interprets the executions of one Stop pass (T62, pure): only a real
 * exit 2 from a run that finished in time blocks; a timed-out run carrying
 * an exit code is not "exit 2".
 */
export function interpretStopHook(
  executions: readonly { exitCode?: number; stderr: string; timedOut: boolean; failed: boolean }[],
): StopHookInterpretation {
  for (const exec of executions) {
    if (isBlockingRun(exec)) return { blocked: true, stderr: exec.stderr ?? "" }
  }
  return { blocked: false, stderr: "" }
}
