/**
 * Pure logic for path-scoped rules and quick memory (T66, no `vscode` import,
 * testable in Node): frontmatter parsing of rule files, glob matching,
 * rule selection against the context paths of a prompt, the "sent once per
 * session per rule" record, quick-memory detection (`#` composer messages),
 * memory bullet appending, rule file name validation and the
 * `instructions` merge for the project config.
 *
 * Rule files live in `.opencode/rules/*.md` (Claude Code `paths`) and
 * `.github/instructions/*.instructions.md` (Copilot `applyTo`). A rule with
 * globs is attached to a prompt (once per session) when a context path
 * matches; a rule without globs is always-on and is never attached as a
 * part — it is offered for `instructions` instead (see `src/memory.ts`).
 *
 * No YAML library: the frontmatter parser accepts only the flat
 * `paths:`/`applyTo:` keys, as a scalar, a comma list (commas inside braces
 * or quotes do not split), an inline `[a, b]` list or a `- item` block list,
 * with or without quotes. CRLF and a BOM are tolerated; a missing closing
 * `---` means there is no frontmatter at all.
 */
import { parseFileRef } from "./paths.ts"

/** Maximum characters of one rule body sent in a prompt. */
export const RULE_BODY_MAX_CHARS = 20_000
/** Maximum total characters of rule text sent in one prompt. */
export const RULES_TOTAL_MAX_CHARS = 60_000
/** Maximum glob length considered; longer patterns never match. */
export const MAX_GLOB_LENGTH = 500
/** Maximum number of brace expansions for one glob. */
export const MAX_BRACE_EXPANSIONS = 64
/** Maximum number of paths taken from the text of one prompt. */
export const MAX_MENTIONED_PATHS = 200

// ---------- frontmatter ----------

/** A parsed rule file: workspace-relative path, its globs and its body. */
export interface ParsedRule {
  /** Workspace-relative path with `/`, e.g. `.opencode/rules/testes.md`. */
  file: string
  globs: string[]
  /** Body without frontmatter (untrimmed, uncapped). */
  body: string
  hasFrontmatter: boolean
}

function stripBom(text: string): string {
  return text.startsWith("\uFEFF") ? text.slice(1) : text
}

/** Unquotes a YAML-ish scalar token (matching single/double quotes). */
function unquote(token: string): string {
  const t = token.trim()
  if (t.length >= 2 && t.startsWith('"') && t.endsWith('"')) {
    return t.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, "\\")
  }
  if (t.length >= 2 && t.startsWith("'") && t.endsWith("'")) {
    return t.slice(1, -1).replace(/''/g, "'")
  }
  return t
}

/**
 * Splits a comma list without splitting on commas inside braces `{...}` or
 * inside quotes. Used for `paths:`/`applyTo:` values and brace expansion.
 */
export function splitTopLevelCommas(value: string): string[] {
  const out: string[] = []
  let current = ""
  let depth = 0
  let quote: '"' | "'" | undefined
  for (let i = 0; i < value.length; i++) {
    const ch = value[i]
    if (quote !== undefined) {
      current += ch
      if (ch === quote && value[i - 1] !== "\\") quote = undefined
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      current += ch
    } else if (ch === "{") {
      depth++
      current += ch
    } else if (ch === "}") {
      if (depth > 0) depth--
      current += ch
    } else if (ch === "," && depth === 0) {
      out.push(current)
      current = ""
    } else {
      current += ch
    }
  }
  out.push(current)
  return out
}

function cleanGlobList(values: readonly string[]): string[] {
  const out: string[] = []
  for (const v of values) {
    const g = unquote(v).trim()
    if (g !== "") out.push(g)
  }
  return out
}

/** Parses one `paths:`/`applyTo:` value (scalar, comma list or `[a, b]`). */
function parseGlobValue(value: string): string[] {
  const v = value.trim()
  if (v === "") return []
  if (v.startsWith("[") && v.endsWith("]")) {
    return cleanGlobList(splitTopLevelCommas(v.slice(1, -1)))
  }
  return cleanGlobList(splitTopLevelCommas(v))
}

