/**
 * Pure logic for plugin management and Claude Code plugin conversion (T72,
 * no `vscode` import, unit-tested in Node): npm package name validation,
 * the project config `plugin` list edits, safe file-name segments, flat
 * frontmatter reading and safe writing, Claude tool allow-list conversion
 * to the OpenCode `tools` map, and `${CLAUDE_PLUGIN_ROOT}` replacement with
 * platform shell quoting. The Claude-to-OpenCode content conversions live
 * in `src/core/pluginConvert.ts`; scan/plan/write in
 * `src/core/pluginImport.ts`.
 *
 * User-visible strings returned here are pt-PT (AGENTS.md); code, comments
 * and tests are English.
 */
import { splitTopLevelCommas } from "./rules.ts"
import { isDangerousPermissionKey } from "./permissionRules.ts"

// ---------- npm names and plugin entries ----------

/** One npm name part (package or scope): lowercase url-friendly, starts alnum. */
const NPM_PART = /^[a-z0-9][a-z0-9._-]*$/

/** `true` when `value` is a usable npm package name part (lowercase etc.). */
function isNpmPart(v: string): boolean {
  return v.length > 0 && v.length <= 214 && NPM_PART.test(v) && !v.endsWith(".") && !v.includes("..")
}

/** Cleaned npm package name (`name` or `@scope/name`), or `undefined`. */
export function cleanNpmPackageName(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined
  const name = value.trim()
  if (name === "" || name.length > 214 || /[\s]/.test(name)) return undefined
  if (name.startsWith("@")) {
    const slash = name.indexOf("/")
    if (slash <= 1) return undefined
    const scope = name.slice(1, slash)
    const pkg = name.slice(slash + 1)
    return isNpmPart(scope) && isNpmPart(pkg) ? name : undefined
  }
  return isNpmPart(name) ? name : undefined
}

/** Pt-PT error for a bad npm package name, or `undefined` when valid. */
export function npmPackageError(value: unknown): string | undefined {
  if (typeof value !== "string" || value.trim() === "") return "Indica o nome do pacote npm do plugin."
  if (cleanNpmPackageName(value) !== undefined) return undefined
  return "Nome de pacote npm inválido: só minúsculas, números, hífen, underscore e ponto; pode começar por @scope/."
}

/** A version or dist-tag after `@` in a plugin specifier. */
const PLUGIN_VERSION = /^[A-Za-z0-9][A-Za-z0-9._+\-]*$/

/** A validated plugin entry: an npm specifier or a file path. */
export interface CleanPluginEntry {
  kind: "npm" | "path"
  entry: string
}

/**
 * Parses a plugin entry typed by the user. A text starting with `@` is
 * always an npm specifier and must be a valid (scoped) npm name with an
 * optional `@version`; an address with a URI scheme (`https://…`) is
 * refused outright. Anything else containing a separator, starting with
 * `.` or a drive letter, or ending in a script extension is a file path.
 * Returns `undefined` when unusable; the caller checks that a file path
 * exists (run 2).
 */
export function cleanPluginEntry(value: unknown): CleanPluginEntry | undefined {
  if (typeof value !== "string") return undefined
  const raw = value.trim()
  if (raw === "" || /[\r\n\0]/.test(raw)) return undefined
  if (raw.startsWith("@")) {
    const at = raw.lastIndexOf("@")
    if (at > 0) {
      const name = raw.slice(0, at)
      const version = raw.slice(at + 1)
      return cleanNpmPackageName(name) !== undefined && PLUGIN_VERSION.test(version)
        ? { kind: "npm", entry: `${name}@${version}` }
        : undefined
    }
    const name = cleanNpmPackageName(raw)
    return name !== undefined ? { kind: "npm", entry: name } : undefined
  }
  if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(raw) && !/^[A-Za-z]:[\\/]/.test(raw) && !/^[A-Za-z]:$/.test(raw)) {
    return undefined
  }
  const looksPath =
    /[\\/]/.test(raw) || raw.startsWith(".") || /^[A-Za-z]:[\\/]/.test(raw) || /\.(?:js|mjs|cjs|ts|mts|cts)$/i.test(raw)
  if (looksPath) return { kind: "path", entry: raw }
  const at = raw.lastIndexOf("@")
  if (at > 0) {
    const name = raw.slice(0, at)
    const version = raw.slice(at + 1)
    return cleanNpmPackageName(name) !== undefined && PLUGIN_VERSION.test(version)
      ? { kind: "npm", entry: `${name}@${version}` }
      : undefined
  }
  const name = cleanNpmPackageName(raw)
  return name !== undefined ? { kind: "npm", entry: name } : undefined
}

