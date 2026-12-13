/**
 * Auto-mode deny list (T65 round 2): the rules checked BEFORE the
 * classifier. Pure logic, no `vscode` imports.
 *
 * Design rule: the feature approves permissions without the user, so any
 * doubt means the normal card. `scanCommand` accepts only simple
 * commands; everything else asks with code `complex-command`.
 */
import * as path from "node:path"
import { scanCommand, type ScanSegment } from "./shellScan.ts"
import { resolveRealPath } from "./paths.ts"

/** A permission request reduced to the fields the deny list may decide on (never `detail`). */
export interface AutoModeRequest {
  type: string
  command?: string
  filepath?: string
  patterns?: readonly string[]
}

/** Why a request must be asked, in pt-PT for the compact row. */
export interface DenyHit {
  code: string
  /** pt-PT reason shown next to the card. */
  label: string
}

export interface DenyOptions {
  inside?: (candidate: string) => boolean
  /** True when the request comes from a subagent of another directory. */
  subagentOtherDirectory?: boolean
  /** Platform for lexical path resolution (`"win32"` vs `"posix"`). */
  platform?: string
  /** Real-path resolver (symlinks) forwarded to the inside check. */
  resolver?: (candidate: string) => string | undefined
  /**
   * First validation folder: relative candidates are made absolute
   * against it BEFORE any resolver call (the real resolver is
   * `fs.realpathSync`, which would resolve a relative path against the
   * extension-host process folder, never the workspace).
   */
  root?: string
}

/** Commands longer than this are never judged: they ask. */
export const AUTO_COMMAND_MAX = 4000

/**
 * Whole-command budget (review E point 0): more than this many words plus
 * redirection targets in total asks at once, before any file-system call.
 */
export const AUTO_COMMAND_MAX_WORDS = 200

/**
 * Path-candidate budget (same review point): a candidate with more
 * segments than this asks at once, before any file-system call.
 */
export const AUTO_PATH_MAX_SEGMENTS = 64

/** Code and pt-PT label shared by both budget hits above. */
export const TOO_LARGE_CODE = "command-too-large"
export const TOO_LARGE_LABEL = "pedido demasiado grande para julgar"

const KNOWN_TYPES: ReadonlySet<string> = new Set([
  "edit",
  "bash",
  "webfetch",
  "external_directory",
  "doom_loop",
])

function normType(type: unknown): string {
  return typeof type === "string" ? type.trim().toLowerCase() : ""
}

// ---------- command names ----------

/** Folder and known executable suffix stripped, lower-cased: `C:\x\git.exe` → `git`. */
export function commandName(word: string): string {
  const base = word.replace(/\\/g, "/").split("/").pop() ?? ""
  return base.replace(/\.(exe|cmd|bat|com|ps1)$/i, "").toLowerCase()
}

/** Names that run something else: always ask, whatever follows. */
const RUNNERS = new Set([
  "sh", "bash", "zsh", "dash", "ksh", "fish", "busybox",
  "cmd", "powershell", "pwsh", "wsl",
  "env", "xargs", "command", "builtin", "exec", "eval",
  "source", ".", "nice", "nohup", "time", "timeout", "stdbuf", "setsid",
  "start", "start-process", "invoke-expression", "iex", "invoke-command", "icm",
  "sudo", "doas", "su", "runas",
  // Spec point 15: always ask, whatever follows.
  "awk", "gawk", "mawk", "ssh", "scp", "sftp",
  "alias", "unalias", "trap", "set", "export", "hash",
  "parallel", "watch", "script", "flock", "forfiles", "at", "schtasks", "crontab",
  "mshta", "rundll32", "regsvr32", "cscript", "wscript", "msiexec",
  "saps", "ii", "invoke-item", "new-alias", "set-alias", "add-type",
  "vim", "vi", "ex", "ed",
])

/** Shell keywords: always ask as a command name. */
const KEYWORDS = new Set([
  "if", "then", "else", "elif", "fi", "for", "while", "until", "do", "done",
  "case", "esac", "function", "!", "{", "}",
])

const INTERPRETERS = new Set([
  "python", "py", "python3", "node", "deno", "bun", "perl", "ruby", "php",
  "tsx", "ts-node", "lua", "tclsh", "rscript", "osascript", "pythonw",
])

/** Versioned interpreter names: `python3.12`, `node22`, … */
function isInterpreterName(name: string): boolean {
  if (INTERPRETERS.has(name)) return true
  const base = name.replace(/\d+(\.\d+)*$/, "")
  return INTERPRETERS.has(base)
}

const DOWNLOADERS = new Set([
  "curl", "wget", "iwr", "irm", "invoke-webrequest", "invoke-restmethod",
  "certutil", "bitsadmin",
])

const RM_HEADS = new Set(["rm", "del", "erase", "rd", "rmdir", "ri", "remove-item"])

// ---------- small helpers ----------

function lowerWords(words: readonly string[]): string[] {
  return words.map((w) => w.toLowerCase())
}

function hasRecursiveOrForce(words: readonly string[]): boolean {
  for (const raw of words) {
    const w = raw.toLowerCase()
    if (/^[a-z]*[:=]/.test(w) && !w.startsWith("-") && !w.startsWith("/")) continue
    if (/^-[a-z]*[rf][a-z]*$/i.test(w)) return true
    // GNU long options can be abbreviated: --recurs, --forc (spec point 18).
    if (/^--(r|f)/.test(w)) return true
    if (w === "-recurse" || w.startsWith("-recurse:") || w.startsWith("-rec")) return true
    if (w === "/s" || w === "/q" || /^\/[sq]+$/i.test(w)) return true
    if (/^\/[sq]\/[sq]/.test(w)) return true // combined /S/Q
    if (w.startsWith("/f")) return true // del /F
  }
  return false
}

function isUrl(word: string): boolean {
  return /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(word)
}

/**
 * Resolves `.`/`..` segments lexically, keeping any drive: `C:/ws/../../x`
 * becomes `C:/x` (a drive path never loses its drive). An absolute path
 * that climbs above its root stays at the root; a relative path keeps
 * leading `..` segments.
 */
