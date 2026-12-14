/**
 * Contrato entre a ponte do SDK (src/server.ts, src/opencodeClient.ts)
 * e o controlador da vista (src/chatView.ts).
 */
import type * as vscode from "vscode"
import type { FileChange } from "./core/diff"
import type {
  AgentName,
  ModelOption,
  UiAgentsList,
  PermissionMode,
  PermissionRequest,
  QuestionRequest,
  SessionSummary,
  SlashCommandOption,
  UiMcpServer,
  UiMentionItem,
  UiPart,
  UiSkillsList,
  UiTodo,
  UiToolsList,
} from "./protocol"
import type { McpServerConfig } from "./core/mcp"
// T73: alias data of the proxy providers (parsed inside the bridge; the
// raw answer and the provider keys never leave it).
import type { ProviderAliases } from "./core/modelAliases"

/**
 * Catálogo de modelos de uma ligação (T26; limites do T15): os modelos dos
 * providers configurados no OpenCode e os limites de contexto (`limit.context`)
 * por `"providerID/modelo"`, ambos da mesma leitura de `config.providers`.
 */
export interface ProviderCatalog {
  /** Modelos dos providers configurados, por ordem dos providers (`toModelOptions`). */
  models: ModelOption[]
  /** Limites de contexto por `"providerID/modelo"` (`toContextLimits`). */
  contextLimits: Record<string, number>
  // T73: provider display names from the same raw `config.providers`
  // answer (id + name only; the key never leaves the bridge). Optional so
  // old test fakes keep compiling.
  providers?: { id: string; name: string }[]
}

/**
 * Parts aceites no prompt (subconjunto de TextPartInput / FilePartInput do
 * SDK v1). A forma `file` alarga com `source` opcional (T58): o anexo de
 * símbolo leva o `SymbolSource` do SDK v1 (`{text, type: "symbol", path,
 * range, name, kind}`), projectando apenas essas chaves do `FilePartInput`.
 */
export type PromptPart =
  | { type: "text"; text: string; synthetic?: boolean }
  | {
      type: "file"
      mime: string
      filename: string
      url: string
      source?: {
        text: { value: string; start: number; end: number }
        type: "symbol"
        path: string
        range: { start: { line: number; character: number }; end: { line: number; character: number } }
        name: string
        kind: number
      }
    }

export interface PromptArgs {
  parts: PromptPart[]
  providerID: string
  modelID: string
  agent: AgentName
  /**
   * Variante de esforço (T41) a enviar de topo no prompt, só quando há
   * uma escolhida para o modelo (validada contra as que ele oferece).
   * O servidor real aceita-a (OpenAPI `GET /doc`), mas o tipo
   * `SessionPromptData` do SDK v1 não a declara: a bridge passa-a com um
   * cast estreito e documentado, sem mudar para o SDK v2.
   */
  variant?: string
  /**
   * Instruções de estilo de saída (T70): texto do estilo activo da sessão,
   * enviado como campo `system` do corpo (`SessionPromptData.body.system`
   * do SDK v1, verificado). Só presente quando o estilo não é o "Padrão" —
   * nunca uma string vazia.
   */
  system?: string
  /**
   * Tool enable/disable map of the prompt body (SDK v1
   * `SessionPromptData.body.tools`: tool id -> enabled). Only temporary
   * sessions use it: the screenshot session (T68), to allow just the two
   * Playwright tools, and the auto-mode classifier (T65), with
   * `{ "*": false }` for no tools. Every other prompt omits it.
   */
  tools?: Record<string, boolean>
}

/** Argumentos de um comando do projeto (`session.command` do SDK v1). */
export interface CommandArgs {
  command: string
  arguments: string
  agent?: AgentName
  /** `"provider/modelo"`, como o campo `model` do SDK v1. */
  model?: string
  /**
   * Variante de esforço (T41) de topo, como em `PromptArgs`: só quando
   * há uma escolhida para o modelo do comando. O tipo do SDK v1 não a
   * declara; a bridge usa o mesmo cast estreito do prompt.
   */
  variant?: string
}

