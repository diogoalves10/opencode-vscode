/**
 * HTTP client for the OpenAI-compatible completions endpoint (T61).
 * No vscode import: tested against a real node:http server on loopback.
 *
 * Security rules enforced here (the rest lives in src/completions.ts):
 * - the API key is sent only when the request origin matches the origin it
 *   was stored for;
 * - redirects are refused (`redirect: "error"`);
 * - the response body is streamed and cancelled the moment it passes the
 *   size cap (a `content-length` over the cap is rejected before reading),
 *   and the request times out (10 s);
 * - errors never carry the key, the prompt or the response text, and say
 *   WHY at machine level via `kind` (`cancelled`/`timeout`/`http`/
 *   `network`/`invalid`/`too-large`) — callers must not match the message.
 * The caller (extension host) logs only status, duration and origin.
 */
import { joinChatCompletionsUrl, parseCompletionUrl, urlOrigin } from "./completions.ts"

export interface CompletionRequest {
  model: string
  system: string
  user: string
  maxTokens: number
}

export interface CompletionResponse {
  status: number
  text: string
  durationMs: number
  origin: string
}

export type CompletionsErrorKind =
  | "cancelled"
  | "timeout"
  | "http"
  | "network"
  | "invalid"
  | "too-large"

export class CompletionsHttpError extends Error {
  readonly status: number | undefined
  readonly kind: CompletionsErrorKind
  constructor(message: string, kind: CompletionsErrorKind, status?: number) {
    super(message)
    this.name = "CompletionsHttpError"
    this.kind = kind
    this.status = status
  }
}

export interface CompletionsClientOptions {
  baseURL: string
  /** Origin the key belongs to; the key is sent only to this origin. */
  keyOrigin?: string
  apiKey?: string
  timeoutMs?: number
  maxResponseBytes?: number
  fetchFn?: typeof fetch
}

const DEFAULT_TIMEOUT_MS = 10000
const DEFAULT_MAX_RESPONSE_BYTES = 256 * 1024

function invalidUrl(): CompletionsHttpError {
  return new CompletionsHttpError(
    "URL de sugestões inválida (só http/https; http só em loopback).",
    "invalid",
  )
}

export async function requestCompletion(
  opts: CompletionsClientOptions,
  req: CompletionRequest,
  callerSignal?: AbortSignal,
): Promise<CompletionResponse> {
  // A caller signal aborted before the call never fires an event: check first.
  if (callerSignal?.aborted) {
    throw new CompletionsHttpError("Pedido de sugestão cancelado.", "cancelled")
  }
  const endpoint = joinChatCompletionsUrl(opts.baseURL)
  if (!endpoint) throw invalidUrl()
  const origin = urlOrigin(endpoint)
  if (!origin) throw invalidUrl()
  // Re-validate the joined endpoint (loopback rule) before any network use.
  if (!parseCompletionUrl(endpoint)) throw invalidUrl()

  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const maxBytes = opts.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES
  const fetchFn = opts.fetchFn ?? fetch

  const controller = new AbortController()
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    controller.abort()
  }, timeoutMs)
  const onCallerAbort = (): void => {
    controller.abort()
  }
  callerSignal?.addEventListener("abort", onCallerAbort, { once: true })

  const classify = (err: unknown): CompletionsHttpError => {
    if (timedOut) return new CompletionsHttpError("Tempo esgotado a pedir sugestão.", "timeout")
    if (
      callerSignal?.aborted ||
      (err instanceof Error && (err.name === "AbortError" || err === callerSignal?.reason))
    ) {
      return new CompletionsHttpError("Pedido de sugestão cancelado.", "cancelled")
    }
    return new CompletionsHttpError("Não foi possível contactar o servidor de sugestões.", "network")
  }

  const headers: Record<string, string> = { "content-type": "application/json" }
  // The key goes only to the origin it was stored for.
  if (opts.apiKey && opts.keyOrigin && opts.keyOrigin === origin) {
    headers.authorization = `Bearer ${opts.apiKey}`
  }

  const started = Date.now()
  let res: Response
  try {
    res = await fetchFn(endpoint, {
      method: "POST",
      headers,
      body: JSON.stringify({
        model: req.model,
        messages: [
          { role: "system", content: req.system },
          { role: "user", content: req.user },
        ],
        max_tokens: req.maxTokens,
        temperature: 0,
      }),
      redirect: "error",
      signal: controller.signal,
    })
  } catch (err) {
    clearTimeout(timer)
    callerSignal?.removeEventListener("abort", onCallerAbort)
    throw classify(err)
  }

  try {
    if (!res.ok) {
      // Cancel the body: it is never surfaced (it may echo the prompt).
      void res.body?.cancel().catch(() => undefined)
      throw new CompletionsHttpError(`Servidor de sugestões respondeu ${res.status}.`, "http", res.status)
    }
    const declared = Number(res.headers.get("content-length") ?? "")
    if (Number.isFinite(declared) && declared > maxBytes) {
      void res.body?.cancel().catch(() => undefined)
      throw new CompletionsHttpError("Resposta do servidor de sugestões demasiado grande.", "too-large")
    }
    // Stream the body and stop (cancel) the moment the cap is passed —
    // a server that never stops sending must not be buffered whole.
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
            throw new CompletionsHttpError("Resposta do servidor de sugestões demasiado grande.", "too-large")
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
      throw new CompletionsHttpError("Resposta do servidor de sugestões inválida.", "invalid")
    }
    const choices = (payload as { choices?: unknown }).choices
    const first = Array.isArray(choices) ? (choices[0] as Record<string, unknown> | undefined) : undefined
    const message = first?.message as Record<string, unknown> | undefined
    const content = message?.content
    if (typeof content !== "string") {
      throw new CompletionsHttpError("Resposta do servidor de sugestões sem texto.", "invalid")
    }
    return { status: res.status, text: content, durationMs: Date.now() - started, origin }
  } catch (err) {
    if (err instanceof CompletionsHttpError) throw err
    // An abort while the body was being read is a cancellation, not a
    // malformed reply: `classify` keys on the caller signal/timedOut.
    if (timedOut || callerSignal?.aborted) throw classify(err)
    throw new CompletionsHttpError("Resposta do servidor de sugestões inválida.", "invalid")
  } finally {
    clearTimeout(timer)
    callerSignal?.removeEventListener("abort", onCallerAbort)
  }
}