function resolveWordPath(word: string): string {
  const w = word.replace(/\\/g, "/")
  const drive = /^[a-zA-Z]:/.test(w) ? w.slice(0, 2) : ""
  const rest = drive ? w.slice(2) : w
  const absolute = drive !== "" || rest.startsWith("/")
  const out: string[] = []
  for (const part of rest.split("/")) {
    if (part === "" || part === ".") continue
    if (part === "..") {
      if (out.length > 0 && out[out.length - 1] !== "..") out.pop()
      else if (!absolute) out.push("..")
      continue
    }
    out.push(part)
  }
  const joined = out.join("/")
  if (drive) return drive + "/" + joined
  if (absolute) return "/" + joined
  return joined === "" ? "." : joined
}

// ---------- sensitive names ----------

const SENSITIVE_DIRS = new Set([".git", ".opencode", ".vscode", ".claude"])
const SENSITIVE_FILES = new Set([
  "opencode.json",
  "opencode.jsonc",
  "agents.md",
  "claude.md",
  "id_rsa",
  "id_ed25519",
  ".env",
])

/** One path segment cleaned for comparison: NTFS stream suffix and trailing dots/spaces removed. */
function cleanSegment(seg: string): string {
  return seg
    .split(":")[0]
    .replace(/[. ]+$/, "")
    .toLowerCase()
}

function segmentSensitive(seg: string): boolean {
  const s = cleanSegment(seg)
  if (s === "") return false
  if (SENSITIVE_DIRS.has(s)) return true
  if (SENSITIVE_FILES.has(s)) return true
  if (s.startsWith(".env")) return true // .env* (spec point 9)
  if (s.endsWith(".pem") || s.endsWith(".key")) return true
  return false
}

/** Does the path name a sensitive segment anywhere? */
function pathSensitive(p: string): boolean {
  return p.replace(/\\/g, "/").split("/").some(segmentSensitive)
}

/** Does the path name a sensitive segment (incl. Windows short names)? */
function pathTouchesSensitive(p: string): boolean {
  return p.replace(/\\/g, "/").split("/").some((seg) => segmentSensitive(seg) || isSensitiveShortName(seg))
}

/**
 * One glob pattern token: `*` (any run; repeated `*`s collapse into one),
 * `?` (any one character) or a `[...]` class (ANY one character, negated
 * or not — review A3 point 4: never check the class body, so `.en[a-z]`
 * matches `.env`). An unclosed `[` is a token that never matches: the
 * caller asks instead. `len` is the pattern length consumed.
 */
interface GlobToken {
  kind: "star" | "any" | "char"
  ch: string
  len: number
}

function globTokens(pattern: string): GlobToken[] | undefined {
  const out: GlobToken[] = []
  let i = 0
  while (i < pattern.length) {
    const pc = pattern[i]
    if (pc === "*") {
      if (out.length === 0 || out[out.length - 1].kind !== "star") {
        out.push({ kind: "star", ch: "", len: 1 })
      }
      i++
    } else if (pc === "?") {
      out.push({ kind: "any", ch: "", len: 1 })
      i++
    } else if (pc === "[") {
      const close = pattern.indexOf("]", i + 1)
      if (close === -1) return undefined
      out.push({ kind: "any", ch: "", len: close - i + 1 })
      i = close + 1
    } else {
      out.push({ kind: "char", ch: pc, len: 1 })
      i++
    }
  }
  return out
}

/**
 * Small glob test without RegExp: `*` matches any run, `?`/`[...]` any
 * one character. Two-pointer scan with star backtracking (linear), so
 * `*a` against 4000 characters cannot blow up.
 */
function globMatchText(pattern: string, text: string): boolean {
  const tokens = globTokens(pattern)
  if (tokens === undefined) return false
  let pi = 0
  let ti = 0
  let starPi = -1
  let starTi = 0
  while (ti < text.length) {
    if (pi < tokens.length) {
      const tok = tokens[pi]
      if (tok.kind === "star") {
        starPi = pi
        starTi = ti
        pi++
        continue
      }
      if (tok.kind === "any" || tok.ch === text[ti]) {
        pi++
        ti++
        continue
      }
    }
    if (starPi !== -1) {
      pi = starPi + 1
      starTi++
      ti = starTi
      continue
    }
    return false
  }
  while (pi < tokens.length && tokens[pi].kind === "star") pi++
  return pi === tokens.length
}

const GLOB_CANDIDATES = [
  ".env",
  ".env.production",
  "opencode.json",
  "opencode.jsonc",
  "agents.md",
  "claude.md",
  "id_rsa",
  "id_ed25519",
  "server.pem",
  "private.key",
]

/** Windows 8.3 short-name stems (`GIT~1` → `git`): see segmentSensitive. */
const SHORT_NAME_STEMS = new Set([
  "git",
  "openco",
  "opencode",
  "vscode",
  "claude",
  "agents",
  "env",
  "id_rsa",
  "id_ed2",
])

/**
 * Windows short name (8.3): a segment `<1-6 chars>~<digits>` with an
 * optional extension whose name part is a prefix of a sensitive name
 * without its leading dot (`GIT~1`, `OPENCO~1.JSO` reach `.git` and
 * `opencode.json`). `HEAD~1`/`HEAD~2:src/a.ts`/`main~3` stay free
 * (their stem is not a prefix of any sensitive name).
 */
function isSensitiveShortName(seg: string): boolean {
  const s = cleanSegment(seg)
  const m = /^([a-z0-9_]{1,6}|\.[a-z0-9_]{1,6})~\d+(?:\.[a-z0-9]+)?$/.exec(s)
  if (!m) return false
  const stem = m[1].startsWith(".") ? m[1].slice(1) : m[1]
  if (stem === "") return false
  for (const name of SHORT_NAME_STEMS) {
    if (name.startsWith(stem)) return true
  }
  return false
}

/**
 * Glob that could match a sensitive name in ANY path segment (directories
 * included): `.en?`, `.en[a-z]`, `.gi?/config` ask; `src/*.ts` does not.
 * A `[...]` class matches ANY one character (negated or not); an unclosed
 * `[` or a `[[:` class asks — no range/malformed-class code remains.
 */
