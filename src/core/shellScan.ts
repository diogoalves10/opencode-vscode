/**
 * Strict quote-aware scanner for one shell command line (T65 round 2).
 *
 * Instead of trying to understand arbitrary shell syntax, the scanner
 * accepts only SIMPLE commands: word sequences separated by `;`, `&&`,
 * `||`, `|`, `&` and newlines, with plain redirections. Anything the
 * scanner cannot model exactly (unclosed quotes, expansions, command
 * substitution, heredocs, process substitution, grouping, escapes that
 * change meaning, …) is reported as "complex", and the caller asks the
 * user. No `vscode` imports; unit-tested with `node --test`.
 */

export interface ScanSegment {
  words: string[]
  /** Redirection targets in order; fd duplications are recorded as `&1`, `&-`, … */
  redirects: string[]
  /** True when this segment receives the output of a preceding `|` pipe. */
  pipedInput: boolean
  /**
   * Second reading of the words with every backslash removed (bash removes
   * an unquoted backslash, Windows reads it as a separator). Only present
   * when the segment has a backslash outside quotes; a backslash in the
   * first word is "complex" instead (see scanCommand).
   */
  strippedWords?: string[]
  /** Second reading of the redirection targets, same condition as above. */
  strippedRedirects?: string[]
}

export type ScanResult =
  | { kind: "complex" }
  | { kind: "simple"; segments: ScanSegment[] }

const COMPLEX: ScanResult = { kind: "complex" }

/** `%NAME%`/`%NAME:` environment expansion (cmd.exe style), matched at a `%`. */
function isPercentVar(text: string, at: number): boolean {
  return /^%[A-Za-z_][A-Za-z0-9_]*[%:]/.test(text.slice(at))
}

/**
 * Scans `text` into segments. CRLF is normalised to LF. A command must be
 * simple in ALL three shells (bash, cmd.exe, PowerShell); anything only
 * one shell would read simply is "complex" and asks. Line continuations
 * are never joined: `` echo a\<newline>git push `` runs `git push` in cmd
 * and is a single `echo` in bash, so neither reading is safe.
 */