/** Eventos do servidor, já filtrados e convertidos para o formato da UI. */
export type BridgeEvent =
  /**
   * Primeira vez que o servidor anuncia uma mensagem do utilizador
   * (`message.updated` com `role === "user"`): traz o id real (`msg_…`)
   * para a extensão o associar ao id provisório da bolha enviada ao vivo
   * (T17) e o botão "Voltar a este ponto" passar a usar o id do servidor.
   * Só a primeira vez por `messageID`; as seguintes são actualizações.
   */
  /**
   * `createdAt` é o `time.created` da mensagem do utilizador quando o
   * servidor o traz: é o que alimenta a pílula de tempo da sessão (T35)
   * quando a primeira mensagem não nasceu nesta vista.
   */
  | { kind: "userMessage"; sessionID: string; messageID: string; createdAt?: number }
  | {
      kind: "part"
      sessionID: string
      part: UiPart
      /** `time.created` (epoch ms) da mensagem do assistente, quando o servidor o traz (T50). */
      createdAt?: number
    }
  | { kind: "delta"; sessionID: string; partID: string; messageID: string; partType: "text" | "reasoning"; delta: string }
  | { kind: "permission"; request: PermissionRequest }
  /** `sessionID` pode vir ausente na forma atual de `permission.replied` ({requestID, reply}). */
  | { kind: "permissionResolved"; sessionID?: string; permissionID: string }
  /** Pergunta da tool `question` (`question.asked`, fora do SDK v1). */
  | { kind: "question"; request: QuestionRequest }
  /** `question.replied` (com `answers`) ou `question.rejected` (sem). */
  | { kind: "questionResolved"; sessionID?: string; questionID: string; answers?: string[][] }
  | { kind: "status"; sessionID: string; state: "busy" | "idle" }
  /**
   * The server compacted the session by itself (`session.compacted`, SDK v1):
   * the conversation was summarised and text sent earlier (e.g. rule parts)
   * left the context, so per-session "already sent" records must be cleared.
   */
  | { kind: "compacted"; sessionID: string }
  /** Lista completa de tarefas do agente (`todo.updated`), já convertida; substitui a anterior. */
  | { kind: "todos"; sessionID: string; todos: UiTodo[] }
  /**
   * Fotografia completa dos ficheiros alterados pela sessão (T20), já
   * convertida — com `before`/`after` ou com os patches do servidor, ver
   * `getDiff`. Substitui a anterior no working set; o webview só recebe
   * caminho e contagens (a barra do T37). É também a reserva do diff
   * inline (T37): as parts de edição sem diff no metadata são completadas
   * a partir desta lista pelo controlador da vista.
   */
  | { kind: "diff"; sessionID: string; files: FileChange[] }
  /**
   * Erro para mostrar no chat. `errorKind` é a classificação já feita na
   * bridge (`classifyRetry` em `core/events.ts`: quota esgotada, limite por
   * minuto ou outro) para o controlador decidir sem depender do texto — é
   * `errorKind` e não `kind` porque `kind` já é o discriminante `"error"`
   * desta variante (revisão T18). `sessionError` marca os erros vindos de um
   * evento `session.error` do servidor.
   */
  | {
      kind: "error"
      sessionID?: string
      message: string
      errorKind?: "quota" | "rate" | "other"
      sessionError?: boolean
      /** A volta foi parada (`MessageAbortedError`): não é uma falha (T55). */
      aborted?: boolean
    }
  | { kind: "disconnected" }
  /** Primeiro evento recebido depois de uma (re)ligação: o controlador deve ressincronizar. */
  | { kind: "connected" }

/** Arranca e pára o processo `opencode serve`. Implementado em src/server.ts. */
export interface IOpencodeServer extends vscode.Disposable {
  /** Arranca (ou reutiliza) o servidor com `cwd` como projeto. Resolve quando /global/health responde. */
  start(cwd: string): Promise<{ baseUrl: string; password: string }>
  /**
   * T67: porta fixa dada na construção (servidores de worktree);
   * `undefined` no servidor principal, que lê `opencodeChat.port`.
   */
  readonly fixedPort?: number
  stop(): Promise<void>
  readonly running: boolean
  /** Chamado quando o processo termina sem ter sido pedido por stop() (crash). */
  onUnexpectedExit(listener: (detail: string) => void): vscode.Disposable
}

