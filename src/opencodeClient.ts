import { createOpencodeClient, type Event, type OpencodeClient, type Part, type Permission } from "@opencode-ai/sdk"
import type * as vscode from "vscode"
import type { BridgeEvent, IOpencodeBridge, PromptArgs } from "./bridgeTypes"
import type { PermissionRequest, UiPart } from "./protocol"

const INPUT_MAX = 2000
const OUTPUT_MAX = 4000
const DETAIL_MAX = 500
const BACKOFF_MS = [1000, 2000, 5000]

export class OpencodeBridge implements IOpencodeBridge {
  private readonly client: OpencodeClient
  private readonly query: { directory: string }
  private readonly abortCtl = new AbortController()
  private subscribed = false
  /** Papel de cada mensagem (messageID -> role), para descartar parts do utilizador. */
  private readonly roles = new Map<string, "user" | "assistant">()
  /** Última mensagem de retry mostrada por sessão, para não repetir o aviso. */
  private readonly retryNotified = new Map<string, string>()
  /** Tipo de cada part (partID -> type), para classificar os deltas. */
  private readonly partTypes = new Map<string, string>()

  constructor(
    baseUrl: string,
    password: string,
    private readonly directory: string,
    private readonly output: vscode.OutputChannel,
  ) {
    const auth = "Basic " + Buffer.from(`opencode:${password}`).toString("base64")
    this.client = createOpencodeClient({ baseUrl, headers: { Authorization: auth } })
    this.query = { directory }
  }

  async createSession(title?: string): Promise<string> {
    const res = await this.client.session.create({ body: title ? { title } : {}, query: this.query })
    if (res.error || !res.data) throw new Error(`Não foi possível criar a sessão: ${errText(res.error)}`)
    return res.data.id
  }

  async prompt(sessionID: string, args: PromptArgs): Promise<void> {
    const res = await this.client.session.promptAsync({
      path: { id: sessionID },
      query: this.query,
      body: {
        model: { providerID: args.providerID, modelID: args.modelID },
        agent: args.agent,
        parts: args.parts,
      },
    })
    if (res.error) throw new Error(`Não foi possível enviar a mensagem: ${errText(res.error)}`)
  }

  async abort(sessionID: string): Promise<void> {
    const res = await this.client.session.abort({ path: { id: sessionID }, query: this.query })
    if (res.error) throw new Error(`Não foi possível parar a sessão: ${errText(res.error)}`)
  }

  async replyPermission(
    sessionID: string,
    permissionID: string,
    response: "once" | "always" | "reject",
  ): Promise<void> {
    const res = await this.client.postSessionIdPermissionsPermissionId({
      path: { id: sessionID, permissionID },
      query: this.query,
      body: { response },
    })
    if (res.error) throw new Error(`Não foi possível responder à permissão: ${errText(res.error)}`)
  }

  async getStatus(sessionID: string): Promise<"busy" | "idle"> {
    const res = await this.client.session.status({ query: this.query })
    if (res.error || !res.data) return "idle"
    const st = res.data[sessionID]
    // sem entrada = idle; "retry" conta como ocupado
    return st && st.type !== "idle" ? "busy" : "idle"
  }

  async pendingPermissions(_sessionID: string): Promise<PermissionRequest[]> {
    // O SDK v1 (1.19.6) não tem endpoint para listar permissões pendentes.
    return []
  }

  async history(
    sessionID: string,
  ): Promise<Array<{ role: "user"; id: string; text: string } | { role: "assistant"; parts: UiPart[] }>> {
    const res = await this.client.session.messages({ path: { id: sessionID }, query: this.query })
    if (res.error || !res.data) throw new Error(`Não foi possível carregar o histórico: ${errText(res.error)}`)
    const out: Array<{ role: "user"; id: string; text: string } | { role: "assistant"; parts: UiPart[] }> = []
    for (const m of res.data) {
      this.roles.set(m.info.id, m.info.role)
      if (m.info.role === "user") {
        const text = m.parts
          .flatMap((p) => (p.type === "text" && !p.synthetic ? [p.text] : []))
          .join("\n")
        out.push({ role: "user", id: m.info.id, text })
      } else {
        const parts: UiPart[] = []
        for (const p of m.parts) {
          const ui = toUiPart(p)
          if (ui && ui !== "delta") parts.push(ui)
        }
        out.push({ role: "assistant", parts })
      }
    }
    return out
  }

  subscribe(handler: (ev: BridgeEvent) => void): void {
    if (this.subscribed) return
    this.subscribed = true
    void this.loop(handler)
  }

  dispose(): void {
    this.abortCtl.abort()
  }

  /** Liga ao SSE e reconecta com backoff até ser destruído. */
  private async loop(handler: (ev: BridgeEvent) => void): Promise<void> {
    let attempt = 0
    const signal = this.abortCtl.signal
    while (!signal.aborted) {
      try {
        // sem retries internos do SDK: falhas ficam visíveis e o backoff é nosso
        const { stream } = await this.client.event.subscribe({
          query: this.query,
          signal,
          sseMaxRetryAttempts: 1,
          onSseError: (e: unknown) => this.output.appendLine(`[bridge] SSE: ${errText(e)}`),
        })
        let first = true
        for await (const ev of stream) {
          attempt = 0
          if (first) {
            first = false
            handler({ kind: "connected" })
          }
          for (const out of this.mapEvent(ev as Event)) handler(out)
        }
      } catch (err) {
        if (signal.aborted) return
        this.output.appendLine(`[bridge] stream SSE falhou: ${errText(err)}`)
      }
      if (signal.aborted) return
      handler({ kind: "disconnected" })
      await sleep(BACKOFF_MS[Math.min(attempt, BACKOFF_MS.length - 1)], signal)
      attempt++
    }
  }

