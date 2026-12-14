/**
 * Proxy alias data for the model picker (T73). Pure logic, no vscode import:
 * the extension host supplies the provider baseURL/apiKey (from
 * `config.providers`, inside the bridge) and the transport; everything here
 * is testable in Node against a real loopback HTTP server.
 *
 * The endpoint is `<proxy root>/model-proxy/aliases`, where the proxy root
 * is the provider baseURL without a trailing `/v1`. Only loopback http/https
 * URLs without credentials are ever called. The answer is treated as hostile
 * input: every field is validated and capped, bad entries are dropped
 * instead of failing the whole list, and nothing here returns or logs the
 * URL, the key, or an error text.
 */
import { isLoopbackHost } from "./completions.ts"

/** One validated alias entry of a proxy provider. */
export interface ModelAliasEntry {
  /** Alias name as offered by the provider (the short model id). */
  name: string
  /** Real model behind the alias, or null for a router (`auto`). */
  model: string | null
  /** Fallback model names, in order, at most 8, no duplicates. */
  fallbacks: string[]
  /** Router targets when `model` is null (names such as `planner`). */
  routesTo: string[]
  /** Cleaned one-line use text (may be empty). */
  use: string
}

/** Parsed alias data of one provider: entries in endpoint order. */
export interface ProviderAliases {
  entries: ModelAliasEntry[]
}

const MAX_ALIASES = 100
const MAX_FALLBACKS = 8
const NAME_RE = /^[A-Za-z0-9._:/@+\-]+$/
const MAX_NAME_CHARS = 100
const MAX_USE_CHARS = 80

/**
 * Proxy root of the aliases endpoint for a provider baseURL: the base
 * without trailing slashes and without a final `/v1`, keeping any other
 * path prefix, plus `/model-proxy/aliases`. Query and hash are dropped.
 * Returns undefined unless http/https, loopback host (isLoopbackHost), and
 * no username/password.
 */
export function aliasesUrl(baseURL: string): string | undefined {
  const trimmed = typeof baseURL === "string" ? baseURL.trim() : ""
  if (!trimmed) return undefined
  let url: URL
  try {
    url = new URL(trimmed)
  } catch {
    return undefined
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return undefined
  if (!isLoopbackHost(url.hostname)) return undefined
  if (url.username || url.password) return undefined
  let path = url.pathname.replace(/\/+$/, "")
  if (path === "/v1") path = ""
  else if (path.endsWith("/v1")) path = path.slice(0, -3).replace(/\/+$/, "")
  url.pathname = `${path}/model-proxy/aliases`
  url.search = ""
  url.hash = ""
  return url.toString()
}

/** Break `$(` so VS Code does not render a codicon from server text. */
export function breakCodicon(text: string): string {
  return text.split("$(").join("$ (")
}

function cleanName(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined
  const trimmed = raw.trim()
  if (!trimmed || trimmed.length > MAX_NAME_CHARS) return undefined
  if (!NAME_RE.test(trimmed)) return undefined
  return trimmed
}

/**
 * One-line clean `use` text: control and bidi characters removed, capped at
 * 80 characters, and `$(` broken up so VS Code does not draw an icon.
 */
function cleanUse(raw: unknown): string {
  if (typeof raw !== "string") return ""
  let out = ""
  for (const ch of raw) {
    const code = ch.codePointAt(0) ?? 0
    if (code < 0x20 || code === 0x7f) {
      out += " "
      continue
    }
    // Bidi controls and isolates plus zero-width/bom characters that can
    // hide direction tricks.
    if (
      (code >= 0x202a && code <= 0x202e) ||
      (code >= 0x2066 && code <= 0x2069) ||
      code === 0xfeff ||
      code === 0x200f ||
      code === 0x200e
    ) {
      continue
    }
    out += ch
  }
  out = out.replace(/\s+/g, " ").trim()
  out = breakCodicon(out)
  if (out.length > MAX_USE_CHARS) out = out.slice(0, MAX_USE_CHARS).trimEnd()
  return out
}

function cleanNameList(raw: unknown, max: number): string[] {
  if (!Array.isArray(raw)) return []
  const out: string[] = []
  const seen = new Set<string>()
  for (const item of raw) {
    if (out.length >= max) break
    const name = cleanName(item)
    if (!name || seen.has(name)) continue
    seen.add(name)
    out.push(name)
  }
  return out
}

const DANGEROUS_KEYS = new Set(["__proto__", "constructor", "prototype"])

/**
 * Parse the aliases endpoint answer (`{version: 1, aliases: {...}}`).
 * Version must be 1 and `aliases` an object; bad entries are skipped
 * instead of failing all. At most 100 aliases. Names and model names:
 * trimmed text, at most 100 characters, only `[A-Za-z0-9._:/@+-]`.
 * `model` null or absent is allowed only together with a non-empty valid
 * `routes_to` (that is a router such as `auto`); otherwise the entry is
 * dropped. At most 8 fallbacks, invalid ones dropped, no duplicates.
 * Prototype-polluting keys are skipped. Returns undefined when nothing
 * valid is left (including the empty `aliases` object of an old proxy).
 */
export function parseAliases(raw: unknown): ProviderAliases | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined
  const rec = raw as Record<string, unknown>
  if (rec.version !== 1) return undefined
  const aliases = rec.aliases
  if (!aliases || typeof aliases !== "object" || Array.isArray(aliases)) return undefined
  const entries: ModelAliasEntry[] = []
  const map = aliases as Record<string, unknown>
  for (const key of Object.keys(map)) {
    if (entries.length >= MAX_ALIASES) break
    if (DANGEROUS_KEYS.has(key)) continue
    const name = cleanName(key)
    if (!name) continue
    const value = map[key]
    if (!value || typeof value !== "object" || Array.isArray(value)) continue
    const entry = value as Record<string, unknown>
    const fallbacks = cleanNameList(entry.fallbacks, MAX_FALLBACKS)
    const routesTo = cleanNameList(entry.routes_to, MAX_FALLBACKS)
    const rawModel = entry.model
    let model: string | null
    if (rawModel === null || rawModel === undefined) {
      if (routesTo.length === 0) continue
      model = null
    } else {
      const cleaned = cleanName(rawModel)
      if (!cleaned) continue
      model = cleaned
    }
    const use = cleanUse(entry.use)
    entries.push({ name, model, fallbacks, routesTo, use })
  }
  if (entries.length === 0) return undefined
  return { entries }
}

