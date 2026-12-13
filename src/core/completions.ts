/**
 * Pure logic for inline completions and next-edit suggestions (T61).
 * No vscode import: the extension host supplies documents, settings and
 * transport; everything here is testable in Node.
 */
import * as crypto from "node:crypto"

/** Origin (scheme://host[:port]) of a URL string, or undefined when invalid. */
export function urlOrigin(raw: string): string | undefined {
  try {
    return new URL(raw).origin
  } catch {
    return undefined
  }
}

export function isLoopbackHost(host: string): boolean {
  const h = host.toLowerCase().replace(/^\[|\]$/g, "")
  if (h === "localhost" || h === "::1") return true
  // A real IPv4 127.x.x.x only: "127.evil.com" must not pass.
  const parts = h.split(".")
  if (parts.length !== 4 || parts[0] !== "127") return false
  return parts.every((p) => /^\d{1,3}$/.test(p) && Number(p) <= 255 && String(Number(p)) === p)
}

/**
 * Validate a completions base URL: only http/https, and plain http only for
 * loopback hosts. Returns the parsed URL or undefined.
 */
export function parseCompletionUrl(raw: string): URL | undefined {
  const trimmed = (raw ?? "").trim()
  if (!trimmed) return undefined
  let url: URL
  try {
    url = new URL(trimmed)
  } catch {
    return undefined
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return undefined
  if (url.protocol === "http:" && !isLoopbackHost(url.hostname)) return undefined
  if (url.username || url.password) return undefined
  return url
}

/** Secret name for the API key of one endpoint origin (keys are per origin). */
export function secretKeyForOrigin(origin: string): string {
  return `opencodeChat.completionsKey:${encodeURIComponent(origin)}`
}

/**
 * Join a base URL to `/v1/chat/completions`. Accepts a base with or without
 * `/v1` and with or without a trailing slash; also a full endpoint URL.
 */
export function joinChatCompletionsUrl(baseURL: string): string | undefined {
  const url = parseCompletionUrl(baseURL)
  if (!url) return undefined
  let path = url.pathname.replace(/\/+$/, "")
  if (path.endsWith("/chat/completions")) {
    // already a full endpoint
  } else if (path.endsWith("/v1")) {
    path = `${path}/chat/completions`
  } else {
    path = `${path}/v1/chat/completions`
  }
  url.pathname = path
  url.search = ""
  url.hash = ""
  return url.toString()
}

/** What the completions fallback needs from a provider: id and baseURL only. */
export interface ProviderSummary {
  id: string
  baseURL?: string
}

/**
 * Project the raw `config.providers` payload onto `{id, baseURL}` summaries.
 * The raw payload can carry an `apiKey` (and other options): those never
 * leave this function — only the id and `options.baseURL` are copied.
 * Accepts `{providers: [...]}` or a bare list; unrecognised shapes give [].
 */
export function providerSummaries(rawProviders: unknown): ProviderSummary[] {
  const list = Array.isArray(rawProviders)
    ? rawProviders
    : (rawProviders as { providers?: unknown } | null | undefined)?.providers
  if (!Array.isArray(list)) return []
  const out: ProviderSummary[] = []
  for (const entry of list) {
    if (!entry || typeof entry !== "object") continue
    const rec = entry as Record<string, unknown>
    const id = typeof rec.id === "string" ? rec.id.trim() : ""
    if (!id) continue
    const opts =
      rec.options && typeof rec.options === "object" && !Array.isArray(rec.options)
        ? (rec.options as Record<string, unknown>)
        : undefined
    const base = opts?.baseURL
    const baseURL = typeof base === "string" && base.trim() ? base.trim() : undefined
    out.push(baseURL ? { id, baseURL } : { id })
  }
  return out
}

/**
 * The `options.baseURL` of the provider of `modelID` ("provider/model")
 * among the {@link providerSummaries} of the server `config.providers`.
 */
export function providerBaseURL(
  summaries: readonly ProviderSummary[] | undefined,
  modelID: string,
): string | undefined {
  const slash = modelID.indexOf("/")
  const providerID = slash > 0 ? modelID.slice(0, slash) : modelID
  if (!providerID || !summaries) return undefined
  for (const summary of summaries) {
    if (summary && summary.id === providerID) {
      return summary.baseURL && summary.baseURL.trim() ? summary.baseURL.trim() : undefined
    }
  }
  return undefined
}

const SENSITIVE_DIR_NAMES = new Set([".ssh", ".aws", ".gnupg"])

/** Files that usually hold secrets: never sent as document or neighbour context. */
export function isSensitiveFileName(nameOrPath: string): boolean {
  const normalized = nameOrPath.replace(/\\/g, "/")
  const segments = normalized.split("/").filter((s) => s !== "" && s !== ".")
  const base = (segments.pop() ?? "").toLowerCase()
  if (!base) return true
  if (segments.some((s) => SENSITIVE_DIR_NAMES.has(s.toLowerCase()))) return true
  if (base.startsWith(".env") || base.endsWith(".env")) return true
  if (
    base.endsWith(".pem") ||
    base.endsWith(".key") ||
    base.endsWith(".pfx") ||
    base.endsWith(".p12") ||
    base.endsWith(".ppk") ||
    base.endsWith(".jks") ||
    base.endsWith(".keystore") ||
    base.endsWith(".kdbx") ||
    base.endsWith(".tfvars") ||
    base.endsWith(".tfstate")
  )
    return true
  if (
    base.startsWith("id_rsa") ||
    base.startsWith("id_ed25519") ||
    base.startsWith("id_ecdsa") ||
    base.startsWith("id_dsa")
  )
    return true
  if (base === ".npmrc" || base === ".netrc" || base === ".git-credentials") return true
  if (base === "auth.json" || base === ".pypirc" || base === ".htpasswd") return true
  if (base.startsWith("credentials")) return true
  if (base.startsWith("secrets")) return true
  if (base === ".gateway-key") return true
  return false
}

const CLOSING_PUNCT = new Set([")", "]", "}", ">", ".", ",", ";", ":", "!", "?", "'", '"', "`"])

/**
 * Automatic triggers are skipped when there is real text to the right of the
 * cursor on the line (more than closing punctuation / whitespace).
 */
export function shouldAutoRequest(rightOfCursor: string): boolean {
  const rest = rightOfCursor.trim()
  if (rest === "") return true
  for (const ch of rest) {
    if (ch === " " || ch === "\t" || CLOSING_PUNCT.has(ch)) continue
    return false
  }
  return true
}

/** Unique cursor marker in {@link buildCompletionPrompt}; no newline touches it. */
export const CURSOR_MARKER = "<|cursor|>"

/** Clip prefix/suffix windows to `maxChars` each (nearest the cursor). */
export function clipWindows(
  prefix: string,
  suffix: string,
  maxChars = 2000,
): { prefix: string; suffix: string } {
  return {
    prefix: prefix.length > maxChars ? prefix.slice(prefix.length - maxChars) : prefix,
    suffix: suffix.length > maxChars ? suffix.slice(0, maxChars) : suffix,
  }
}

export interface NeighbourFile {
  name: string
  text: string
}

/** Hard cap on the total neighbour context sent with one prompt. */
export const NEIGHBOUR_MAX_CHARS = 8000

/**
 * Neighbour context block: first 50 lines of each non-sensitive neighbour,
 * capped at `NEIGHBOUR_MAX_CHARS` in total (counted on the joined block).
 */
export function formatNeighbours(
  neighbours: readonly NeighbourFile[],
  maxChars = NEIGHBOUR_MAX_CHARS,
): string {
  const parts: string[] = []
  for (const n of neighbours) {
    if (!n || isSensitiveFileName(n.name)) continue
    const first50 = n.text.split(/\r\n|\r|\n/).slice(0, 50).join("\n")
    if (!first50.trim()) continue
    parts.push(`--- ${n.name} ---\n${first50}`)
  }
  const joined = parts.join("\n\n")
  return joined.length > maxChars ? joined.slice(0, maxChars) : joined
}

export interface CompletionPromptInput {
  prefix: string
  suffix: string
  languageId: string
  fileName?: string
  neighbours?: string
}

export function buildCompletionPrompt(input: CompletionPromptInput): {
  system: string
  user: string
} {
  const system =
    "You complete code at the cursor in an editor. Reply with ONLY the text to insert at the cursor: no explanation, no markdown fences, no repetition of text that is already before or after the cursor. Match the language, indentation and style."
  const context = input.neighbours?.trim() ? `<context>\n${input.neighbours}\n</context>\n\n` : ""
  // One block, one cursor marker: the prefix is glued to the marker and the
  // suffix starts right after it, so no newline is ambiguous about which
  // side of the cursor a line break belongs to.
  const user = `${context}<code>${input.prefix}${CURSOR_MARKER}${input.suffix}</code>\n\nLanguage: ${input.languageId}${input.fileName ? `\nFile: ${input.fileName}` : ""}\nText to insert at the cursor (at ${CURSOR_MARKER}):`
  return { system, user }
}

export interface NextEditPromptInput {
  /** Numbered window lines, 1-based numbers as shown to the model. */
  lines: readonly { line: number; text: string }[]
  cursorLine: number
  languageId: string
}

export function buildNextEditPrompt(input: NextEditPromptInput): { system: string; user: string } {
  const system =
    'You suggest the single most likely next edit a developer would make near the cursor. Reply with ONLY one JSON object: {"line": <number as shown>, "oldText": "<exact existing text>", "newText": "<replacement text>"}. oldText must match the document exactly. No explanation, no markdown fences.'
  const body = input.lines.map((l) => `${l.line}: ${l.text}`).join("\n")
  const user = `Language: ${input.languageId}\nCursor is on line ${input.cursorLine}.\nLines:\n${body}\n\nReturn the JSON next edit, or {"line":0,"oldText":"","newText":""} if there is none.`
  return { system, user }
}

/** Cache key: hash of model + origin + language + prefix + suffix. */
export function completionCacheKey(parts: {
  model: string
  origin: string
  languageId: string
  prefix: string
  suffix: string
}): string {
  const h = crypto.createHash("sha256")
  h.update([parts.model, parts.origin, parts.languageId, parts.prefix, parts.suffix].join("\0"))
  return h.digest("hex")
}

/** In-memory LRU cache (max 100 by default). Errors are never stored here. */
export class CompletionCache {
  private map = new Map<string, string>()
  private readonly max: number
  constructor(max = 100) {
    this.max = max
  }
  get size(): number {
    return this.map.size
  }
  get(key: string): string | undefined {
    const hit = this.map.get(key)
    if (hit === undefined) return undefined
    this.map.delete(key)
    this.map.set(key, hit)
    return hit
  }
  set(key: string, value: string): void {
    if (!value) return
    this.map.delete(key)
    this.map.set(key, value)
    while (this.map.size > this.max) {
      const oldest = this.map.keys().next().value
      if (oldest === undefined) break
      this.map.delete(oldest)
    }
  }
  clear(): void {
    this.map.clear()
  }
}

/** Typed-ahead reuse: if the user typed the start of the last suggestion, keep the rest. */
export function typedAheadRemainder(suggestion: string, typed: string): string | undefined {
  if (!typed || !suggestion.startsWith(typed)) return undefined
  const rest = suggestion.slice(typed.length)
  return rest === "" ? undefined : rest
}

const STRIP_OUTER_FENCE = /^```[^\n]*\r?\n([\s\S]*?)\r?\n```\s*$/
const REFUSAL =
  /^(i (can'?t|cannot|can not|am unable|won'?t)|sorry[,!.]|i apologise|i apologize|as an ai\b|i'?m unable|i am sorry)/i

/**
 * Clean a raw completion: strip one outer fence, drop a repetition of the
 * current line prefix, cut the overlap with the suffix (longest match),
 * reject prose refusals, normalise to the document EOL. Leading whitespace
 * and newlines are preserved (they are meaningful indentation).
 */
const CLOSER_CHARS = new Set([")", "]", "}", ">", ";", "'", '"', "`"])

/** Closers-only overlap: every char of `s` is a closer/quote/semicolon. */
function isClosersOnly(s: string): boolean {
  return s !== "" && [...s].every((ch) => CLOSER_CHARS.has(ch))
}

/**
 * How many of the trailing closers of `text` are excess: the trailing run
 * of closers/quotes/semicolons, minus the bracket closers that match an
 * opener still unmatched in the text before the run. When the suffix
 * overlap consists only of closers, only the excess ones are duplicates
 * of the suffix (`foo(bar)` keeps its `)`, `foo(bar))` loses one, `x)`
 * loses its `)`).
 */
function unbalancedTrailingClosers(text: string): number {
  const OPEN_OF: Record<string, string> = { ")": "(", "]": "[", "}": "{" }
  let runStart = text.length
  while (runStart > 0 && CLOSER_CHARS.has(text[runStart - 1])) runStart--
  const unmatched: Record<string, number> = { "(": 0, "[": 0, "{": 0 }
  for (const ch of text.slice(0, runStart)) {
    if (ch === "(" || ch === "[" || ch === "{") unmatched[ch]++
    else if (OPEN_OF[ch] && unmatched[OPEN_OF[ch]] > 0) unmatched[OPEN_OF[ch]]--
  }
  let excess = 0
  for (let i = text.length - 1; i >= runStart; i--) {
    const ch = text[i]
    const opener = OPEN_OF[ch]
    if (opener) {
      if (unmatched[opener] > 0) unmatched[opener]--
      else excess++
    } else {
      excess++ // `;`, quotes, `>`: the suffix already carries them
    }
  }
  return excess
}

export function cleanCompletion(
  raw: unknown,
  opts: { prefix: string; suffix: string; eol: string },
): string | undefined {
  if (typeof raw !== "string" || raw === "") return undefined
  // Normalise CRLF/CR to LF in raw, prefix and suffix BEFORE any comparison,
  // so a CRLF document matches exactly like an LF one.
  const toLf = (s: string): string => s.replace(/\r\n/g, "\n").replace(/\r/g, "\n")
  let text = toLf(raw.replace(/\0/g, ""))
  const prefix = toLf(opts.prefix)
  const suffix = toLf(opts.suffix)
  // One surrounding newline pairs with the fences below; keep inner content exact.
  const fenced = STRIP_OUTER_FENCE.exec(text.trim())
  if (fenced) {
    text = fenced[1]
  }
  if (text.trim() === "") return undefined
  if (REFUSAL.test(text.trimStart())) return undefined
  // Drop repetition of the current line's prefix (exact, or without its
  // leading indentation — models often echo the trimmed line). Only when
  // the trimmed line prefix has at least 3 characters: a lone "}" or "("
  // is real content, never an echo.
  const lineStart = prefix.lastIndexOf("\n")
  const linePrefix = prefix.slice(lineStart + 1)
  if (linePrefix.trim().length >= 3) {
    for (const candidatePrefix of [linePrefix, linePrefix.trimStart()]) {
      if (candidatePrefix !== "" && text.startsWith(candidatePrefix)) {
        text = text.slice(candidatePrefix.length)
        break
      }
    }
    if (text.trim() === "" && !/\s/.test(text)) return undefined
  }
  // Cut the overlap with the suffix.
  let overlap = 0
  const maxOverlap = Math.min(text.length, suffix.length)
  for (let k = maxOverlap; k > 0; k--) {
    if (text.endsWith(suffix.slice(0, k))) {
      overlap = k
      break
    }
  }
  if (overlap > 0) {
    const overlapped = suffix.slice(0, overlap)
    if (isClosersOnly(overlapped)) {
      // The whole overlap is closers/quotes/semicolons: only the closers
      // that are not balanced inside the completion are duplicates of the
      // suffix. `print(|)` + `foo(bar)` keeps its own `)` (the completion's
      // `(` balances it); `foo(bar))` loses only the excess one.
      const excess = Math.min(overlap, unbalancedTrailingClosers(text))
      if (excess > 0) text = text.slice(0, text.length - excess)
    } else {
      text = text.slice(0, text.length - overlap)
    }
  }
  if (text === "") return undefined
  // Normalise EOL (inner newlines) to the document EOL.
  return opts.eol === "\r\n" ? text.replace(/\n/g, "\r\n") : text
}

export interface NextEditCandidate {
  line: number
  oldText: string
  newText: string
}

/** Parse a strict-JSON next-edit reply; anything else is discarded. */
export function parseNextEdit(raw: unknown): NextEditCandidate | undefined {
  if (typeof raw !== "string" || !raw.trim()) return undefined
  let text = raw.trim()
  const fenced = STRIP_OUTER_FENCE.exec(text)
  if (fenced) text = fenced[1].trim()
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return undefined
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined
  const rec = parsed as Record<string, unknown>
  const line = rec.line
  const oldText = rec.oldText
  const newText = rec.newText
  if (typeof line !== "number" || !Number.isInteger(line) || line < 1) return undefined
  if (typeof oldText !== "string" || typeof newText !== "string") return undefined
  if (oldText === "" || oldText === newText) return undefined
  return { line, oldText, newText }
}

export interface ResolvedNextEdit {
  /** 0-based start line. */
  lineIndex: number
  oldText: string
  newText: string
}

/**
 * Validate a candidate against the document lines (without EOL): oldText
 * must match exactly at the given line, or occur exactly once within the
 * window (±windowLines of the cursor). newText must differ.
 */
export function validateNextEdit(
  candidate: NextEditCandidate,
  lines: readonly string[],
  cursorLineZeroBased: number,
  windowLines = 30,
): ResolvedNextEdit | undefined {
  if (candidate.oldText === candidate.newText) return undefined
  const oldLines = candidate.oldText.replace(/\r\n/g, "\n").split("\n")
  const matchesAt = (start: number): boolean => {
    if (start < 0 || start + oldLines.length > lines.length) return false
    return oldLines.every((l, i) => lines[start + i] === l)
  }
  const inWindow = (start: number) =>
    Math.abs(start - cursorLineZeroBased) <= windowLines &&
    Math.abs(start + oldLines.length - 1 - cursorLineZeroBased) <= windowLines
  const tryLine = candidate.line - 1
  if (inWindow(tryLine) && matchesAt(tryLine)) {
    return { lineIndex: tryLine, oldText: candidate.oldText, newText: candidate.newText }
  }
  const lo = Math.max(0, cursorLineZeroBased - windowLines)
  const hi = Math.min(lines.length - oldLines.length, cursorLineZeroBased + windowLines)
  const hits: number[] = []
  for (let s = lo; s <= hi; s++) {
    if (matchesAt(s)) hits.push(s)
  }
  if (hits.length !== 1) return undefined
  return { lineIndex: hits[0], oldText: candidate.oldText, newText: candidate.newText }
}

/** Consecutive-failure backoff: pause 60 s after 3 failures. */
export class FailureTracker {
  private failures = 0
  private pausedUntil = 0
  private readonly threshold: number
  private readonly pauseMs: number
  constructor(threshold = 3, pauseMs = 60000) {
    this.threshold = threshold
    this.pauseMs = pauseMs
  }
  recordSuccess(): void {
    this.failures = 0
    this.pausedUntil = 0
  }
  /** Returns true when this failure tripped the pause. */
  recordFailure(now: number): boolean {
    this.failures++
    if (this.failures >= this.threshold) {
      this.pausedUntil = now + this.pauseMs
      return true
    }
    return false
  }
  isPaused(now: number): boolean {
    return now < this.pausedUntil
  }
  get pausedUntilMs(): number {
    return this.pausedUntil
  }
  get consecutive(): number {
    return this.failures
  }
}

/** Status-bar label for the completions feature (pt-PT, shown to the user). */
export function completionsStatusText(enabled: boolean, paused: boolean): string {
  if (!enabled) return "Sugestões: desligadas"
  return paused ? "Sugestões: pausadas" : "Sugestões: ligadas"
}
