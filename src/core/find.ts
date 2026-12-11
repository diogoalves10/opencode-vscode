/**
 * Pure matching for the conversation find bar (T49, no `vscode` import,
 * Node-testable).
 *
 * `findMatches` works over plain texts (one string per searchable block —
 * a user bubble, an assistant text, a tool row…) and returns the ranges
 * to highlight, tagged with the index of the text they came from.
 * Options: `caseSensitive`, `wholeWord` and `regex`. An invalid regex is
 * reported as `{ valid: false, hint }` (pt-PT) instead of throwing; an
 * empty/whitespace-only query simply has no matches (a regex query of
 * spaces alone is still a query — `regex` searches the raw text).
 *
 * The webview (`media/chat.js`, plain JS without imports) keeps its own
 * copy of this matcher, as it does for the tool labels; keep them
 * consistent.
 */

/** Options of the find bar toggles (T49). */
export interface FindOptions {
  caseSensitive: boolean
  wholeWord: boolean
  regex: boolean
}

/** One match: which text it belongs to and its `[start, end)` range. */
export interface FindMatch {
  index: number
  start: number
  end: number
}

/** Result of `findMatches`: ranges, or the invalid-regex hint (pt-PT). */
export interface FindResult {
  matches: FindMatch[]
  /** Present only when the regex does not compile. */
  hint?: string
}

/** pt-PT hint shown for an invalid regex (never throws). */
export const FIND_INVALID_REGEX_HINT = "Expressão regular inválida."

function isWordChar(ch: string): boolean {
  return /[\p{L}\p{N}_]/u.test(ch)
}

/** A match is whole-word when bounded by non-word chars (or text edges). */
function isWholeWord(text: string, start: number, end: number): boolean {
  if (start > 0 && isWordChar(text[start - 1])) return false
  if (end < text.length && isWordChar(text[end])) return false
  return true
}

function literalMatches(text: string, query: string, flags: string): FindMatch[] {
  const out: FindMatch[] = []
  let from = 0
  while (from < text.length) {
    const at = text.indexOf(query, from)
    if (at < 0) break
    out.push({ index: 0, start: at, end: at + query.length })
    from = at + query.length
    void flags
  }
  return out
}

/**
 * Matches of `query` in every text, in order. Non-string texts count as
 * empty. Literal mode is case-insensitive unless `caseSensitive`; whole
 * word only keeps matches bounded by non-word characters; regex mode
 * compiles the query as-is (with `g`, plus `i` without `caseSensitive`)
 * and an invalid pattern yields `{ matches: [], hint }` instead of
 * throwing. Empty matches from a regex (zero-width) are skipped so the
 * scan always advances.
 */
export function findMatches(
  texts: readonly unknown[],
  query: unknown,
  options?: Partial<FindOptions>,
): FindResult {
  if (typeof query !== "string") return { matches: [] }
  const caseSensitive = options?.caseSensitive === true
  const wholeWord = options?.wholeWord === true
  const regex = options?.regex === true
  if (!regex && query.trim() === "") return { matches: [] }
  if (regex && query === "") return { matches: [] }

  const matches: FindMatch[] = []
  if (regex) {
    let re: RegExp
    try {
      re = new RegExp(query, caseSensitive ? "g" : "gi")
    } catch {
      return { matches: [], hint: FIND_INVALID_REGEX_HINT }
    }
    texts.forEach((raw, index) => {
      if (typeof raw !== "string" || raw === "") return
      re.lastIndex = 0
      let m: RegExpExecArray | null
      while ((m = re.exec(raw)) !== null) {
        const start = m.index
        const end = start + m[0].length
        if (end > start && (!wholeWord || isWholeWord(raw, start, end))) {
          matches.push({ index, start, end })
        }
        if (m[0].length === 0) re.lastIndex++
      }
    })
    return { matches }
  }

  const needle = caseSensitive ? query : query.toLowerCase()
  texts.forEach((raw, index) => {
    if (typeof raw !== "string" || raw === "") return
    const hay = caseSensitive ? raw : raw.toLowerCase()
    for (const hit of literalMatches(hay, needle, "")) {
      if (wholeWord && !isWholeWord(raw, hit.start, hit.end)) continue
      matches.push({ index, start: hit.start, end: hit.end })
    }
  })
  return { matches }
}

/**
 * Next/previous current index with wrap-around: `current` is the index of
 * the active match (`-1` when none is active yet). Forward from `-1`
 * lands on `0`; backward from `-1` or `0` lands on the last. With no
 * matches both directions stay at `-1`.
 */
export function nextMatchIndex(current: number, total: number): number {
  if (!Number.isFinite(total) || total <= 0) return -1
  const cur = Number.isFinite(current) ? Math.floor(current) : -1
  if (cur < 0) return 0
  return (cur + 1) % total
}

export function previousMatchIndex(current: number, total: number): number {
  if (!Number.isFinite(total) || total <= 0) return -1
  const cur = Number.isFinite(current) ? Math.floor(current) : -1
  if (cur <= 0) return total - 1
  return cur - 1
}

/** Counter label of the find bar, e.g. `3 de 12` (pt-PT); empty query → `0 de 0`. */
export function formatFindCounter(current: number, total: number): string {
  const t = Number.isFinite(total) && total > 0 ? Math.floor(total) : 0
  if (t === 0) return "0 de 0"
  const c = Number.isFinite(current) ? Math.floor(current) + 1 : 1
  return `${Math.min(Math.max(c, 1), t)} de ${t}`
}

// ---------- prompt / code-block navigation (T49) ----------

/**
 * Index of the prompt (user message) before/after `current` in a list of
 * prompt positions (their order in the transcript). Wraps around; with a
 * single prompt it stays put. `current = -1` (nothing focused yet):
 * previous goes to the last, next to the first. No prompts → `-1`.
 */
export function stepPromptIndex(current: number, total: number, direction: 1 | -1): number {
  if (!Number.isFinite(total) || total <= 0) return -1
  const t = Math.floor(total)
  const cur = Number.isFinite(current) ? Math.floor(current) : -1
  if (direction === 1) {
    if (cur < 0) return 0
    return (cur + 1) % t
  }
  if (cur <= 0) return t - 1
  return cur - 1
}

/** Same stepping for code blocks (`previousCodeBlock` / `nextCodeBlock`). */
export const stepCodeBlockIndex = stepPromptIndex

/**
 * Which prompt is "current" for navigation: the last prompt at or above
 * the reference position (`refIndex` is where the viewport/focus is in
 * the same ordered list of anchors — prompts and matches share the
 * transcript order), or `-1` when the reference is above the first.
 * The webview resolves anchors to elements first; this keeps the pure
 * rule (wrap-around steps) testable.
 */
export function currentPromptIndexAtOrAbove(anchorPositions: readonly number[], ref: number): number {
  let current = -1
  for (let i = 0; i < anchorPositions.length; i++) {
    if (anchorPositions[i] <= ref) current = i
    else break
  }
  return current
}