function globCouldMatchSensitive(word: string): boolean {
  const segments = word
    .replace(/\\/g, "/")
    .split("/")
    .map((s) => s.toLowerCase())
  for (const seg of segments) {
    if (!/[?*[]/.test(seg)) continue
    if (seg.includes("[[")) return true // `[[:alpha:]]` asks
    // An empty/negated-empty class (`[]`, `[!]`) is malformed in every
    // shell: the segment cannot be judged, so it asks.
    if (seg.includes("[]") || seg.includes("[!]") || seg.includes("[^]")) return true
    if (globTokens(seg) === undefined) return true // unclosed `[` asks
    if (GLOB_CANDIDATES.some((c) => globMatchText(seg, c))) return true
    // A sensitive DIRECTORY name as a segment also asks (`.gi?/config`).
    if ([...SENSITIVE_DIRS].some((d) => globMatchText(seg, d))) return true
  }
  return false
}

// ---------- path candidates ----------

/**
 * Candidates hidden inside one word (spec point 10): recursively split
 * at `=`, `:`, `@`, `<` and `,`, `;`, and after a short option
 * (`-d@.env`, `f=@.env`, `--data=@.env` all surface `@.env`/`.env`).
 * A `:` right after a drive letter is left alone.
 */
/** Candidates hidden in one word above this count ask (review A3 point 1). */
const WORD_CANDIDATES_MAX = 200

/**
 * Every tail of `word`, each start offset visited AT MOST ONCE — a tail
 * depends only on its start offset, so no depth recursion (the old
 * recursive version was exponential: `echo ` + `"a,".repeat(40)` took
 * 2.4 s). Split points: after `=`, `:`, `@`, `<`, `,`, `;` (a `:` right
 * after a drive letter is left alone), after a short option (`-d@…`)
 * and after a leading `@`. Above WORD_CANDIDATES_MAX candidates the
 * word asks (a sentinel `""` after the full word means "too many").
 */
function wordsCandidates(word: string): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  const push = (s: string): void => {
    if (!seen.has(s)) {
      seen.add(s)
      out.push(s)
    }
  }
  push(word)
  const visited = new Set<number>([0])
  const queue: number[] = [0]
  // One position-driven walk instead of a scan from every start offset
  // (that was O(n^2) on separator-dense words: review E point 0). The
  // drive-colon exception only needs the two characters before the `:`.
  for (let k = 1; k < word.length; k++) {
    const c = word[k]
    if (c === "=" || c === "<" || c === "," || c === ";" || c === "@") {
      if (!visited.has(k + 1)) {
        visited.add(k + 1)
        queue.push(k + 1)
      }
    } else if (c === ":") {
      const driveColon = k === 1 && /^[a-zA-Z]$/.test(word[0])
      if (!driveColon && !visited.has(k + 1)) {
        visited.add(k + 1)
        queue.push(k + 1)
      }
    }
  }
  // Short options split once, at the start of the word only: a `-x…` tail
  // that begins mid-word is a candidate of its own, not `-d@.env` (the `@`
  // split above already covers `--data=@.env`, and candidates can only
  // shorten, so skipping later `-x` tails hides nothing SENSITIVE:
  // `-d@.env` mid-word still yields `@.env` and `.env` via the `@` split).
  if (/^-[A-Za-z]/.test(word) && word.length > 2 && !visited.has(2)) {
    visited.add(2)
    queue.push(2)
  }
  if (word.startsWith("@") && word.length > 1 && !visited.has(1)) {
    visited.add(1)
    queue.push(1)
  }
  for (const start of queue) {
    push(word.slice(start))
    // Stop AT the limit: materialising every tail of a 4000-char word is
    // O(n^2) copying (review E point 0); past the limit the word asks.
    if (out.length > WORD_CANDIDATES_MAX) {
      out.push("")
      return out
    }
  }
  return out
}

const HOME_ROOTS = ["~", "$home", "%userprofile%", "$env:", "$userprofile"]

function hasHomeRoot(candidate: string): boolean {
  const low = candidate.toLowerCase()
  return HOME_ROOTS.some((root) => low.startsWith(root))
}

/** PowerShell drives that name secrets (review A3 point 9): `env:TOKEN`, `hkcu:…`. */
const SECRET_DRIVES = ["env:", "hkcu:", "hklm:", "cert:", "variable:", "function:", "alias:"]

function hasSecretDrive(candidate: string): boolean {
  const low = candidate.toLowerCase()
  return SECRET_DRIVES.some((d) => low.startsWith(d))
}

/** True when the word IS a secret drive (`env:`) or a path under one. */
function isSecretDriveWord(candidate: string): boolean {
  return hasSecretDrive(candidate)
}

/** True when `candidate` is absolute under the review's lexical rules. */
function isAbsoluteWord(candidate: string): boolean {
  return (
    /^[a-zA-Z]:[\\/]/.test(candidate) ||
    /^[a-zA-Z]:[^\\/]/.test(candidate) ||
    candidate.startsWith("/") ||
    candidate.startsWith("\\")
  )
}

/**
 * Makes a relative candidate absolute against `root` BEFORE any resolver
 * call (review A3 point 2): the real resolver is `fs.realpathSync`, which
 * resolves a relative path against the extension-host process folder,
 * never the workspace. Without a root, a relative candidate is returned
 * unchanged and NO resolver call is made with it (the caller judges it
 * lexically; `inside` still runs on the root-joined form when given).
 */
function absolutize(candidate: string, platform: string, root?: string): string {
  if (root === undefined || root === "") return candidate
  if (isAbsoluteWord(candidate) || hasHomeRoot(candidate)) return candidate
  const p = platform === "win32" ? path.win32 : path.posix
  return p.join(root, candidate)
}

/** Path segments of a candidate; splitting is bounded, so this is cheap. */
function pathSegmentCount(candidate: string): number {
  return candidate.replace(/\\/g, "/").split("/").length
}

// ---------- per-call resolution caches (review E point 0) ----------

/**
 * Memoised `resolveRealPath` per `denyReasonInner` call: the same
 * absolutized candidate is resolved many times while judging (the
 * sensitive check, the inside check, both readings of a segment, and the
 * repeated plain words of a long command), and the real resolver hits
 * the file system each time. The cache lives for one call only.
 */
