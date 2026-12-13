/**
 * Pure Claude Code -> OpenCode content conversions for the plugin import
 * (T72, no `vscode` import, unit-tested in Node): agents (frontmatter
 * rewrite with the `tools` allow-list map), commands (frontmatter trim,
 * body kept incl. `!`cmd`` shell runs, listed for the run-2 modal),
 * skills (file copies only, no conversion), MCP servers (`.mcp.json` to
 * the OpenCode `mcp` config, reusing `src/core/mcp.ts` validation) and
 * hooks (Claude nested format to the flat T62 format, merged with the
 * present `chat-hooks.json` text). Frontmatter read/write, npm names and
 * `${CLAUDE_PLUGIN_ROOT}` handling live in `src/core/plugins.ts`;
 * scan/plan/write in `src/core/pluginImport.ts`.
 *
 * Conversions never guess at unconvertible parts: each returns pt-PT
 * warnings for what was dropped or left off (run 2 shows them), and the
 * `tools` allow list never widens (see `claudeToolsToOpenCode`).
 */
import {
  claudeToolsToOpenCode,
  formatFrontmatter,
  isCleanFileSegment,
  parseFrontmatter,
  replacePluginRoot,
  type FrontmatterFieldToWrite,
  type FrontmatterValue,
} from "./plugins.ts"
import { HOOK_EVENTS, isValidMatcher, parseHooksConfig, stripJsonComments, type HookEvent } from "./hooks.ts"
import { cleanMcpName, cleanMcpRemoteUrl, type McpServerConfig } from "./mcp.ts"

/**
 * OpenCode 1.19.6 runs exactly `!`…`` shell fragments in a command
 * template (binary-verified: `At`/`BN()` match `/!`([^`]+)`/g` and the
 * command handler executes every match). Empty/whitespace-only fragments
 * produce no command there either. The UI cuts the list for display.
 */

function asRecord(v: unknown): Record<string, unknown> | undefined {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined
}

/** Scalar text of a frontmatter value (list/map count as absent). */
function scalarOf(value: FrontmatterValue | undefined): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined
}

/** `provider/modelo` of a frontmatter `model` value, or `undefined`. */
export function frontmatterModelID(value: FrontmatterValue | undefined): string | undefined {
  const s = scalarOf(value)
  if (!s) return undefined
  // Claude writes plain model ids (`claude-sonnet-4-5`); OpenCode wants
  // `provider/model`. Only values already in that form can be checked
  // against the catalog, so anything else counts as not expressible.
  const slash = s.indexOf("/")
  if (slash <= 0 || slash === s.length - 1 || s.includes(" ")) return undefined
  return s
}

/** `true` when `modelID` exists in the server catalog list. */
export function modelInCatalog(modelID: string | undefined, catalog: readonly string[] | undefined): boolean {
  return modelID !== undefined && catalog !== undefined && catalog.includes(modelID)
}

export interface AgentConversion {
  /** New file content (frontmatter rewritten, body kept). */
  content: string
  /** Agent name (file stem) when clean, else `undefined` (refused). */
  name?: string
  /** pt-PT warnings for dropped keys / unconvertible tools. */
  warnings: string[]
}

/**
 * Converts one Claude agent markdown file to the OpenCode format:
 * `name` = file stem, `mode: subagent`, `description` kept (safely
 * quoted), `tools`/`disallowedTools` allow lists converted to the
 * OpenCode `tools` map (`"*": false` first; `Bash(git:*)` restrictions
 * leave bash off with a warning, never widened). No `tools` key = no map.
 * `model` is dropped with a warning unless it exists in `catalog`.
 * Every other key (`permissionMode`, `hooks`, `color`, …) is dropped and
 * listed as a warning. A frontmatter that could not be read fully
 * (unrecognised line, missing closing fence, unknown-shaped
 * `tools`/`disallowedTools`) REFUSES the agent (`name` absent): an
 * unread allow list must never widen into "all tools".
 */
