import { createOpencodeClient, type Event, type OpencodeClient, type Part } from "@opencode-ai/sdk"
import { homedir } from "node:os"
import type * as vscode from "vscode"
import type { BridgeEvent, CommandArgs, IOpencodeBridge, PromptArgs, ProviderCatalog } from "./bridgeTypes"
import {
  classifyRetry,
  errText,
  permissionReplied,
  quotaMessage,
  RATE_LIMIT_MESSAGE,
  toPermissionRequestAny,
  toUiPart,
} from "./core/events"
import { validStartedAt } from "./core/composerBar"
import { toContextLimits } from "./core/contextUsage"
import { variantFromMessageInfo } from "./core/effort"
import { imagesOfParts } from "./core/attachments"
// T73: proxy aliases (fetch + raw provider projection stay inside the bridge).
import { fetchAliases, type ProviderAliases } from "./core/modelAliases"
import { providerSummaries } from "./core/completions"
import { toModelOptions } from "./core/model"
import { mergeFileChanges, toFileChanges, type FileChange } from "./core/diff"
import { toMcpServers } from "./core/mcp"
import type { McpServerConfig } from "./core/mcp"
import { toFileFolderMentionItems, toMentionResults } from "./core/mentions"
import { toQuestionRequest, toQuestionResolved } from "./core/questions"
import { revertMessageIDOf, sliceBeforeRevert, toProjectSlashCommands } from "./core/slash"
import { toSessionSummaries, toSessionSummary } from "./core/sessions"
import { toSkillsList } from "./core/skills"
import {
  isTaskTool,
  SubagentTracker,
  taskChildSessionID,
  toUiSubagentTools,
} from "./core/subagents"
import { toUiTodos } from "./core/todos"
import { instructionsOf } from "./core/rules"
import { toUiAgentsList } from "./core/agents"
import { buildToolsList } from "./core/toolsList"
import type {
  AgentName,
  UiAgentsList,
  PermissionMode,
  PermissionRequest,
  QuestionRequest,
  SessionSummary,
  SlashCommandOption,
  UiMcpServer,
  UiPart,
  UiTodo,
  UiSkillsList,
  UiToolsList,
} from "./protocol"

// T73: provider display names and alias targets from the raw
// `config.providers` payload. Only id/name and (inside the bridge only)
// baseURL + key are read; names are capped text.
function rawProviderList(raw: unknown): Array<Record<string, unknown>> {
  const list = Array.isArray(raw)
    ? raw
    : (raw as { providers?: unknown } | null | undefined)?.providers
  if (!Array.isArray(list)) return []
  return list.filter(
    (e): e is Record<string, unknown> => !!e && typeof e === "object" && !Array.isArray(e),
  )
}

function providerNames(raw: unknown): { id: string; name: string }[] {
  const out: { id: string; name: string }[] = []
  for (const rec of rawProviderList(raw)) {
    const id = typeof rec.id === "string" ? rec.id.trim() : ""
    if (!id) continue
    const name = typeof rec.name === "string" ? rec.name.trim().slice(0, 100) : ""
    out.push({ id, name: name || id })
  }
  return out
}

function aliasTargets(raw: unknown): Array<{ id: string; baseURL: string; apiKey?: string }> {
  const out: Array<{ id: string; baseURL: string; apiKey?: string }> = []
  for (const rec of rawProviderList(raw)) {
    const id = typeof rec.id === "string" ? rec.id.trim() : ""
    if (!id) continue
    const opts =
      rec.options && typeof rec.options === "object" && !Array.isArray(rec.options)
        ? (rec.options as Record<string, unknown>)
        : undefined
    const base = opts?.baseURL
    const baseURL = typeof base === "string" && base.trim() ? base.trim() : ""
    if (!baseURL) continue
    const fromOptions = typeof opts?.apiKey === "string" && opts.apiKey.trim() !== "" ? opts.apiKey : undefined
    const fromKey = typeof rec.key === "string" && rec.key.trim() !== "" ? rec.key : undefined
    const apiKey = fromOptions ?? fromKey
    out.push(apiKey ? { id, baseURL, apiKey } : { id, baseURL })
  }
  return out
}

const BACKOFF_MS = [1000, 2000, 5000]

/** Uma volta parada chega como `MessageAbortedError`, na sessão e na mensagem. */
function isAbortedError(err: unknown): boolean {
  return (err as { name?: unknown } | undefined)?.name === "MessageAbortedError"
}

export class OpencodeBridge implements IOpencodeBridge {
  private readonly client: OpencodeClient
  private readonly query: { directory: string }
  /** Para as rotas reais do servidor que o SDK v1 não declara (`GET /skill`). */
  private readonly baseUrl: string
  private readonly auth: string
  private readonly abortCtl = new AbortController()
  private subscribed = false
  /** Papel de cada mensagem (messageID -> role), para descartar parts do utilizador. */
  private readonly roles = new Map<string, "user" | "assistant">()
  /** `time.created` por mensagem do assistente (T50), para o `title` do hover. */
  private readonly createdAtByMessage = new Map<string, number>()
  /** Última mensagem de retry mostrada por sessão, para não repetir o aviso. */
  private readonly retryNotified = new Map<string, string>()
  /** Rótulo "provider/modelo" do último prompt: o retry do SSE não traz o modelo, é preciso guardá-lo aqui. */
  private activeModelLabel: string | undefined
  /** Tipo de cada part (partID -> type), para classificar os deltas. */
  private readonly partTypes = new Map<string, string>()
  /**
   * Subagentes (T16): tools `task` ligadas às sessões filhas, com título,
   * estado e tools usadas. As parts da filha não vão para a vista como parts
   * da sessão pai: entram aqui e voltam como `partUpdate` enriquecido da
   * própria tool `task`.
   */
  private readonly subagents = new SubagentTracker()
  /** Última part `task` conhecida por id (base, sem subagente), para reemitir enriquecida. */
  private readonly taskParts = new Map<string, { sessionID: string; part: Extract<UiPart, { type: "tool" }> }>()
  /** Handler da subscrição SSE, para as actualizações assíncronas de subagente. */
  private handler: ((ev: BridgeEvent) => void) | undefined
  /** Refreshes do working set (T20) em curso por sessão, para o evento vazio pedir a fotografia sem rajadas. */
  private readonly diffRefreshes = new Map<string, Promise<void>>()
  private readonly diffRefreshAgain = new Set<string>()
  /** Refreshes de subagentes em curso por sessão pai e sinal de outro pedido entretanto. */
  private readonly subagentRefreshes = new Map<string, Promise<void>>()
  private readonly subagentRefreshAgain = new Set<string>()
  /** JSON da última part `task` emitida por id, para não reemitir o mesmo snapshot. */
  private readonly emittedTaskJson = new Map<string, string>()
  // T63: última versão conhecida de cada part tool por sessão pai e quando
  // cada uma foi vista pela última vez a correr/pendente (o início da tarefa
  // para o tempo decorrido). Alimenta `sessionParts` e o relógio das tarefas
  // sem depender só do que o webview viu.
  private readonly partsBySession = new Map<string, Map<string, Extract<UiPart, { type: "tool" }>>>()
  private readonly toolFirstSeen = new Map<string, number>()
  /**
   * Leitura única de `config.providers` desta ligação (T26/T15): modelos e
   * limites saem da mesma resposta, pedida uma vez por bridge (que nasce por
   * ligação). Uma falha limpa a cache, para a chamada seguinte poder repetir.
   */
  private catalogPromise: Promise<ProviderCatalog> | undefined

