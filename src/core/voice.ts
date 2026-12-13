/**
 * Pure voice helpers (T71, no `vscode` import, Node-testable):
 *
 * - speech text extraction from Markdown (`speechTextFromMarkdown`):
 *   code blocks are dropped entirely, inline code keeps its text without
 *   the backticks, links keep their text (URLs never spoken), heading,
 *   list and table marks and HTML tags are removed, whitespace collapses
 *   to single spaces. `turnSpeechText` applies it to the `text` parts of
 *   an assistant turn (reasoning and tools never enter).
 * - chunking (`speechChunks`): `speechSynthesis` stops on very long
 *   texts, so a turn is read in chunks of at most 200 characters, packed
 *   at sentence ends when possible.
 * - voice choice (`pickSpeechVoice`): pt-PT first, then pt, then the
 *   system default.
 * - dictation silence detection (`dictationShouldStop`): 2 s without
 *   text changes counted from the first dictated text, 15 s when
 *   nothing was said yet. The VS Code side (`src/voice.ts`) owns the
 *   commands, timers and document; this module only decides.
 * - the dictated-text insertion rule (`dictatedInsertion`).
 *
 * The webview (`media/chat.js`, plain JS without imports) keeps its own
 * copy of `speechTextFromMarkdown`, `speechChunks`, `pickSpeechVoice`
 * and `dictatedInsertion`, as it does for the other core helpers; keep
 * them consistent.
 */

/** VS Code Speech extension id (T71 dictation engine). */
export const SPEECH_EXTENSION_ID = "ms-vscode.vscode-speech"

/** Editor dictation commands of VS Code (provided by the Speech extension). */
export const DICTATION_START_COMMAND = "workbench.action.editorDictation.start"
export const DICTATION_STOP_COMMAND = "workbench.action.editorDictation.stop"

/** Maximum length of one `speechSynthesis` chunk (characters). */
export const SPEECH_CHUNK_MAX = 200

/** Silence after the first dictated text that stops the dictation. */
export const DICTATION_SILENCE_AFTER_TEXT_MS = 2000

/** Silence with no dictated text at all that stops the dictation. */
export const DICTATION_SILENCE_NO_TEXT_MS = 15000

// ---------- speech text from Markdown ----------

/**
 * Drops fenced code blocks (```` ``` ```` / `~~~`, closed or running to
 * EOF) and indented code blocks (four spaces/tab after a blank line).
 * The rest of the Markdown marks is handled by the caller's regexes.
 * Lines indented inside an open list are NOT code: a nested item after
 * a blank line ("- a", blank, "    - b") or a 4-space continuation of a
 * list item ("- a", blank, "    continuation") never opens an indented
 * code block (review item 12).
 */
function dropCodeBlocks(text: string): string {
  const lines = text.split("\n")
  const kept: string[] = []
  let fence: string | undefined
  let inIndented = false
  let prevBlank = true
  let listOpen = false
  for (const line of lines) {
    if (fence) {
      // Inside a fence: only a closing fence (same marker, on its own
      // line) ends it; everything else, blanks included, is code.
      const close = /^[ \t]{0,3}(`{3,}|~{3,})[ \t]*$/.exec(line)
      if (close && close[1][0] === fence[0] && close[1].length >= fence.length) {
        fence = undefined
        prevBlank = true
        listOpen = false
      }
      continue
    }
    const open = /^[ \t]{0,3}(`{3,}|~{3,})(.*)$/.exec(line)
    // A backtick fence's info string may not contain backticks: a line
    // like ```code``` is inline code, not a fence opener.
    if (open && !(open[1][0] === "`" && open[2].includes("`"))) {
      fence = open[1]
      inIndented = false
      prevBlank = true
      listOpen = false
      continue
    }
    const isListItem = /^[ \t]*(?:[-*+]|\d+[.)])[ \t]+/.test(line)
    const indented = line.trim() !== "" && /^(\t| {4})/.test(line)
    if (indented && (prevBlank || inIndented) && !listOpen) {
      // Indented code: only outside a list. Inside an open list an
      // indented line is a nested item or a continuation, not code.
      inIndented = true
      prevBlank = false
      continue
    }
    if (line.trim() === "" && inIndented) {
      // Blank lines inside an indented block stay out of the block's end
      // detection but survive as paragraph separators.
      inIndented = false
      prevBlank = true
      kept.push(line)
      continue
    }
    inIndented = false
    if (line.trim() === "") {
      // A blank line does not close a list (nested items/continuations
      // may follow it), but does update the blank state.
      prevBlank = true
      kept.push(line)
      continue
    }
    // A non-indented plain line closes the list; an unindented list
    // item (re)opens it; indented content inside it keeps it open.
    if (!indented && !isListItem) listOpen = false
    else listOpen = true
    prevBlank = false
    kept.push(line)
  }
  return kept.join("\n")
}