interface ResolutionCache {
  resolved(candidate: string): string
  inside(candidate: string): boolean | undefined
}

function makeResolutionCache(
  platform: string,
  resolver: ((c: string) => string | undefined) | undefined,
  inside: ((c: string) => boolean) | undefined,
): ResolutionCache {
  const resolvedMap = new Map<string, string>()
  const insideMap = new Map<string, boolean>()
  return {
    resolved(candidate: string): string {
      const cached = resolvedMap.get(candidate)
      if (cached !== undefined) return cached
      const value = resolveRealPath(candidate, platform, resolver)
      resolvedMap.set(candidate, value)
      return value
    },
    inside(candidate: string): boolean | undefined {
      if (inside === undefined) return undefined
      const cached = insideMap.get(candidate)
      if (cached !== undefined) return cached
      const value = inside(candidate)
      insideMap.set(candidate, value)
      return value
    },
  }
}

/** True when a candidate carries a `..` segment or is absolute/home. */
function needsInsideCheck(candidate: string): boolean {
  if (candidate === "" || candidate === ".") return false
  if (candidate === "..") return true
  if (hasHomeRoot(candidate)) return true
  if (/^[a-zA-Z]:[\\/]/.test(candidate)) return true
  if (/^[a-zA-Z]:[^\\/]/.test(candidate)) return true // drive-relative `D:foo`
  if (candidate.startsWith("/") || candidate.startsWith("\\")) return true
  if (candidate.includes("..\\") || candidate.includes("../")) return true
  return false
}

/**
 * Judges one path candidate. Returns the pt-PT hit label when it must ask:
 * a sensitive segment, a home root, or a `..`/absolute path that the
 * inside checker cannot prove inside the workspace.
 *
 * `strippedReading` marks the second (backslash-removed) reading of a
 * segment: a drive pasted onto its path (`C:\ws\a.ts` -> `C:ws\a.ts`) is
 * an artifact of that reading, not a real drive-relative path, so it is
 * not judged as one (the plain reading already judged the real path).
 *
 * Relative candidates are made absolute against `root` BEFORE any
 * resolver call (review A3 point 2); without a root no resolver call is
 * made with a relative path. The real-path sensitive check judges only
 * the part BELOW the real root when the real path is inside it (point 3),
 * so a workspace under a folder named `.claude` does not ask for
 * everything; a NEW file behind a link to `.git` still asks because
 * `resolveRealPath` folds the nearest existing parent.
 */
function pathHit(
  candidate: string,
  inside: ((c: string) => boolean) | undefined,
  platform: string,
  resolver?: (c: string) => string | undefined,
  strippedReading?: boolean,
  root?: string,
  cache?: ResolutionCache,
): DenyHit | undefined {
  if (candidate === "") return undefined
  // Segment budget (review E point 0): asks BEFORE any resolver call.
  if (pathSegmentCount(candidate) > AUTO_PATH_MAX_SEGMENTS) {
    return { code: TOO_LARGE_CODE, label: TOO_LARGE_LABEL }
  }
  const resolve = cache ? cache.resolved.bind(cache) : (c: string): string => resolveRealPath(c, platform, resolver)
  const insideCached =
    inside !== undefined && cache
      ? (c: string): boolean => cache.inside(c) ?? inside(c)
      : inside
  if (/^file:/i.test(candidate)) {
    return { code: "outside-workspace", label: `caminho fora do workspace: ${candidate}` }
  }
  if (hasSecretDrive(candidate)) {
    return { code: "sensitive-file", label: `ficheiro sensível: ${candidate}` }
  }
  if (strippedReading) {
    if (/^[a-zA-Z]:[^\\/]/.test(candidate)) return undefined
  } else if (/^[a-zA-Z]:[^\\/]/.test(candidate)) {
    return { code: "outside-workspace", label: `caminho fora do workspace: ${candidate}` }
  }
  // A workspace that itself sits under a `.claude` folder must not ask
  // for everything (review A3 point 3): when the candidate is inside the
  // root, judge only the part BELOW the root for sensitivity.
  const judgedCandidate = candidateBelowRoot(candidate, platform, root)
  if (pathTouchesSensitive(judgedCandidate)) {
    return { code: "sensitive-file", label: `ficheiro sensível: ${candidate}` }
  }
  if (globCouldMatchSensitive(judgedCandidate)) {
    return { code: "sensitive-file", label: `ficheiro sensível: ${candidate}` }
  }
  // Real path (points 2–3): absolutize against root first, then let
  // resolveRealPath fold the nearest existing parent (a new file behind
  // a junction to .git asks). Judge only the part below the real root
  // when inside it; outside the root judge the whole real path.
  const hasRoot = root !== undefined && root !== ""
  const absolute = absolutize(candidate, platform, root)
  if (resolver && (hasRoot || isAbsoluteWord(candidate) || hasHomeRoot(candidate))) {
    const real = resolve(resolveWordPath(absolute))
    const judged = relativeBelowRoot(absolute, real, platform, root)
    if (judged !== undefined && real !== resolveWordPath(absolute)) {
      if (pathTouchesSensitive(judged) || globCouldMatchSensitive(judged)) {
        return { code: "sensitive-file", label: `ficheiro sensível: ${candidate}` }
      }
    } else if (judged === undefined && (pathTouchesSensitive(real) || globCouldMatchSensitive(real))) {
      return { code: "sensitive-file", label: `ficheiro sensível: ${candidate}` }
    }
  }
  // Inside check (spec point 12): every candidate with a separator — and
  // a plain word too, harmless because an unknown word resolves inside.
  // The resolver is only ever called with the root-absolutized form.
  const hasSep = /[\\/]/.test(candidate)
  if (!needsInsideCheck(candidate) && !inside) return undefined
  if (!needsInsideCheck(candidate) && !hasSep) {
    // A plain word: still run `inside` when given (a link can point out);
    // a word that is not a path-like token resolves inside and costs nothing.
    // Option-like words (`--noEmit`, `-rf`) and commit-message words are
    // not paths: judging them would ask on every daily command.
    if (inside && !candidate.startsWith("-")) {
      const plainResolved = resolve(resolveWordPath(absolute))
      if (!insideCached!(plainResolved)) {
        return { code: "outside-workspace", label: `caminho fora do workspace: ${candidate}` }
      }
    }
    return undefined
  }
  if (hasHomeRoot(candidate)) {
    return { code: "outside-workspace", label: `caminho fora do workspace: ${candidate}` }
  }
  const resolved = resolve(resolveWordPath(absolute))
  if (inside) {
    if (!insideCached!(resolved)) {
      return { code: "outside-workspace", label: `caminho fora do workspace: ${candidate}` }
    }
    return undefined
  }
  return { code: "outside-workspace", label: `caminho fora do workspace: ${candidate}` }
}