/**
 * Parses the flat frontmatter of a rule file and returns its globs (`paths`
 * and `applyTo` together, in declaration order, duplicates kept once) and
 * the body without frontmatter. A BOM and CRLF are tolerated. Without an
 * opening `---` on the first line, or without a closing `---`, there is no
 * frontmatter: globs are `[]` and the body is the whole text.
 */
export function parseRuleFrontmatter(content: unknown): { globs: string[]; body: string; hasFrontmatter: boolean } {
  const text = stripBom(typeof content === "string" ? content : "")
  const lines = text.split(/\r\n|\n|\r/)
  if (lines.length === 0 || lines[0].trimEnd() !== "---") {
    return { globs: [], body: text, hasFrontmatter: false }
  }
  let close = -1
  for (let i = 1; i < lines.length; i++) {
    if (lines[i].trimEnd() === "---") {
      close = i
      break
    }
  }
  if (close < 0) return { globs: [], body: text, hasFrontmatter: false }

  const globs: string[] = []
  const seen = new Set<string>()
  const pushAll = (items: string[]): void => {
    for (const g of items) {
      if (!seen.has(g)) {
        seen.add(g)
        globs.push(g)
      }
    }
  }
  let i = 1
  while (i < close) {
    const line = lines[i]
    const m = /^\s*([A-Za-z][A-Za-z0-9_-]*)\s*:\s*(.*)$/.exec(line)
    if (!m) {
      i++
      continue
    }
    const key = m[1].toLowerCase()
    const rest = m[2]
    if (key !== "paths" && key !== "applyto") {
      // Skip this key's block list, if any, so its items are not re-read.
      i++
      while (i < close && /^\s*-\s/.test(lines[i])) i++
      continue
    }
    if (rest.trim() === "") {
      // Block list: following `- item` lines.
      i++
      const items: string[] = []
      while (i < close) {
        const item = /^\s*-\s+(.*)$/.exec(lines[i]) ?? /^\s*-\s*$/.exec(lines[i])
        if (!item) break
        items.push(unquoteListItem(item[1] ?? ""))
        i++
      }
      pushAll(cleanGlobList(items))
      continue
    }
    pushAll(parseGlobValue(rest))
    i++
  }
  return { globs, body: lines.slice(close + 1).join("\n"), hasFrontmatter: true }
}

/** Parses a whole rule file at the given workspace-relative path. */
export function parseRuleFile(file: string, content: unknown): ParsedRule {
  const parsed = parseRuleFrontmatter(content)
  return { file, globs: parsed.globs, body: parsed.body, hasFrontmatter: parsed.hasFrontmatter }
}

/** Escapes a glob for a double-quoted YAML scalar (`"` and `\` escaped). */
function quoteGlob(glob: string): string {
  return `"${glob.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`
}

/**
 * Parses one block-list item back: a double-quoted item is unescaped
 * (`\"` and `\\`); anything else is unquoted as before. The template writes
 * every glob double-quoted, so this is what makes the round-trip exact.
 */
function unquoteListItem(token: string): string {
  const t = token.trim()
  if (t.length >= 2 && t.startsWith('"') && t.endsWith('"')) {
    return t.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, "\\")
  }
  if (t.length >= 2 && t.startsWith("'") && t.endsWith("'")) {
    return t.slice(1, -1).replace(/''/g, "'")
  }
  return t
}

/**
 * Template for a new rule file from the globs typed by the user (may be
 * empty). Each glob is written in double quotes: unquoted `- *.ts` or
 * `- {a,b}` is not valid plain YAML for other tools. The parser reads its
 * own template back (round-trip test).
 */