  constructor(
    baseUrl: string,
    password: string,
    private readonly directory: string,
    private readonly output: vscode.OutputChannel,
  ) {
    const auth = "Basic " + Buffer.from(`opencode:${password}`).toString("base64")
    this.client = createOpencodeClient({ baseUrl, headers: { Authorization: auth } })
    this.query = { directory }
    this.baseUrl = baseUrl.replace(/\/+$/, "")
    this.auth = auth
  }

  async createSession(title?: string): Promise<string> {
    const res = await this.client.session.create({ body: title ? { title } : {}, query: this.query })
    if (res.error || !res.data) throw new Error(`Não foi possível criar a sessão: ${errText(res.error)}`)
    return res.data.id
  }

  /** Sessões filhas ligadas às tools `task` da sessão pai (T44): o que o tracker já resolveu. */
  childSessionIDs(parentSessionID: string): string[] {
    return this.subagents.childSessionIDsFor(parentSessionID)
  }

  /**
   * T63: parts tool já convertidas da sessão pai, na última versão vista
   * de cada uma (ao vivo e do histórico), com o subagent snapshot quando
   * conhecido. É a fotografia de que a lista de tarefas em execução sai
   * (`core/tasks.ts`) sem depender do estado do webview.
   */
  sessionParts(parentSessionID: string): UiPart[] {
    const byID = this.partsBySession.get(parentSessionID)
    if (!byID) return []
    return [...byID.values()]
  }

  /** T63: quando cada part foi vista pela primeira vez a correr/pendente. */
  toolStartedAt(partID: string): number | undefined {
    return this.toolFirstSeen.get(partID)
  }