/** Pt-PT error for a bad plugin entry, or `undefined` when valid. */
export function pluginEntryError(value: unknown): string | undefined {
  if (typeof value !== "string" || value.trim() === "") return "Indica o nome npm do plugin ou o caminho de um ficheiro."
  if (cleanPluginEntry(value) !== undefined) return undefined
  return "Entrada inválida: usa um nome de pacote npm (ex.: opencode-plugin-x ou @scope/pkg@1.2.3) ou o caminho de um ficheiro."
}

/** The `plugin` entries of a config object (raw values, copied). */
export function pluginEntriesOf(config: unknown): unknown[] {
  if (!config || typeof config !== "object" || Array.isArray(config)) return []
  const raw = (config as Record<string, unknown>).plugin
  return Array.isArray(raw) ? [...raw] : []
}

/** Expected identity of a plugin entry for a stale-proof removal. */
export interface ExpectedPluginEntry {
  /** Exact entry value as JSON-comparable text (see `pluginEntryKey`). */
  key: string
}

/** Stable comparison key of one plugin entry (tuples compare structurally). */
export function pluginEntryKey(entry: unknown): string {
  try {
    return JSON.stringify(entry) as string
  } catch {
    return String(entry)
  }
}

/**
 * New config with `entry` appended to the `plugin` list (other entries,
 * string or `[name, options]` tuples, preserved unchanged; duplicates of
 * the exact same string are not added again). A `plugin` value that is
 * present but NOT a list is refused with an error — never replaced
 * silently (data loss).
 */
export function withPluginEntryAdded(
  config: unknown,
  entry: string,
): { kind: "ok"; config: Record<string, unknown> } | { kind: "error"; message: string } {
  const base: Record<string, unknown> =
    config && typeof config === "object" && !Array.isArray(config) ? { ...(config as Record<string, unknown>) } : {}
  if (base.plugin !== undefined && !Array.isArray(base.plugin)) {
    return { kind: "error", message: "A chave «plugin» do opencode.json não é uma lista: não substituo sem perguntar. Edita-a à mão ou apaga-a e tenta outra vez." }
  }
  const list = pluginEntriesOf(base)
  // Already listed: the same object back, so the caller can skip the write.
  if (list.some((e) => e === entry)) return { kind: "ok", config: config as Record<string, unknown> }
  list.push(entry)
  base.plugin = list
  return { kind: "ok", config: base }
}

/**
 * New config with the entry at `index` removed. `expected` is the entry
 * the user saw (its `pluginEntryKey`); when the entry at `index` is no
 * longer that entry (the file changed in between), the removal refuses
 * with an error instead of removing the wrong entry. An unknown index
 * also refuses. A non-list `plugin` value refuses too. When the list
 * becomes empty the key is removed.
 */
export function withPluginEntryRemoved(
  config: unknown,
  index: number,
  expected?: ExpectedPluginEntry,
): { kind: "ok"; config: Record<string, unknown> } | { kind: "error"; message: string } {
  const base: Record<string, unknown> =
    config && typeof config === "object" && !Array.isArray(config) ? { ...(config as Record<string, unknown>) } : {}
  if (base.plugin !== undefined && !Array.isArray(base.plugin)) {
    return { kind: "error", message: "A chave «plugin» do opencode.json não é uma lista: não substituo sem perguntar. Edita-a à mão ou apaga-a e tenta outra vez." }
  }
  const list = pluginEntriesOf(base)
  if (!Number.isInteger(index) || index < 0 || index >= list.length) {
    return { kind: "error", message: "Essa entrada já não existe (o ficheiro pode ter mudado). Abre outra vez a lista de plugins." }
  }
  if (expected !== undefined && pluginEntryKey(list[index]) !== expected.key) {
    return { kind: "error", message: "Essa entrada já não existe (o ficheiro pode ter mudado). Abre outra vez a lista de plugins." }
  }
  list.splice(index, 1)
  if (list.length > 0) base.plugin = list
  else delete base.plugin
  return { kind: "ok", config: base }
}

// ---------- safe file-name segments ----------

const WINDOWS_RESERVED = new Set([
  "con", "prn", "aux", "nul",
  "com0", "com1", "com2", "com3", "com4", "com5", "com6", "com7", "com8", "com9",
  "lpt0", "lpt1", "lpt2", "lpt3", "lpt4", "lpt5", "lpt6", "lpt7", "lpt8", "lpt9",
])

