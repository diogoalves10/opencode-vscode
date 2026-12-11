/**
 * Pure logic for MCP server management (T53, no `vscode` import, testable in
 * Node): status mapping to pt-PT labels, argv splitting that respects quotes,
 * name/url/header validation, config merge for the project `opencode.json`,
 * and the summary used by the composer pill.
 *
 * Server shapes confirmed in SDK v1 1.19.6 (`types.gen.d.ts`/`sdk.gen.d.ts`)
 * and probed against the real server (temp folder outside git, own
 * `opencode serve`, gateway config inherited): `GET /mcp` returns
 * `{"<name>": {"status": "connected"|"disabled"|"failed"|"needs_auth"|"needs_client_registration", error?}}`
 * (`failed`/`needs_client_registration` carry `error` text). `POST /mcp`
 * with `{name, config}` (`McpLocalConfig`/`McpRemoteConfig`) adds a server
 * and returns the full status map; `POST /mcp/{name}/connect|disconnect`
 * return `true`; `auth.start` returns `{authorizationUrl}` (400s with
 * `"does not support OAuth"` for local/disabled servers), `auth.authenticate`
 * completes OAuth, `auth.remove` (DELETE) clears credentials. Unknown names
 * return 404 `McpServerNotFoundError`.
 *
 * Entries are tolerant: missing or mistyped fields count as absent and
 * nothing throws. The graphify MCP injected by T45 (name `graphify`,
 * `GRAPH_MCP_SERVER` in `src/core/graph.ts`) is marked `managed: true` —
 * shown as "gerido pela extensão" and never removable from this UI.
 */
import type { UiMcpServer, UiMcpStatus, UiMcpSummary } from "../protocol"

/** Status our UI distinguishes; anything else the server sends maps to `failed`. */
export type McpUiStatus = "connected" | "disabled" | "failed" | "needs_auth" | "needs_client_registration"

/** Raw status vocabulary of `GET /mcp` in SDK v1 1.19.6 (types.gen McpStatus*). */
export const MCP_STATUS_VALUES: readonly string[] = [
  "connected",
  "disabled",
  "failed",
  "needs_auth",
  "needs_client_registration",
]

/** The MCP injected by the extension for the project graph (T45). */
export const GRAPH_MCP_SERVER = "graphify"

/** Valid MCP server names: `^[a-zA-Z0-9_-]+$` (task spec). */
export const MCP_NAME_PATTERN = /^[a-zA-Z0-9_-]+$/

/** `true` when `name` is a valid MCP server name (letters, digits, `_`, `-` only). */
export function isValidMcpName(value: unknown): boolean {
  return typeof value === "string" && MCP_NAME_PATTERN.test(value.trim())
}

/** The trimmed name, or `undefined` when invalid. */
export function cleanMcpName(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined
  const trimmed = value.trim()
  return MCP_NAME_PATTERN.test(trimmed) ? trimmed : undefined
}

/**
 * Pt-PT validation message for a server name (shown in the wizard InputBox),
 * or `undefined` when valid.
 */
export function mcpNameError(value: unknown): string | undefined {
  const name = cleanMcpName(value)
  if (name) return undefined
  if (typeof value !== "string" || value.trim() === "") return "Indica um nome para o servidor MCP."
  return "O nome só pode ter letras, números, hífen e underscore (sem espaços)."
}

// ---------- status conversion ----------

function asRecord(v: unknown): Record<string, unknown> | undefined {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined
}

function textField(rec: Record<string, unknown>, key: string): string | undefined {
  const v = rec[key]
  return typeof v === "string" && v.trim() !== "" ? v.trim() : undefined
}

const ERROR_MAX = 500

function cleanError(v: unknown): string | undefined {
  if (typeof v !== "string") return undefined
  const cleaned = v.replace(/\s+/g, " ").trim()
  if (!cleaned) return undefined
  return cleaned.length > ERROR_MAX ? cleaned.slice(0, ERROR_MAX) + "…" : cleaned
}