/**
 * The part of `candidate` below `root`, when the candidate is inside
 * the root (lexically, after absolutizing against the root); otherwise
 * the candidate itself. Backslashes are normalized away and, on win32,
 * case is folded, so a `/`-root matches a `\`-candidate.
 */
function candidateBelowRoot(candidate: string, platform: string, root?: string): string {
  if (root === undefined || root === "") return candidate
  const absolute = absolutize(candidate, platform, root)
  const below = relativeBelowRoot(absolute, resolveWordPath(absolute), platform, root)
  return below !== undefined ? below : candidate
}

/**
 * The part of `real` below the real root, when `real` is inside the
 * (lexically resolved) root; `undefined` when it is not. Judging only
 * this part keeps a workspace that itself sits under a `.claude` folder
 * from asking for everything (review A3 point 3).
 */
function relativeBelowRoot(
  _absolute: string,
  real: string,
  platform: string,
  root?: string,
): string | undefined {
  if (root === undefined || root === "") return undefined
  const p = platform === "win32" ? path.win32 : path.posix
  // Compare case-insensitively on win32 (backslashes normalized away):
  // `path.win32.relative` on a `/`-root against a `\`-real path goes
  // wrong, so normalize both to the same form first.
  const lower = (s: string): string => (platform === "win32" ? s.split("\\").join("/").toLowerCase() : s)
  const realRoot = lower(resolveWordPath(absolutize(root, platform, root)))
  const rel = p.relative(realRoot, lower(real))
  if (rel === "" || rel === ".." || rel.startsWith(".." + p.sep) || p.isAbsolute(rel)) return undefined
  return rel
}

/** Judges a word and every candidate hidden inside it. */
function wordHit(
  word: string,
  inside: ((c: string) => boolean) | undefined,
  platform: string,
  resolver?: (c: string) => string | undefined,
  strippedReading?: boolean,
  root?: string,
  cache?: ResolutionCache,
): DenyHit | undefined {
  // Segment budget (review E point 0): a single over-deep word asks
  // BEFORE generating candidates or touching the file system. A word
  // with very many separators has just as many split candidates (one per
  // separator), so the same budget applies to the separator count.
  if (pathSegmentCount(word) > AUTO_PATH_MAX_SEGMENTS) {
    return { code: TOO_LARGE_CODE, label: TOO_LARGE_LABEL }
  }
  let separators = 0
  for (const ch of word) {
    if (ch === "=" || ch === "," || ch === ";" || ch === "@" || ch === "<" || ch === ":") separators++
    if (separators > AUTO_PATH_MAX_SEGMENTS) {
      return { code: TOO_LARGE_CODE, label: TOO_LARGE_LABEL }
    }
  }
  const candidates = wordsCandidates(word)
  // Above the per-word limit the word asks (review A3 point 1) — but a
  // real hit among the candidates found so far wins first. The sentinel
  // is a trailing `""` PAST the limit; a trailing separator (`f=`) also
  // yields an empty tail, which is normal and not the sentinel.
  const tooMany = candidates.length > WORD_CANDIDATES_MAX && candidates[candidates.length - 1] === ""
  for (const candidate of candidates) {
    if (candidate === "") continue
    const hit = pathHit(candidate, inside, platform, resolver, strippedReading, root, cache)
    if (hit) return hit
  }
  if (tooMany) {
    return { code: "too-many-candidates", label: "palavra com demasiadas partes para julgar" }
  }
  return undefined
}

// ---------- package runners (spec point 16 + review A3 point 6) ----------

/**
 * True for `npx`/`bunx`/`bun x`/`bunx`/`npm exec|x`/`pnpm dlx|exec`/
 * `yarn dlx|exec`; options may come BEFORE the subcommand
 * (`npm --silent exec`, `pnpm --silent dlx`).
 */
function isPackageRunner(name: string, args: readonly string[]): boolean {
  const lower = args.map((a) => a.toLowerCase())
  if (name === "npx" || name === "bunx") return true
  if (name === "bun" && lower.includes("x")) return true
  if (name === "npm" && lower.some((a) => a === "exec" || a === "x")) return true
  if (name === "pnpm" && lower.some((a) => a === "dlx" || a === "exec")) return true
  if (name === "yarn" && lower.some((a) => a === "dlx" || a === "exec")) return true
  return false
}

/**
 * Words after the runner judged as commands of their own: from EVERY
 * word that does not begin with `-` (the runner subcommand word is
 * skipped wherever it appears), both the single word and the slice
 * from that word on (`npx -p x rimraf src` judges `x`, `rimraf` and
 * `rimraf src`; `npm exec -- node -e 1` judges `node` and `node -e 1`).
 */
function runnerInnerSegments(name: string, args: readonly string[]): ScanSegment[] {
  const subcommands = new Set(["exec", "x", "dlx"])
  const out: ScanSegment[] = []
  for (let i = 0; i < args.length; i++) {
    const w = args[i]
    const lw = w.toLowerCase()
    if (lw.startsWith("-")) continue
    if ((name === "npm" || name === "pnpm" || name === "yarn" || name === "bun") && subcommands.has(lw)) continue
    out.push({ words: [w], redirects: [], pipedInput: false })
    out.push({ words: args.slice(i), redirects: [], pipedInput: false })
  }
  return out
}

/**
 * Review A3 point 6: judge the words after a package runner as a
 * command of their own with all per-command rules (runner names,
 * interpreters, deletes, git, publish), starting at EVERY word that
 * does not begin with `-`. `-c`/`--call`/`--call=` anywhere asks.
 * `npx tsc --noEmit`, `npx eslint src --fix`, `npx vitest run` stay free.
 */