export function ruleFileTemplate(globsInput: unknown): string {
  const raw = typeof globsInput === "string" ? globsInput : ""
  const globs = cleanGlobList(splitTopLevelCommas(raw))
  const fm =
    globs.length > 0
      ? ["---", "paths:", ...globs.map((g) => `  - ${quoteGlob(g)}`), "---"]
      : ["---", "paths:", "---"]
  return [...fm, "", "- Escreve aqui as regras para estes ficheiros.", ""].join("\n")
}

// ---------- glob matching ----------

/** Normalizes a glob or a candidate path to `/` separators without `./` or leading `/`. */
export function normalizeGlobPath(value: unknown): string {
  if (typeof value !== "string") return ""
  let s = value.trim().replace(/\\/g, "/")
  while (s.startsWith("./")) s = s.slice(2)
  s = s.replace(/^\/+/, "")
  s = s.replace(/\/+$/, "")
  return s.replace(/\/{2,}/g, "/")
}

/** Finds the first top-level `{...}` group; returns its span and alternatives. */
function firstBraceGroup(pattern: string): { start: number; end: number; alternatives: string[] } | undefined {
  let depth = 0
  let start = -1
  let quote: '"' | "'" | undefined
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]
    if (quote !== undefined) {
      if (ch === quote) quote = undefined
      continue
    }
    if (ch === '"' || ch === "'") quote = ch
    else if (ch === "{") {
      if (depth === 0) start = i
      depth++
    } else if (ch === "}" && depth > 0) {
      depth--
      if (depth === 0 && start >= 0) {
        return {
          start,
          end: i,
          alternatives: splitTopLevelCommas(pattern.slice(start + 1, i)),
        }
      }
    }
  }
  return undefined
}

/**
 * Expands brace groups (nested included) into concrete patterns. The total
 * expansion is capped at `MAX_BRACE_EXPANSIONS` and each result at
 * `MAX_GLOB_LENGTH` characters, so a hostile pattern cannot blow up
 * exponentially; past the cap the expansion stops growing.
 */
export function expandBraces(pattern: string): string[] {
  if (typeof pattern !== "string" || pattern.length > MAX_GLOB_LENGTH) return []
  const out: string[] = []
  const visit = (current: string): void => {
    if (out.length >= MAX_BRACE_EXPANSIONS) return
    const group = firstBraceGroup(current)
    if (!group) {
      out.push(current)
      return
    }
    for (const alt of group.alternatives) {
      if (out.length >= MAX_BRACE_EXPANSIONS) return
      const combined = current.slice(0, group.start) + alt + current.slice(group.end + 1)
      if (combined.length > MAX_GLOB_LENGTH) continue
      visit(combined)
    }
  }
  visit(pattern)
  return out
}

/**
 * Matches one path segment (no `/`) against a pattern segment with `*`/`?`,
 * iteratively with the last-star backtrack (two pointers, O(len(pattern) ×
 * len(candidate)) worst case, no regex): a regex built with one `[^/]*` per
 * `*` backtracks exponentially on a pattern like `*a*a*a*…*b` against a long
 * run of `a`s and would block the extension host for minutes.
 */
function segmentMatches(patternSegment: string, candidateSegment: string, caseInsensitive: boolean): boolean {
  const p = caseInsensitive ? patternSegment.toLowerCase() : patternSegment
  const s = caseInsensitive ? candidateSegment.toLowerCase() : candidateSegment
  let pi = 0
  let si = 0
  let star = -1
  let starSi = 0
  while (si < s.length) {
    if (pi < p.length && p[pi] === "*") {
      star = pi++
      starSi = si
    } else if (pi < p.length && (p[pi] === "?" || p[pi] === s[si])) {
      pi++
      si++
    } else if (star !== -1) {
      pi = star + 1
      si = ++starSi
    } else {
      return false
    }
  }
  while (pi < p.length && p[pi] === "*") pi++
  return pi === p.length
}

