/**
 * Pure logic for output styles and the custom status line (T70, no `vscode`
 * import, unit-tested in Node):
 *
 * - Built-in output styles (`default`, `concise`, `explanatory`, `learning`)
 *   and custom styles parsed from `.opencode/styles/*.md` files (frontmatter
 *   `name`/`description`, body = instructions). The instruction text of the
 *   built-ins is in English and always tells the model to keep answering in
 *   the user's language; labels/descriptions shown to the user are pt-PT.
 * - Persistence shapes: a per-session map (session id -> style id) kept in
 *   `workspaceState`, with the same cleaning rules as the other maps.
 * - Status line payload building (unknown values are `null`, never invented)
 *   and `git_branch` parsing from `.git/HEAD` content (the filesystem walk
 *   is `gitBranchOf` in `src/core/statusLineProcess.ts`). The status line process part
 *   (spawn/timeout/kill, stdout cap, environment filtering, ANSI stripping)
 *   lives in `src/core/statusLineProcess.ts`.
 *
 * Custom style bodies are capped at 20_000 characters. The file reading
 * itself (and the symlink-outside-workspace guard) lives in
 * `src/outputStyle.ts`; this module only works on strings.
 */

/** Maximum length of a style body sent as `system` (characters). */
export const STYLE_BODY_MAX = 20_000

/** Stable id of the default (no extra instructions) style. */
export const DEFAULT_STYLE_ID = "default"

/** Prefix of custom style ids: `custom:<file name>` (e.g. `custom:formal.md`). */
export const CUSTOM_STYLE_PREFIX = "custom:"

// ---------- built-in styles ----------

/** A style as listed to the user: stable id, pt-PT label and one-line description. */
export interface OutputStyleInfo {
  id: string
  /** pt-PT label shown in the QuickPick and the composer pill. */
  name: string
  /** One-line pt-PT description; empty when the style declares none. */
  description: string
}

/** A custom style file: listing info plus the (capped) instruction body. */
export interface CustomStyleFile extends OutputStyleInfo {
  /** File name inside `.opencode/styles/` (no path separators). */
  fileName: string
  /** Instruction body (frontmatter removed), capped at {@link STYLE_BODY_MAX}. */
  body: string
}

interface BuiltinStyle extends OutputStyleInfo {
  /** English instruction text sent as `system`; empty for the default style. */
  instruction: string
}

const KEEP_LANGUAGE = "Always keep answering in the language the user is writing in."

const BUILTIN_STYLES: readonly BuiltinStyle[] = [
  { id: "default", name: "Padrão", description: "Sem instruções extra de estilo", instruction: "" },
  {
    id: "concise",
    name: "Conciso",
    description: "Respostas curtas e diretas",
    instruction:
      "Answer as concisely as possible. Prefer short sentences and lists, omit filler and repetition, and focus only on what was asked. " +
      KEEP_LANGUAGE,
  },
  {
    id: "explanatory",
    name: "Explicativo",
    description: "Explica o raciocínio passo a passo",
    instruction:
      "Explain your reasoning step by step: explain the why behind decisions, mention the relevant concepts briefly, and anticipate follow-up questions. " +
      KEEP_LANGUAGE,
  },
  {
    id: "learning",
    name: "Aprendizagem",
    description: "Ensina conceitos enquanto avança",
    instruction:
      "Teach as you go: explain concepts before or alongside using them, suggest what to try next, and invite the user to reason along. " +
      KEEP_LANGUAGE,
  },
]

/** The built-in styles, in display order (defaults first). Fresh objects. */
export function builtinStyles(): OutputStyleInfo[] {
  return BUILTIN_STYLES.map((s) => ({ id: s.id, name: s.name, description: s.description }))
}

/** Instruction text of a built-in style by id; `""` for the default and unknown ids. */
export function builtinStyleInstruction(id: string): string {
  return BUILTIN_STYLES.find((s) => s.id === id)?.instruction ?? ""
}

/** `true` when `id` is the default style (or no style at all). */
export function isDefaultStyleID(id: unknown): boolean {
  return typeof id !== "string" || id.trim() === "" || id.trim() === DEFAULT_STYLE_ID
}

/** `true` when `id` names a custom style (`custom:<file name>`). */
export function isCustomStyleID(id: unknown): id is string {
  return (
    typeof id === "string" &&
    id.startsWith(CUSTOM_STYLE_PREFIX) &&
    id.length > CUSTOM_STYLE_PREFIX.length
  )
}

/**
 * File name of a custom style id (`custom:<file>`), or `undefined` when the
 * id is not custom or the name is unusable (empty, path separators).
 */