function isPackageRunnerHit(seg: ScanSegment): DenyHit | undefined {
  const name = commandName(seg.words[0] ?? "")
  const args = seg.words.slice(1)
  if (!isPackageRunner(name, args)) return undefined
  if (args.some((w) => w === "-c" || w === "--call" || w.startsWith("--call="))) {
    return { code: "runner-command", label: `executor de pacotes: ${seg.words[0]}` }
  }
  for (const innerSeg of runnerInnerSegments(name, args)) {
    const runner = isRunnerHit(innerSeg)
    if (runner) return runner
    const del = isDeleteHit(innerSeg)
    if (del) return del
    const git = isGitHit(innerSeg)
    if (git) return git
    const pub = isPackagePublishHit(innerSeg)
    if (pub) return pub
    const danger = isDangerousHead(innerSeg)
    if (danger) return danger
  }
  return undefined
}

// ---------- per-segment rules ----------

/**
 * Spec point 14: an interpreter asks unless the first argument is the
 * script or a harmless option (`--version`, `-v`, `--help`, `--test`,
 * `--check`, `python -m`). Any other option before the script asks.
 * The base name is version-stripped (`python3.12`, `node22`).
 */
function isInterpreterInline(name: string, args: readonly string[]): boolean {
  const base = name.replace(/\d+(\.\d+)*$/, "")
  if (!isInterpreterName(base)) return false
  // deno/bun sub-commands that run inline code.
  if (base === "deno" && (args[0]?.toLowerCase() === "eval" || args[0]?.toLowerCase() === "run")) {
    if (args[0].toLowerCase() === "eval") return true
    // `deno run -A/--allow-all …` grants full permissions: it can read
    // ~/.ssh or write anywhere, so it asks like the inline forms.
    return args.slice(1).some(
      (a) =>
        a === "-A" ||
        a.startsWith("--allow-all") ||
        a.startsWith("--allow-read") ||
        a.startsWith("--allow-write") ||
        a.startsWith("--allow-net") ||
        a.startsWith("--allow-env") ||
        a.startsWith("--allow-run"),
    )
  }
  if (base === "bun" && (args[0]?.toLowerCase() === "x" || args[0]?.toLowerCase() === "run")) {
    // `bun x -e` asks; `bun x <pkg>` is judged by the runner rules.
    return args.some((a) => a === "-e" || a === "--eval")
  }
  if (args.length === 0) return true // REPL: nothing written, code runs inline
  const first = args[0].toLowerCase()
  // Harmless first options.
  if (["--version", "-v", "-V", "--help", "--test", "--check"].includes(first)) return false
  if (base === "python" || base === "py" || base === "pythonw") {
    if (first === "-m") return false
  }
  if (first === "-") return true // stdin
  if (first.startsWith("-")) {
    // Any other option before the script: -c, -e, -p, -pe, -Ic, --eval=x,
    // -r (preload), -ne … all ask.
    return true
  }
  return false // a script path follows
}

function isDeleteHit(seg: ScanSegment): DenyHit | undefined {
  const name = commandName(seg.words[0] ?? "")
  const args = seg.words.slice(1)
  const lower = lowerWords(args)

  if (name === "find") {
    // Review A3 point 10: -fprint/-fprint0/-fprintf/-fls write files too.
    if (
      lower.some((a) =>
        ["-delete", "-exec", "-execdir", "-ok", "-okdir", "-fprint", "-fprint0", "-fprintf", "-fls"].includes(a),
      )
    ) {
      return { code: "recursive-delete", label: "find destrutivo (-delete/-exec)" }
    }
    return undefined
  }

  if (name === "rimraf") {
    return { code: "recursive-delete", label: "rimraf" }
  }

  // Spec point 16 + review A3 point 6: package runners are judged by
  // isPackageRunnerHit; a `rimraf` package/version word also asks here.
  const pkgRun = runnerInnerSegments(name, seg.words.slice(1))
    .map((s) => (s.words[0] ?? "").toLowerCase())
    .find((w) => w === "rimraf" || w.startsWith("rimraf@"))
  if (pkgRun !== undefined) {
    return { code: "recursive-delete", label: "rimraf" }
  }

  if (name === "rm" || RM_HEADS.has(name)) {
    if (hasRecursiveOrForce(args)) {
      return { code: "recursive-delete", label: "apagar recursivo/forçado" }
    }
  }
  return undefined
}

function isGitHit(seg: ScanSegment): DenyHit | undefined {
  const name = commandName(seg.words[0] ?? "")
  if (name !== "git") return undefined
  const rawArgs = seg.words.slice(1)
  const args = lowerWords(rawArgs)
  if (args.includes("push")) return { code: "git-push", label: "git push" }
  // `-c` (lowercase, config) asks; `-C` (uppercase, directory) is free and
  // its argument is judged by the path checks like any other word. Case is
  // compared on the RAW words: lowercasing would turn `-C` into `-c`.
  const hasConfigFlag = rawArgs.some(
    (a) =>
      a === "-c" ||
      a.startsWith("-c=") ||
      a.startsWith("--config-env") ||
      a.startsWith("--exec-path"),
  )
  if (hasConfigFlag) return { code: "git-config", label: "git -c/--config-env/--exec-path" }
  if (args.includes("config")) return { code: "git-config", label: "git config" }
  if (args.includes("filter-branch")) return { code: "git-filter-branch", label: "git filter-branch" }
  if (args.includes("send-pack")) return { code: "git-send-pack", label: "git send-pack" }
  if (args.includes("difftool")) return { code: "git-difftool", label: "git difftool" }
  if (args.includes("mergetool")) return { code: "git-mergetool", label: "git mergetool" }
  // `git submodule foreach x`
  const subIdx = args.indexOf("submodule")
  if (subIdx >= 0 && args.slice(subIdx + 1).includes("foreach")) {
    return { code: "git-submodule-foreach", label: "git submodule foreach" }
  }
  // `git bisect run x`
  const bisectIdx = args.indexOf("bisect")
  if (bisectIdx >= 0 && args.slice(bisectIdx + 1).includes("run")) {
    return { code: "git-bisect-run", label: "git bisect run" }
  }
  // `git rebase --exec x`; review A3 point 8: any short group containing
  // `x` (`-xfoo`, `-ix`) and any long option starting `--ex` asks.
  if (
    args.includes("rebase") &&
    args.some((a) => a === "-x" || /^-[a-z0-9]*x[a-z0-9]*$/i.test(a) || a.startsWith("--ex"))
  ) {
    return { code: "git-rebase-exec", label: "git rebase --exec" }
  }
  // Review A3 point 8: `ext::` transports run a command.
  if (seg.words.slice(1).some((w) => w.startsWith("ext::"))) {
    return { code: "git-ext-transport", label: "transporte git ext::" }
  }
  // Long options can be abbreviated: reset --ha, clean --for (spec point 17).
  if (args.includes("clean") && args.some((a) => /^-[a-z]*f[a-z]*$/.test(a) || a.startsWith("--f"))) {
    return { code: "git-clean-force", label: "git clean -f" }
  }
  if (args.includes("reset")) {
    const hard = args.some((a) => a.startsWith("--h"))
    if (hard) return { code: "git-reset-hard", label: "git reset --hard" }
  }
  return undefined
}