/**
 * Matches one expanded (brace-free) glob against a workspace-relative path,
 * segment by segment with memoised recursion, so `**` cannot go exponential.
 * `**` as a whole segment matches zero or more directories, which makes a
 * leading double-star match `a.ts` at the root and a bare `**` match any
 * file. A `*`/`?` inside a segment never crosses `/`.
 */
function matchExpanded(pattern: string, candidate: string, caseInsensitive: boolean): boolean {
  const pSegs = pattern === "" ? [] : pattern.split("/").filter((s) => s !== "")
  const cSegs = candidate === "" ? [] : candidate.split("/").filter((s) => s !== "")
  const memo = new Map<string, boolean>()
  const visit = (pi: number, ci: number): boolean => {
    const key = `${pi}:${ci}`
    const hit = memo.get(key)
    if (hit !== undefined) return hit
    let result: boolean
    if (pi === pSegs.length) {
      result = ci === cSegs.length
    } else if (pSegs[pi] === "**") {
      result = visit(pi + 1, ci) || (ci < cSegs.length && visit(pi, ci + 1))
    } else if (ci >= cSegs.length) {
      result = false
    } else {
      result = segmentMatches(pSegs[pi], cSegs[ci], caseInsensitive) && visit(pi + 1, ci + 1)
    }
    memo.set(key, result)
    return result
  }
  return visit(0, 0)
}

/**
 * Matches a glob (with `*`, `**`, `?` and braces) against a
 * workspace-relative candidate path (`/` separators). Braces are expanded
 * under the caps of `expandBraces`; overlong patterns never match.
 * `caseInsensitive` is for Windows, where path casing is not significant.
 */
export function matchGlob(pattern: unknown, candidate: unknown, caseInsensitive = false): boolean {
  if (typeof pattern !== "string" || typeof candidate !== "string") return false
  const pat = normalizeGlobPath(pattern)
  const cand = normalizeGlobPath(candidate)
  if (pat === "" || pat.length > MAX_GLOB_LENGTH || cand === "") return false
  for (const expanded of expandBraces(pat)) {
    if (matchExpanded(expanded, cand, caseInsensitive)) return true
  }
  return false
}

/** `true` when any glob matches the candidate path. */
export function globMatchesAny(
  globs: readonly string[],
  candidate: unknown,
  caseInsensitive = false,
): boolean {
  return globs.some((g) => matchGlob(g, candidate, caseInsensitive))
}

// ---------- context paths ----------

function dedupePreserving(values: readonly string[]): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const v of values) {
    if (v !== "" && !seen.has(v)) {
      seen.add(v)
      out.push(v)
    }
  }
  return out
}

/** The path of a chip label (`src/a.ts#L10-20`, `src/a.ts · nome`…), or `""`. */
function pathFromLabel(label: unknown): string {
  if (typeof label !== "string") return ""
  const first = label.split(" · ")[0].trim()
  return normalizeGlobPath(parseFileRef(first).path)
}

/**
 * Context paths from the chips of a prompt entry: file, selection, symbol
 * and folder chips contribute their path (lines/`#L..` stripped). Image,
 * terminal, problems and URL chips are not paths.
 */
export function chipContextPaths(chips: readonly { kind?: unknown; label?: unknown }[] | undefined | null): string[] {
  if (!Array.isArray(chips)) return []
  const out: string[] = []
  for (const chip of chips) {
    if (!chip) continue
    if (chip.kind === "file" || chip.kind === "selection" || chip.kind === "symbol" || chip.kind === "folder") {
      out.push(pathFromLabel(chip.label))
    }
  }
  return dedupePreserving(out)
}

/**
 * Context paths from prompt parts: file parts contribute their `filename`;
 * text parts contribute the path of a leading `@ref` (selection/symbol
 * companions start with `@path#L…`).
 */