/**
 * Maps a raw `status` value of `GET /mcp` to our vocabulary: the five known
 * values pass through; anything else (missing, mistyped, future values)
 * counts as `failed` so the pill still shows it as a problem.
 */
export function toMcpUiStatus(value: unknown): McpUiStatus {
  const s = typeof value === "string" ? value.trim() : ""
  switch (s) {
    case "connected":
    case "disabled":
    case "needs_auth":
    case "needs_client_registration":
      return s
    case "failed":
      return "failed"
    default:
      return "failed"
  }
}

/**
 * Pt-PT label of a status: ligado, falhou, desativado, precisa de
 * autenticação, precisa de registo do cliente.
 */
export function mcpStatusLabel(status: unknown): string {
  switch (status) {
    case "connected":
      return "ligado"
    case "failed":
      return "falhou"
    case "disabled":
      return "desativado"
    case "needs_auth":
      return "precisa de autenticação"
    case "needs_client_registration":
      return "precisa de registo do cliente"
    default:
      return "falhou"
  }
}

/**
 * Converts the `GET /mcp` map (`{"name": {"status", error?}}`) to the UI
 * list: entries with a usable name only, sorted by name; `managed` marks
 * the graphify server injected by the extension. Malformed input yields an
 * empty list.
 */
export function toMcpServers(raw: unknown): UiMcpServer[] {
  const rec = asRecord(raw)
  if (!rec) return []
  const servers: UiMcpServer[] = []
  for (const name of Object.keys(rec)) {
    const entry = asRecord(rec[name])
    if (!entry) continue
    const status = toMcpUiStatus(entry.status) as UiMcpStatus
    const error = cleanError(entry.error)
    servers.push({
      name,
      status,
      label: mcpStatusLabel(status),
      ...(error ? { error } : {}),
      managed: name === GRAPH_MCP_SERVER,
    })
  }
  // Plain codepoint order (not pt-PT collation): names are ASCII ids per
  // MCP_NAME_PATTERN at creation; a server-sent name like "álfa" sorts by
  // its first codepoint instead of as if it were "a".
  return servers.sort((x, y) => (x.name < y.name ? -1 : x.name > y.name ? 1 : 0))
}

/**
 * One-line summary of the servers needing attention (pt-PT), for the
 * composer pill: counts `failed` and `needs_auth` (and client-registration
 * failures) only. `null` when nothing needs attention — the pill hides.
 */
export function mcpProblemSummary(servers: readonly UiMcpServer[] | null | undefined): UiMcpSummary | null {
  if (!Array.isArray(servers) || servers.length === 0) return null
  let failed = 0
  let needsAuth = 0
  for (const s of servers) {
    if (!s) continue
    if (s.status === "failed" || s.status === "needs_client_registration") failed++
    else if (s.status === "needs_auth") needsAuth++
  }
  if (failed === 0 && needsAuth === 0) return null
  const bits: string[] = []
  if (failed > 0) bits.push(failed === 1 ? "1 com erro" : `${failed} com erro`)
  if (needsAuth > 0) bits.push(needsAuth === 1 ? "1 precisa de autenticação" : `${needsAuth} precisam de autenticação`)
  return { failed, needsAuth, label: "MCP: " + bits.join(" · ") }
}

/**
 * `true` when the server offers the "Autenticar" action: status needs auth
 * and the endpoint exists (SDK v1 1.19.6 has it — probe recorded the 400 for
 * local servers). Client-registration servers also need auth.
 */
export function mcpCanAuthenticate(server: { status?: unknown } | null | undefined): boolean {
  const status = server?.status
  return status === "needs_auth" || status === "needs_client_registration"
}

/** `true` when "Ligar" makes sense (not connected and not managed). */
export function mcpCanConnect(server: { status?: unknown; managed?: unknown } | null | undefined): boolean {
  return !!server && server.managed !== true && server.status !== "connected"
}

