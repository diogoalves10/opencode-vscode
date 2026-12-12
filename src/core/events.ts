/**
 * Conversão pura de eventos/parts do SDK v1 para o formato da UI, mais os
 * utilitários de texto usados na bridge. Sem imports de `vscode` (só tipos
 * do SDK e do protocolo), para poder correr em testes Node.
 *
 * Movido tal e qual de `src/opencodeClient.ts`; o comportamento não muda.
 */
import type { Part, Permission } from "@opencode-ai/sdk"
import type { PermissionRequest, UiPart } from "../protocol"
import { toolFileDiff } from "./inlineDiff.ts"

const INPUT_MAX = 2000
const OUTPUT_MAX = 4000
const DETAIL_MAX = 500

/** Devolve a part da UI, "delta" se for só incremento de texto, ou undefined se ignorada. */
export function toUiPart(part: Part, delta?: string): UiPart | "delta" | undefined {
  const base = { id: part.id, messageID: part.messageID }
  switch (part.type) {
    case "text":
      if (part.synthetic || part.ignored) return undefined
      return delta ? "delta" : { ...base, type: "text", text: part.text }
    case "reasoning":
      return delta ? "delta" : { ...base, type: "reasoning", text: part.text }
    case "tool": {
      const st = part.state
      const output = st.status === "completed" ? st.output : st.status === "error" ? st.error : undefined
      const title = st.status === "completed" || st.status === "running" ? st.title : undefined
      // Diff inline (T37): o `state.metadata` das tools de edição traz o
      // `filediff`/`diff` real do servidor 1.19.6 (confirmado pela sonda
      // em `test/e2e/inline-diff-probe.mjs`); sem metadata útil fica de
      // fora e o controlador cai para o `session.diff` do ficheiro (T20).
      const diff = toolFileDiff(part.tool, (st as { metadata?: unknown }).metadata, st.input)
      return {
        ...base,
        type: "tool",
        tool: part.tool,
        status: st.status,
        title,
        input: truncate(safeJson(st.input), INPUT_MAX),
        output: output === undefined ? undefined : truncate(output, OUTPUT_MAX),
        ...(diff ? { diff } : {}),
      }
    }
    case "patch":
      return { ...base, type: "patch", files: part.files }
    case "step-finish":
      return {
        ...base,
        type: "step-finish",
        cost: part.cost,
        tokens: {
          input: part.tokens.input,
          output: part.tokens.output,
          reasoning: part.tokens.reasoning,
          cacheRead: part.tokens.cache.read,
          cacheWrite: part.tokens.cache.write,
        },
      }
    default:
      return undefined
  }
}

export function toPermissionRequest(p: Permission): PermissionRequest {
  return toPermissionRequestAny(p)
}

/** Lê um campo de texto não-vazio de um registo; outros tipos contam como ausente. */
function textField(rec: Record<string, unknown>, key: string): string | undefined {
  const v = rec[key]
  return typeof v === "string" && v !== "" ? v : undefined
}

/** Lê uma lista de textos (`patterns` do `permission.asked`, `pattern` do v1); uma string vale por uma lista de um. */
function textListField(rec: Record<string, unknown>, keys: string[]): string[] {
  for (const key of keys) {
    const v = rec[key]
    if (Array.isArray(v)) return v.filter((x): x is string => typeof x === "string" && x !== "")
    if (typeof v === "string" && v !== "") return [v]
  }
  return []
}

/**
 * Converte um pedido de permissão nas duas formas conhecidas do servidor:
 * - v1 `permission.updated`: `{id, sessionID, type, title, pattern?, metadata}`;
 * - atual `permission.asked` (observado no T06b): `{id, sessionID, permission,
 *   patterns, metadata, always, tool?}`, sem `title` nem `type`.
 * Tolerante a campos em falta ou de outro tipo: nunca lança, a sessão não pode
 * ficar presa por causa de um formato novo. O `type` vem de `permission` ou de
 * `type`; sem `title`, este constrói-se a partir do tipo e de
 * `metadata.filepath`/`patterns`; o `detail` são os `patterns` juntos, ou
 * `metadata.command`, ou (truncado) `metadata.diff`, ou os metadados em JSON.
 * O diff nunca entra inteiro: tudo passa por `truncate(..., DETAIL_MAX)`.
 */