  private mapEvent(ev: Event): BridgeEvent[] {
    switch (ev.type) {
      case "message.updated": {
        const info = ev.properties.info
        this.roles.set(info.id, info.role)
        // Erros do provider chegam dentro da mensagem do assistente
        const err = info.role === "assistant" ? (info as { error?: unknown }).error : undefined
        return err ? [{ kind: "error", sessionID: info.sessionID, message: errText(err) }] : []
      }
      case "message.part.updated":
        // parts de mensagens do utilizador voltam pelo SSE: descartar
        if (this.roles.get(ev.properties.part.messageID) === "user") return []
        this.partTypes.set(ev.properties.part.id, ev.properties.part.type)
        return mapPart(ev.properties.part, ev.properties.delta)
      case "permission.updated":
        return [{ kind: "permission", request: toPermissionRequest(ev.properties) }]
      case "permission.replied":
        return [
          { kind: "permissionResolved", sessionID: ev.properties.sessionID, permissionID: ev.properties.permissionID },
        ]
      case "session.status": {
        const sessionID = ev.properties.sessionID
        const status = ev.properties.status as { type: string; attempt?: number; message?: string; action?: { reason?: string } }
        if (status.type !== "retry") {
          this.retryNotified.delete(sessionID)
          return [{ kind: "status", sessionID, state: status.type === "idle" ? "idle" : "busy" }]
        }
        return this.onRetry(sessionID, status)
      }
      case "session.idle":
        return [{ kind: "status", sessionID: ev.properties.sessionID, state: "idle" }]
      case "session.error":
        return [{ kind: "error", sessionID: ev.properties.sessionID, message: errText(ev.properties.error) }]
      default:
        return this.mapUntyped(ev as unknown as { type: string; properties?: Record<string, unknown> })
    }
  }

  /**
   * Eventos que o servidor 1.19.6 emite mas que os tipos do SDK v1 não declaram.
   * message.part.delta: {sessionID, messageID, partID, field, delta} = streaming do texto.
   */
  private mapUntyped(ev: { type: string; properties?: Record<string, unknown> }): BridgeEvent[] {
    if (ev.type !== "message.part.delta" || !ev.properties) return []
    const { sessionID, messageID, partID, field, delta } = ev.properties
    if (typeof sessionID !== "string" || typeof messageID !== "string" || typeof partID !== "string") return []
    if (typeof delta !== "string" || field !== "text") return []
    if (this.roles.get(messageID) === "user") return []
    const kind = this.partTypes.get(partID)
    const partType = kind === "reasoning" ? "reasoning" : kind === "text" || kind === undefined ? "text" : undefined
    if (!partType) return []
    return [{ kind: "delta", sessionID, partID, messageID, partType, delta }]
  }

  /**
   * O OpenCode repete em silêncio quando o provider falha. Mostra o motivo uma vez.
   * Limite de quota: repetir não adianta durante horas, por isso cancela o pedido.
   */
  private onRetry(
    sessionID: string,
    status: { attempt?: number; message?: string; action?: { reason?: string } },
  ): BridgeEvent[] {
    const msg = status.message ?? "erro do provider"
    const quota = status.action?.reason === "account_rate_limit" || /usage limit/i.test(msg)
    if (quota) {
      this.output.appendLine(`[retry] limite de quota, a cancelar: ${msg}`)
      this.abort(sessionID).catch((e: unknown) => this.output.appendLine(`[retry] abort falhou: ${errText(e)}`))
      this.retryNotified.delete(sessionID)
      return [
        { kind: "error", sessionID, message: `Limite do OpenCode Go atingido. ${msg} Pedido cancelado.` },
        { kind: "status", sessionID, state: "idle" },
      ]
    }
    if (this.retryNotified.get(sessionID) === msg) return [{ kind: "status", sessionID, state: "busy" }]
    this.retryNotified.set(sessionID, msg)
    this.output.appendLine(`[retry] tentativa ${status.attempt ?? "?"}: ${msg}`)
    return [
      { kind: "error", sessionID, message: `A repetir (tentativa ${status.attempt ?? "?"}): ${msg}` },
      { kind: "status", sessionID, state: "busy" },
    ]
  }
}

// ---------- Mapeamento de eventos ----------

function mapPart(part: Part, delta?: string): BridgeEvent[] {
  const ui = toUiPart(part, delta)
  if (!ui) return []
  if (ui === "delta") {
    return [
      {
        kind: "delta",
        sessionID: part.sessionID,
        partID: part.id,
        messageID: part.messageID,
        partType: part.type === "reasoning" ? "reasoning" : "text",
        delta: delta ?? "",
      },
    ]
  }
  return [{ kind: "part", sessionID: part.sessionID, part: ui }]
}

/** Devolve a part da UI, "delta" se for só incremento de texto, ou undefined se ignorada. */
function toUiPart(part: Part, delta?: string): UiPart | "delta" | undefined {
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

function toPermissionRequest(p: Permission): PermissionRequest {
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

function truncate(s: string, max: number): string {
  return s.length > max ? s.slice(0, max) + "…" : s
}

function safeJson(v: unknown): string {
  try {
    return JSON.stringify(v) ?? ""
  } catch {
    return String(v)
  }
}

/** Extrai uma mensagem curta de erros do SDK (objetos com name/data.message) ou Error. */
function errText(err: unknown): string {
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

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms)
    signal.addEventListener(
      "abort",
      () => {
        clearTimeout(t)
        resolve()
      },
      { once: true },
    )
  })
}