export function scanCommand(text: string): ScanResult {
  const src = text.replace(/\r\n?/g, "\n")
  if (/[\\\x60]\n/.test(src)) return COMPLEX // line continuation (backslash or backtick)

  // Typographic quotes/dashes and other control characters are read as
  // quotes/dashes/whitespace by one shell and as data by another.
  for (let k = 0; k < src.length; k++) {
    const cp = src.charCodeAt(k)
    if (cp >= 0x2018 && cp <= 0x201f) return COMPLEX // “ ” ‘ ’ ‚ „ ‛ ‟
    if ((cp >= 0x2010 && cp <= 0x2015) || cp === 0x2212) {
      const atWordStart = k === 0 || /[ \t\n]/.test(src[k - 1])
      if (atWordStart) return COMPLEX // en/em dash at a word start
    }
    if (cp < 0x20 && cp !== 0x09 && cp !== 0x0a) return COMPLEX // controls except tab/newline
    if (cp === 0x00a0 || cp === 0x2028 || cp === 0x2029 || (cp >= 0x2000 && cp <= 0x200a)) {
      return COMPLEX // unquoted whitespace other than space, tab and newline
    }
  }

  // A backslash in the FIRST word of a segment is not modelled: bash
  // drops it, cmd reads a path, and the reading of the following words
  // then differs (`r\m -rf src` is `rm` in bash, a path in cmd).
  // Backslash in later words is modelled by the stripped second reading,
  // so judge both.
  const firstWordHasBackslash = (ws: string[]): boolean => (ws[0] ?? "").includes("\\")

  const segments: ScanSegment[] = []
  let words: string[] = []
  /** Words with backslashes removed (second reading; see ScanSegment). */
  let strippedWords: string[] = []
  let redirects: string[] = []
  let strippedRedirects: string[] = []
  let word: string | null = null
  /** Current word with backslashes removed. */
  let strippedWord: string | null = null
  /** True once a backslash outside quotes has been seen in this segment. */
  let segmentHasBackslash = false
  /** Separator that introduced the current segment (`|`, `&&`, `;`, …). */
  let sepBefore: string | null = null

  const flushWord = (): void => {
    if (word !== null) {
      words.push(word)
      strippedWords.push(strippedWord ?? "")
      word = null
      strippedWord = null
    }
  }

  const flushSegment = (): void => {
    flushWord()
    if (words.length > 0 || redirects.length > 0) {
      const seg: ScanSegment = { words, redirects, pipedInput: sepBefore === "|" }
      if (segmentHasBackslash) {
        seg.strippedWords = strippedWords
        seg.strippedRedirects = strippedRedirects
      }
      segments.push(seg)
      words = []
      strippedWords = []
      redirects = []
      strippedRedirects = []
      segmentHasBackslash = false
    }
  }

  const separator = (sep: string): void => {
    flushSegment()
    // A newline right after a pipe continues the pipeline; keep the pipe.
    if (!(sep === "\n" && sepBefore === "|")) sepBefore = sep
  }

  /** Appends one character to the current word (starting it when needed). */
  const addChar = (ch: string): void => {
    word = (word ?? "") + ch
    strippedWord = (strippedWord ?? "") + ch
  }

  let i = 0
  /** Reads a quoted span starting at `src[i]` (a quote) into `append`. */
  const readQuoted = (append: (s: string) => void): boolean => {
    const quote = src[i]
    i++
    let out = ""
    while (i < src.length) {
      const ch = src[i]
      if (ch === quote) {
        i++
        append(out)
        return true
      }
      if (ch === "\\" && (src[i + 1] === "'" || src[i + 1] === '"')) return false
      // Single quotes are not quotes in cmd.exe: a &, |, <, > or ^ inside
      // one (or a newline, which ends the line there) is an operator
      // there, so the reading differs per shell.
      if (quote === "'" && (/[&|<>\^]/.test(ch) || ch === "\n")) return false
      if (quote === '"') {
        if (ch === "`" || ch === "$") return false
        if (ch === "%" && isPercentVar(src, i)) return false
      }
      out += ch
      i++
    }
    return false // unclosed quote
  }

  /** Reads one redirection target word starting at `i`. */
  const readTarget = (): { target: string; stripped: string } | undefined => {
    while (src[i] === " " || src[i] === "\t") i++
    if (i >= src.length) return undefined
    const first = src[i]
    if (";|&<>\n".includes(first)) return undefined
    let out = ""
    let strippedOut = ""
    let any = false
    while (i < src.length) {
      const ch = src[i]
      if (ch === "'" || ch === '"') {
        if (!readQuoted((s) => {
          out += s
          strippedOut += s
        })) return undefined
        any = true
        continue
      }
      if (" \t;|&<>\n".includes(ch)) break
      if ("(){}".includes(ch) || ch === "`" || ch === "$") return undefined
      if (ch === "%" && isPercentVar(src, i)) return undefined
      if (ch === "\\" && (src[i + 1] === "'" || src[i + 1] === '"')) return undefined
      if (ch === "#") {
        // bash comment start (at the start of a word) can hide quotes.
        if (!any) return undefined
      }
      if (ch === "^") {
        // cmd.exe escape: `^x` escapes x (`git pu^sh`). `HEAD^` is data.
        const nx = src[i + 1] ?? ""
        if (/[A-Za-z0-9&|<>^%!()=;,\x22']/.test(nx)) return undefined
      }
      out += ch
      if (ch !== "\\") strippedOut += ch
      else segmentHasBackslash = true
      any = true
      i++
    }
    return any ? { target: out, stripped: strippedOut } : undefined
  }

  /**
   * Handles an unquoted `<`/`>` at `i` (and `&>` style handled by the `&`
   * branch). Returns false when the command is not simple.
   */
  const readRedirect = (): boolean => {
    const op = src[i]
    // A digits-only word glued to the operator is the fd number (`2>…`).
    if (word !== null) {
      if (/^\d+$/.test(word)) {
        word = null
        strippedWord = null
      } else flushWord()
    }
    const next = src[i + 1]
    if (next === "(") return false // process substitution <( … ) / >( … )
    if (op === "<") {
      if (next === "<") return false // heredoc / here-string
      if (next === ">") i += 2 // <>
      else if (next === "&") {
        // fd duplication on input, e.g. 0<&1: record like `>&1`.
        i += 2
        let target = ""
        while (i < src.length && /[0-9-]/.test(src[i])) target += src[i++]
        redirects.push("&" + target)
        strippedRedirects.push("&" + target)
        return true
      } else i++
    } else {
      if (next === ">" || next === "|") i += 2 // >> or >|
      else if (next === "&") {
        // fd duplication, e.g. 2>&1, >&- : exempt downstream.
        i += 2
        let target = ""
        while (i < src.length && /[0-9-]/.test(src[i])) target += src[i++]
        redirects.push("&" + target)
        strippedRedirects.push("&" + target)
        return true
      } else i++
    }
    const target = readTarget()
    if (target === undefined) return false
    redirects.push(target.target)
    strippedRedirects.push(target.stripped)
    return true
  }

  while (i < src.length) {
    const ch = src[i]

    if (ch === "'" || ch === '"') {
      const before = word
      const beforeStripped = strippedWord
      const okAppend = (s: string): void => {
        word = (before ?? "") + s
        strippedWord = (beforeStripped ?? "") + s
      }
      if (!readQuoted(okAppend)) return COMPLEX
      continue
    }

    if (ch === "`") return COMPLEX
    if (ch === "$") return COMPLEX
    if (ch === "%" && isPercentVar(src, i)) return COMPLEX
    if ("(){}".includes(ch)) return COMPLEX

    if (ch === "#") {
      // bash comment at the start of a word can hide a quote character.
      if (word === null) return COMPLEX
    }

    if (ch === "^") {
      // cmd.exe escape outside quotes: `git pu^sh`. `HEAD^` and `HEAD^ x`
      // stay simple: the escape only counts before a letter/digit/special.
      const nx = src[i + 1] ?? ""
      if (/[A-Za-z0-9&|<>^%!()=;,\x22']/.test(nx)) return COMPLEX
    }

    if (ch === "\\") {
      const next = src[i + 1]
      if (next === "'" || next === '"') return COMPLEX // escaped quote
      // Keep the backslash in the plain reading; drop it in the stripped
      // reading (bash removes it, Windows reads it as a separator).
      segmentHasBackslash = true
      word = (word ?? "") + ch
      if (strippedWord === null) strippedWord = ""
      i++
      continue
    }

    if (ch === "<" || ch === ">") {
      if (!readRedirect()) return COMPLEX
      continue
    }

    if (ch === "&") {
      const next = src[i + 1]
      if (next === "&") {
        separator("&&")
        i += 2
        continue
      }
      if (next === ">") {
        flushWord()
        i++ // at '>'
        if (!readRedirect()) return COMPLEX
        continue
      }
      separator("&")
      i++
      continue
    }

    if (ch === "|") {
      if (src[i + 1] === "|") {
        separator("||")
        i += 2
      } else {
        separator("|")
        i++
      }
      continue
    }

    if (ch === ";" || ch === "\n") {
      separator(ch)
      i++
      continue
    }

    if (ch === " " || ch === "\t") {
      flushWord()
      i++
      continue
    }

    addChar(ch)
    i++
  }

  flushSegment()
  if (segments.some((s) => firstWordHasBackslash(s.words))) return COMPLEX
  return { kind: "simple", segments }
}