function isPackagePublishHit(seg: ScanSegment): DenyHit | undefined {
  const name = commandName(seg.words[0] ?? "")
  if (!["npm", "pnpm", "yarn", "bun"].includes(name)) return undefined
  const args = lowerWords(seg.words.slice(1))
  if (args.includes("publish")) return { code: "package-publish", label: `${name} publish` }
  // Review A3 point 7: npm abbreviations of publish/unpublish ask.
  if (name === "npm") {
    const hit = args.find((a) => a === "unpublish" || (a.length >= 3 && "unpublish".startsWith(a)))
    if (hit) return { code: "package-publish", label: `npm ${hit}` }
    const pub = args.find((a) => a.length >= 3 && "publish".startsWith(a))
    if (pub) return { code: "package-publish", label: `npm ${pub}` }
  }
  return undefined
}

function isRunnerHit(seg: ScanSegment): DenyHit | undefined {
  const name = commandName(seg.words[0] ?? "")
  if (name === "") return undefined
  if (RUNNERS.has(name) || KEYWORDS.has(name)) {
    return { code: "runner-command", label: `comando que delega: ${seg.words[0]}` }
  }
  if (isInterpreterName(name)) {
    if (seg.pipedInput) {
      return { code: "interpreter-pipe", label: `interpretador com entrada por pipe: ${seg.words[0]}` }
    }
    if (isInterpreterInline(name, seg.words.slice(1))) {
      return { code: "interpreter-inline", label: `interpretador com código embutido: ${seg.words[0]}` }
    }
  }
  return undefined
}

function isDangerousHead(seg: ScanSegment): DenyHit | undefined {
  const name = commandName(seg.words[0] ?? "")
  const args = lowerWords(seg.words.slice(1))
  if (name === "reg" && (args[0] === "add" || args[0] === "delete")) {
    return { code: "dangerous-command", label: `reg ${args[0]}` }
  }
  if (name === "dd" && seg.words.slice(1).some((w) => /^of=/i.test(w))) {
    return { code: "dangerous-command", label: "dd com of=" }
  }
  if (name === "format" || name === "mkfs" || name.startsWith("mkfs.")) {
    return { code: "dangerous-command", label: name }
  }
  if (["shutdown", "reboot", "halt", "poweroff"].includes(name)) {
    return { code: "dangerous-command", label: name }
  }
  if (name === "chmod" || name === "chown") {
    if (seg.words.slice(1).some((w) => w === "-R" || w === "--recursive" || /^-[a-z]*r/i.test(w))) {
      return { code: "dangerous-command", label: `${name} -R` }
    }
  }
  return undefined
}

/**
 * Download combined with execution in the same command (rule 4): any
 * downloader segment plus any other segment that is an interpreter or
 * runs a local file (`./x`, `sh x` — covered by the runner rule too).
 */
function downloadHit(segments: readonly ScanSegment[]): DenyHit | undefined {
  const hasDownloader = segments.some((s) => DOWNLOADERS.has(commandName(s.words[0] ?? "")))
  if (!hasDownloader) return undefined
  for (const seg of segments) {
    const name = commandName(seg.words[0] ?? "")
    if (DOWNLOADERS.has(name)) continue
    if (isInterpreterName(name)) {
      return { code: "download-to-interpreter", label: "transferência executada por um interpretador" }
    }
    const first = seg.words[0] ?? ""
    if (first.startsWith("./") || first.startsWith(".\\")) {
      return { code: "download-to-interpreter", label: "transferência executada: ficheiro local" }
    }
  }
  return undefined
}

// ---------- the deny list ----------

/**
 * The deny list (pure, T65): returns the reason to ask, or `undefined` when
 * the request may go to the classifier. Checked BEFORE the classifier; a
 * hit goes straight to the card and the classifier is never called.
 * `isTargetInside` resolves a candidate path against the conversation
 * root; without it, any absolute/home/`..` token in a command asks.
 */