/** `true` when "Desligar" makes sense (connected and not managed). */
export function mcpCanDisconnect(server: { status?: unknown; managed?: unknown } | null | undefined): boolean {
  return !!server && server.managed !== true && server.status === "connected"
}

// ---------- argv split ----------

/**
 * Splits a command line into argv respecting quotes (pure helper for the
 * wizard's local-server command): single and double quotes group words,
 * backslash escapes the next character inside double quotes (and outside
 * quotes, except before a path separator on Windows-style input where
 * `\` stays literal unless followed by `"` or `\`). An unterminated quote
 * yields `undefined` so the wizard can show a pt-PT error instead of
 * sending a half-parsed command. Empty input yields `[]`.
 */
export function splitArgv(input: unknown): string[] | undefined {
  if (typeof input !== "string") return undefined
  const tokens: string[] = []
  let current = ""
  let hasToken = false
  let quote: '"' | "'" | undefined
  for (let i = 0; i < input.length; i++) {
    const ch = input[i]
    if (quote !== undefined) {
      if (ch === quote) {
        quote = undefined
      } else if (ch === "\\" && quote === '"' && i + 1 < input.length && (input[i + 1] === '"' || input[i + 1] === "\\")) {
        current += input[++i]
      } else {
        current += ch
      }
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      hasToken = true
    } else if (ch === "\\" && i + 1 < input.length && (input[i + 1] === '"' || input[i + 1] === "\\")) {
      current += input[++i]
      hasToken = true
    } else if (/\s/.test(ch)) {
      if (hasToken) {
        tokens.push(current)
        current = ""
        hasToken = false
      }
    } else {
      current += ch
      hasToken = true
    }
  }
  if (quote !== undefined) return undefined
  if (hasToken) tokens.push(current)
  return tokens
}

/** Pt-PT error for an unparseable command line handed to `splitArgv`. */
export function argvError(input: unknown): string | undefined {
  if (typeof input !== "string" || input.trim() === "") return "Indica a linha de comando do servidor MCP."
  return splitArgv(input) === undefined ? "A linha de comando tem aspas não fechadas. Fecha as aspas e tenta outra vez." : undefined
}

// ---------- remote server validation ----------

/** Validates a remote MCP URL (http/https only, like external links). */
export function cleanMcpRemoteUrl(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined
  const trimmed = value.trim()
  if (!trimmed) return undefined
  try {
    const url = new URL(trimmed)
    if (url.protocol !== "http:" && url.protocol !== "https:") return undefined
    if (!url.hostname) return undefined
    return url.href
  } catch {
    return undefined
  }
}

/** Pt-PT error for a bad remote URL, or `undefined` when valid. */
export function mcpRemoteUrlError(value: unknown): string | undefined {
  if (typeof value !== "string" || value.trim() === "") return "Indica o URL do servidor MCP remoto."
  return cleanMcpRemoteUrl(value) === undefined ? "URL inválido (só http/https, com host)." : undefined
}

/**
 * Header name clean-up for the optional remote header: trimmed, no colon or
 * whitespace. `undefined` means "no header" (or an unusable name when the
 * caller asks for both name and value).
 */
export function cleanMcpHeaderName(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined
  const trimmed = value.trim()
  if (!trimmed || /[\s:]/.test(trimmed)) return undefined
  return trimmed
}

/** Pt-PT error when a header name was typed but is unusable; `undefined` when absent or valid. */
export function mcpHeaderNameError(value: unknown): string | undefined {
  if (typeof value !== "string" || value.trim() === "") return undefined
  return cleanMcpHeaderName(value) === undefined ? "O nome do cabeçalho não pode ter espaços nem «:»." : undefined
}

// ---------- config objects ----------

/** Local MCP config (`McpLocalConfig` do SDK v1) as sent to `mcp.add`/saved in the project. */
export interface McpLocalConfig {
  type: "local"
  command: string[]
  enabled?: boolean
}