export function partContextPaths(
  parts: readonly { type?: unknown; filename?: unknown; text?: unknown }[] | undefined | null,
): string[] {
  if (!Array.isArray(parts)) return []
  const out: string[] = []
  for (const part of parts) {
    if (!part) continue
    if (part.type === "file" && typeof part.filename === "string") {
      out.push(normalizeGlobPath(parseFileRef(part.filename).path))
    } else if (part.type === "text" && typeof part.text === "string") {
      const firstLine = part.text.trimStart().split(/\r\n|\n|\r/)[0]?.trim() ?? ""
      if (firstLine.startsWith("@")) {
        const token = firstLine.split(/\s+/)[0]
        out.push(normalizeGlobPath(parseFileRef(token).path))
      }
    }
  }
  return dedupePreserving(out)
}

/**
 * Candidate file paths mentioned in free text: `@path` mentions and plain
 * relative (or absolute) paths with a `/` or a file extension. Line suffixes
 * (`#L10-20`, `:42`) are stripped. Existence in the workspace is the
 * caller's check — this only extracts candidates. A POSIX absolute path
 * keeps its leading `/` here (`/src/a.ts`): the caller makes it relative to
 * the workspace folder with its own resolver.
 */
export function mentionedPaths(text: unknown): string[] {
  if (typeof text !== "string" || text === "") return []
  const tokens = text.match(/@?[^\s"'`<>[\](){}|]+/g) ?? []
  const out: string[] = []
  for (const rawToken of tokens) {
    let token = rawToken.replace(/[.,;:!?]+$/, "")
    if (token.startsWith("@")) token = token.slice(1)
    if (token === "" || token.includes("://")) continue
    // An `@` in the middle is an email-like word, not a path mention.
    if (token.includes("@")) continue
    const candidate = parseFileRef(token).path.replace(/\\/g, "/")
    const hasSlash = candidate.includes("/")
    const hasExtension = /\.[A-Za-z0-9]{1,12}$/.test(candidate)
    if (!hasSlash && !hasExtension) continue
    if (/^[A-Za-z0-9_.-]+$/.test(candidate) && !hasExtension) continue
    // Normalise slashes but keep a leading `/` (absolute POSIX path): the
    // caller resolves it against the workspace folder.
    out.push(
      candidate
        .replace(/\/{2,}/g, "/")
        .replace(/\/+$/, "")
        .replace(/^\.\//, ""),
    )
  }
  // Each candidate costs a disk check in the caller: a pasted log has thousands.
  return dedupePreserving(out).slice(0, MAX_MENTIONED_PATHS)
}

// ---------- selection, caps and the sent-once record ----------

/** A rule chosen for one prompt, with its body capped and hashed. */
export interface SelectedRule {
  file: string
  body: string
  hash: string
}

/** Caps one rule body at `RULE_BODY_MAX_CHARS` characters. */
export function capRuleBody(body: unknown, max = RULE_BODY_MAX_CHARS): string {
  const text = typeof body === "string" ? body : ""
  return text.length > max ? text.slice(0, max) : text
}

/** Stable short hash of a rule body (FNV-1a + length), for change detection. */
export function ruleContentHash(body: unknown): string {
  const text = typeof body === "string" ? body : ""
  let hash = 0x811c9dc5
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  return `${text.length.toString(36)}:${hash.toString(16)}`
}

/** The synthetic text part of one rule: `Regras: <file>\n\n<body>`. */
export function rulePartText(rule: { file: string; body: string }): string {
  return `Regras: ${rule.file}\n\n${capRuleBody(rule.body.trim())}`
}

/**
 * Chooses the rules to attach to a prompt: path-scoped rules (globs present)
 * matching at least one context path, in input order, skipping ones already
 * sent in this session with the same content (`alreadySent`), capped per
 * body and in total (`RULES_TOTAL_MAX_CHARS`, header included). Rules
 * without globs are always-on and never selected.
 */
export function selectRulesForPrompt(
  rules: readonly ParsedRule[],
  contextPaths: readonly string[],
  opts?: {
    caseInsensitive?: boolean
    alreadySent?: ReadonlyMap<string, string>
    totalMaxChars?: number
  },
): SelectedRule[] {
  const caseInsensitive = opts?.caseInsensitive === true
  const totalMax = opts?.totalMaxChars ?? RULES_TOTAL_MAX_CHARS
  const alreadySent = opts?.alreadySent
  const context = dedupePreserving(
    (contextPaths ?? []).map((p) => normalizeGlobPath(p)),
  ).filter((p) => p !== "")
  const selected: SelectedRule[] = []
  const seenFiles = new Set<string>()
  let total = 0
  for (const rule of rules ?? []) {
    if (!rule || typeof rule.file !== "string" || rule.file === "" || seenFiles.has(rule.file)) continue
    seenFiles.add(rule.file)
    if (!Array.isArray(rule.globs) || rule.globs.length === 0) continue
    if (!context.some((c) => globMatchesAny(rule.globs, c, caseInsensitive))) continue
    const body = capRuleBody(typeof rule.body === "string" ? rule.body.trim() : "")
    if (body === "") continue
    const hash = ruleContentHash(body)
    if (alreadySent?.get(rule.file) === hash) continue
    const partLength = rulePartText({ file: rule.file, body }).length
    if (total + partLength > totalMax) continue
    total += partLength
    selected.push({ file: rule.file, body, hash })
  }
  return selected
}

/**
 * Inserts rule texts as synthetic text parts between the chip parts and the
 * user text part (the last part whose text equals `userText`), or at the end
 * when there is no user text part. The input array is never mutated.
 */
export function withRuleParts<P extends { type: string; text?: unknown }>(
  parts: readonly P[],
  ruleTexts: readonly string[],
  userText: string,
): Array<P | { type: "text"; text: string; synthetic: true }> {
  const ruleParts = (ruleTexts ?? [])
    .filter((t) => typeof t === "string" && t !== "")
    .map((text) => ({ type: "text" as const, text, synthetic: true as const }))
  const base = [...(parts ?? [])]
  if (ruleParts.length === 0) return base
  let index = base.length
  if (typeof userText === "string" && userText !== "") {
    for (let i = base.length - 1; i >= 0; i--) {
      const part = base[i] as { type?: unknown; text?: unknown }
      if (part?.type === "text" && part.text === userText) {
        index = i
        break
      }
    }
  }
  // Agreed order: chips, rules, hook context (T62, the synthetic text parts
  // right before the user text), user text.
  while (index > 0) {
    const previous = base[index - 1] as { type?: unknown; synthetic?: unknown }
    if (previous?.type !== "text" || previous.synthetic !== true) break
    index--
  }
  return [...base.slice(0, index), ...ruleParts, ...base.slice(index)]
}

/**
 * "Once per session per rule" record (T66): per session id, file -> content
 * hash. A rule is recorded only after the server accepts the prompt (the
 * caller records then); `clear` drops a session's record (revert /
 * edit-and-resend / compaction), so the rule text is sent again when it
 * matches anew. A changed body hashes differently and is sent again.
 */
export class RuleSendTracker {
  private readonly bySession = new Map<string, Map<string, string>>()

  /** Snapshot of what was already sent in a session (file -> hash). */
  sentFor(sessionID: string): ReadonlyMap<string, string> {
    return this.bySession.get(sessionID) ?? new Map()
  }

  /** Files already sent in a session, sorted (for tests/diagnostics). */
  sentFiles(sessionID: string): string[] {
    const sent = this.bySession.get(sessionID)
    return sent ? [...sent.keys()].sort() : []
  }

  /** Records rules as sent in a session (after the server accepted them). */
  record(sessionID: string, entries: readonly { file: string; hash: string }[]): void {
    if (typeof sessionID !== "string" || sessionID === "") return
    let sent = this.bySession.get(sessionID)
    if (!sent) {
      sent = new Map()
      this.bySession.set(sessionID, sent)
    }
    for (const entry of entries ?? []) {
      if (entry && typeof entry.file === "string" && entry.file !== "" && typeof entry.hash === "string") {
        sent.set(entry.file, entry.hash)
      }
    }
  }

  /** Drops a session's record (revert, edit-and-resend, compaction). */
  clear(sessionID: string): void {
    if (typeof sessionID === "string") this.bySession.delete(sessionID)
  }
}

// ---------- quick memory (`#` composer messages) ----------

/** Result of `parseQuickMemory`: a memory note to save, or a normal message. */
export type QuickMemoryParse =
  | { kind: "memory"; text: string }
  | { kind: "normal" }

/**
 * Decides whether a composer message is a quick-memory note (T66, Claude
 * Code `#`): a single line starting with `#`, except `#` followed by a digit
 * (`#123`), `##` (Markdown heading), a lone `#`, and multi-line messages —
 * those are all normal messages. The note text is what follows the `#`,
 * trimmed; an empty note is a normal message.
 */
export function parseQuickMemory(text: unknown): QuickMemoryParse {
  if (typeof text !== "string") return { kind: "normal" }
  if (/[\r\n]/.test(text)) return { kind: "normal" }
  const trimmed = text.trimStart()
  if (!trimmed.startsWith("#")) return { kind: "normal" }
  const second = trimmed.charAt(1)
  if (second === "" || second === "#" || (second >= "0" && second <= "9")) return { kind: "normal" }
  const note = trimmed.slice(1).trim()
  if (note === "") return { kind: "normal" }
  return { kind: "memory", text: note }
}

/**
 * Text to append for one quick-memory note: only the bytes the caller must
 * append to the file (never the whole file again). The newline convention
 * is read from the existing bytes (CRLF when the file contains CRLF, LF
 * otherwise) and a missing final newline is supplied before the bullet.
 * Empty/short existing input starts a fresh one-line file. Invalid bytes
 * are irrelevant here — this helper is fed the raw bytes and only looks at
 * whether they contain a CRLF and whether they end with a newline, so an
 * append-only write never re-encodes (and never corrupts) the file.
 */
export function appendMemoryBullet(existingBytes: unknown, text: unknown): string {
  const note = typeof text === "string" ? text.trim() : ""
  if (note === "") return ""
  let bytes: Buffer | Uint8Array | undefined
  if (Buffer.isBuffer(existingBytes) || existingBytes instanceof Uint8Array) {
    bytes = existingBytes
  }
  const isEmpty = bytes === undefined || bytes.length === 0
  const buf =
    bytes !== undefined
      ? Buffer.isBuffer(bytes)
        ? bytes
        : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
      : Buffer.alloc(0)
  const hasCrlf = buf.includes(0x0d)
  const newline = hasCrlf ? "\r\n" : "\n"
  const bullet = `- ${note}${newline}`
  if (isEmpty) return bullet
  if (buf[buf.length - 1] === 0x0a) return bullet
  return `${newline}${bullet}`
}

// ---------- rule file names ----------

const WINDOWS_RESERVED = new Set([
  "con", "prn", "aux", "nul",
  "com1", "com2", "com3", "com4", "com5", "com6", "com7", "com8", "com9",
  "lpt1", "lpt2", "lpt3", "lpt4", "lpt5", "lpt6", "lpt7", "lpt8", "lpt9",
])

/**
 * Cleans a new rule file name: trimmed, a trailing `.md` removed (the
 * extension adds it). `undefined` when unusable — empty, path separators,
 * `..`, illegal/control characters, or a Windows reserved name (also as the
 * stem before a dot, e.g. `con.md`). See `ruleFileNameError` for pt-PT text.
 */
export function cleanRuleFileName(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined
  let name = value.trim()
  if (/\.md$/i.test(name)) name = name.slice(0, -3).trim()
  if (name === "" || name === "." || name === "..") return undefined
  if (name.includes("..")) return undefined
  if (/[/\\]/.test(name)) return undefined
  // `:` is refused: on Windows `a:b` writes to an alternate data stream.
  // eslint-disable-next-line no-control-regex
  if (/[<>"|:?*\x00-\x1f\x7f]/.test(name)) return undefined
  if (name.endsWith(".") || name.endsWith(" ")) return undefined
  const stem = name.split(".")[0].toLowerCase()
  if (WINDOWS_RESERVED.has(stem)) return undefined
  if (name.length > 100) return undefined
  return name
}

/** Pt-PT validation message for a rule file name, or `undefined` when valid. */
export function ruleFileNameError(value: unknown): string | undefined {
  if (typeof value !== "string" || value.trim() === "") return "Indica um nome para o ficheiro de regra."
  if (cleanRuleFileName(value) !== undefined) return undefined
  return "O nome não pode ter barras nem «..», nem caracteres inválidos, nem ser um nome reservado do Windows (CON, PRN, AUX, NUL, COM1–9, LPT1–9)."
}

// ---------- project config `instructions` ----------

function asRecord(v: unknown): Record<string, unknown> | undefined {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined
}

/** The `instructions` entries of a server/project config object (strings only). */
export function instructionsOf(config: unknown): string[] {
  const raw = asRecord(config)?.instructions
  if (!Array.isArray(raw)) return []
  return raw.filter((v): v is string => typeof v === "string" && v.trim() !== "")
}

/** `true` when the config's `instructions` already contains `entry` (exact, trimmed). */
export function hasInstruction(config: unknown, entry: string): boolean {
  const wanted = typeof entry === "string" ? entry.trim() : ""
  if (wanted === "") return false
  return instructionsOf(config).some((e) => e.trim() === wanted)
}

/**
 * `true` when an `instructions` entry also covers a rule file: the entry
 * matches the rule path either exactly or as a glob (`.opencode/rules/*.md`
 * loads every rule there), with `./` removed. Used both for the project
 * config and for the server's `Config.instructions`.
 */
export function instructionCoversRule(
  entries: readonly string[] | undefined | null,
  ruleFile: string,
  caseInsensitive = false,
): boolean {
  const wanted = typeof ruleFile === "string" ? ruleFile.trim() : ""
  if (wanted === "") return false
  for (const entry of entries ?? []) {
    if (typeof entry !== "string") continue
    const trimmed = entry.trim()
    if (trimmed === "") continue
    if (trimmed === wanted) return true
    if (matchGlob(trimmed.replace(/^\.\//, ""), wanted.replace(/^\.\//, ""), caseInsensitive)) return true
  }
  return false
}

/** `true` when any of the server's `Config.instructions` entries covers the rule. */
export function serverInstructionsCoverRule(
  config: unknown,
  ruleFile: string,
  caseInsensitive = false,
): boolean {
  return instructionCoversRule(instructionsOf(config), ruleFile, caseInsensitive)
}

/**
 * Merges one entry into a config object's `instructions` array, preserving
 * every other key. An existing string value is wrapped; a non-array,
 * non-string value is replaced. Duplicates are not added.
 */
export function mergeInstructionIntoConfig(existing: unknown, entry: string): Record<string, unknown> {
  const base = asRecord(existing) ?? {}
  const wanted = typeof entry === "string" ? entry.trim() : ""
  if (wanted === "") return { ...base }
  const current = base.instructions
  let list: string[]
  if (Array.isArray(current)) {
    list = current.filter((v): v is string => typeof v === "string")
  } else if (typeof current === "string" && current.trim() !== "") {
    list = [current]
  } else {
    list = []
  }
  if (!list.some((e) => e.trim() === wanted)) list.push(wanted)
  return { ...base, instructions: list }
}