/** A line that is a heading, list item or table row (review item 13). */
function isBlockOpening(line: string): boolean {
  return (
    /^[ \t]{0,3}#{1,6}[ \t]+/.test(line) ||
    /^[ \t]*(?:[-*+]|\d+[.)])[ \t]+/.test(line) ||
    /^[ \t]*\|/.test(line)
  )
}

/** A table separator row (`|---|---|`): never gets a spoken stop. */
function isTableSeparator(line: string): boolean {
  return /^[ \t]*\|?[ \t]*:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)+\|?[ \t]*$/.test(line)
}

/**
 * Ends every heading/list/table block that lacks final punctuation with
 * a full stop, so read-aloud pauses there ("Title. First item. Second
 * item.") instead of running the blocks together. Paragraphs are left
 * alone (they keep their own punctuation or flow into the next block).
 * Table separator rows are skipped (they are dropped below anyway).
 */
function endBlocksWithStops(text: string): string {
  return text
    .split("\n")
    .map((line) => {
      if (!isBlockOpening(line) || isTableSeparator(line)) return line
      let body = line.replace(/[ \t]+$/, "")
      // A table row ending in a pipe would speak "… |." after the pipe
      // becomes a space: put the stop before the trailing pipe(s).
      body = body.replace(/(\|)\s*$/, "$1")
      if (body === "" || /[.!?…:;]["»”)]*\|?\s*$/.test(body)) return line
      if (body.endsWith("|")) body = body.slice(0, -1).replace(/[ \t]+$/, "") + ". |"
      else body = body + "."
      return body
    })
    .join("\n")
}

/** Placeholder escaping for protected inline code (private-use codepoints). */
const CODE_OPEN = "\uE000"
const CODE_SEP = "\uE001"
const CODE_CLOSE = "\uE002"

/** Protects inline code spans before any other rule can touch their text. */
function protectInlineCode(text: string): { text: string; spans: string[] } {
  const spans: string[] = []
  const out = text.replace(/`([^`\n]+)`/g, (_m, inner: string) => {
    spans.push(inner)
    return `${CODE_OPEN}${spans.length - 1}${CODE_CLOSE}`
  })
  return { text: out, spans }
}

function restoreInlineCode(text: string, spans: string[]): string {
  return text.replace(/\uE000(\d+)\uE002/g, (_m, n: string) => spans[Number(n)] ?? "")
}

/**
 * Strips emphasis marks only where `_`/`*` sit at word limits
 * (CommonMark-flavoured, simplified): identifiers like `snake_case_name`
 * and operators like `2 * 3 * 4` keep their characters.
 */
function stripEmphasisMarks(text: string): string {
  let out = text
  out = out.replace(/(^|[\s(["'«“‘])([*_]{1,3})(?=\S)([^*\n]+?)\2(?=$|[\s)\]"'»”’.,;:!?])/g, "$1$3")
  // Remaining paired strong/emphasis runs at limits (single-line).
  out = out.replace(/(\*\*\*|___)([^\n]+?)\1/g, "$2")
  out = out.replace(/(\*\*|__)([^\n]+?)\1/g, "$2")
  out = out.replace(/~~([^\n]+?)~~/g, "$1")
  return out
}

function decodeHtmlEntities(text: string): string {
  return text
    .replace(/&nbsp;/gi, " ")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&amp;/gi, "&")
}

/**
 * Plain speech text of a Markdown string: no code blocks, no inline
 * code ticks (the code text itself stays), links as their text, no
 * URLs (bare, autolinked or reference definitions), no heading/list/
 * table marks, no HTML (inner text stays). Whitespace collapses to
 * single spaces. Non-string input yields `""`.
 */
export function speechTextFromMarkdown(input: unknown): string {
  if (typeof input !== "string" || input === "") return ""
  let text = input.replace(/\r\n?/g, "\n")
  text = dropCodeBlocks(text)
  text = endBlocksWithStops(text)
  // Inline code first: `a_b_c` and `<div>` written as code are text to
  // be spoken, never emphasis or HTML (review item 11). Spans are
  // tokenised (content restored verbatim at the end), so no later
  // rule can eat characters inside them.
  const protectedCode = protectInlineCode(text)
  text = protectedCode.text
  // HTML comments, then images (alt text stays) and links (text stays).
  text = text.replace(/<!--[\s\S]*?-->/g, " ")
  text = text.replace(/^\s*\[[^\]]+\]:\s*\S+.*$/gm, " ")
  text = text.replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
  text = text.replace(/!\[([^\]]*)\]\[[^\]]*\]/g, "$1")
  text = text.replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
  text = text.replace(/\[([^\]]+)\]\[[^\]]*\]/g, "$1")
  // Autolinks (<https://…>, <mail>) go entirely: URLs are never spoken.
  text = text.replace(/<[a-z][a-z0-9+.-]*:[^>\s]*>/gi, " ")
  text = text.replace(/<[^>\s]+@[^>\s]+>/g, " ")
  // Bare URLs.
  text = text.replace(/\bhttps?:\/\/[^\s<>\]]+/gi, " ")
  text = text.replace(/\bwww\.[^\s<>\]]+/gi, " ")
  // Real HTML tags only (`</?...>` / comments already above): "a < b
  // and c > d" is plain text and must survive.
  text = text.replace(/<\/?[a-z][^>]*>/gi, "")
  text = decodeHtmlEntities(text)
  // Remaining bracketed text (shortcut references, citations): text only.
  text = text.replace(/\[([^\]\n]+)\]/g, "$1")
  // Horizontal rules and setext underlines.
  text = text.replace(/^[ \t]*([-*_])([ \t]*\1){2,}[ \t]*$/gm, " ")
  text = text.replace(/^[ \t]*=+[ \t]*$/gm, " ")
  // Headings and blockquotes.
  text = text.replace(/^[ \t]{0,3}#{1,6}[ \t]+/gm, "")
  text = text.replace(/^[ \t]{0,3}#{1,6}[ \t]*$/gm, " ")
  text = text.replace(/^[ \t]{0,3}>[ \t]?/gm, "")
  // Tables: separator rows out, pipes become spaces.
  text = text.replace(/^[ \t]*\|?[ \t]*:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)+\|?[ \t]*$/gm, " ")
  text = text.replace(/\|/g, " ")
  // Lists (with optional task checkbox).
  text = text.replace(/^[ \t]*(?:[-*+]|\d+[.)])[ \t]+(?:\[[ xX]\][ \t]+)?/gm, "")
  // Emphasis and strikethrough: decision by rules above; code is immune.
  text = stripEmphasisMarks(text)
  text = text.replace(/`/g, "")
  text = restoreInlineCode(text, protectedCode.spans)
  return text.replace(/\s+/g, " ").trim()
}