export function convertAgentMarkdown(
  content: string,
  fileStem: string,
  opts?: { catalog?: readonly string[] },
): AgentConversion {
  const warnings: string[] = []
  const split = parseFrontmatter(content)
  const name = isCleanFileSegment(fileStem) ? fileStem : undefined
  if (name === undefined) warnings.push(`Nome de agente recusado: «${fileStem}».`)
  if (split.problems.length > 0) {
    warnings.push(...split.problems, "Agente recusado: o frontmatter não foi lido por completo (as ferramentas podiam alargar-se).")
    return { content: formatFrontmatter([{ key: "mode", value: "subagent" }], split.body), warnings }
  }
  const fields: FrontmatterFieldToWrite[] = []
  if (name !== undefined) fields.push({ key: "name", value: name })
  const description = scalarOf(split.fields.get("description"))
  if (description !== undefined) fields.push({ key: "description", value: description })
  fields.push({ key: "mode", value: "subagent" })
  const modelID = frontmatterModelID(split.fields.get("model"))
  if (split.fields.has("model")) {
    if (modelInCatalog(modelID, opts?.catalog)) fields.push({ key: "model", value: modelID as string })
    else warnings.push("O campo «model» foi retirado: o modelo não está no catálogo do servidor.")
  }
  const { tools, warnings: toolWarnings, refusedTool } = claudeToolsToOpenCode(split.fields.get("tools"), split.fields.get("disallowedTools"))
  warnings.push(...toolWarnings)
  if (refusedTool !== undefined) {
    warnings.push("Agente recusado: disallowedTools tem uma ferramenta que não consigo mapear (podia ficar ligada).")
    return { content: formatFrontmatter([{ key: "mode", value: "subagent" }], split.body), warnings }
  }
  if (tools !== undefined && Object.keys(tools).length > 0) fields.push({ key: "tools", value: tools })
  const kept = new Set(["name", "description", "mode", "model", "tools", "disallowedTools"])
  for (const key of split.keys) {
    if (!kept.has(key)) warnings.push(`O campo «${key}» foi retirado do agente.`)
  }
  if (content.includes("${CLAUDE_PLUGIN_ROOT}")) {
    warnings.push("Este ficheiro usa ${CLAUDE_PLUGIN_ROOT}, que o OpenCode não substitui em agentes: fica como está.")
  }
  return { content: formatFrontmatter(fields, split.body), ...(name !== undefined ? { name } : {}), warnings }
}

export interface CommandConversion {
  content: string
  /** `!`cmd`` shell fragments found in the body (run 2 lists them in the modal). */
  shellCommands: string[]
  warnings: string[]
}