  /** T63: regista a última versão de uma part tool e o seu primeiro instante a correr. */
  private rememberToolPart(sessionID: string, part: Extract<UiPart, { type: "tool" }>): void {
    let byID = this.partsBySession.get(sessionID)
    if (!byID) {
      byID = new Map()
      this.partsBySession.set(sessionID, byID)
    }
    byID.set(part.id, part)
    if ((part.status === "running" || part.status === "pending") && !this.toolFirstSeen.has(part.id)) {
      this.toolFirstSeen.set(part.id, Date.now())
    }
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

  async forkSession(sessionID: string, messageID?: string): Promise<string> {
    // T47, sonda no servidor real 1.19.6: `session.fork` com `messageID`
    // copia só as mensagens ANTES dela (exclusivo — fork na 2.ª mensagem
    // do utilizador de 3 trouxe só a 1.ª); sem `messageID`, copia a
    // conversa inteira. O servidor dá ele próprio título `"<título>
    // (fork #n)"` à sessão nova; quem chama pode renomeá-la depois com
    // `renameSession`.
    const res = await this.client.session.fork({
      path: { id: sessionID },
      query: this.query,
      body: messageID ? { messageID } : {},
    })
    if (res.error || !res.data) throw new Error(`Não foi possível ramificar a sessão: ${errText(res.error)}`)
    return res.data.id
  }

  async renameSession(sessionID: string, title: string): Promise<void> {
    const res = await this.client.session.update({
      path: { id: sessionID },
      query: this.query,
      body: { title },
    })
    if (res.error) throw new Error(`Não foi possível mudar o nome da sessão: ${errText(res.error)}`)
  }

  async switchSession(sessionID: string): Promise<SessionSummary> {
    const res = await this.client.session.get({ path: { id: sessionID }, query: this.query })
    if (res.error || !res.data) throw new Error(`Não foi possível retomar a sessão: ${errText(res.error)}`)
    const summary = toSessionSummary(res.data)
    if (!summary) throw new Error(`Sessão não encontrada: ${sessionID}`)
    return summary
  }

  async listAgents(): Promise<UiAgentsList> {
    // `app.agents` do SDK v1 (`GET /agent`): agentes configurados/resolvidos
    // do servidor (incorporados + projeto). Pode falhar sem derrubar a
    // conversa: quem chama cai para a lista vazia e para `build`/`plan`
    // no núcleo; a falha fica no canal de saída. O resumo de permissões
    // de cada agente sai da própria lista resolvida do servidor (forma
    // real confirmada pela sonda T52); sem ela, a cascata do núcleo.
    const res = await this.client.app.agents({ query: this.query })
    if (res.error || !res.data) {
      throw new Error(`Não foi possível listar os agentes: ${errText(res.error)}`)
    }
    return toUiAgentsList(res.data)
  }

  async listSkills(): Promise<UiSkillsList> {
    // `GET /skill` existe no servidor 1.19.6 (confirmado contra o binário),
    // mas não no SDK v1: pedido directo, com a mesma autenticação e pasta.
    const url = `${this.baseUrl}/skill?directory=${encodeURIComponent(this.directory)}`
    const res = await fetch(url, { headers: { Authorization: this.auth }, signal: AbortSignal.timeout(15_000) })
    if (!res.ok) throw new Error(`Não foi possível listar as skills: HTTP ${res.status}`)
    return toSkillsList(await res.json(), this.directory, homedir())
  }

  /**
   * MCP (T53), endpoints do SDK v1 confirmados em `sdk.gen.d.ts` e sondados
   * no servidor real 1.19.6 (pasta temporária fora do git; ver
   * `harness/runs/T53.md`): `mcp.status` (`GET /mcp`) devolve o mapa
   * `name -> {status, error?}`; `mcp.add` (`POST /mcp`) liga já o servidor e
   * devolve o mapa inteiro; `mcp.connect`/`mcp.disconnect` devolvem `true`
   * (disconnect põe o servidor `disabled`, não o remove); `mcp.auth.start`
   * devolve `{authorizationUrl}` e `mcp.auth.authenticate` completa o OAuth
   * — num servidor local/desativado ambos respondem 400
   * `"does not support OAuth"`. Nome desconhecido: 404
   * `McpServerNotFoundError`. Os valores de cabeçalho remoto viajam no corpo
   * do `add` e nunca são registados.
   */
  async mcpStatus(): Promise<UiMcpServer[]> {
    const res = await this.client.mcp.status({ query: this.query })
    if (res.error || !res.data) throw new Error(`Não foi possível ler o estado dos servidores MCP: ${errText(res.error)}`)
    return toMcpServers(res.data)
  }

  async mcpAdd(name: string, config: McpServerConfig): Promise<void> {
    const res = await this.client.mcp.add({ query: this.query, body: { name, config } })
    if (res.error) throw new Error(`Não foi possível adicionar o servidor MCP "${name}": ${errText(res.error)}`)
  }

  async mcpConnect(name: string): Promise<void> {
    const res = await this.client.mcp.connect({ path: { name }, query: this.query })
    if (res.error) throw new Error(`Não foi possível ligar o servidor MCP "${name}": ${errText(res.error)}`)
  }

  async mcpDisconnect(name: string): Promise<void> {
    const res = await this.client.mcp.disconnect({ path: { name }, query: this.query })
    if (res.error) throw new Error(`Não foi possível desligar o servidor MCP "${name}": ${errText(res.error)}`)
  }

  async mcpAuthAuthenticate(name: string): Promise<void> {
    const res = await this.client.mcp.auth.authenticate({ path: { name }, query: this.query })
    if (res.error) throw new Error(`Não foi possível autenticar o servidor MCP "${name}": ${errText(res.error)}`)
  }

  async sessionParent(sessionID: string): Promise<{ parentID?: string; title: string }> {
    const res = await this.client.session.get({ path: { id: sessionID }, query: this.query })
    if (res.error || !res.data) throw new Error(`Não foi possível ler a sessão: ${errText(res.error)}`)
    const parentID = typeof res.data.parentID === "string" && res.data.parentID ? res.data.parentID : undefined
    const title = typeof res.data.title === "string" ? res.data.title : ""
    return parentID ? { parentID, title } : { title }
  }

  /** `Session.directory` do SDK v1 (`session.get`, T65): pasta da sessão no servidor. */
  async sessionDirectory(sessionID: string): Promise<string | undefined> {
    const res = await this.client.session.get({ path: { id: sessionID }, query: this.query })
    if (res.error || !res.data) throw new Error(`Não foi possível ler a sessão: ${errText(res.error)}`)
    const directory = (res.data as { directory?: unknown }).directory
    return typeof directory === "string" && directory !== "" ? directory : undefined
  }

  async listCommands(): Promise<SlashCommandOption[]> {
    const res = await this.client.command.list({ query: this.query })
    if (res.error || !res.data) throw new Error(`Não foi possível listar os comandos: ${errText(res.error)}`)
    return toProjectSlashCommands(res.data)
  }

  async listTools(
    providerID: string,
    modelID: string,
    agent: AgentName,
    mode: PermissionMode,
  ): Promise<UiToolsList> {
    // Ferramentas do `/tools` (T39), endpoints experimentais do SDK v1:
    // `tool.list` (GET /experimental/tool?provider=…&model=…) devolve os
    // itens {id, description, parameters} DAQUELE modelo; `tool.ids`
    // (GET /experimental/tool/ids) devolve todos os ids registados, sem
    // filtro de modelo. Sonda real (e2e --tools, gateway/muse-ember):
    // 12 itens na lista contra 14 ids — websearch e apply_patch só nos
    // ids, e outro modelo (opencode-go/minimax-m4) dá 13 — por isso os
    // ids nunca se juntam à lista quando ela responde: entrariam tools
    // que o modelo não pode usar. Os ids são só a reserva, quando a
    // lista falha ou não produz nenhuma tool (nomes sem descrição).
    // A classificação de permissões sai do `config.get()` (SDK v1
    // `Config.permission` + `config.agent.<agente>.permission`): é uma
    // leitura em melhor esforço — sem ela valem as omissões do servidor
    // no núcleo (allow, excepto edit negada no plano) e a lista continua
    // a responder; a falha fica no canal de saída.
    const label = `${providerID}/${modelID}`
    let config: unknown
    try {
      const cfgRes = await this.client.config.get({ query: this.query })
      if (!cfgRes.error && cfgRes.data) config = cfgRes.data
      else this.output.appendLine(`[tools] config.get falhou (a usar as permissões por omissão): ${errText(cfgRes.error)}`)
    } catch (err) {
      this.output.appendLine(`[tools] config.get falhou (a usar as permissões por omissão): ${errText(err)}`)
    }
    const listRes = await this.client.tool.list({
      query: { ...this.query, provider: providerID, model: modelID },
    })
    if (listRes.error) {
      const idsRes = await this.client.tool.ids({ query: this.query })
      if (!idsRes.error && idsRes.data && idsRes.data.length > 0) {
        this.output.appendLine(
          `[tools] tool.list (${label}) falhou: ${errText(listRes.error)}; a responder com os nomes de tool.ids`,
        )
        return buildToolsList({ modelID: label, agent, mode, ids: idsRes.data, config })
      }
      throw new Error(`Não foi possível listar as ferramentas de ${label}: ${errText(listRes.error)}`)
    }
    // ids em melhor esforço: alimenta a reserva do núcleo se a lista vier
    // vazia, e uma falha aqui não derruba um `/tools` que a lista serviu.
    let ids: string[] | undefined
    const idsRes = await this.client.tool.ids({ query: this.query })
    if (!idsRes.error && idsRes.data) ids = idsRes.data
    else this.output.appendLine(`[tools] tool.ids falhou (ignorado): ${errText(idsRes.error)}`)
    return buildToolsList({ modelID: label, agent, mode, tools: listRes.data, ids, config })
  }

  async providerCatalog(): Promise<ProviderCatalog> {
    // `config.providers` do SDK v1 (GET /config/providers): ÚNICA leitura dos
    // providers na extensão — os modelos do seletor (T26) e os limites de
    // contexto do cabeçalho (T15) convertem-se da mesma resposta. Sem segunda
    // chamada: chamadas repetidas (mesma bridge = mesma ligação) reutilizam a
    // promessa; quem chama guarda-a por ligação e a descarta com ela.
    if (!this.catalogPromise) {
      this.catalogPromise = this.rawProvidersOnce()
        .then((raw) => ({
          models: toModelOptions(raw),
          contextLimits: toContextLimits(raw),
          // T73: provider names from the same raw answer (id + name only).
          providers: providerNames(raw),
        }))
        .catch((err: unknown) => {
          this.catalogPromise = undefined
          throw err
        })
    }
    return this.catalogPromise
  }

  /**
   * Providers reduzidos a `{id, baseURL}` (T61): sai da MESMA leitura crua
   * de `config.providers` que alimenta o catálogo (uma resposta por
   * ligação, partilhada), projectada por `providerSummaries` — o `apiKey`
   * cru das options fica dentro da bridge e nunca sai daqui.
   */
  async providerSummaries(): Promise<Array<{ id: string; baseURL?: string }>> {
    try {
      return providerSummaries(await this.rawProvidersOnce())
    } catch {
      return []
    }
  }

  /**
   * T73: alias data of each proxy provider, fetched in parallel from the
   * same raw `config.providers` answer (one read per connection). The
   * provider key is read here and never leaves the bridge: only
   * `{providerID, aliases}` for providers that answered is returned.
   * Key rule (verified on 1.19.6): `options.apiKey` when non-empty text,
   * else `provider.key`.
   */
  async modelAliases(): Promise<Array<{ providerID: string; aliases: ProviderAliases }>> {
    let raw: unknown
    try {
      raw = await this.rawProvidersOnce()
    } catch {
      return []
    }
    const targets = aliasTargets(raw)
    const results = await Promise.all(
      targets.map(async (t) => {
        try {
          const aliases = await fetchAliases({ baseURL: t.baseURL, apiKey: t.apiKey })
          return aliases ? { providerID: t.id, aliases } : undefined
        } catch {
          return undefined
        }
      }),
    )
    return results.filter((r): r is { providerID: string; aliases: ProviderAliases } => r !== undefined)
  }

  private rawProvidersPromise: Promise<unknown> | undefined

  /** A resposta crua de `config.providers`, uma vez por ligação (mesma leitura do catálogo). */
  private rawProvidersOnce(): Promise<unknown> {
    if (!this.rawProvidersPromise) {
      this.rawProvidersPromise = this.client
        .config.providers({ query: this.query })
        .then((res) => {
          if (res.error) {
            throw new Error(`Não foi possível ler os modelos do servidor: ${errText(res.error)}`)
          }
          return res.data as unknown
        })
        .catch((err: unknown) => {
          this.rawProvidersPromise = undefined
          throw err
        })
    }
    return this.rawProvidersPromise
  }

  async serverInstructions(): Promise<string[]> {
    // `Config.instructions` do SDK v1 (`GET /config`), para o `/memory` (T66):
    // as entradas que o servidor carrega (ficheiros, globs, `~`, URLs), sem
    // abrir nenhuma delas aqui — só a lista de textos.
    const res = await this.client.config.get({ query: this.query })
    if (res.error || !res.data) {
      throw new Error(`Não foi possível ler as instructions do servidor: ${errText(res.error)}`)
    }
    return instructionsOf(res.data)
  }

  async findFiles(query: string): Promise<string[]> {
    // `find.files` do SDK v1 (GET /find/file): caminhos relativos do projeto.
    const res = await this.client.find.files({ query: { ...this.query, query, dirs: "false" } })
    if (res.error || !res.data) throw new Error(`Não foi possível procurar ficheiros: ${errText(res.error)}`)
    return toMentionResults(res.data)
  }

  async findFilesAndFolders(query: string) {
    // T58: o mesmo `find.files` com `dirs: "true"` para incluir pastas.
    const res = await this.client.find.files({ query: { ...this.query, query, dirs: "true" } })
    if (res.error || !res.data) throw new Error(`Não foi possível procurar ficheiros: ${errText(res.error)}`)
    return toFileFolderMentionItems(res.data)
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

  async getRevertMessageID(sessionID: string): Promise<string | undefined> {
    // `session.get` do SDK v1: o revert activo vive em `Session.revert`
    // (a mesma leitura que `history` faz para o corte `sliceBeforeRevert`).
    const res = await this.client.session.get({ path: { id: sessionID }, query: this.query })
    if (res.error || !res.data) {
      throw new Error(`Não foi possível ler o ponto de retorno da sessão: ${errText(res.error)}`)
    }
    return revertMessageIDOf(res.data)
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
    // T41: `variant` de topo quando há esforço escolhido (só então entra
    // no corpo). O tipo `SessionCommandData` do SDK v1 não o declara,
    // mas o servidor aceita-o tal como no prompt (OpenAPI `GET /doc`,
    // verificado no servidor real 1.19.6); o corpo vai numa variável —
    // objecto sem literal fresco, sem cast alargado — e a sonda
    // `--effort` do e2e regista a forma real dos dois esquemas.
    const commandBody = {
      command: args.command,
      arguments: args.arguments,
      ...(args.agent ? { agent: args.agent } : {}),
      ...(args.model ? { model: args.model } : {}),
      ...(args.variant ? { variant: args.variant } : {}),
    }
    const res = await this.client.session.command({
      path: { id: sessionID },
      query: this.query,
      body: commandBody,
    })
    if (res.error) throw new Error(`Não foi possível executar o comando: ${errText(res.error)}`)
  }

  /**
   * Comando shell do utilizador (T48, modo `!`): `session.shell` do SDK v1
   * (`POST /session/{id}/shell`). O servidor cria uma mensagem de
   * utilizador sintética ("The following tool was executed by the user")
   * e uma mensagem do assistente com a part `bash` já concluída
   * (`input.command`, `output`), e emite os eventos normais
   * (`session.status` busy/idle, `message.part.updated`) — a saída entra
   * na conversa e o agente vê-a na volta seguinte (sonda T48). Sem pedido
   * de permissão: o comando foi escrito pelo utilizador. Com a sessão
   * ocupada o servidor rejeita com `SessionBusyError`; quem chama decide
   * (a fila de T18, no controlador).
   */
  async runShell(
    sessionID: string,
    command: string,
    agent: AgentName,
    model?: { providerID: string; modelID: string },
  ): Promise<void> {
    if (model) this.activeModelLabel = `${model.providerID}/${model.modelID}`
    const res = await this.client.session.shell({
      path: { id: sessionID },
      query: this.query,
      body: {
        agent,
        ...(model ? { model } : {}),
        command,
      },
    })
    if (res.error) throw new Error(`Não foi possível executar o comando de shell: ${errText(res.error)}`)
  }

  async prompt(sessionID: string, args: PromptArgs): Promise<void> {
    // O ChatViewProvider passa o modelo em uso nestes args; guardamos o rótulo para a mensagem de quota.
    this.activeModelLabel = `${args.providerID}/${args.modelID}`
    // T41: `variant` de topo só quando há esforço escolhido. O servidor
    // real 1.19.6 aceita-o no `POST /session/{id}/message` (OpenAPI em
    // `GET /doc`), mas o tipo `SessionPromptAsyncData` do SDK v1 não o
    // declara: o corpo vai numa variável (objecto sem literal fresco,
    // por isso sem excesso de propriedades para o verificador) — cast
    // estreito e só estrutural, sem mudar para o SDK v2.
    const promptBody = {
      model: { providerID: args.providerID, modelID: args.modelID },
      agent: args.agent,
      parts: args.parts,
      ...(args.variant ? { variant: args.variant } : {}),
      // T70: `system` (SDK v1 `SessionPromptData.body.system`, verificado em
      // `types.gen.d.ts`) só quando há estilo ≠ "Padrão"; nunca vazio.
      ...(args.system ? { system: args.system } : {}),
      // T68: `tools` (SDK v1 `SessionPromptData.body.tools`) só no classificador (T65) e na sessão
      // temporária da captura de página; vazio/ausente nos prompts normais.
      ...(args.tools && Object.keys(args.tools).length > 0 ? { tools: args.tools } : {}),
    }
    const res = await this.client.session.promptAsync({
      path: { id: sessionID },
      query: this.query,
      body: promptBody,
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

  /**
   * Rotas da tool `question` (OpenCode 1.19.6, confirmadas no binário; o
   * SDK v1 não as declara): pedido directo com a mesma autenticação e pasta,
   * como o `GET /skill`.
   */
  private async questionRequest(path: string, init: { method: "GET" | "POST"; body?: unknown }): Promise<Response> {
    const url = `${this.baseUrl}${path}?directory=${encodeURIComponent(this.directory)}`
    const headers: Record<string, string> = { Authorization: this.auth }
    if (init.body !== undefined) headers["Content-Type"] = "application/json"
    return fetch(url, {
      method: init.method,
      headers,
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
      signal: AbortSignal.timeout(15_000),
    })
  }

  async replyQuestion(questionID: string, answers: string[][]): Promise<void> {
    const res = await this.questionRequest(`/question/${encodeURIComponent(questionID)}/reply`, {
      method: "POST",
      body: { answers },
    })
    if (!res.ok) throw new Error(`Não foi possível responder à pergunta: HTTP ${res.status}`)
  }

  async rejectQuestion(questionID: string): Promise<void> {
    const res = await this.questionRequest(`/question/${encodeURIComponent(questionID)}/reject`, { method: "POST" })
    if (!res.ok) throw new Error(`Não foi possível ignorar a pergunta: HTTP ${res.status}`)
  }

  async pendingQuestions(): Promise<QuestionRequest[]> {
    const res = await this.questionRequest("/question", { method: "GET" })
    if (!res.ok) throw new Error(`Não foi possível ler as perguntas pendentes: HTTP ${res.status}`)
    const data: unknown = await res.json()
    return (Array.isArray(data) ? data : [])
      .map(toQuestionRequest)
      .filter((q): q is QuestionRequest => q !== undefined)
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

  async getDiff(sessionID: string): Promise<FileChange[]> {
    // Fotografia das alterações da sessão para a secção "Alterações" (T20).
    //
    // Forma real do servidor 1.19.6 (confirmada pelo cenário e2e "diff"):
    // os tipos do SDK declaram FileDiff {file, before, after, additions,
    // deletions}, mas o binário emite {file, patch, additions, deletions,
    // status} — `patch` unificado, sem before/after — e o endpoint
    // `session.diff` SEM `messageID` e o evento `session.diff` chegam
    // vazios nestas sessões. Os diffs úteis estão, por turno, nos resumos
    // das mensagens do utilizador (`summary.diffs` em `session.messages`),
    // o mesmo conteúdo que `GET /session/{id}/diff?messageID=<id da
    // mensagem do utilizador>` devolve para esse turno. Por isso, por ordem:
    //   1. endpoint sem messageID — se um dia vier não-vazio (forma
    //      declarada ou patch cumulativo), é a fotografia completa e usa-se
    //      tal qual;
    //   2. resumos das mensagens do utilizador, agregados por ficheiro com
    //      `mergeFileChanges` (patches por ordem de aplicação) — o mesmo
    //      conteúdo do endpoint por mensagem, sem uma chamada por turno;
    //   3. recurso: `session.diff?messageID=…` por mensagem do utilizador,
    //      agregado da mesma forma, para servidores onde os resumos não
    //      tragam os diffs.
    const semMsg = await this.client.session.diff({ path: { id: sessionID }, query: this.query })
    if (!semMsg.error && semMsg.data) {
      const direct = toFileChanges(semMsg.data)
      if (direct.length > 0) return direct
    }
    const msgs = await this.client.session.messages({ path: { id: sessionID }, query: this.query })
    if (msgs.error || !msgs.data) {
      throw new Error(`Não foi possível ler as alterações da sessão: ${errText(msgs.error)}`)
    }
    const userIDs: string[] = []
    const fromSummaries: FileChange[] = []
    for (const m of msgs.data) {
      const summary = (m.info as { summary?: { diffs?: unknown } }).summary
      if (m.info.role === "user") userIDs.push(m.info.id)
      if (Array.isArray(summary?.diffs)) fromSummaries.push(...toFileChanges(summary.diffs))
    }
    const merged = mergeFileChanges(fromSummaries)
    if (merged.length > 0) return merged
    const fromEndpoint: FileChange[] = []
    for (const messageID of userIDs) {
      const res = await this.client.session.diff({
        path: { id: sessionID },
        query: { ...this.query, messageID },
      })
      if (!res.error && res.data) fromEndpoint.push(...toFileChanges(res.data))
    }
    return mergeFileChanges(fromEndpoint)
  }

  async rawMessages(sessionID: string): Promise<unknown[]> {
    const res = await this.client.session.messages({ path: { id: sessionID }, query: this.query })
    if (res.error || !res.data) throw new Error(`Não foi possível carregar o histórico: ${errText(res.error)}`)
    let revertMessageID: string | undefined
    try {
      const sess = await this.client.session.get({ path: { id: sessionID }, query: this.query })
      if (!sess.error && sess.data) revertMessageID = revertMessageIDOf(sess.data)
    } catch {
      revertMessageID = undefined
    }
    return sliceBeforeRevert(res.data, revertMessageID, (m) => m.info.id)
  }

  async history(
    sessionID: string,
  ): Promise<
    Array<
      | { role: "user"; id: string; text: string; createdAt?: number; images?: { filename: string; url: string }[] }
      | { role: "assistant"; parts: UiPart[]; modelID?: string; variant?: string; createdAt?: number }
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
      if (!sess.error && sess.data) revertMessageID = revertMessageIDOf(sess.data)
    } catch {
      revertMessageID = undefined
    }
    const visible = sliceBeforeRevert(res.data, revertMessageID, (m) => m.info.id)
    const out: Array<
      | { role: "user"; id: string; text: string; createdAt?: number; images?: { filename: string; url: string }[] }
      | { role: "assistant"; parts: UiPart[]; modelID?: string; variant?: string; createdAt?: number }
    > = []
    for (const m of visible) {
      this.roles.set(m.info.id, m.info.role)
      if (m.info.role === "user") {
        const text = m.parts
          .flatMap((p) => (p.type === "text" && !p.synthetic ? [p.text] : []))
          .join("\n")
        // `time.created` (UserMessage do SDK v1): alimenta a pílula de tempo
        // da sessão (T35) quando o histórico é reposto; sem data válida, o
        // campo fica de fora e quem chama trata o início como desconhecido.
        const createdAt = validStartedAt((m.info as { time?: { created?: unknown } }).time?.created)
        const images = imagesOfParts(m.parts)
        out.push({
          role: "user",
          id: m.info.id,
          text,
          ...(createdAt !== undefined ? { createdAt } : {}),
          ...(images.length > 0 ? { images } : {}),
        })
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
        // Variante de esforço da volta (T41), quando o servidor a guarda
        // na `info` (o tipo do SDK v1 não a declara; leitura tolerante):
        // é o que fecha a linha de total do turno ao repor o histórico.
        const variant = variantFromMessageInfo(m.info)
        // `time.created` da mensagem do assistente (T50): alimenta o
        // `title` com a hora local no hover do turno.
        const createdAt = validStartedAt((m.info as { time?: { created?: unknown } }).time?.created)
        out.push({
          role: "assistant",
          parts,
          ...(modelID ? { modelID } : {}),
          ...(variant ? { variant } : {}),
          ...(createdAt !== undefined ? { createdAt } : {}),
        })
      }
    }
    // Subagentes (T16): cada tool `task` do histórico ganha a sessão filha
    // ligada (`session.children` + tools/status dela), para o bloco
    // colapsável voltar a aparecer quando o histórico é reposto. Sem
    // nenhuma task não há pedidos extra; uma falha aqui fica no canal de
    // saída e o histórico sai sem o bloco, como antes.
    await this.enrichTaskParts(sessionID, out)
    return out
  }

  subscribe(handler: (ev: BridgeEvent) => void): void {
    if (this.subscribed) return
    this.subscribed = true
    this.handler = handler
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

  /** A part `task` com o snapshot actual da sessão filha (sem snapshot, a part como veio). */
  private withSubagent(part: Extract<UiPart, { type: "tool" }>): Extract<UiPart, { type: "tool" }> {
    const { subagent: _ignored, ...base } = part
    const subagent = this.subagents.snapshotFor(part.id)
    return subagent ? { ...base, subagent } : base
  }

  /**
   * Reemite a part `task` enriquecida com a filha ligada. O mesmo snapshot
   * duas vezes seguidas não volta a sair (evita `partUpdate` repetido a cada
   * evento da filha que não muda nada visível).
   */
  private emitTaskPart(partID: string): BridgeEvent[] {
    const entry = this.taskParts.get(partID)
    if (!entry) return []
    const part = this.withSubagent(entry.part)
    this.rememberToolPart(entry.sessionID, part)
    const json = JSON.stringify(part)
    if (this.emittedTaskJson.get(partID) === json) return []
    this.emittedTaskJson.set(partID, json)
    const createdAt = this.createdAtByMessage.get(part.messageID)
    return [
      createdAt !== undefined
        ? { kind: "part", sessionID: entry.sessionID, part, createdAt }
        : { kind: "part", sessionID: entry.sessionID, part },
    ]
  }

  /**
   * Liga as tools `task` de um histórico já convertido às filhas e substitui
   * essas parts pelas enriquecidas (T16). A pista da filha, quando existe,
   * vem do `input` em JSON da part (os metadados crus perdem-se na
   * conversão); sem pista, `loadSubagents` casa por ordem.
   */
  private async enrichTaskParts(
    sessionID: string,
    out: Array<
      | { role: "user"; id: string; text: string; createdAt?: number; images?: { filename: string; url: string }[] }
      | { role: "assistant"; parts: UiPart[]; modelID?: string; createdAt?: number }
    >,
  ): Promise<void> {
    let hasTask = false
    for (const h of out) {
      if (h.role !== "assistant") continue
      for (const part of h.parts) {
        if (part.type !== "tool") continue
        // T63: todas as tools entram na fotografia por sessão (as bash a correr
        // só são visíveis por aqui e pelo histórico reposto).
        this.rememberToolPart(sessionID, isTaskTool(part.tool) ? this.withSubagent(part) : part)
        if (!isTaskTool(part.tool)) continue
        hasTask = true
        this.taskParts.set(part.id, { sessionID, part })
        let hint: string | undefined
        if (part.input) {
          try {
            hint = taskChildSessionID(JSON.parse(part.input))
          } catch {
            hint = undefined
          }
        }
        this.subagents.observeTaskPart(part, sessionID, hint)
        this.rememberToolPart(sessionID, this.withSubagent(part))
      }
    }
    if (!hasTask) return
    await this.loadSubagents(sessionID)
    for (const h of out) {
      if (h.role !== "assistant") continue
      h.parts = h.parts.map((part) => {
        if (part.type !== "tool" || !isTaskTool(part.tool)) return part
        const enriched = this.withSubagent(part)
        this.emittedTaskJson.set(part.id, JSON.stringify(enriched))
        return enriched
      })
    }
  }

  /**
   * Lê as filhas de uma sessão pai (`session.children`), o estado de cada
   * uma (`session.status`, melhor esforço) e as tools que usaram
   * (`session.messages` de cada filha, só as do assistente): é a fotografia
   * completa do subagente, para completar o que a via ao vivo não apanhou
   * (reconexão, histórico, fim da task). Falhas ficam no canal de saída e
   * não apagam o que já se sabia ao vivo.
   */
  private async loadSubagents(parentSessionID: string): Promise<void> {
    try {
      const res = await this.client.session.children({ path: { id: parentSessionID }, query: this.query })
      if (res.error || !res.data) {
        this.output.appendLine(`[subagentes] session.children falhou: ${errText(res.error)}`)
        return
      }
      this.subagents.setChildren(parentSessionID, res.data)
      let statusByID: Record<string, { type?: unknown }> = {}
      try {
        const st = await this.client.session.status({ query: this.query })
        if (!st.error && st.data) statusByID = st.data
      } catch {
        // sem mapa de estados: o estado resolve-se pela tool `task`
      }
      for (const child of res.data) {
        const rawStatus = statusByID[child.id]?.type
        if (rawStatus !== undefined) this.subagents.setChildStatus(child.id, rawStatus)
        try {
          const msgs = await this.client.session.messages({ path: { id: child.id }, query: this.query })
          if (msgs.error || !msgs.data) continue
          const parts: UiPart[] = []
          for (const m of msgs.data) {
            this.roles.set(m.info.id, m.info.role)
            if (m.info.role !== "assistant") continue
            for (const p of m.parts) {
              const ui = toUiPart(p)
              if (ui && ui !== "delta") parts.push(ui)
            }
          }
          this.subagents.setChildTools(child.id, toUiSubagentTools(parts))
        } catch (err) {
          this.output.appendLine(`[subagentes] mensagens da filha ${child.id} falharam: ${errText(err)}`)
        }
      }
    } catch (err) {
      this.output.appendLine(`[subagentes] carregar filhas de ${parentSessionID} falhou: ${errText(err)}`)
    }
  }

  /**
   * Pede uma fotografia completa das filhas de uma sessão pai e reemite cada
   * tool `task` enriquecida que mudar. Pedidos seguidos durante um refresh
   * juntam-se num só a seguir (não correm em paralelo para a mesma sessão).
   */
  private scheduleSubagentRefresh(parentSessionID: string): void {
    if (!this.handler) return
    if (this.subagentRefreshes.has(parentSessionID)) {
      this.subagentRefreshAgain.add(parentSessionID)
      return
    }
    const run = (async () => {
      try {
        do {
          this.subagentRefreshAgain.delete(parentSessionID)
          await this.loadSubagents(parentSessionID)
          for (const partID of this.subagents.taskIDsForSession(parentSessionID)) {
            for (const ev of this.emitTaskPart(partID)) this.handler?.(ev)
          }
        } while (this.subagentRefreshAgain.has(parentSessionID))
      } finally {
        this.subagentRefreshes.delete(parentSessionID)
      }
    })()
    this.subagentRefreshes.set(parentSessionID, run)
    void run.catch((e: unknown) => this.output.appendLine(`[subagentes] refresh falhou: ${errText(e)}`))
  }

  /**
   * Pede uma fotografia nova das alterações (T20) e emite-a quando estiver
   * pronta. Necessário porque o evento `session.diff` do binário 1.19.6
   * chega vazio (ver `getDiff`): quem o trata agenda esta leitura em vez de
   * emitir uma lista vazia, que apagaria o working set. Pedidos seguidos
   * para a mesma sessão juntam-se num só a seguir, como nos subagentes.
   * Uma falha fica no canal de saída e mantém a última lista conhecida.
   */
  private scheduleDiffRefresh(sessionID: string): void {
    if (!this.handler || !sessionID) return
    if (this.diffRefreshes.has(sessionID)) {
      this.diffRefreshAgain.add(sessionID)
      return
    }
    const run = (async () => {
      try {
        do {
          this.diffRefreshAgain.delete(sessionID)
          const files = await this.getDiff(sessionID)
          this.handler?.({ kind: "diff", sessionID, files })
        } while (this.diffRefreshAgain.has(sessionID))
      } catch (err) {
        this.output.appendLine(`[alterações] ler session.diff falhou: ${errText(err)}`)
      } finally {
        this.diffRefreshes.delete(sessionID)
      }
    })()
    this.diffRefreshes.set(sessionID, run)
    void run.catch((e: unknown) => this.output.appendLine(`[alterações] refresh falhou: ${errText(e)}`))
  }

  private mapEvent(ev: Event): BridgeEvent[] {
    switch (ev.type) {
      case "message.updated": {
        const info = ev.properties.info
        // Primeira vez que este id aparece (ainda não está em `roles`, que
        // o histórico também alimenta): se for do utilizador, emite-se o id
        // real para o checkpoint da bolha enviada ao vivo (T17). As
        // actualizações seguintes do mesmo id não voltam a emitir.
        const firstSeen = !this.roles.has(info.id)
        this.roles.set(info.id, info.role)
        if (info.role === "assistant") {
          const at = validStartedAt((info as { time?: { created?: unknown } }).time?.created)
          if (at !== undefined) this.createdAtByMessage.set(info.id, at)
        }
        const out: BridgeEvent[] = []
        if (firstSeen && info.role === "user") {
          // `time.created` da mensagem: com a do envio ao vivo, é o início
          // da sessão para a pílula de tempo (T35) quando esta é a primeira.
          const createdAt = validStartedAt((info as { time?: { created?: unknown } }).time?.created)
          out.push(
            createdAt !== undefined
              ? { kind: "userMessage", sessionID: info.sessionID, messageID: info.id, createdAt }
              : { kind: "userMessage", sessionID: info.sessionID, messageID: info.id },
          )
        }
        // Erros do provider chegam dentro da mensagem do assistente
        const err = info.role === "assistant" ? (info as { error?: unknown }).error : undefined
        if (err) {
          const message = errText(err)
          out.push({
            kind: "error",
            sessionID: info.sessionID,
            message,
            errorKind: classifyRetry(message),
            ...(isAbortedError(err) ? { aborted: true } : {}),
          })
        }
        return out
      }
      case "message.part.updated": {
        // parts de mensagens do utilizador voltam pelo SSE: descartar
        if (this.roles.get(ev.properties.part.messageID) === "user") return []
        this.partTypes.set(ev.properties.part.id, ev.properties.part.type)
        const rawPart = ev.properties.part
        if (rawPart.type === "tool") {
          const ui = toUiPart(rawPart, ev.properties.delta)
          if (ui && ui !== "delta" && ui.type === "tool") {
            // Tool `task` (T16): guarda a part, liga a filha pela pista do
            // input/metadados e pede a fotografia (`session.children`) para
            // completar título/tools. A emissão é a da própria part, agora
            // enriquecida quando a filha já é conhecida.
            if (isTaskTool(rawPart.tool)) {
              this.taskParts.set(ui.id, { sessionID: rawPart.sessionID, part: ui })
              this.subagents.observeTaskPart(
                ui,
                rawPart.sessionID,
                taskChildSessionID(rawPart.state.input, rawPart.metadata),
              )
              this.scheduleSubagentRefresh(rawPart.sessionID)
              return this.emitTaskPart(ui.id)
            }
            // Part tool de uma sessão filha conhecida: não é uma part da
            // sessão pai — junta-se às tools do subagente e reemite-se a
            // tool `task` enriquecida.
            if (this.subagents.isChildSession(rawPart.sessionID)) {
              const partID = this.subagents.observeChildPart(rawPart.sessionID, ui)
              return partID ? this.emitTaskPart(partID) : []
            }
            // T63: tool da sessão pai (ex.: bash a correr) entra na fotografia
            // da sessão para a lista de tarefas; a emissão segue igual.
            this.rememberToolPart(rawPart.sessionID, ui)
          }
        }
        // T63: part tool que chega como delta de streaming também pode ser a
        // primeira versão vista a correr; a fotografia actualiza-se na mesma.
        if (rawPart.type === "tool") {
          const mapped = mapPart(rawPart, ev.properties.delta, this.createdAtByMessage.get(rawPart.messageID))
          for (const m of mapped) {
            if (m.kind === "part" && m.part.type === "tool") this.rememberToolPart(m.sessionID, m.part)
          }
          return mapped
        }
        return mapPart(rawPart, ev.properties.delta, this.createdAtByMessage.get(rawPart.messageID))
      }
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
        // Filha conhecida (T16): o estado é o do subagente, não o da sessão
        // activa — actualiza o bloco e não despoleta retries/aborts em nome dela.
        if (this.subagents.isChildSession(sessionID)) {
          const partID = this.subagents.setChildStatus(sessionID, status.type)
          if (status.type === "idle") {
            const parent = partID ? this.taskParts.get(partID)?.sessionID : undefined
            if (parent) this.scheduleSubagentRefresh(parent)
          }
          return partID ? this.emitTaskPart(partID) : []
        }
        if (status.type !== "retry") {
          this.retryNotified.delete(sessionID)
          return [{ kind: "status", sessionID, state: status.type === "idle" ? "idle" : "busy" }]
        }
        return this.onRetry(sessionID, status)
      }
      case "session.idle": {
        const sessionID = ev.properties.sessionID
        if (this.subagents.isChildSession(sessionID)) {
          const partID = this.subagents.setChildStatus(sessionID, "idle")
          const parent = partID ? this.taskParts.get(partID)?.sessionID : undefined
          if (parent) this.scheduleSubagentRefresh(parent)
          return partID ? this.emitTaskPart(partID) : []
        }
        // Fim do turno: os resumos com os diffs ficaram prontos, por isso
        // além do evento `session.diff` (vazio) pede-se a fotografia (T20).
        this.scheduleDiffRefresh(sessionID)
        return [{ kind: "status", sessionID, state: "idle" }]
      }
      case "session.compacted": {
        // O servidor também compacta uma sessão por si só (SDK v1
        // `session.compacted`): a conversa foi resumida e o texto das
        // regras saiu do contexto — o controlador limpa o registo da sessão.
        const sessionID = ev.properties.sessionID
        if (typeof sessionID !== "string" || sessionID === "") return []
        return [{ kind: "compacted", sessionID }]
      }
      case "session.created":
      case "session.updated": {
        // Filha a nascer/actualizar (T16): liga à task que a espera e reemite-a.
        const partID = this.subagents.observeSession(ev.properties.info)
        if (!partID) return []
        const parent = this.taskParts.get(partID)?.sessionID
        if (parent) this.scheduleSubagentRefresh(parent)
        return this.emitTaskPart(partID)
      }
      case "session.deleted": {
        const deletedID = ev.properties.info.id
        if (!this.subagents.isChildSession(deletedID)) return []
        const partID = this.subagents.forgetChild(deletedID)
        return partID ? this.emitTaskPart(partID) : []
      }
      case "session.diff": {
        // `session.diff` do SDK v1: {sessionID, diff: FileDiff[]}. Na forma
        // declarada (before/after) ou com patch não-vazio, a lista do
        // evento é a fotografia e emite-se já. No binário 1.19.6 o evento
        // chega com a lista vazia (confirmado pelo cenário e2e "diff" do
        // T20): emitir esse vazio apagaria o working set, por isso agenda-se
        // a leitura agregada de `getDiff` (resumos/`session.diff?messageID`)
        // e emite-se o resultado quando estiver pronto.
        const props = ev.properties as { sessionID: string; diff?: unknown; files?: unknown }
        const direct = toFileChanges(props.diff ?? props.files)
        if (direct.length > 0) {
          return [{ kind: "diff", sessionID: props.sessionID, files: direct }]
        }
        this.scheduleDiffRefresh(props.sessionID)
        return []
      }
      case "todo.updated":
        return [
          { kind: "todos", sessionID: ev.properties.sessionID, todos: toUiTodos(ev.properties.todos) },
        ]
      case "session.error": {
        // Erro de uma filha conhecida (T16): fica no bloco do subagente.
        const errorSessionID = ev.properties.sessionID
        if (errorSessionID && this.subagents.isChildSession(errorSessionID)) {
          const partID = this.subagents.setChildStatus(errorSessionID, "error")
          return partID ? this.emitTaskPart(partID) : []
        }
        const message = errText(ev.properties.error)
        return [
          {
            kind: "error",
            sessionID: ev.properties.sessionID,
            message,
            errorKind: classifyRetry(message),
            sessionError: true,
            ...(isAbortedError(ev.properties.error) ? { aborted: true } : {}),
          },
        ]
      }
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
    // Tool `question` (1.19.6): o agente pára até à resposta do utilizador.
    if (ev.type === "question.asked") {
      const request = toQuestionRequest(ev.properties)
      return request ? [{ kind: "question", request }] : []
    }
    if (ev.type === "question.replied" || ev.type === "question.rejected") {
      const resolved = toQuestionResolved(ev.type, ev.properties)
      return resolved ? [{ kind: "questionResolved", ...resolved }] : []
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
        {
          kind: "error",
          sessionID,
          message: quotaMessage(this.activeModelLabel, msg),
          errorKind: "quota",
        },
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
        errorKind: kind,
      },
      { kind: "status", sessionID, state: "busy" },
    ]
  }
}

// ---------- Mapeamento de eventos ----------

function mapPart(part: Part, delta?: string, createdAt?: number): BridgeEvent[] {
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
  return [
    createdAt !== undefined
      ? { kind: "part", sessionID: part.sessionID, part: ui, createdAt }
      : { kind: "part", sessionID: part.sessionID, part: ui },
  ]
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
