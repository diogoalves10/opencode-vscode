import { createOpencodeClient, type Event, type OpencodeClient, type Part } from "@opencode-ai/sdk"
import type * as vscode from "vscode"
import type { BridgeEvent, CommandArgs, IOpencodeBridge, PromptArgs } from "./bridgeTypes"
import {
  classifyRetry,
  errText,
  permissionReplied,
  quotaMessage,
  RATE_LIMIT_MESSAGE,
  toPermissionRequestAny,
  toUiPart,
} from "./core/events"
import { toContextLimits } from "./core/contextUsage"
import { toMentionResults } from "./core/mentions"
import { sliceBeforeRevert, toProjectSlashCommands } from "./core/slash"
import { toSessionSummaries, toSessionSummary } from "./core/sessions"
import { toUiTodos } from "./core/todos"
import type { PermissionRequest, SessionSummary, SlashCommandOption, UiPart, UiTodo } from "./protocol"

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
  /** Rótulo "provider/modelo" do último prompt: o retry do SSE não traz o modelo, é preciso guardá-lo aqui. */
  private activeModelLabel: string | undefined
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

  async listSessions(): Promise<SessionSummary[]> {
    const res = await this.client.session.list({ query: this.query })
    if (res.error || !res.data) throw new Error(`Não foi possível listar as sessões: ${errText(res.error)}`)
    return toSessionSummaries(res.data)
  }

  async deleteSession(sessionID: string): Promise<void> {
    const res = await this.client.session.delete({ path: { id: sessionID }, query: this.query })
    if (res.error) throw new Error(`Não foi possível apagar a sessão: ${errText(res.error)}`)
  }

  async switchSession(sessionID: string): Promise<SessionSummary> {
    const res = await this.client.session.get({ path: { id: sessionID }, query: this.query })
    if (res.error || !res.data) throw new Error(`Não foi possível retomar a sessão: ${errText(res.error)}`)
    const summary = toSessionSummary(res.data)
    if (!summary) throw new Error(`Sessão não encontrada: ${sessionID}`)
    return summary
  }

  async listCommands(): Promise<SlashCommandOption[]> {
    const res = await this.client.command.list({ query: this.query })
    if (res.error || !res.data) throw new Error(`Não foi possível listar os comandos: ${errText(res.error)}`)
    return toProjectSlashCommands(res.data)
  }

  async modelContextLimits(): Promise<Record<string, number>> {
    // `config.providers` do SDK v1 (GET /config/providers): limites de
    // contexto (`limit.context`) por provider/modelo, para o cabeçalho (T15).
    // Quem chama (ChatViewProvider) guarda o resultado por ligação.
    const res = await this.client.config.providers({ query: this.query })
    if (res.error) throw new Error(`Não foi possível ler os limites de contexto: ${errText(res.error)}`)
    return toContextLimits(res.data)
  }

  async findFiles(query: string): Promise<string[]> {
    // `find.files` do SDK v1 (GET /find/file): caminhos relativos do projeto.
    const res = await this.client.find.files({ query: { ...this.query, query, dirs: "false" } })
    if (res.error || !res.data) throw new Error(`Não foi possível procurar ficheiros: ${errText(res.error)}`)
    return toMentionResults(res.data)
  }

  async summarizeSession(sessionID: string, providerID: string, modelID: string): Promise<void> {
    this.activeModelLabel = `${providerID}/${modelID}`
    const res = await this.client.session.summarize({
      path: { id: sessionID },
      query: this.query,
      body: { providerID, modelID },
    })
    if (res.error) throw new Error(`Não foi possível resumir a sessão: ${errText(res.error)}`)
  }

  async revertSession(sessionID: string, messageID: string): Promise<void> {
    const res = await this.client.session.revert({
      path: { id: sessionID },
      query: this.query,
      body: { messageID },
    })
    if (res.error) throw new Error(`Não foi possível desfazer a mensagem: ${errText(res.error)}`)
  }

  async unrevertSession(sessionID: string): Promise<void> {
    const res = await this.client.session.unrevert({ path: { id: sessionID }, query: this.query })
    if (res.error) throw new Error(`Não foi possível refazer a mensagem: ${errText(res.error)}`)
  }

  async initSession(sessionID: string, providerID: string, modelID: string, messageID: string): Promise<void> {
    this.activeModelLabel = `${providerID}/${modelID}`
    const res = await this.client.session.init({
      path: { id: sessionID },
      query: this.query,
      body: { providerID, modelID, messageID },
    })
    if (res.error) throw new Error(`Não foi possível criar o AGENTS.md: ${errText(res.error)}`)
  }

  async runCommand(sessionID: string, args: CommandArgs): Promise<void> {
    if (args.model) this.activeModelLabel = args.model
    const res = await this.client.session.command({
      path: { id: sessionID },
      query: this.query,
      body: {
        command: args.command,
        arguments: args.arguments,
        ...(args.agent ? { agent: args.agent } : {}),
        ...(args.model ? { model: args.model } : {}),
      },
    })
    if (res.error) throw new Error(`Não foi possível executar o comando: ${errText(res.error)}`)
  }

  async prompt(sessionID: string, args: PromptArgs): Promise<void> {
    // O ChatViewProvider passa o modelo em uso nestes args; guardamos o rótulo para a mensagem de quota.
    this.activeModelLabel = `${args.providerID}/${args.modelID}`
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

  async getTodos(sessionID: string): Promise<UiTodo[]> {
    // `session.todo` do SDK v1 (GET /session/{id}/todo): a lista actual,
    // para ressincronizar sem depender do último `todo.updated` recebido.
    const res = await this.client.session.todo({ path: { id: sessionID }, query: this.query })
    if (res.error || !res.data) throw new Error(`Não foi possível ler as tarefas: ${errText(res.error)}`)
    return toUiTodos(res.data)
  }

  async history(
    sessionID: string,
  ): Promise<
    Array<
      | { role: "user"; id: string; text: string }
      | { role: "assistant"; parts: UiPart[]; modelID?: string }
    >
  > {
    const res = await this.client.session.messages({ path: { id: sessionID }, query: this.query })
    if (res.error || !res.data) throw new Error(`Não foi possível carregar o histórico: ${errText(res.error)}`)
    // O servidor não filtra as mensagens revertidas no GET messages (só marca
    // revert.messageID na sessão): sem o corte, o histórico repunha o desfeito.
    // Se a leitura da sessão falhar, mostra tudo como antes.
    let revertMessageID: string | undefined
    try {
      const sess = await this.client.session.get({ path: { id: sessionID }, query: this.query })
      if (!sess.error && sess.data) revertMessageID = sess.data.revert?.messageID
    } catch {
      revertMessageID = undefined
    }
    const visible = sliceBeforeRevert(res.data, revertMessageID, (m) => m.info.id)
    const out: Array<
      | { role: "user"; id: string; text: string }
      | { role: "assistant"; parts: UiPart[]; modelID?: string }
    > = []
    for (const m of visible) {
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
        // `"providerID/modelo"` da mensagem do assistente, quando o servidor o
        // traz: é o modelo da última resposta para o limite do cabeçalho (T15).
        const info = m.info as { providerID?: unknown; modelID?: unknown }
        const modelID =
          typeof info.providerID === "string" && info.providerID !== "" && typeof info.modelID === "string" && info.modelID !== ""
            ? `${info.providerID}/${info.modelID}`
            : undefined
        out.push(modelID ? { role: "assistant", parts, modelID } : { role: "assistant", parts })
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
        return [{ kind: "permission", request: toPermissionRequestAny(ev.properties) }]
      case "permission.replied": {
        // v1: {sessionID, permissionID, response}; atual: {sessionID?, requestID, reply}
        const replied = permissionReplied(ev.properties)
        return [{ kind: "permissionResolved", sessionID: replied.sessionID, permissionID: replied.permissionID }]
      }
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
      case "todo.updated":
        return [
          { kind: "todos", sessionID: ev.properties.sessionID, todos: toUiTodos(ev.properties.todos) },
        ]
      case "session.error":
        return [{ kind: "error", sessionID: ev.properties.sessionID, message: errText(ev.properties.error) }]
      default:
        return this.mapUntyped(ev as unknown as { type: string; properties?: Record<string, unknown> })
    }
  }

  /**
   * Eventos que o servidor emite mas que os tipos do SDK v1 não declaram.
   * message.part.delta: {sessionID, messageID, partID, field, delta} = streaming do texto.
   * permission.asked: {id, sessionID, permission, patterns, metadata, always, tool?}
   * (forma atual observada no T06b, em substituição de `permission.updated`).
   */
  private mapUntyped(ev: { type: string; properties?: Record<string, unknown> }): BridgeEvent[] {
    if (ev.type === "permission.asked") {
      if (!ev.properties) return []
      return [{ kind: "permission", request: toPermissionRequestAny(ev.properties) }]
    }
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
   * Quota esgotada: repetir não adianta durante horas, cancela o pedido e diz qual o modelo.
   * Limite por minuto (rate): não cancela; avisa uma vez e deixa a nova tentativa seguir.
   * Outro erro: como antes, avisa uma vez com a tentativa e a mensagem.
   */
  private onRetry(
    sessionID: string,
    status: { attempt?: number; message?: string; action?: { reason?: string } },
  ): BridgeEvent[] {
    const msg = status.message ?? "erro do provider"
    const kind = classifyRetry(msg, status.action?.reason)
    if (kind === "quota") {
      this.output.appendLine(`[retry] limite de quota, a cancelar: ${msg}`)
      this.abort(sessionID).catch((e: unknown) => this.output.appendLine(`[retry] abort falhou: ${errText(e)}`))
      this.retryNotified.delete(sessionID)
      return [
        { kind: "error", sessionID, message: quotaMessage(this.activeModelLabel, msg) },
        { kind: "status", sessionID, state: "idle" },
      ]
    }
    if (this.retryNotified.get(sessionID) === msg) return [{ kind: "status", sessionID, state: "busy" }]
    this.retryNotified.set(sessionID, msg)
    this.output.appendLine(`[retry] tentativa ${status.attempt ?? "?"}: ${msg}`)
    return [
      {
        kind: "error",
        sessionID,
        message:
          kind === "rate" ? RATE_LIMIT_MESSAGE : `A repetir (tentativa ${status.attempt ?? "?"}): ${msg}`,
      },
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