export function customStyleFileName(id: unknown): string | undefined {
  if (!isCustomStyleID(id)) return undefined
  const fileName = id.slice(CUSTOM_STYLE_PREFIX.length)
  if (!fileName || fileName.includes("/") || fileName.includes("\\")) return undefined
  return fileName
}

/**
 * Full catalogue: built-ins first (in their fixed order), then the custom
 * styles as given (the loader sorts them by name). Fresh objects.
 */
export function allOutputStyles(customs: readonly OutputStyleInfo[]): OutputStyleInfo[] {
  return [...builtinStyles(), ...customs.map((c) => ({ id: c.id, name: c.name, description: c.description }))]
}

/** Lowercase without diacritics, for accent/case-insensitive style lookup. */
function foldStyle(s: string): string {
  return s.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase()
}

/**
 * Finds a style by the text of `/output-style <nome>`: exact (folded) match
 * against the id, the label, and — for customs — the full `custom:<file>`
 * id and the file name with or without `.md`. No accents or case needed
 * (`"padrao"`, `"CONCISO"`, `"formal"` all work). `undefined` when nothing
 * matches or the query is empty.
 */
export function findOutputStyle(
  styles: readonly OutputStyleInfo[],
  query: unknown,
): OutputStyleInfo | undefined {
  if (typeof query !== "string") return undefined
  const q = foldStyle(query.trim())
  if (!q) return undefined
  return styles.find((s) => {
    if (foldStyle(s.id) === q || foldStyle(s.name) === q) return true
    const fileName = customStyleFileName(s.id)
    if (fileName) {
      if (foldStyle(fileName) === q) return true
      if (foldStyle(fileName.replace(/\.md$/i, "")) === q) return true
    }
    return false
  })
}

// ---------- text helpers ----------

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

/** Style body capped at {@link STYLE_BODY_MAX} chars, surrogate-safe. */
export function capStyleBody(body: unknown): string {
  if (typeof body !== "string") return ""
  return truncateChars(body, STYLE_BODY_MAX)
}

// ---------- custom style files (frontmatter + body) ----------

/** One-line cleaned text (trimmed, whitespace collapsed, capped); `""` when not text. */
function cleanMetaLine(v: unknown, max = 400): string {
  if (typeof v !== "string") return ""
  const s = v.trim().replace(/\s+/g, " ")
  return truncateChars(s, max)
}

function unquote(value: string): string {
  const v = value.trim()
  if (v.length >= 2) {
    const first = v[0]
    const last = v[v.length - 1]
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
      return v.slice(1, -1).trim()
    }
  }
  return v
}

/**
 * Splits a style file into frontmatter metadata and body. Frontmatter only
 * counts when the file starts with a `---` line (optional BOM, CRLF ok) and
 * a later `---` line closes it; otherwise there is no frontmatter and the
 * whole content is the body. Only simple `key: value` lines are read
 * (values may be quoted).
 */
export function parseStyleFrontmatter(content: string): { meta: Record<string, string>; body: string } {
  const text = content.startsWith("﻿") ? content.slice(1) : content
  const lines = text.split(/\r\n|\r|\n/)
  if ((lines[0] ?? "").trim() !== "---") return { meta: {}, body: text }
  let close = -1
  for (let i = 1; i < lines.length; i++) {
    if (lines[i].trim() === "---") {
      close = i
      break
    }
  }
  if (close < 0) return { meta: {}, body: text }
  const meta: Record<string, string> = {}
  for (let i = 1; i < close; i++) {
    const m = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(lines[i])
    if (m) meta[m[1].toLowerCase()] = unquote(m[2])
  }
  return { meta, body: lines.slice(close + 1).join("\n") }
}

/**
 * Parses one `.opencode/styles/<file>.md` file: id `custom:<file name>`,
 * name from the frontmatter (`name`) or the file stem, description from the
 * frontmatter (`description`), body capped at {@link STYLE_BODY_MAX}.
 * The body is trimmed of surrounding whitespace.
 */
export function parseCustomStyleFile(fileName: string, content: unknown): CustomStyleFile {
  const text = typeof content === "string" ? content : ""
  const stem = fileName.replace(/\.md$/i, "")
  const { meta, body } = parseStyleFrontmatter(text)
  return {
    id: `${CUSTOM_STYLE_PREFIX}${fileName}`,
    name: cleanMetaLine(meta.name) || stem || fileName,
    description: cleanMetaLine(meta.description),
    fileName,
    body: capStyleBody(body.trim()),
  }
}

// ---------- per-session persistence ----------

/**
 * Cleans a persisted per-session style map (`session id -> style id`):
 * non-objects and arrays are `{}`; only non-empty trimmed string entries
 * survive (both key and value).
 */