/** pt-PT use labels for the known alias names. */
export const KNOWN_USE_LABELS: Record<string, string> = {
  planner: "Planear e analisar",
  executor: "Escrever código",
  fast: "Tarefas rápidas",
  trivial: "Tarefas triviais",
  auto: "Escolhe o modelo em cada pedido",
}

/**
 * Display use text of one alias: the pt-PT label for the known names, else
 * the endpoint `use` text (already cleaned by parseAliases).
 */
export function aliasUseLabel(entry: ModelAliasEntry): string {
  const known = KNOWN_USE_LABELS[entry.name]
  if (known) return known
  return breakCodicon(entry.use)
}

/**
 * Picker detail text of one alias (T73): `Escrever código · se falhar:
 * step-5, minimax-m4`; without fallbacks only the use. A router (`auto`,
 * model null) lists its routes: `Escolhe o modelo em cada pedido:
 * planner, executor, fast, trivial`.
 */
export function aliasDetail(entry: ModelAliasEntry): string {
  const use = aliasUseLabel(entry)
  if (entry.model === null) {
    const routes = entry.routesTo.length > 0 ? entry.routesTo.join(", ") : ""
    if (!use && !routes) return ""
    if (!routes) return use
    return use ? `${use}: ${routes}` : routes
  }
  if (entry.fallbacks.length > 0) {
    const list = entry.fallbacks.join(", ")
    return use ? `${use} · se falhar: ${list}` : `se falhar: ${list}`
  }
  return use
}

export interface FetchAliasesOptions {
  baseURL: string
  apiKey?: string
  fetchFn?: typeof fetch
  timeoutMs?: number
  maxBytes?: number
}

const DEFAULT_TIMEOUT_MS = 1500
const DEFAULT_MAX_BYTES = 64 * 1024

/**
 * GET the aliases of one provider. Bearer header only when there is a key,
 * `redirect: "error"`, and a timeout that covers headers AND body (the
 * controller is aborted by the timer while streaming). The body is capped
 * at `maxBytes` while streaming. Never throws: returns the parsed aliases
 * or undefined. No error text or URL is returned or logged.
 */
export async function fetchAliases(opts: FetchAliasesOptions): Promise<ProviderAliases | undefined> {
  const url = aliasesUrl(opts.baseURL)
  if (!url) return undefined
  // Re-validate the built URL (loopback rule) before any network use.
  if (!aliasesUrl(url)) return undefined
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const maxBytes = opts.maxBytes ?? DEFAULT_MAX_BYTES
  const fetchFn = opts.fetchFn ?? fetch
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const headers: Record<string, string> = { accept: "application/json" }
    const key = typeof opts.apiKey === "string" ? opts.apiKey : ""
    if (key) headers.authorization = `Bearer ${key}`
    let res: Response
    try {
      res = await fetchFn(url, {
        method: "GET",
        headers,
        redirect: "error",
        signal: controller.signal,
      })
    } catch {
      return undefined
    }
    if (!res.ok) {
      void res.body?.cancel().catch(() => undefined)
      return undefined
    }
    const declared = Number(res.headers.get("content-length") ?? "")
    if (Number.isFinite(declared) && declared > maxBytes) {
      void res.body?.cancel().catch(() => undefined)
      return undefined
    }
    const chunks: Uint8Array[] = []
    let total = 0
    if (res.body) {
      const reader = res.body.getReader()
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        if (value && value.byteLength > 0) {
          total += value.byteLength
          if (total > maxBytes) {
            void reader.cancel().catch(() => undefined)
            return undefined
          }
          chunks.push(value)
        }
      }
    }
    const buf = new Uint8Array(total)
    let offset = 0
    for (const chunk of chunks) {
      buf.set(chunk, offset)
      offset += chunk.byteLength
    }
    let payload: unknown
    try {
      payload = JSON.parse(new TextDecoder().decode(buf))
    } catch {
      return undefined
    }
    return parseAliases(payload)
  } catch {
    return undefined
  } finally {
    clearTimeout(timer)
  }
}