export function toPermissionRequestAny(props: unknown): PermissionRequest {
  const rec =
    props && typeof props === "object" && !Array.isArray(props) ? (props as Record<string, unknown>) : {}
  const metadata =
    rec.metadata && typeof rec.metadata === "object" && !Array.isArray(rec.metadata)
      ? (rec.metadata as Record<string, unknown>)
      : {}
  const type = textField(rec, "permission") ?? textField(rec, "type") ?? "permission"
  const patterns = textListField(rec, ["patterns", "pattern"])
  const filepath = textField(metadata, "filepath") ?? textField(metadata, "filePath")
  const subject = filepath ?? (patterns.length ? patterns.join(", ") : undefined)
  const builtTitle = subject ? `${type}: ${subject}` : type
  const title = textField(rec, "title") ?? truncate(builtTitle, DETAIL_MAX)

  const command = textField(metadata, "command")
  const diff = textField(metadata, "diff")
  const hasMetadata = Object.keys(metadata).length > 0
  const rawDetail =
    (patterns.length ? patterns.join(", ") : undefined) ??
    command ??
    diff ??
    (hasMetadata ? safeJson(metadata) : undefined)

  const request: PermissionRequest = {
    id: textField(rec, "id") ?? "",
    sessionID: textField(rec, "sessionID") ?? "",
    type,
    title,
  }
  if (rawDetail) request.detail = truncate(rawDetail, DETAIL_MAX)
  if (command) request.command = command
  if (filepath) request.filepath = filepath
  if (patterns.length) request.patterns = patterns
  const always = textListField(rec, ["always"])
  if (always.length) request.always = always
  return request
}

/**
 * Normaliza um `permission.replied` nas duas formas: v1 `{sessionID,
 * permissionID, response}` e atual `{sessionID?, requestID, reply}` (T06b).
 * Devolve só `{sessionID?, permissionID}` — a `sessionID` só vem quando o
 * evento a traz; o `permissionID` cai para `""` se nenhuma forma o trouxer.
 */
export function permissionReplied(props: unknown): { sessionID?: string; permissionID: string } {
  const rec =
    props && typeof props === "object" && !Array.isArray(props) ? (props as Record<string, unknown>) : {}
  const permissionID = textField(rec, "permissionID") ?? textField(rec, "requestID") ?? ""
  const sessionID = textField(rec, "sessionID")
  return sessionID ? { sessionID, permissionID } : { permissionID }
}

// ---------- Utilitários ----------

export function truncate(s: string, max: number): string {
  return s.length > max ? s.slice(0, max) + "…" : s
}

export function safeJson(v: unknown): string {
  try {
    return JSON.stringify(v) ?? ""
  } catch {
    return String(v)
  }
}

/** Como tratar uma nova tentativa (retry) do provider: quota esgotada, limite por minuto ou outro erro. */
export type RetryKind = "quota" | "rate" | "other"

/**
 * Classifica um retry a partir da mensagem e da razão (`action.reason`), se vier.
 * A quota tem precedência: um `429` com "usage limit" é limite da conta, não
 * um limite por minuto — repetir durante horas não adianta, por isso cancela.
 * Sem "usage limit", `429`/`rate limit`/`Too Many Requests` é só ritmo: não cancela.
 */
export function classifyRetry(message: string, reason?: string): RetryKind {
  const msg = (message ?? "").toLowerCase()
  const rsn = (reason ?? "").toLowerCase()
  if (
    rsn.includes("account_rate_limit") ||
    msg.includes("usage limit") ||
    rsn.includes("usage limit") ||
    msg.includes("gousagelimiterror") ||
    rsn.includes("gousagelimiterror")
  ) {
    return "quota"
  }
  if (
    msg.includes("429") ||
    msg.includes("rate limit") ||
    msg.includes("too many requests") ||
    rsn.includes("429") ||
    rsn.includes("rate limit") ||
    rsn.includes("too many requests")
  ) {
    return "rate"
  }
  return "other"
}

/** Aviso único para limite por minuto: a bridge mostra-o uma vez e deixa a nova tentativa seguir. */
export const RATE_LIMIT_MESSAGE = "Limite por minuto, a repetir…"

/**
 * Mensagem de quota esgotada, com o modelo em uso (`provider/modelo`) quando se sabe.
 * Sem rótulo conhecido, omite o parêntese em vez de inventar um provider.
 */
export function quotaMessage(modelLabel: string | undefined, message: string): string {
  const who = modelLabel ? ` (${modelLabel})` : ""
  return `Limite de quota atingido${who}: ${message} Pedido cancelado.`
}

/** Extrai uma mensagem curta de erros do SDK (objetos com name/data.message) ou Error. */
export function errText(err: unknown): string {
  if (err instanceof Error) return err.message
  if (typeof err === "string") return err
  if (err && typeof err === "object") {
    const o = err as { name?: unknown; message?: unknown; data?: { message?: unknown } }
    const msg = o.data?.message ?? o.message
    if (typeof msg === "string") return typeof o.name === "string" ? `${o.name}: ${msg}` : msg
    if (typeof o.name === "string") return o.name
    return truncate(safeJson(err), 200)
  }
  return "erro desconhecido"
}

