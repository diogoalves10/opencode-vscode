/**
 * Conversão pura de eventos/parts do SDK v1 para o formato da UI, mais os
 * utilitários de texto usados na bridge. Sem imports de `vscode` (só tipos
 * do SDK e do protocolo), para poder correr em testes Node.
 *
 * Movido tal e qual de `src/opencodeClient.ts`; o comportamento não muda.
 */
import type { Part, Permission } from "@opencode-ai/sdk"
import type { PermissionRequest, UiPart } from "../protocol"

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
      return {
        ...base,
        type: "tool",
        tool: part.tool,
        status: st.status,
        title,
        input: truncate(safeJson(st.input), INPUT_MAX),
        output: output === undefined ? undefined : truncate(output, OUTPUT_MAX),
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
  const raw = p.pattern ?? safeJson(p.metadata)
  const detail = Array.isArray(raw) ? raw.join(", ") : raw
  return {
    id: p.id,
    sessionID: p.sessionID,
    type: p.type,
    title: p.title,
    detail: detail ? truncate(detail, DETAIL_MAX) : undefined,
  }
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