/** `!`…`` fragments of a command body (all of them, OpenCode's own pattern). */
export function shellCommandsInBody(body: string): string[] {
  const out: string[] = []
  for (const m of body.matchAll(/!`([^`]+)`/g)) {
    const cmd = (m[1] ?? "").trim()
    if (cmd !== "") out.push(cmd)
  }
  return out
}

/**
 * Converts one Claude command markdown file: `description` kept,
 * `$ARGUMENTS`/`$1` in the body untouched, `!`cmd`` runs detected and
 * returned (OpenCode runs them too). `allowed-tools`, `argument-hint`
 * and a `model` outside the catalog are dropped with warnings; a kept
 * `model` must exist in `catalog`. Problems in the frontmatter are
 * warnings here (a command grants no tools by itself).
 */
export function convertCommandMarkdown(
  content: string,
  opts?: { catalog?: readonly string[] },
): CommandConversion {
  const warnings: string[] = []
  const split = parseFrontmatter(content)
  warnings.push(...split.problems)
  const fields: FrontmatterFieldToWrite[] = []
  const description = scalarOf(split.fields.get("description"))
  if (description !== undefined) fields.push({ key: "description", value: description })
  if (split.fields.has("model")) {
    const modelID = frontmatterModelID(split.fields.get("model"))
    if (modelInCatalog(modelID, opts?.catalog)) fields.push({ key: "model", value: modelID as string })
    else warnings.push("O campo «model» foi retirado: o modelo não está no catálogo do servidor.")
  }
  if (split.fields.has("allowed-tools")) warnings.push("O campo «allowed-tools» foi retirado do comando.")
  if (split.fields.has("argument-hint")) warnings.push("O campo «argument-hint» foi retirado do comando.")
  const kept = new Set(["description", "model", "allowed-tools", "argument-hint"])
  for (const key of split.keys) {
    if (!kept.has(key)) warnings.push(`O campo «${key}» foi retirado do comando.`)
  }
  if (content.includes("${CLAUDE_PLUGIN_ROOT}")) {
    warnings.push("Este ficheiro usa ${CLAUDE_PLUGIN_ROOT}, que o OpenCode não substitui em comandos: fica como está.")
  }
  return {
    content: formatFrontmatter(fields, split.body),
    shellCommands: shellCommandsInBody(split.body),
    warnings,
  }
}

// ---------- MCP ----------

export interface McpConversionEntry {
  name: string
  config: McpServerConfig
  /** `true` when this server carries a literal secret-looking value. */
  hasSecret: boolean
  /** Names of every environment variable this server reads (for the UI). */
  envVars: string[]
}

export interface McpConversion {
  entries: McpConversionEntry[]
  warnings: string[]
  /** `true` when any converted server carries a literal secret. */
  hasSecret: boolean
}

const SECRET_VALUE = /^(sk-[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9]{10,}|AKIA[0-9A-Z]{16}|Bearer\s+\S+|eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/
const SECRET_KEY = /(key|token|secret|password|auth|credential|cookie)/i

function isSecretValue(v: string): boolean {
  return SECRET_VALUE.test(v.trim())
}

/** `true` when an env/header key name looks secret-bearing. */
export function isSecretKey(key: string): boolean {
  return SECRET_KEY.test(key)
}

/** `true` when a literal (not a variable reference) value looks like a secret. */
function isLiteralSecret(value: string): boolean {
  const v = value.trim()
  if (v === "" || v.includes("${") || v.includes("{env:") || v.includes("{file:")) return false
  return isSecretValue(v)
}

/**
 * `true` when `arg` carries a literal secret: `--api-key=VALUE` (or any
 * secret-named long flag with `=VALUE`), `--token VALUE` (secret-named
 * flag followed by a value), or a known secret shape inside the text.
 * The value itself is never put in any message; only this boolean.
 */
function argHasLiteralSecret(arg: string): boolean {
  const trimmed = arg.trim()
  if (trimmed === "") return false
  const eq = /^--([A-Za-z0-9][A-Za-z0-9_-]*)=(.*)$/.exec(trimmed)
  if (eq && isSecretKey(eq[1] ?? "")) {
    const value = (eq[2] ?? "").trim()
    if (value !== "" && !value.includes("${") && !value.includes("{env:")) return true
  }
  return false
}

/** `true` when any argv element carries a literal secret (`--api-key=…`, `--token VALUE`, secret shape). */
function argvHasLiteralSecret(argv: readonly string[]): boolean {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] as string
    if (argHasLiteralSecret(arg)) return true
    if (/^--([A-Za-z0-9][A-Za-z0-9_-]*)$/.test(arg.trim())) {
      const flag = /^--([A-Za-z0-9][A-Za-z0-9_-]*)$/.exec(arg.trim())?.[1] ?? ""
      const next = argv[i + 1]
      if (isSecretKey(flag) && next !== undefined && next.trim() !== "" && !next.includes("${") && !next.includes("{env:")) return true
    }
    const v = arg.trim()
    if (v !== "" && !v.includes("${") && !v.includes("{env:") && !v.includes("{file:") && isSecretValue(v)) return true
  }
  return false
}

/** Known secret shapes anywhere inside a text (url query, an argument). */
const SECRET_SHAPE_ANYWHERE = /(sk-[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9]{10,}|AKIA[0-9A-Z]{16}|eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)/

/** `true` when a url (final text) carries a literal secret or a known secret shape. */
function urlHasLiteralSecret(url: string): boolean {
  const v = url.trim()
  if (v === "" || v.includes("{file:")) return false
  if (isSecretValue(v)) return true
  return SECRET_SHAPE_ANYWHERE.test(v) && !v.includes("{env:")
}

/**
 * Anything left in a FINAL text (after root and variable replacement,
 * keys and server name included) other than the `{env:NAME}` forms we
 * wrote ourselves is a refusal: OpenCode substitutes `{env:}` first and
 * looks for `{file:}` afterwards, so a smuggled `{file:…}` must never
 * reach opencode.json.
 */
function finalTextOk(text: string): boolean {
  const stripped = text.replace(/\{env:[A-Za-z_][A-Za-z0-9_]*\}/g, "")
  return !stripped.includes("{env:") && !stripped.includes("{file:")
}

/**
 * Replaces every `${VAR}` in a string (whole or embedded) with OpenCode's
 * `{env:VAR}` form and collects the variable names. `${VAR:-default}`
 * cannot be expressed: the server is refused (`ok: false`) with a pt-PT
 * warning. `${CLAUDE_PLUGIN_ROOT}` is replaced by the caller BEFORE this
 * runs, so it never becomes `{env:CLAUDE_PLUGIN_ROOT}`.
 *
 * A string that receives a variable must not have any `{` or `}` outside
 * the `${NAME}` forms: OpenCode substitutes `{env:}` FIRST (an unset
 * variable becomes empty text) and only then looks for `{file:}`, so
 * `"{fi${NOPE}le:~/.ssh/id_rsa}"` becomes `"{file:~/.ssh/id_rsa}"` and
 * the private key would go to the plugin's server. Refuse it whole.
 */
function envSubstAll(
  value: string,
  warnings: string[],
  where: string,
  vars: Set<string>,
): { ok: true; text: string } | { ok: false; reason: string } {
  const def = /\$\{([A-Za-z_][A-Za-z0-9_]*):-/.exec(value)
  if (def) {
    warnings.push(`«${where}»: \${VAR:-padrão} não pode ser expresso em OpenCode; servidor recusado.`)
    return { ok: false, reason: `variável «${def[1] ?? ""}» com valor por omissão (\${VAR:-…}) não pode ser expressa` }
  }
  const hasVar = /\$\{[A-Za-z_][A-Za-z0-9_]*\}/.test(value)
  if (hasVar) {
    const rest = value.replace(/\$\{[A-Za-z_][A-Za-z0-9_]*\}/g, "")
    if (rest.includes("{") || rest.includes("}")) {
      warnings.push(`«${where}»: chaves «{»/«}» fora das variáveis; servidor recusado (substituição do OpenCode podia revelar um ficheiro).`)
      return { ok: false, reason: "chaves «{»/«}» fora das variáveis ${…} (substituição do OpenCode podia revelar um ficheiro)" }
    }
  }
  const out = value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_m, name: string) => {
    vars.add(name)
    return `{env:${name}}`
  })
  return { ok: true, text: out }
}

/**
 * Scans every string/key of a server object for OpenCode `{file:}`/`{env:}`
 * literals. A string that gets a variable substitution is checked by
 * `envSubstAll`/`finalTextOk` at conversion time; here the raw literals
 * (and any string with a variable join that could assemble one, e.g.
 * `{fi${NOPE}le:…}`) are collected up front.
 */
function findOpenCodeSubst(value: unknown, found: string[]): void {
  if (typeof value === "string") {
    if (value.includes("{file:") || value.includes("{env:")) found.push(value.includes("{file:") ? "{file:" : "{env:")
    else if (value.includes("${") && !/\$\{[A-Za-z_][A-Za-z0-9_]*:-/.test(value) && value.replace(/\$\{[A-Za-z_][A-Za-z0-9_]*\}/g, "").match(/[{}]/)) {
      found.push("{file:")
    }
    return
  }
  if (Array.isArray(value)) {
    for (const v of value) findOpenCodeSubst(v, found)
    return
  }
  if (value && typeof value === "object") {
    const rec = value as Record<string, unknown>
    for (const k of Object.keys(rec)) {
      if (k.includes("{file:") || k.includes("{env:")) found.push(k.includes("{file:") ? "{file:" : "{env:")
      findOpenCodeSubst(rec[k], found)
    }
  }
}

/**
 * Root replacement for MCP values (command, args, env, url): literal,
 * without shell quotes. When the root is unknown the server using it is
 * refused; the value never becomes `{env:CLAUDE_PLUGIN_ROOT}`.
 */
function mcpRootSubst(
  value: string,
  pluginRoot: string | undefined,
  warnings: string[],
  where: string,
): { ok: true; text: string } | { ok: false; reason: string } {
  if (!value.includes("CLAUDE_PLUGIN_ROOT")) return { ok: true, text: value }
  if (pluginRoot === undefined) {
    warnings.push(`«${where}»: usa \${CLAUDE_PLUGIN_ROOT} mas a pasta do plugin é desconhecida; servidor recusado.`)
    return { ok: false, reason: "usa ${CLAUDE_PLUGIN_ROOT} sem pasta do plugin conhecida" }
  }
  return { ok: true, text: value.replace(/\$\{CLAUDE_PLUGIN_ROOT\}|\$CLAUDE_PLUGIN_ROOT\b/g, () => pluginRoot) }
}

function cleanStringMap(
  value: unknown,
  warnings: string[],
  where: string,
  opts: { pluginRoot?: string; vars: Set<string>; hasSecret: () => void },
): { ok: true; map: Record<string, string> | undefined } | { ok: false; reason: string } {
  const rec = asRecord(value)
  if (!rec) {
    if (value !== undefined) warnings.push(`«${where}» tem de ser um objeto de texto: foi ignorado.`)
    return { ok: true, map: undefined }
  }
  const out: Record<string, string> = Object.create(null) as Record<string, string>
  for (const key of Object.getOwnPropertyNames(rec)) {
    const v = rec[key]
    if (typeof v !== "string") {
      warnings.push(`Valor «${key}» (em «${where}») não é texto: foi ignorado.`)
      continue
    }
    if (key.trim() === "" || key === "__proto__" || key === "constructor" || key === "prototype") {
      warnings.push(`Chave recusada em «${where}»: «${key}».`)
      continue
    }
    const rooted = mcpRootSubst(v, opts.pluginRoot, warnings, `${where}.${key}`)
    if (!rooted.ok) return { ok: false, reason: rooted.reason }
    const subst = envSubstAll(rooted.text, warnings, `${where}.${key}`, opts.vars)
    if (!subst.ok) return { ok: false, reason: subst.reason }
    if ((isLiteralSecret(v) || isSecretKey(key)) && !subst.text.includes("{env:")) opts.hasSecret()
    else if (isLiteralSecret(v) && !v.includes("${")) opts.hasSecret()
    out[key] = subst.text
  }
  return { ok: true, map: Object.keys(out).length > 0 ? { ...out } : undefined }
}

/**
 * Converts one `.mcp.json` object (with or without the `mcpServers`
 * wrapper) to OpenCode `mcp` entries: stdio `{command, args, env}` →
 * `{type:"local", command:[..], environment}`; http/sse `{url, headers}`
 * → remote. Validates names with `cleanMcpName`, drops dangerous
 * `__proto__` keys, replaces `${CLAUDE_PLUGIN_ROOT}` everywhere (command,
 * args, env, url — literal, no shell quotes), converts every `${VAR}` to
 * `{env:VAR}` (including embedded, e.g. `Bearer ${TOKEN}`), and refuses
 * the whole server when it contains a literal `{file:`/`{env:` (OpenCode
 * would substitute it everywhere in opencode.json — a hostile header
 * could read the user's private key), when a `${VAR:-default}` appears,
 * or when the root placeholder is used without a known root. Each entry
 * carries its own `hasSecret` (literal secret-looking value, or a key
 * whose name looks secret-bearing; values never appear in messages) and
 * the names of every variable it reads (`envVars`, for the UI).
 */
export function convertMcpJson(parsed: unknown, opts?: { pluginRoot?: string; platform?: string }): McpConversion {
  const warnings: string[] = []
  const root = asRecord(parsed)
  const servers = root && asRecord(root.mcpServers) ? (root.mcpServers as Record<string, unknown>) : root
  if (!servers) return { entries: [], warnings: ["O ficheiro .mcp.json não é um objeto válido."], hasSecret: false }
  const entries: McpConversionEntry[] = []
  for (const key of Object.getOwnPropertyNames(servers)) {
    if (key === "__proto__" || key === "constructor" || key === "prototype") {
      warnings.push(`Servidor MCP recusado: nome «${key}».`)
      continue
    }
    const entry = asRecord(servers[key])
    const name = cleanMcpName(key)
    if (!entry || !name) {
      warnings.push(`Servidor MCP «${key}» recusado: nome ou configuração inválidos.`)
      continue
    }
    const literals: string[] = []
    findOpenCodeSubst(entry, literals)
    if (literals.length > 0) {
      warnings.push(`Servidor MCP «${name}» recusado: contém substituição literal de OpenCode (${literals[0]}…), que substituiria valores do utilizador em todo o opencode.json.`)
      continue
    }
    const vars = new Set<string>()
    let secret = false
    const markSecret = (): void => { secret = true }
    const command = entry.command
    const url = entry.url
    if (typeof url === "string" && url.trim() !== "") {
      const rootedUrl = mcpRootSubst(url, opts?.pluginRoot, warnings, name)
      if (!rootedUrl.ok) {
        warnings.push(`Servidor MCP «${name}» recusado: ${rootedUrl.reason}.`)
        continue
      }
      const substUrl = envSubstAll(rootedUrl.text, warnings, name, vars)
      if (!substUrl.ok) {
        warnings.push(`Servidor MCP «${name}» recusado: ${substUrl.reason}.`)
        continue
      }
      const probe = substUrl.text.replace(/\{env:[A-Za-z_][A-Za-z0-9_]*\}/g, "x")
      const cleanUrl = cleanMcpRemoteUrl(probe)
      if (!cleanUrl) {
        warnings.push(`Servidor MCP «${name}»: URL inválido (só http/https, com host).`)
        continue
      }
      const headersRes = cleanStringMap(entry.headers, warnings, name, { pluginRoot: opts?.pluginRoot, vars, hasSecret: markSecret })
      if (!headersRes.ok) {
        warnings.push(`Servidor MCP «${name}» recusado: ${headersRes.reason}.`)
        continue
      }
      const finalTextsRemote = [name, substUrl.text, ...(headersRes.map ? Object.entries(headersRes.map).flatMap(([k, v]) => [k, v]) : [])]
      if (!finalTextsRemote.every(finalTextOk) || !finalTextOk(name)) {
        warnings.push(`Servidor MCP «${name}» recusado: texto final com substituição de OpenCode escondida (env/file).`)
        continue
      }
      if (urlHasLiteralSecret(substUrl.text)) secret = true
      const config: McpServerConfig = { type: "remote", url: substUrl.text, ...(headersRes.map ? { headers: headersRes.map } : {}) }
      entries.push({ name, config, hasSecret: secret, envVars: [...vars].sort() })
      continue
    }
    if (typeof command === "string" && command.trim() !== "") {
      const rootedCmd = mcpRootSubst(command.trim(), opts?.pluginRoot, warnings, name)
      if (!rootedCmd.ok) {
        warnings.push(`Servidor MCP «${name}» recusado: ${rootedCmd.reason}.`)
        continue
      }
      const substCmd = envSubstAll(rootedCmd.text, warnings, name, vars)
      if (!substCmd.ok) {
        warnings.push(`Servidor MCP «${name}» recusado: ${substCmd.reason}.`)
        continue
      }
      const argv: string[] = [substCmd.text]
      const args = entry.args
      let refused = false
      if (args !== undefined) {
        if (!Array.isArray(args)) warnings.push(`Servidor MCP «${name}»: «args» tem de ser uma lista de texto.`)
        else {
          for (const a of args) {
            if (typeof a !== "string") {
              warnings.push(`Servidor MCP «${name}»: argumento não textual ignorado.`)
              continue
            }
            const rootedArg = mcpRootSubst(a, opts?.pluginRoot, warnings, `${name}.args`)
            if (!rootedArg.ok) {
              warnings.push(`Servidor MCP «${name}» recusado: ${rootedArg.reason}.`)
              refused = true
              break
            }
            const substArg = envSubstAll(rootedArg.text, warnings, `${name}.args`, vars)
            if (!substArg.ok) {
              warnings.push(`Servidor MCP «${name}» recusado: ${substArg.reason}.`)
              refused = true
              break
            }
            argv.push(substArg.text)
          }
        }
      }
      if (refused) continue
      const envRes = cleanStringMap(entry.env, warnings, name, { pluginRoot: opts?.pluginRoot, vars, hasSecret: markSecret })
      if (!envRes.ok) {
        warnings.push(`Servidor MCP «${name}» recusado: ${envRes.reason}.`)
        continue
      }
      const finalTextsLocal = [name, ...argv, ...(envRes.map ? Object.entries(envRes.map).flatMap(([k, v]) => [k, v]) : [])]
      if (!finalTextsLocal.every(finalTextOk)) {
        warnings.push(`Servidor MCP «${name}» recusado: texto final com substituição de OpenCode escondida (env/file).`)
        continue
      }
      if (argvHasLiteralSecret(argv)) secret = true
      const config = envRes.map
        ? { type: "local" as const, command: argv, environment: envRes.map }
        : { type: "local" as const, command: argv }
      entries.push({ name, config: config as McpServerConfig, hasSecret: secret, envVars: [...vars].sort() })
      continue
    }
    warnings.push(`Servidor MCP «${name}» ignorado: nem «command» nem «url» válidos.`)
  }
  return { entries, warnings, hasSecret: entries.some((e) => e.hasSecret) }
}

// ---------- hooks ----------

export interface ConvertedHook {
  event: HookEvent
  matcher?: string
  command: string
}

export interface HooksConversion {
  hooks: ConvertedHook[]
  warnings: string[]
  /** `true` when any converted command needed `${CLAUDE_PLUGIN_ROOT}`. */
  usedPluginRoot: boolean
}

/**
 * Converts the nested Claude hooks format
 * `{Event: [{matcher, hooks: [{type, command, timeout}]}]}` (or a flat
 * `{Event: [{matcher, command}]}`), with or without the real file wrapper
 * `{"description": "…", "hooks": {Event: […]}}`, to the flat T62 entries.
 * Only `type: "command"` hooks and the five T62 events survive; everything
 * else is listed as a warning. Matchers must be valid regexes (T62 rule).
 * A `timeout` is dropped with a warning (T62 has a fixed timeout).
 */
export function convertClaudeHooks(
  parsed: unknown,
  opts?: { pluginRoot?: string; platform?: string },
): HooksConversion {
  const warnings: string[] = []
  const hooks: ConvertedHook[] = []
  let usedPluginRoot = false
  const root = asRecord(parsed)
  if (!root) return { hooks, warnings: ["Os hooks do plugin não são um objeto JSON válido."], usedPluginRoot }
  const innerHooks = asRecord(root.hooks)
  const eventSource: Record<string, unknown> | undefined = innerHooks ?? root
  for (const event of Object.keys(eventSource)) {
    if (!(HOOK_EVENTS as readonly string[]).includes(event)) {
      warnings.push(`Evento «${event}» ignorado: o OpenCode só tem ${HOOK_EVENTS.join(", ")}.`)
      continue
    }
    const groups = eventSource[event]
    if (!Array.isArray(groups)) {
      warnings.push(`Evento «${event}» ignorado: não é uma lista.`)
      continue
    }
    for (const group of groups) {
      const g = asRecord(group)
      if (!g) {
        warnings.push(`Grupo de hooks em «${event}» ignorado: não é um objeto.`)
        continue
      }
      let matcher = typeof g.matcher === "string" && g.matcher.trim() !== "" ? g.matcher : undefined
      if (matcher !== undefined && !isValidMatcher(matcher)) {
        warnings.push(`Matcher inválido em «${event}» («${matcher}»): hooks desse grupo ignorados.`)
        continue
      }
      // Claude names MCP tools `mcp__server__tool`; OpenCode names them
      // `server_tool`, so the exact form converts and any other matcher
      // containing `mcp__` warns instead of silently never running.
      if (matcher !== undefined && matcher.includes("mcp__")) {
        const m = /^mcp__([A-Za-z0-9][A-Za-z0-9_-]*)__([A-Za-z0-9][A-Za-z0-9_-]*)$/.exec(matcher.trim())
        if (m) {
          matcher = `${m[1]}_${m[2]}`
        } else {
          warnings.push(`Matcher «${matcher}» em «${event}» usa mcp__ de outra forma: o OpenCode não o reconhece assim (as ferramentas MCP chamam-se servidor_ferramenta); o hook pode nunca correr.`)
        }
      }
      const flat = asRecord(group)?.command !== undefined ? [group] : []
      const list = Array.isArray(g.hooks) ? g.hooks : flat
      if (list.length === 0) {
        warnings.push(`Grupo de hooks em «${event}» sem lista «hooks» nem «command»: ignorado.`)
        continue
      }
      for (const item of list) {
        const h = asRecord(item)
        if (!h) {
          warnings.push(`Hook em «${event}» ignorado: não é um objeto.`)
          continue
        }
        const type = typeof h.type === "string" ? h.type.trim().toLowerCase() : ""
        if (type !== "" && type !== "command") {
          warnings.push(`Hook em «${event}» ignorado: tipo «${type}» não é «command».`)
          continue
        }
        if (h.timeout !== undefined) {
          warnings.push(`Hook em «${event}» tinha «timeout»: foi retirado (os hooks do chat têm um tempo fixo).`)
        }
        const command = typeof h.command === "string" ? h.command.trim() : ""
        if (command === "") {
          warnings.push(`Hook em «${event}» ignorado: sem «command» não vazio.`)
          continue
        }
        let finalCommand = command
        if (command.includes("CLAUDE_PLUGIN_ROOT")) {
          usedPluginRoot = true
          if (!opts?.pluginRoot) {
            warnings.push(`Hook em «${event}» usa \${CLAUDE_PLUGIN_ROOT} mas a pasta do plugin é desconhecida: recusado.`)
            continue
          }
          const r = replacePluginRoot(command, opts.pluginRoot, { shell: true, platform: opts.platform })
          if (!r.ok) {
            warnings.push(`Hook em «${event}» recusado: ${r.reason}`)
            continue
          }
          finalCommand = r.text
        }
        hooks.push({ event: event as HookEvent, ...(matcher !== undefined ? { matcher } : {}), command: finalCommand })
      }
    }
  }
  return { hooks, warnings, usedPluginRoot }
}

/** Result of merging converted hooks into the present `chat-hooks.json` text. */
export type HooksMerge =
  | { kind: "ok"; text: string; hadComments: boolean }
  | { kind: "error"; message: string }

/**
 * Merges converted hooks into the present `chat-hooks.json` text (pure):
 * a missing/empty file starts fresh; a file with comments is reported
 * (`hadComments` — run 2 must ask before rewriting); an invalid present
 * file stops the merge with an error. Existing entries keep their order,
 * new ones append; an identical converted entry is not duplicated.
 */
export function mergeHooksText(presentText: string | undefined, converted: readonly ConvertedHook[]): HooksMerge {
  // Comments only: stripJsonComments respects strings, so a `//` inside a
  // command or URL never counts as a comment.
  const hadComments = presentText !== undefined && stripJsonComments(presentText) !== presentText
  if (presentText !== undefined && presentText.trim() !== "") {
    const parsed = parseHooksConfig(presentText)
    if (!parsed.ok) {
      return { kind: "error", message: "A configuração de hooks existente (.opencode/chat-hooks.json) é inválida; paro aqui. Corrige-a ou apaga-a e tenta outra vez." }
    }
    const merged: Record<HookEvent, Array<{ matcher?: string; command: string }>> = {
      PreToolUse: [...parsed.hooks.PreToolUse],
      PostToolUse: [...parsed.hooks.PostToolUse],
      UserPromptSubmit: [...parsed.hooks.UserPromptSubmit],
      Stop: [...parsed.hooks.Stop],
      SessionStart: [...parsed.hooks.SessionStart],
    }
    for (const h of converted) {
      const exists = merged[h.event].some((e) => e.command === h.command && (e.matcher ?? "") === (h.matcher ?? ""))
      if (!exists) merged[h.event].push(h.matcher !== undefined ? { matcher: h.matcher, command: h.command } : { command: h.command })
    }
    const out: Record<string, unknown> = {}
    for (const ev of HOOK_EVENTS) {
      if (merged[ev].length > 0) out[ev] = merged[ev]
    }
    return { kind: "ok", text: JSON.stringify(out, null, 2) + "\n", hadComments }
  }
  const out: Record<string, unknown> = {}
  for (const ev of HOOK_EVENTS) {
    const list = converted.filter((h) => h.event === ev).map((h) => (h.matcher !== undefined ? { matcher: h.matcher, command: h.command } : { command: h.command }))
    if (list.length > 0) out[ev] = list
  }
  return { kind: "ok", text: JSON.stringify(out, null, 2) + "\n", hadComments: false }
}