export function cleanStyleBySession(raw: unknown): Record<string, string> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {}
  const out: Record<string, string> = {}
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    const k = key.trim()
    if (!k || typeof value !== "string") continue
    const v = value.trim()
    if (v) out[k] = v
  }
  return out
}

/** Saved style id of a session (exact key); `default` when there is none. */
export function styleIDForSession(map: unknown, sessionID: unknown): string {
  if (typeof sessionID !== "string" || !sessionID.trim()) return DEFAULT_STYLE_ID
  const saved = cleanStyleBySession(map)[sessionID.trim()]
  return saved && !isDefaultStyleID(saved) ? saved : DEFAULT_STYLE_ID
}

/** New map with the entry of `sessionID` removed (a deleted session keeps nothing). */
export function styleMapWithoutSession(
  map: unknown,
  sessionID: string,
): Record<string, string> {
  const next = cleanStyleBySession(map)
  const sid = typeof sessionID === "string" ? sessionID.trim() : ""
  if (sid) delete next[sid]
  return next
}

/** New map with `sessionID` pointing at `styleID` (entry removed for the default). */
export function styleMapWithStyle(
  map: unknown,
  sessionID: string,
  styleID: string,
): Record<string, string> {
  const next = cleanStyleBySession(map)
  const sid = sessionID.trim()
  const id = styleID.trim()
  if (!sid) return next
  if (!id || isDefaultStyleID(id)) delete next[sid]
  else next[sid] = id
  return next
}

/**
 * New map with the style of `fromSessionID` copied to `toSessionID` (a fork
 * keeps the source style). Without a source entry the target gets none.
 */
export function styleMapCopiedToFork(
  map: unknown,
  fromSessionID: string,
  toSessionID: string,
): Record<string, string> {
  const source = styleIDForSession(map, fromSessionID)
  return styleMapWithStyle(map, toSessionID, source)
}

// ---------- status line payload ----------

/** JSON payload sent on stdin to the status line command (T70). */
export interface StatusLinePayload {
  model: string | null
  agent: string | null
  mode: string | null
  session_id: string | null
  session_title: string | null
  context_percent: number | null
  cost: number | null
  cwd: string | null
  git_branch: string | null
}

/** Raw inputs for {@link buildStatusLinePayload}; every field is tolerated as unknown. */
export interface StatusLinePayloadInput {
  model?: unknown
  agent?: unknown
  mode?: unknown
  sessionID?: unknown
  sessionTitle?: unknown
  contextPercent?: unknown
  cost?: unknown
  cwd?: unknown
  gitBranch?: unknown
}

/** One-line cleaned string for the payload; `null` when absent/not text. */
function payloadString(v: unknown): string | null {
  if (typeof v !== "string") return null
  const s = v.trim().replace(/\s+/g, " ")
  if (!s) return null
  return truncateChars(s, 1000)
}

/** Rounded non-negative finite number; `null` when unknown/invalid. */
function payloadPercent(v: unknown): number | null {
  if (typeof v !== "number" || !Number.isFinite(v) || v < 0) return null
  return Math.round(v)
}

/** Non-negative finite number as-is; `null` when unknown/invalid. */
function payloadCost(v: unknown): number | null {
  if (typeof v !== "number" || !Number.isFinite(v) || v < 0) return null
  return v
}

/**
 * Builds the status line payload: strings are trimmed single-line text,
 * numbers must be finite and non-negative (`context_percent` rounded to an
 * integer), and every unknown value is `null` — never an invented one.
 */
export function buildStatusLinePayload(input: StatusLinePayloadInput): StatusLinePayload {
  return {
    model: payloadString(input.model),
    agent: payloadString(input.agent),
    mode: payloadString(input.mode),
    session_id: payloadString(input.sessionID),
    session_title: payloadString(input.sessionTitle),
    context_percent: payloadPercent(input.contextPercent),
    cost: payloadCost(input.cost),
    cwd: payloadString(input.cwd),
    git_branch: payloadString(input.gitBranch),
  }
}

/**
 * Branch name from `.git/HEAD` content: `ref: refs/heads/<branch>` gives
 * `<branch>` (slashes included). A detached HEAD (raw commit id) and any
 * unrecognised content give `undefined` (unknown, not a made-up branch).
 */
export function parseGitBranch(headContent: unknown): string | undefined {
  if (typeof headContent !== "string") return undefined
  const ref = headContent.trim().split(/\r?\n/)[0].trim()
  const m = /^ref:\s*refs\/heads\/(.+)$/.exec(ref)
  if (!m) return undefined
  const branch = m[1].trim()
  return branch ? branch : undefined
}

// The status-line process helpers (`statusLineEnv`, `stripAnsi`,
// `firstStatusLine`, the 120-char/64 KB caps) moved to
// `src/core/statusLineProcess.ts` (spawn/timeout/kill live there too).