/**
 * Speech text of one assistant turn: the raw Markdown of its `text`
 * parts (joined with a blank line), converted by
 * `speechTextFromMarkdown`. Reasoning and tool parts never enter.
 * Tolerant to malformed parts (they count as absent).
 */
export function turnSpeechText(parts: readonly unknown[]): string {
  if (!Array.isArray(parts)) return ""
  const texts: string[] = []
  for (const p of parts) {
    if (!p || typeof p !== "object") continue
    const rec = p as Record<string, unknown>
    if (rec.type === "text" && typeof rec.text === "string") texts.push(rec.text)
  }
  return speechTextFromMarkdown(texts.join("\n\n"))
}

// ---------- chunking ----------

/**
 * Splits after a terminator only when the terminator is followed by
 * white space or the end, so "3.5" and "chat.js" never split. Nothing
 * is lost: joining the trimmed pieces with single spaces reproduces
 * the (already whitespace-collapsed) input for any input — including
 * one that starts with "..." — because matches tile the string with
 * only the separating spaces removed.
 */
function splitSentences(text: string): string[] {
  const out: string[] = []
  let start = 0
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (ch !== "." && ch !== "!" && ch !== "?" && ch !== "…") continue
    // A run of terminators (e.g. "...", "?!") is one boundary.
    let j = i
    while (j < text.length && ".!?…".includes(text[j])) j++
    // Closing quotes/parens belong to this sentence.
    while (j < text.length && "\"»”)".includes(text[j])) j++
    if (j >= text.length || /\s/.test(text[j])) {
      const piece = text.slice(start, j).trim()
      if (piece) out.push(piece)
      start = j
      i = j - 1
    } else {
      i = j - 1
    }
  }
  const tail = text.slice(start).trim()
  if (tail) out.push(tail)
  return out
}

/**
 * Chunks of at most `maxLength` characters (default
 * `SPEECH_CHUNK_MAX`), packed at sentence ends; a single sentence
 * longer than the limit is hard-split at the last space within it
 * (or exactly at the limit). Empty/blank input yields no chunks.
 */