/** Cliente de alto nível sobre o SDK v1. Implementado em src/opencodeClient.ts. */
export interface IOpencodeBridge extends vscode.Disposable {
  createSession(title?: string): Promise<string>
  /** Sessões do projecto (sem filhas), a mais recente primeiro. */
  listSessions(): Promise<SessionSummary[]>
  /** Apaga a sessão e todos os seus dados no servidor. */
  deleteSession(sessionID: string): Promise<void>
  /**
   * Ramifica a sessão (T47): `session.fork` do SDK v1. Sem `messageID`,
   * copia a conversa inteira; com `messageID`, copia só as mensagens
   * ANTES dela (exclusivo — confirmado na sonda contra o servidor real
   * 1.19.6: fork na 2.ª mensagem do utilizador traz só a 1.ª). Devolve o
   * id da sessão nova. O título que o servidor dá ao fork
   * (`"<título> (fork #n)"`) é da responsabilidade de quem chama: ver
   * `forkTitle` em `core/sessions.ts`.
   */
  forkSession(sessionID: string, messageID?: string): Promise<string>
  /** Muda o título da sessão (`session.update` do SDK v1, T47). */
  renameSession(sessionID: string, title: string): Promise<void>
  /**
   * Valida que a sessão existe no servidor e devolve o seu resumo.
   * É a validação usada ao retomar/trocar de sessão: o servidor não tem um
   * "switch", quem guarda a sessão activa é o `ChatViewProvider`.
   */
  switchSession(sessionID: string): Promise<SessionSummary>
  /** Pai e título de uma sessão (`session.get`): para subir de um subagente até à conversa. */
  sessionParent(sessionID: string): Promise<{ parentID?: string; title: string }>
  /**
   * `directory` of a session (`session.get` of SDK v1, `Session.directory`;
   * T65): the auto-mode deny list asks whenever a subagent request belongs
   * to a different directory than this conversation's root. Optional on the
   * interface so old test fakes keep compiling; the real client implements
   * it always.
   */
  sessionDirectory?(sessionID: string): Promise<string | undefined>
  /** Comandos do projeto (`GET /command` do SDK v1), já convertidos para o menu. */
  listCommands(): Promise<SlashCommandOption[]>
  /**
   * Ferramentas do modelo para o `/tools` (T39): `tool.list({provider, model})`
   * do SDK v1 (`GET /experimental/tool`), já convertidas por
   * `buildToolsList` (`src/core/toolsList.ts`). `agent`/`mode` e o
   * `config.get()` do servidor (SDK v1 `Config.permission`, com o
   * `config.agent.<agente>.permission` activo a ganhar ao global) servem
   * para anotar o efeito de permissão de cada tool
   * (livre/automática/pergunta/negada/depende do comando) — a lista do
   * servidor é por provider/modelo, não por agente. `tool.ids` entra só como
   * reserva quando a lista falha ou vem vazia.
   */
  listTools(providerID: string, modelID: string, agent: AgentName, mode: PermissionMode): Promise<UiToolsList>
  /**
   * Agentes configurados do servidor para a pílula do agente e o `/agents`
   * (T52): `app.agents()` do SDK v1 (`GET /agent`), já convertidos por
   * `toUiAgentsList` (`src/core/agents.ts`). A forma real do 1.19.6 traz a
   * `permission` como lista de regras resolvidas — o núcleo trata as duas
   * formas. Opcional na interface para os fakes de teste antigos continuarem
   * válidos; o cliente real implementa-o sempre.
   */
  listAgents?(): Promise<UiAgentsList>
  /**
   * Skills carregadas pelo servidor para o `/skills`: `GET /skill` do
   * OpenCode 1.19.6 (rota real, fora do SDK v1, pedida com `fetch` e a
   * mesma autenticação), já convertidas por `toSkillsList` (`src/core/skills.ts`).
   */
  listSkills(): Promise<UiSkillsList>
  /**
   * Servidores MCP do servidor (`mcp.status`, SDK v1 `GET /mcp`), já
   * convertidos por `toMcpServers` (`src/core/mcp.ts`) — fotografia só de
   * leitura, para o painel `/mcp` (T53) e a pílula do compositor. Opcionais
   * na interface para os fakes de teste antigos continuarem válidos; o
   * cliente real implementa-os sempre.
   */
  mcpStatus?(): Promise<UiMcpServer[]>
  /**
   * Adiciona um servidor MCP só nesta sessão do servidor (`mcp.add`,
   * `POST /mcp`, T53). O mapa devolvido pelo servidor não é usado: quem
   * chama relê `mcpStatus()`. Valores de cabeçalho são segredos: nunca são
   * registados no canal de saída.
   */
  mcpAdd?(name: string, config: McpServerConfig): Promise<void>
  /** Liga um servidor MCP (`mcp.connect`, `POST /mcp/{name}/connect`, T53). */
  mcpConnect?(name: string): Promise<void>
  /** Desliga um servidor MCP (`mcp.disconnect`, `POST /mcp/{name}/disconnect`, T53). */
  mcpDisconnect?(name: string): Promise<void>
  /**
   * Autenticação OAuth de um servidor MCP (T53): `mcp.auth.authenticate` abre
   * o navegador e espera pelo callback. Um servidor local/desativado responde
   * 400 "does not support OAuth" (sonda T53).
   */
  mcpAuthAuthenticate?(name: string): Promise<void>
  /**
   * Modelos e limites de contexto de `config.providers` (SDK v1, uma só leitura
   * por ligação): a lista do seletor (T26) e a percentagem do cabeçalho (T15)
   * saem daqui — não há outra leitura de `config.providers` na extensão.
   */
  providerCatalog(): Promise<ProviderCatalog>
  /**
   * Providers reduzidos a `{id, baseURL}` (T61): o `options.baseURL` de cada
   * provider de `config.providers`, para a reserva das sugestões inline. A
   * resposta crua pode trazer um `apiKey` nas options: ele nunca sai da
   * bridge — só id e baseURL são mapeados (`providerSummaries`).
   */
  providerSummaries?(): Promise<Array<{ id: string; baseURL?: string }>>
  /**
   * T73: proxy alias data per provider (`GET <root>/model-proxy/aliases`
   * with each provider's own bearer key, read inside the bridge from the
   * same raw `config.providers` answer). Only providers whose endpoint
   * answered with valid data are returned; the key never leaves the
   * bridge. Optional on the interface for old test fakes; the real client
   * implements it always.
   */
  modelAliases?(): Promise<Array<{ providerID: string; aliases: ProviderAliases }>>
  /**
   * `Config.instructions` entries of the server (`client.config.get()`,
   * SDK v1; T66): the instruction files/patterns the server loads, for the
   * `/memory` picker. Entries may be globs, absolute/`~` paths or http(s)
   * URLs; showing what cannot be opened must not fail. Optional on the
   * interface for old test fakes; the real client implements it always.
   */
  serverInstructions?(): Promise<string[]>
  /** Ficheiros do projeto que correspondem à query (`find.files` do SDK v1), no máximo 20 caminhos relativos. */
  findFiles(query: string): Promise<string[]>
  /**
   * Ficheiros e pastas do projeto que correspondem à query (T58):
   * `find.files` do SDK v1 com `dirs: "true"` (`GET /find/file`), já
   * convertidos para itens do menu `@` (ficheiros + pastas). Opcional na
   * interface para os fakes de teste antigos continuarem válidos; o
   * cliente real implementa-o sempre.
   */
  findFilesAndFolders?(query: string): Promise<UiMentionItem[]>
  /** `/compact`: resume a sessão com o modelo dado (`session.summarize`). */
  summarizeSession(sessionID: string, providerID: string, modelID: string): Promise<void>
  /** `/undo`: reverte a partir da mensagem dada (`session.revert`); repõe ficheiros do projeto inteiro. */
  revertSession(sessionID: string, messageID: string): Promise<void>
  /** `/redo`: repõe as mensagens revertidas (`session.unrevert`); repõe ficheiros do projeto inteiro. */
  unrevertSession(sessionID: string): Promise<void>
  /**
   * Ponto de retorno da sessão (`Session.revert.messageID` do SDK v1, via
   * `session.get`), ou `undefined` se a sessão não está revertida: é o que
   * liga o botão "Refazer" dos checkpoints (T17) ao repor a vista.
   */
  getRevertMessageID(sessionID: string): Promise<string | undefined>
  /** `/init`: cria/atualiza o `AGENTS.md` (`session.init`); `messageID` tem de ser `msg_`+26. */
  initSession(sessionID: string, providerID: string, modelID: string, messageID: string): Promise<void>
  /** Comando do projeto (`session.command`); a resposta chega por eventos SSE. */
  runCommand(sessionID: string, args: CommandArgs): Promise<void>
  /**
   * Comando de shell do utilizador (T48, modo `!`): `session.shell` do SDK
   * v1 (`POST /session/{id}/shell`, corpo `{agent, model?, command}`). O
   * servidor devolve a mensagem do assistente com a part `bash` já
   * concluída e emite os mesmos eventos de um prompt; a saída entra na
   * conversa e o agente vê-a na volta seguinte (sonda T48). Sem pedido de
   * permissão: o comando foi escrito pelo utilizador. Opcional na
   * interface para os fakes de teste antigos continuarem válidos; o
   * cliente real implementa-o sempre. Rejeita com `SessionBusyError`
   * quando a sessão está ocupada.
   */
  runShell?(
    sessionID: string,
    command: string,
    agent: AgentName,
    model?: { providerID: string; modelID: string },
  ): Promise<void>
  /** Envia o prompt sem bloquear (prompt_async). Resolve quando o servidor aceita o pedido. */
  prompt(sessionID: string, args: PromptArgs): Promise<void>
  abort(sessionID: string): Promise<void>
  replyPermission(sessionID: string, permissionID: string, response: "once" | "always" | "reject"): Promise<void>
  /**
   * Perguntas da tool `question` (OpenCode 1.19.6, rotas fora do SDK v1,
   * pedidas com `fetch` e a mesma autenticação, como o `GET /skill`):
   * `POST /question/{id}/reply` com uma lista de rótulos por pergunta,
   * `POST /question/{id}/reject` e `GET /question` (pendentes do projeto).
   * Opcionais na interface para os fakes de teste antigos continuarem
   * válidos; o cliente real implementa-os sempre.
   */
  replyQuestion?(questionID: string, answers: string[][]): Promise<void>
  rejectQuestion?(questionID: string): Promise<void>
  pendingQuestions?(): Promise<QuestionRequest[]>
  /** Liga ao stream SSE (com reconexão) e entrega eventos já convertidos. Só uma subscrição ativa. */
  subscribe(handler: (ev: BridgeEvent) => void): void
  /** Estado atual da sessão, para ressincronizar depois de uma reconexão. */
  getStatus(sessionID: string): Promise<"busy" | "idle">
  /** Pedidos de permissão ainda pendentes da sessão. [] se o SDK v1 não expuser a lista. */
  pendingPermissions(sessionID: string): Promise<PermissionRequest[]>
  /** Lista de tarefas actual da sessão (`session.todo` do SDK v1), já convertida, para ressincronizar. */
  getTodos(sessionID: string): Promise<UiTodo[]>
  /**
   * Ficheiros alterados pela sessão, já convertidos e agregados por ficheiro
   * (patches por ordem de aplicação), para ressincronizar a secção
   * "Alterações" (T20). No binário 1.19.6 vêm dos resumos das mensagens do
   * utilizador / de `session.diff?messageID=…`; ver a implementação.
   */
  getDiff(sessionID: string): Promise<FileChange[]>
  /**
   * Histórico da sessão já convertido para a UI, para repor o chat quando o
   * webview é recriado. Nas mensagens do assistente, `modelID` é o
   * `"providerID/modelo"` que as gerou (quando o servidor o traz): é o modelo
   * da última resposta, para o limite de contexto do cabeçalho (T15).
   */
  /**
   * Sessões filhas já ligadas às tools `task` de uma sessão pai (T44,
   * "Ver no trace"): os ids que o `SubagentTracker` resolveu nas parts
   * dessa sessão. Opcional na interface para os fakes de teste antigos
   * continuarem válidos; o cliente real implementa-o sempre.
   */
  childSessionIDs?(parentSessionID: string): string[]
  /**
   * T63: parts already converted of the parent session that the bridge
   * has seen (live or loaded), for deriving the running-task list
   * (`core/tasks.ts`) when the webview is not the source of truth.
   * Optional on the interface so old test fakes keep compiling; the
   * real client always implements it.
   */
  sessionParts?(parentSessionID: string): UiPart[]
  /** T63: epoch (ms) em que a part foi vista pela primeira vez a correr. */
  toolStartedAt?(partID: string): number | undefined
  history(
    sessionID: string,
  ): Promise<
    Array<
      | {
          role: "user"
          id: string
          text: string
          /** `time.created` (epoch ms) da mensagem, para a pílula de tempo da sessão (T35) quando existe. */
          createdAt?: number
          /** Imagens enviadas com a mensagem (T51), só quando as há. */
          images?: { filename: string; url: string }[]
        }
      /**
       * `variant` é a variante de esforço guardada pelo servidor na
       * `info` da mensagem, quando a traz (T41; o tipo do SDK v1 não a
       * declara — leitura tolerante em `core/effort.ts`): alimenta a
       * linha de total do turno (`… · high`) ao repor o histórico.
       */
      | { role: "assistant"; parts: UiPart[]; modelID?: string; variant?: string; createdAt?: number }
    >
  >
  /**
   * Lista crua do servidor (`session.messages`: `{info, parts}` por
   * mensagem, já cortada no revert como `history`), para o export JSON do
   * `/export` (T50). Opcional na interface para os fakes de teste antigos
   * continuarem válidos; o cliente real implementa-o sempre.
   */
  rawMessages?(sessionID: string): Promise<unknown[]>
}