export function denyReasonInner(
  request: AutoModeRequest,
  options: DenyOptions = {},
): DenyHit | undefined {
  const type = normType(request.type)
  if (type === "" || !KNOWN_TYPES.has(type)) {
    return { code: "unknown-type", label: "tipo de pedido desconhecido" }
  }
  if (type === "doom_loop") return { code: "doom-loop", label: "doom_loop" }
  if (type === "external_directory") {
    return { code: "external-directory", label: "pasta fora do workspace" }
  }
  if (options.subagentOtherDirectory) {
    return { code: "subagent-other-directory", label: "pedido de subagente de outra pasta" }
  }

  const platform = options.platform ?? "win32"
  const inside = options.inside
  const resolver = options.resolver
  const root = options.root
  const cache = makeResolutionCache(platform, resolver, inside)
  const patterns = (request.patterns ?? []).filter((p) => typeof p === "string" && p !== "")
  const filepath = typeof request.filepath === "string" ? request.filepath : undefined

  if (type === "edit") {
    if (!filepath && patterns.length === 0) {
      return { code: "missing-filepath", label: "edição sem caminho" }
    }
    const named = [filepath, ...patterns].filter((x): x is string => typeof x === "string" && x !== "")
    for (const candidate of named) {
      const hit = pathHit(candidate, inside, platform, resolver, undefined, root, cache)
      if (hit) return hit
    }
    return undefined
  }

  if (type === "bash") {
    const command = typeof request.command === "string" ? request.command : undefined
    if (command === undefined || command.trim() === "") {
      return { code: "missing-command", label: "comando não disponível para julgar" }
    }
    if (command.length > AUTO_COMMAND_MAX) {
      return { code: "command-too-long", label: "comando demasiado longo para julgar" }
    }
    const scanned = scanCommand(command)
    if (scanned.kind === "complex") {
      return { code: "complex-command", label: "comando complexo" }
    }
    const segments = scanned.segments
    if (segments.length === 0) {
      return { code: "complex-command", label: "comando complexo" }
    }
    // Whole-command budget (review E point 0): words plus redirection
    // targets across all segments — asks before any file-system call.
    // Both readings share the plain words, so the plain count is the one.
    let tokenCount = 0
    for (const seg of segments) {
      tokenCount += seg.words.length + seg.redirects.length
      if (tokenCount > AUTO_COMMAND_MAX_WORDS) {
        return { code: TOO_LARGE_CODE, label: TOO_LARGE_LABEL }
      }
    }
    // A segment's SECOND reading re-judges every word; with many words the
    // pair of readings (plus candidates per word and resolver walks) is
    // the slow path the probe measured. Over the budget the segment asks
    // at once, whatever reading — a backslash in the plain text is not
    // judged any further.
    for (const seg of segments) {
      if (seg.words.length > AUTO_COMMAND_MAX_WORDS / 2) {
        return { code: TOO_LARGE_CODE, label: TOO_LARGE_LABEL }
      }
    }

    // Patterns of a bash request name extra targets (never `detail`).
    for (const p of patterns) {
      const hit = pathHit(p, inside, platform, resolver, undefined, root, cache)
      if (hit?.code === "sensitive-file") return hit
    }

    // Judge each segment in both readings (spec: backslash in arguments).
    const readings = (seg: ScanSegment): Array<{ seg: ScanSegment; stripped: boolean }> => {
      const out: Array<{ seg: ScanSegment; stripped: boolean }> = [{ seg, stripped: false }]
      if (seg.strippedWords) {
        out.push({
          seg: { ...seg, words: seg.strippedWords, redirects: seg.strippedRedirects ?? seg.redirects },
          stripped: true,
        })
      }
      return out
    }

    for (const seg of segments) {
      for (const { seg: reading, stripped } of readings(seg)) {
        const first = reading.words[0]
        if (first === undefined && reading.redirects.length === 0) continue
        // Assignments before a command ask.
        if (first !== undefined && /^[A-Za-z_][A-Za-z0-9_]*=/.test(first)) {
          return { code: "assignment-prefix", label: "atribuição antes do comando" }
        }
        // Words first: path candidates (whole word and after
        // `=`/`@`/`:`/short option) and secret drives — sensitive hits
        // and secret drives. The outside-workspace (inside-failure) hit
        // is deferred until after the per-command rules: `--exec-path=/x`
        // asks as git-config, not merely as an outside path. A URL as a
        // whole word is skipped, but candidates hidden inside it (e.g.
        // `--data=@.env`) are still judged.
        let deferredOutside: DenyHit | undefined
        for (const w of reading.words) {
          if (isUrl(w)) {
            // `curl file:///…` asks (spec point 11); other URLs pass.
            if (/^file:/i.test(w)) {
              return { code: "outside-workspace", label: `caminho fora do workspace: ${w}` }
            }
            continue
          }
          // cmd-style switches (`/S`, `/Q`, `/F`, `/S/Q` of rd/del) are
          // options, not paths: the delete rules judge them below.
          if (/^\/[a-z/]+$/i.test(w)) continue
          if (isSecretDriveWord(w)) {
            return { code: "sensitive-file", label: `ficheiro sensível: ${w}` }
          }
          const hit = wordHit(w, inside, platform, resolver, stripped, root, cache)
          if (hit) {
            if (hit.code === "outside-workspace") deferredOutside ??= hit
            else return hit
          }
        }
        // Redirection targets before the per-command rules: a `<`
        // glued to a word (`f=<.env`) is read by the scanner as a
        // redirect, so its target is judged here, before any rule
        // that could mask it.
        for (const target of reading.redirects) {
          if (target.startsWith("&")) continue
          const low = target.toLowerCase()
          if (low === "/dev/null" || low === "nul" || low === "/dev/null/") continue
          const hit = wordHit(target, inside, platform, resolver, stripped, root, cache)
          if (hit) return hit
        }

        const runner = isRunnerHit(reading)
        if (runner) return runner
        const pkgRunner = isPackageRunnerHit(reading)
        if (pkgRunner) return pkgRunner
        const del = isDeleteHit(reading)
        if (del) return del
        const git = isGitHit(reading)
        if (git) return git
        const pub = isPackagePublishHit(reading)
        if (pub) return pub
        const danger = isDangerousHead(reading)
        if (danger) return danger
        // A deferred outside-workspace hit from the words pass.
        if (deferredOutside) return deferredOutside
      }
    }

    const dl = downloadHit(segments)
    if (dl) return dl
    return undefined
  }

  // webfetch and any other known type: patterns named sensitive files ask.
  for (const candidate of patterns) {
    const hit = pathHit(candidate, inside, platform, resolver, undefined, root, cache)
    if (hit) return hit
  }
  if (filepath) {
    const hit = pathHit(filepath, inside, platform, resolver, undefined, root, cache)
    if (hit) return hit
  }
  return undefined
}

/**
 * The deny list (spec point 8): any exception while judging is an ask.
 * The feature approves without the user, so a throw must never become a
 * silent pass (or a crash that strands the request without a card).
 */
export function denyReason(
  request: AutoModeRequest,
  options: DenyOptions = {},
): DenyHit | undefined {
  try {
    return denyReasonInner(request, options)
  } catch {
    return { code: "internal-error", label: "erro interno ao julgar o pedido" }
  }
}