export function speechChunks(text: unknown, maxLength?: number): string[] {
  if (typeof text !== "string") return []
  const max =
    typeof maxLength === "number" && Number.isFinite(maxLength) && maxLength > 0
      ? Math.floor(maxLength)
      : SPEECH_CHUNK_MAX
  const clean = text.replace(/\s+/g, " ").trim()
  if (clean === "") return []
  if (clean.length <= max) return [clean]

  const pieces: string[] = []
  for (const sentence of splitSentences(clean)) {
    let rest = sentence
    while (rest.length > max) {
      let cut = rest.lastIndexOf(" ", max)
      if (cut <= 0) cut = max
      const piece = rest.slice(0, cut).trim()
      if (piece) pieces.push(piece)
      rest = rest.slice(cut).trim()
    }
    if (rest) pieces.push(rest)
  }

  const chunks: string[] = []
  let current = ""
  for (const piece of pieces) {
    if (current === "") {
      current = piece
    } else if (current.length + 1 + piece.length <= max) {
      current += " " + piece
    } else {
      chunks.push(current)
      current = piece
    }
  }
  if (current) chunks.push(current)
  return chunks
}

// ---------- voice choice ----------

/** The bits of a `SpeechSynthesisVoice` the choice needs. */
export interface SpeechVoiceLike {
  name?: unknown
  lang?: unknown
  default?: unknown
}

function voiceLang(voice: SpeechVoiceLike): string {
  return typeof voice.lang === "string" ? voice.lang.replace(/_/g, "-").toLowerCase() : ""
}

/**
 * Picks the reading voice: pt-PT first (e.g. `pt-PT`/`pt_PT`), then any
 * other `pt` voice, then the system default, then the first voice.
 * `undefined` with no voices.
 */
export function pickSpeechVoice<T extends SpeechVoiceLike>(voices: readonly T[]): T | undefined {
  const list = Array.isArray(voices) ? voices.filter((v) => !!v && typeof v === "object") : []
  const ptPT = list.find((v) => voiceLang(v).startsWith("pt-pt"))
  if (ptPT) return ptPT
  const pt = list.find((v) => {
    const lang = voiceLang(v)
    return lang === "pt" || lang.startsWith("pt-")
  })
  if (pt) return pt
  return list.find((v) => v.default === true) ?? list[0]
}

// ---------- dictation silence ----------

/** Timing marks of a dictation (epoch ms); text marks stay undefined until speech arrives. */
export interface DictationTiming {
  startedAt: number
  firstTextAt?: number
  lastChangeAt?: number
}

/**
 * `true` when the dictation must stop for silence: 2 s without text
 * changes once text was dictated, 15 s from the start when nothing
 * was said. Invalid marks never stop (the caller cleans up instead).
 */
export function dictationShouldStop(timing: DictationTiming, now: number = Date.now()): boolean {
  const startedAt = timing?.startedAt
  if (typeof startedAt !== "number" || !Number.isFinite(startedAt)) return false
  if (typeof now !== "number" || !Number.isFinite(now)) return false
  const firstTextAt = timing.firstTextAt
  const lastChangeAt = timing.lastChangeAt
  if (typeof firstTextAt === "number" && Number.isFinite(firstTextAt)) {
    const last = typeof lastChangeAt === "number" && Number.isFinite(lastChangeAt) ? lastChangeAt : firstTextAt
    return now - last >= DICTATION_SILENCE_AFTER_TEXT_MS
  }
  return now - startedAt >= DICTATION_SILENCE_NO_TEXT_MS
}

/** Epoch (ms) at which the silence limit fires; `startedAt` on invalid marks. */
export function dictationDeadline(timing: DictationTiming): number {
  const startedAt = timing?.startedAt
  const base = typeof startedAt === "number" && Number.isFinite(startedAt) ? startedAt : 0
  const firstTextAt = timing?.firstTextAt
  if (typeof firstTextAt === "number" && Number.isFinite(firstTextAt)) {
    const last = timing.lastChangeAt
    const at = typeof last === "number" && Number.isFinite(last) ? last : firstTextAt
    return at + DICTATION_SILENCE_AFTER_TEXT_MS
  }
  return base + DICTATION_SILENCE_NO_TEXT_MS
}

// ---------- dictated text insertion ----------

/**
 * Text to insert into the composer for dictated speech at the END of
 * the current selection (the selection is never replaced — review
 * item 9): a separating space when the text before the insertion
 * point does not end in whitespace, and a trailing space when the
 * next character is not whitespace or punctuation, so the next word
 * the user types/speaks does not fuse with the dictated one. Empty
 * dictated text inserts nothing.
 */
export function dictatedInsertion(beforeCaret: unknown, dictated: unknown, afterCaret?: unknown): string {
  if (typeof dictated !== "string") return ""
  const text = dictated.trim()
  if (text === "") return ""
  const tail = typeof beforeCaret === "string" ? beforeCaret : ""
  const head = typeof afterCaret === "string" ? afterCaret : ""
  let out = tail === "" || /\s$/.test(tail) ? text : " " + text
  if (head !== "" && !/[\s.,;:!?…)\]"'»”’]/.test(head[0])) out += " "
  return out
}