/**
 * Pt-PT refusal for one target file-name segment (a single path component
 * derived from plugin content), or `undefined` when the segment is clean:
 * non-empty, no separators, no `..`, no Windows reserved name (CON, PRN,
 * AUX, NUL, COM0–9, LPT0–9, also as the stem before a dot), no trailing
 * dot or space, no alternate-stream `:` and no other illegal/control
 * characters, at most 255 characters.
 */
export function fileSegmentError(name: unknown): string | undefined {
  if (typeof name !== "string" || name === "") return "Nome de ficheiro vazio no plugin."
  if (name !== name.trim()) return `Nome de ficheiro com espaços nas bordas: «${name}».`
  if (name === "." || name === ".." || name.includes("..")) return `Nome de ficheiro recusado («..»): «${name}».`
  if (/[/\\]/.test(name)) return `Nome de ficheiro com separadores de caminho: «${name}».`
  // eslint-disable-next-line no-control-regex
  if (/[<>"|:?*\x00-\x1f\x7f]/.test(name)) return `Nome de ficheiro com caracteres inválidos: «${name}».`
  if (name.endsWith(".") || name.endsWith(" ")) return `Nome de ficheiro acabado em ponto ou espaço: «${name}».`
  const stem = name.split(".")[0].toLowerCase()
  if (WINDOWS_RESERVED.has(stem) || WINDOWS_RESERVED.has(name.toLowerCase())) {
    return `Nome de ficheiro reservado pelo Windows (CON, PRN, AUX, NUL, COM1–9, LPT1–9): «${name}».`
  }
  if (name.length > 255) return "Nome de ficheiro demasiado longo no plugin."
  return undefined
}

/** `true` when `name` is a clean single file-name segment. */
export function isCleanFileSegment(name: unknown): boolean {
  return fileSegmentError(name) === undefined
}

// ---------- flat frontmatter: read ----------

/** A frontmatter value: scalar, list, or one level of nested scalar map. */
export type FrontmatterValue = string | string[] | Record<string, string>

/** Result of splitting a markdown file into frontmatter fields and body. */
export interface FrontmatterSplit {
  hasFrontmatter: boolean
  /** Ordered top-level keys (first occurrence order). */
  keys: string[]
  fields: Map<string, FrontmatterValue>
  /** Body after the closing `---` (whole text without frontmatter). */
  body: string
  /**
   * Problems found while reading (pt-PT): an unrecognised top-level line,
   * a `tools`/`disallowedTools` value of an unknown shape, duplicate keys.
   * Empty when the frontmatter was fully understood. Callers that widen
   * tools from this split must refuse the file when this is non-empty.
   */
  problems: string[]
}

function unquoteYaml(token: string): string {
  const t = token.trim()
  if (t.length >= 2 && t.startsWith('"') && t.endsWith('"')) {
    try {
      const parsed: unknown = JSON.parse(t)
      if (typeof parsed === "string") return parsed
    } catch {
      // fall through to the lenient unescape
    }
    return t.slice(1, -1).replace(/\\n/g, "\n").replace(/\\r/g, "\r").replace(/\\t/g, "\t").replace(/\\"/g, '"').replace(/\\\\/g, "\\")
  }
  if (t.length >= 2 && t.startsWith("'") && t.endsWith("'")) {
    return t.slice(1, -1).replace(/''/g, "'")
  }
  return t
}

/** Block scalar indicator (`|`, `>`, with `-`/`+` and an optional digit). */
const BLOCK_INDICATOR = /^[|>](?:[+-]?\d?|\d?[+-]?)$/

/** `true` when a key token is valid (quoted keys count: `"tools"`, `'tools'`). */
function isYamlKeyToken(token: string): boolean {
  const t = token.trim()
  if (t === "") return false
  if (t.startsWith('"') || t.startsWith("'")) return unquoteYaml(t) !== ""
  return /^[^\s:#\[\]{},&*!|>'"%@`]+$/.test(t)
}

/**
 * Strips a trailing `#` comment (YAML rule: `#` preceded by whitespace)
 * from a scalar/list-item text, outside quotes only: a `#` inside single
 * or double quotes stays. A quote only opens at the start of the value or
 * after whitespace/brackets, so an apostrophe inside a word is not a quote.
 */
function stripYamlInlineComment(v: string): string {
  let inSingle = false
  let inDouble = false
  for (let i = 0; i < v.length; i++) {
    const ch = v[i] as string
    if (inDouble) {
      if (ch === "\\") i++
      else if (ch === '"') inDouble = false
      continue
    }
    if (inSingle) {
      if (ch === "'") inSingle = false
      continue
    }
    if (ch === '"' && (i === 0 || /[\s\[{,:-]/.test(v[i - 1] ?? ""))) {
      inDouble = true
      continue
    }
    if (ch === "'" && (i === 0 || /[\s\[{,:-]/.test(v[i - 1] ?? ""))) {
      inSingle = true
      continue
    }
    if (ch === "#" && (i === 0 || v[i - 1] === " " || v[i - 1] === "\t")) {
      return v.slice(0, i).trimEnd()
    }
  }
  return v
}

function parseInlineList(value: string): string[] {
  const inner = value.trim().slice(1, -1)
  if (inner.trim() === "") return []
  return splitTopLevelCommas(inner).map((v) => unquoteYaml(v)).filter((v) => v.trim() !== "")
}

/**
 * Splits flat YAML frontmatter (only `---` fences count; a missing closing
 * fence means NO frontmatter — the whole text is the body — but a
 * `problems` entry names it, so a converter that would widen tools from
 * an unread frontmatter refuses instead). Reads scalar values, quoted
 * keys (`"tools": …`), inline `[a, b]` lists, block `- item` lists, one
 * level of nested `sub: value` maps and block scalars (`|`, `>` with
 * `-`/`+`/digit, over several lines). Keys keep first-occurrence order;
 * a duplicate key is named in `problems` and its last value wins. Any
 * top-level line that is not understood is a `problems` entry (never
 * silently skipped). A `tools`/`disallowedTools` value of an unknown
 * shape (a nested map) is also a problem. CRLF and a BOM are tolerated;
 * the body uses `\n` line endings. Text or blank lines BEFORE the first
 * `---` are a problem too (the block is then not frontmatter for us, and
 * an agent converter must refuse rather than widen tools).
 */
export function parseFrontmatter(content: unknown): FrontmatterSplit {
  const text = (typeof content === "string" ? content : "").replace(/^\uFEFF/, "")
  const lines = text.split(/\r\n|\n|\r/)
  if ((lines[0] ?? "").trim() !== "---") {
    const fence = lines.findIndex((l) => l.trim() === "---")
    if (fence > 0) {
      return {
        hasFrontmatter: false, keys: [], fields: new Map(), body: text,
        problems: ["Texto ou linhas em branco antes do primeiro «---»: o frontmatter não é legível e a conversão recusa este ficheiro."],
      }
    }
    return { hasFrontmatter: false, keys: [], fields: new Map(), body: text, problems: [] }
  }
  let close = -1
  for (let i = 1; i < lines.length; i++) {
    if ((lines[i] ?? "").trim() === "---") {
      close = i
      break
    }
  }
  if (close < 0) {
    return {
      hasFrontmatter: false, keys: [], fields: new Map(), body: text,
      problems: ["Frontmatter sem fecho «---»: a conversão recusa este ficheiro."],
    }
  }
  const fields = new Map<string, FrontmatterValue>()
  const keys: string[] = []
  const problems: string[] = []
  const seenKeys = new Set<string>()
  let i = 1
  while (i < close) {
    const line = lines[i] ?? ""
    if (line.trim() === "") {
      i++
      continue
    }
    // Key may be quoted ("tools", 'tools') or plain; the colon must follow
    // the key token directly (so `description: d` reads key `description`,
    // and `"tools": Read` reads key `tools`).
    const km = /^(("[^"]*"|'[^']*'|[^\s:#]+))\s*:(?:\s+(.*)|[ \t]*)$/.exec(line)
    // Group 1 is the outer key capture; group 3 is the value (group 2 is
    // the inner key alternative). `km[1]` is the whole key token.
    const keyToken = km ? (km[1] ?? "") : ""
    const rawRest = km?.[3] ?? ""
    const keyEq = km !== null
    if (!km || !keyEq || !isYamlKeyToken(keyToken)) {
      problems.push(`Linha de frontmatter não reconhecida: «${line.trim()}».`)
      i++
      continue
    }
    const key = keyToken.startsWith('"') || keyToken.startsWith("'") ? unquoteYaml(keyToken) : keyToken
    if (seenKeys.has(key)) problems.push(`Chave «${key}» repetida no frontmatter.`)
    seenKeys.add(key)
    // The comment goes BEFORE the shape is decided, so
    // `disallowedTools: [Bash] # no shell` still reads as the inline list.
    const rest = stripYamlInlineComment(rawRest.trim()).trim()
    let value: FrontmatterValue
    if (rest !== "") {
      if (BLOCK_INDICATOR.test(rest)) {
        // Block scalar: `|` keeps newlines, `>` folds them to spaces.
        const folded = rest.startsWith(">")
        const chomp = rest.includes("-") ? "strip" : rest.includes("+") ? "keep" : "clip"
        const blockLines: string[] = []
        let j = i + 1
        let baseIndent: number | undefined
        while (j < close) {
          const l = lines[j] ?? ""
          if (l.trim() === "") {
            blockLines.push("")
            j++
            continue
          }
          const indent = l.length - l.trimStart().length
          if (baseIndent === undefined) baseIndent = indent
          if (indent < baseIndent) break
          blockLines.push(l.slice(baseIndent))
          j++
        }
        let joined = folded ? blockLines.join(" ").replace(/ {2,}/g, " ").trim() : blockLines.join("\n")
        if (chomp === "clip") joined = joined.replace(/\n+$/, "") + (blockLines.length ? "\n" : "")
        else if (chomp === "strip") joined = joined.replace(/\n+$/, "")
        value = joined.trim()
        i = j
      } else if (rest.startsWith("[") && rest.endsWith("]")) {
        value = parseInlineList(rest)
        i++
      } else if (rest.startsWith("{") && rest.endsWith("}")) {
        problems.push(`Valor do campo «${key}» tem uma forma não reconhecida (mapa inline).`)
        value = ""
        i++
      } else {
        value = unquoteYaml(rest)
        i++
      }
    } else {
      // Gather following indented lines: a block list or a nested map.
      const items: string[] = []
      const map: Record<string, string> = {}
      let j = i + 1
      while (j < close) {
        const l = lines[j] ?? ""
        const item = /^\s*-\s+(.*)$/.exec(l) ?? (/^\s*-\s*$/.test(l) ? ["", ""] : null)
        if (item) {
          items.push(unquoteYaml(stripYamlInlineComment(item[1] ?? "").trim()))
          j++
          continue
        }
        const nested = /^\s+([A-Za-z0-9_*".-]+)\s*:\s*(.*)$/.exec(l)
        if (nested && items.length === 0) {
          map[unquoteYaml(nested[1])] = unquoteYaml(nested[2] ?? "")
          j++
          continue
        }
        break
      }
      if (items.length > 0) value = items.filter((v) => v.trim() !== "")
      else if (Object.keys(map).length > 0) value = map
      else value = ""
      if ((key === "tools" || key === "disallowedTools") && typeof value === "object" && !Array.isArray(value)) {
        problems.push(`O valor de «${key}» tem uma forma não reconhecida (mapa).`)
      }
      i = j
    }
    if (!fields.has(key)) keys.push(key)
    fields.set(key, value)
  }
  return { hasFrontmatter: true, keys, fields, body: lines.slice(close + 1).join("\n"), problems }
}

// ---------- flat frontmatter: safe write ----------

/**
 * A scalar as a YAML double-quoted string: backslash, quote and control
 * characters are escaped so the value can never break out of its line
 * (a description with a newline, `:` or `---` cannot add frontmatter keys).
 */
export function yamlDoubleQuoted(value: string): string {
  let out = '"'
  for (const ch of value) {
    const code = ch.codePointAt(0) ?? 0
    if (ch === '"') out += '\\"'
    else if (ch === "\\") out += "\\\\"
    else if (ch === "\n") out += "\\n"
    else if (ch === "\r") out += "\\r"
    else if (ch === "\t") out += "\\t"
    else if (code < 0x20 || code === 0x7f || code === 0x85 || code === 0x2028 || code === 0x2029 || code === 0xfeff) {
      out += `\\u${code.toString(16).padStart(4, "0")}`
    } else out += ch
  }
  return out + '"'
}

/** One field to write: scalar, block list, or boolean map (the `tools` map). */
export interface FrontmatterFieldToWrite {
  key: string
  value: string | string[] | Record<string, boolean>
}

/**
 * Writes `---` frontmatter from ordered fields (every scalar double-quoted,
 * see `yamlDoubleQuoted`) followed by the body. The body is kept as-is
 * apart from exactly one newline after the closing fence.
 */
export function formatFrontmatter(fields: readonly FrontmatterFieldToWrite[], body: string): string {
  const lines = ["---"]
  for (const f of fields) {
    if (Array.isArray(f.value)) {
      lines.push(`${f.key}:`)
      for (const item of f.value) lines.push(`  - ${yamlDoubleQuoted(item)}`)
    } else if (typeof f.value === "object" && f.value !== null) {
      // An empty map writes no key at all (never a bare `tools:` = null).
      if (Object.keys(f.value).length === 0) continue
      lines.push(`${f.key}:`)
      for (const [k, v] of Object.entries(f.value)) lines.push(`  ${yamlDoubleQuoted(k)}: ${v ? "true" : "false"}`)
    } else {
      lines.push(`${f.key}: ${yamlDoubleQuoted(f.value)}`)
    }
  }
  lines.push("---")
  const cleanBody = (body ?? "").replace(/^\r?\n/, "")
  return cleanBody === "" ? lines.join("\n") + "\n" : lines.join("\n") + "\n" + cleanBody
}

// ---------- Claude tool names -> OpenCode tools map ----------

/** Claude Code tool name (lowercase) -> OpenCode tool id. */
export const CLAUDE_TOOL_MAP: Readonly<Record<string, string>> = Object.freeze({
  read: "read",
  write: "write",
  edit: "edit",
  multiedit: "multiedit",
  bash: "bash",
  glob: "glob",
  grep: "grep",
  webfetch: "webfetch",
  websearch: "websearch",
  task: "task",
  agent: "task",
  skill: "skill",
  todowrite: "todowrite",
  todoread: "todoread",
  ls: "list",
})

/**
 * Splits a Claude `tools`/`disallowedTools` value into tokens: a YAML list
 * passes through; a scalar splits on top-level commas (commas inside
 * quotes or braces do not split), each token unquoted and trimmed.
 */
export function toolTokensOf(value: FrontmatterValue | undefined): string[] {
  if (value === undefined) return []
  if (Array.isArray(value)) return value.map((v) => v.trim()).filter((v) => v !== "")
  if (typeof value === "object") return []
  return splitTopLevelCommas(value).map((v) => unquoteYaml(v).trim()).filter((v) => v !== "")
}

/** Splits `Bash(git:*)` into base `Bash` and restriction `git:*`; unrestricted `(*)`. */
function splitRestriction(token: string): { base: string; restriction?: string } {
  const m = /^(.+?)\((.*)\)$/s.exec(token.trim())
  if (!m) return { base: token.trim() }
  const inner = (m[2] ?? "").trim()
  return { base: (m[1] ?? "").trim(), ...(inner !== "" && inner !== "*" ? { restriction: inner } : {}) }
}

/**
 * Maps one Claude tool token to an OpenCode tool id; `undefined` when
 * unknown. `mcp__srv` / `mcp__srv__*` (all tools of a server) map to the
 * wildcard `srv_*`; `mcp__srv__tool` maps to `srv_tool`.
 */
export function openCodeToolName(token: string): string | undefined {
  const t = token.trim()
  if (/^mcp__/i.test(t)) {
    const rest = t.slice(5)
    if (rest === "" || rest.endsWith("__")) return undefined
    if (!rest.includes("__")) {
      return /^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(rest) ? `${rest}_*` : undefined
    }
    const idx = rest.indexOf("__")
    const server = rest.slice(0, idx)
    const tool = rest.slice(idx + 2)
    if (!/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(server)) return undefined
    if (tool === "" || tool === "*") return `${server}_*`
    return /^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(tool) ? `${server}_${tool}` : undefined
  }
  return CLAUDE_TOOL_MAP[t.toLowerCase()]
}

/**
 * Claude Code tool names that really exist but have no OpenCode
 * equivalent. In `disallowedTools` they only warn (OpenCode never
 * offers them, so nothing stays on); any OTHER unmappable name in
 * `disallowedTools` refuses the agent (`refusedTool`).
 */
const CLAUDE_ONLY_TOOL_TOKENS = new Set([
  "notebookedit", "notebookread", "askuserquestion", "bashoutput", "killshell",
  "exitplanmode", "enterplanmode", "exitworktree", "enterworktree", "croncreate",
  "crondelete", "cronlist", "schedulewakeup", "timetravel", "goal",
])

/**
 * Converts Claude's ALLOW list (`tools`) and `disallowedTools` into the
 * OpenCode `tools` map. The list is an allow list, so when `tools` is
 * present the map starts with `"*": false` and only listed tools turn
 * `true`; `disallowedTools` then forces its tools `false`. A restriction
 * like `Bash(git:*)` cannot be expressed by `tools`: in the allow list
 * the tool stays off with a warning (never widened to all of bash); in
 * `disallowedTools` the tool turns OFF entirely with a warning (the
 * author meant to restrict it — turning it on would widen it).
 * `disallowedTools: "*"` turns everything off. Unknown names warn in the
 * allow list. In `disallowedTools`, names that exist in Claude Code but
 * not OpenCode (NotebookEdit, AskUserQuestion, ...) only warn; any other
 * unmappable name refuses the agent (`refusedTool` set).
 * `mcp__srv` / `mcp__srv__*` mean all tools of a server (`srv_*`).
 * `*` in the allow list allows everything. No `tools` and no
 * `disallowedTools` key means no map (`undefined`).
 */
export function claudeToolsToOpenCode(
  allow: FrontmatterValue | undefined,
  disallow: FrontmatterValue | undefined,
): { tools: Record<string, boolean> | undefined; warnings: string[]; refusedTool?: string } {
  const warnings: string[] = []
  let refusedTool: string | undefined
  if (allow === undefined && disallow === undefined) return { tools: undefined, warnings }
  const tools: Record<string, boolean> = {}
  const setTool = (name: string, value: boolean): void => {
    if (isDangerousPermissionKey(name)) {
      warnings.push(`Ferramenta recusada na conversão («${name}»).`)
      return
    }
    // The LAST match wins in the map, so a key must be deleted before it
    // is re-set: every disallowed entry ends up after the allow entries.
    delete tools[name]
    tools[name] = value
  }
  let allowAll = false
  if (allow !== undefined) {
    tools["*"] = false
    for (const token of toolTokensOf(allow)) {
      const { base, restriction } = splitRestriction(token)
      if (base === "*") {
        if (restriction !== undefined) warnings.push(`Restrição «${token}» não pode ser expressa: fica desligada (aviso).`)
        else allowAll = true
        continue
      }
      const mapped = openCodeToolName(base)
      if (mapped === undefined) {
        warnings.push(`Ferramenta «${token}» desconhecida na conversão: não foi ativada.`)
        continue
      }
      if (restriction !== undefined) {
        warnings.push(`Restrição «${token}» não pode ser expressa em tools: «${mapped}» fica desligada (nunca alargada).`)
        continue
      }
      setTool(mapped, true)
    }
    if (allowAll) {
      for (const k of Object.keys(tools)) delete tools[k]
      tools["*"] = true
    }
  }
  if (disallow !== undefined) {
    for (const token of toolTokensOf(disallow)) {
      const { base, restriction } = splitRestriction(token)
      if (base === "*") {
        // Everything off: clear the map so no earlier `true` survives
        // after the `"*": false` that would shadow it (order matters).
        for (const k of Object.keys(tools)) delete tools[k]
        setTool("*", false)
        continue
      }
      const mapped = openCodeToolName(base)
      if (mapped === undefined) {
        if (CLAUDE_ONLY_TOOL_TOKENS.has(base.trim().toLowerCase())) {
          warnings.push(`Ferramenta «${token}» existe no Claude Code mas não no OpenCode: ignorada em disallowedTools.`)
        } else {
          refusedTool = token
          warnings.push(`Ferramenta «${token}» desconhecida em disallowedTools: agente recusado (não posso garantir que fica desligada).`)
        }
        continue
      }
      if (restriction !== undefined) {
        warnings.push(`Restrição «${token}» em disallowedTools não pode ser expressa: «${mapped}» fica desligada (nunca alargada a toda a ferramenta).`)
        setTool(mapped, false)
        continue
      }
      setTool(mapped, false)
    }
  }
  return refusedTool !== undefined ? { tools, warnings, refusedTool } : { tools, warnings }
}

// ---------- ${CLAUDE_PLUGIN_ROOT} ----------

/** Characters a plugin root path may contain and still be quoted safely. */
const ROOT_PATH_ALLOWED = /^[A-Za-z0-9 _\-.\/\\\\:()&'+,@]*$/

/**
 * Quotes one absolute path for embedding in a platform shell command line.
 * POSIX (`/bin/sh`): bare when safe, else single-quoted (embedded `'`
 * escaped the safe POSIX way). Windows (cmd.exe): bare when safe, else
 * double-quoted; a path with `"`, `%` (variable expansion inside quotes)
 * or control characters cannot be quoted safely and is refused.
 * `&` and spaces are safe inside the quotes on both platforms.
 */
export function quoteShellPath(
  p: string,
  platform: string = process.platform,
): { ok: true; text: string } | { ok: false; reason: string } {
  if (/[\0-\x1f\x7f]/.test(p)) return { ok: false, reason: "O caminho do plugin tem caracteres de controlo e não pode ser citado com segurança." }
  if (platform === "win32") {
    if (/["%]/.test(p)) return { ok: false, reason: "O caminho do plugin tem aspas ou «%» e não pode ser citado com segurança numa linha de comando do Windows." }
    return /^[A-Za-z0-9_\\.\-:]+$/.test(p) ? { ok: true, text: p } : { ok: true, text: `"${p}"` }
  }
  if (/^[A-Za-z0-9_\/.\-+:@]+$/.test(p)) return { ok: true, text: p }
  return { ok: true, text: "'" + p.replace(/'/g, "'\\''") + "'" }
}

/** Placeholder regex for `${CLAUDE_PLUGIN_ROOT}` / `$CLAUDE_PLUGIN_ROOT`. */
const ROOT_PLACEHOLDER = /\$\{CLAUDE_PLUGIN_ROOT\}|\$CLAUDE_PLUGIN_ROOT\b/g

/**
 * Replaces `${CLAUDE_PLUGIN_ROOT}` (and bare `$CLAUDE_PLUGIN_ROOT`) in
 * `text` with the absolute plugin root. With `shell: true` (hook command
 * lines, run by T62 through the platform shell — cmd.exe on Windows,
 * `/bin/sh` elsewhere) the replacement follows the quote state of the
 * command line at each occurrence: inside double quotes the path goes in
 * WITHOUT new quotes (already quoted); outside quotes it is quoted for
 * that shell; inside single quotes on Windows the hook is refused (cmd
 * has no single-quote escaping). A root with a character outside letters,
 * digits, space and `_ - . \\ / : ( ) & ' + , @` refuses the item. With
 * `shell: false` (argv elements, URLs) the root is inserted literally,
 * without shell quotes.
 */
export function replacePluginRoot(
  text: string,
  root: string,
  opts?: { shell?: boolean; platform?: string },
): { ok: true; text: string } | { ok: false; reason: string } {
  if (!text.includes("CLAUDE_PLUGIN_ROOT")) return { ok: true, text }
  if (opts?.shell !== true) {
    return { ok: true, text: text.replace(ROOT_PLACEHOLDER, () => root) }
  }
  const platform = opts.platform ?? process.platform
  if (!ROOT_PATH_ALLOWED.test(root)) {
    return { ok: false, reason: "O caminho do plugin tem caracteres que não podem ser citados com segurança numa linha de comando." }
  }
  if (platform === "win32" && /["%]/.test(root)) {
    return { ok: false, reason: "O caminho do plugin tem aspas ou «%» e não pode ser citado com segurança numa linha de comando do Windows." }
  }
  const bareSafe = platform === "win32" ? /^[A-Za-z0-9_\\.\-:]+$/ : /^[A-Za-z0-9_\/.\-+:@]+$/
  const outsideReplacement = bareSafe.test(root) ? root : platform === "win32" ? `"${root}"` : "'" + root.replace(/'/g, "'\\''") + "'"
  const inSingleReplacement = platform === "win32" ? root : root.replace(/'/g, "'\\''")
  let out = ""
  let i = 0
  let inDouble = false
  let inSingle = false
  while (i < text.length) {
    const ch = text[i] as string
    if (platform !== "win32" && ch === "\\" && i + 1 < text.length) {
      out += text.slice(i, i + 2)
      i += 2
      continue
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble
      out += ch
      i++
      continue
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle
      out += ch
      i++
      continue
    }
    if (ch === "$") {
      const m = /^(?:\$\{CLAUDE_PLUGIN_ROOT\}|\$CLAUDE_PLUGIN_ROOT\b)/.exec(text.slice(i))
      if (m) {
        if (inSingle && platform === "win32") {
          return { ok: false, reason: "A substituição de ${CLAUDE_PLUGIN_ROOT} dentro de aspas simples não é segura no Windows (cmd): hook recusado." }
        }
        out += inSingle ? inSingleReplacement : inDouble ? root : outsideReplacement
        i += m[0].length
        continue
      }
    }
    out += ch
    i++
  }
  return { ok: true, text: out }
}