/** Remote MCP config (`McpRemoteConfig` do SDK v1); header values are secrets. */
export interface McpRemoteConfig {
  type: "remote"
  url: string
  enabled?: boolean
  headers?: Record<string, string>
}

export type McpServerConfig = McpLocalConfig | McpRemoteConfig

/**
 * Builds a local server config from the wizard's command line: splits argv
 * (quotes respected). `undefined` when the command line is empty or has
 * unterminated quotes.
 */
export function localMcpConfig(commandLine: unknown, enabled?: unknown): McpLocalConfig | undefined {
  const argv = splitArgv(commandLine)
  if (!argv || argv.length === 0) return undefined
  return { type: "local", command: argv, ...(enabled === false ? { enabled: false } : {}) }
}

/**
 * Builds a remote server config: URL (validated) plus an optional single
 * header (name + value). The value is passed through untouched — it is a
 * secret: never logged, never echoed back in the UI. `undefined` when the
 * URL is invalid or a header name is given without a value (or vice-versa
 * a value without a usable name).
 */
export function remoteMcpConfig(
  url: unknown,
  headerName?: unknown,
  headerValue?: unknown,
  enabled?: unknown,
): McpRemoteConfig | undefined {
  const cleanUrl = cleanMcpRemoteUrl(url)
  if (!cleanUrl) return undefined
  const name = cleanMcpHeaderName(headerName)
  const hasName = typeof headerName === "string" && headerName.trim() !== ""
  const hasValue = typeof headerValue === "string" && headerValue !== ""
  if (hasName && !name) return undefined
  if (hasName && !hasValue) return undefined
  if (!hasName && hasValue) return undefined
  return {
    type: "remote",
    url: cleanUrl,
    ...(hasName && name ? { headers: { [name]: headerValue as string } } : {}),
    ...(enabled === false ? { enabled: false } : {}),
  }
}

// ---------- project config merge ----------

/**
 * Merges a server config into the project `opencode.json` object: returns a
 * new object with `mcp[name] = config`, preserving every other key (and the
 * rest of the existing `mcp` map). An existing non-object `mcp` value is
 * replaced. `name` must be valid (see `cleanMcpName`); invalid input yields
 * the migrated object unchanged apart from the (absent) entry — callers
 * validate before calling.
 */
export function mergeMcpIntoProjectConfig(existing: unknown, name: string, config: McpServerConfig): Record<string, unknown> {
  const base = asRecord(existing) ?? {}
  const existingMcp = asRecord(base.mcp) ?? {}
  return { ...base, mcp: { ...existingMcp, [name]: config } }
}

/**
 * Parses the project `opencode.json` text: JSON only (the file is JSON, not
 * JSONC — comments/trailing commas make it invalid here and the caller
 * shows a pt-PT error instead of rewriting). Returns the object, or
 * `undefined` when empty/invalid/not an object. Empty text (missing file)
 * yields `{}` via `parseProjectConfigOrEmpty`.
 */
export function parseProjectConfig(text: unknown): Record<string, unknown> | undefined {
  if (typeof text !== "string" || text.trim() === "") return undefined
  try {
    const parsed: unknown = JSON.parse(text)
    return asRecord(parsed)
  } catch {
    return undefined
  }
}

/** `parseProjectConfig` with missing/empty files counting as an empty config. */
export function parseProjectConfigOrEmpty(text: unknown): Record<string, unknown> | undefined {
  if (typeof text !== "string" || text.trim() === "") return {}
  return parseProjectConfig(text)
}

/** Indent style of a JSON text (2 spaces in `package.json`-style files): detects tab vs spaces. */
export function detectJsonIndent(text: unknown): string {
  if (typeof text !== "string") return "  "
  const m = /\n([ \t]+)\S/.exec(text)
  return m ? m[1] : "  "
}
