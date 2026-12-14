/**
 * Contrato de mensagens entre o webview (media/chat.js) e a extensão (src/chatView.ts).
 * Fonte única de verdade: os dois lados seguem estes tipos.
 * O webview é JS puro, por isso os nomes dos campos têm de bater exatamente.
 */

/**
 * Nome de um agente do OpenCode (T52): os incorporados `build`/`plan` e
 * qualquer agente primário definido pelo utilizador (ficheiro em
 * `.opencode/agent/*.md` ou `agent` da config, devolvido por
 * `client.app.agents()`). Válido como texto livre aparado e não vazio: quem
 * valida contra a lista conhecida é a extensão (`normalizeAgentName` em
 * `src/core/agents.ts`); o webview só guarda e envia strings dos agentes
 * que a extensão lhe deu (além de `build`/`plan` nos atalhos).
 */
export type AgentName = string

/** Agente incorporado que edita (predefinido). */
export const BUILD_AGENT: AgentName = "build"
/** Agente incorporado só de leitura; o modo Plan é um atalho para ele. */
export const PLAN_AGENT: AgentName = "plan"

export interface ModelOption {
  label: string
  modelID: string
  /**
   * Nomes das variantes de esforço que o modelo oferece (T41), por ordem
   * do servidor: as chaves do `variants` do modelo em `config.providers`
   * (extraídas em `core/effort.ts`, via `core/model.ts`). Ausente ou
   * vazia nos modelos sem escolha de esforço — a pílula do esforço
   * esconde-se nesses. Substitui o texto em cinzento da pílula do modelo
   * (T35, `variant` vindo de `options`): o esforço mostra-se num só sítio.
   */
  variants?: string[]
  /**
   * Se o modelo lê imagens (T51), de `capabilities.input.image`. O OpenCode
   * deita fora as imagens dos modelos com `false`; ausente é desconhecido.
   */
  images?: boolean
}

/**
 * Peça de contexto anexada à próxima mensagem (seleção, ficheiro, imagem ou
 * menção mais rica do T58: pasta, símbolo, terminal, problemas ou URL).
 * `kind` mantém as strings históricas e ganha as novas categorias.
 */
export interface ContextChip {
  id: string
  /** Texto curto mostrado no chip, ex.: "src/a.ts#L10-20". */
  label: string
  kind: "selection" | "file" | "image" | "folder" | "symbol" | "terminal" | "problems" | "url" | "browser"
  /** Só nas imagens (T51): `data:` URL da miniatura. */
  thumb?: string
}

/**
 * Item do menu `@` (T58): uma categoria mais rica, já resolvida pela
 * extensão. `file`/`folder` são caminhos relativos do workspace (a pasta é
 * a categoria `folder`, escolhida com o anexo de pasta); `symbol` traz o
 * nome, o tipo e a linha do servidor, com o caminho no `path`; `terminal`
 * e `problems` são anexos imediatos sem consulta (escolher anexa já);
 * `problemsAll` é a variante `@problemas:todos`. O webview mostra `label`
 * e `detail`, guarda `value` para escolher e nunca monta caminhos.
 */
export interface UiMentionItem {
  kind: "file" | "folder" | "symbol" | "terminal" | "problems" | "problemsAll" | "browser"
  /** Texto principal mostrado na linha. */
  label: string
  /** Segunda linha/subtítulo (ex.: container e ficheiro do símbolo); ausente sem detalhe. */
  detail?: string
  /** Valor opaco para a escolha: caminho do ficheiro/pasta/símbolo; ausente nos imediatos. */
  value?: string
  /** Só nos símbolos: nome do símbolo (a escolha revalida contra `find.symbols`). */
  symbol?: string
  /** Só nos símbolos: linha 1-based do servidor (0-based no `range`, +1 aqui). */
  line?: number
  /** Só nos símbolos: tipo em pt-PT ("Função", "Classe"…), quando conhecido. */
  symbolKind?: string
}

/**
 * Sugestão de contexto implícito (T21): o ficheiro activo do editor — ou a
 * selecção activa, que o substitui — mostrada como chip esbatido por cima
 * do input. Não entra em nenhuma mensagem enquanto não for activada com um
 * clique (`activateImplicitContext`), altura em que a extensão a converte
 * num `ContextChip` explícito normal. Sem `id`: não é um chip anexado, é só
 * a fotografia do editor naquele momento.
 */
export interface ImplicitContextSuggestion {
  /** Texto curto mostrado, ex.: "src/a.ts" ou "src/a.ts#L10-20". */
  label: string
  kind: "selection" | "file"
}

/**
 * Resumo de uma tool usada pela sessão filha de um subagente (T16), para a
 * lista dentro do bloco colapsável da tool `task`. É a part tool da filha
 * reduzida ao nome/título/estado (sem input/output); numa tool em erro leva
 * também o texto do erro, truncado, para o webview o mostrar.
 */
export interface UiToolSummary {
  id: string
  tool: string
  status: "pending" | "running" | "completed" | "error"
  title?: string
  /** Só com `status: "error"`: texto do erro da tool (até ~500 chars). */
  error?: string
}

/**
 * Estado de uma sessão filha mostrada no bloco da tool `task` (T16): o
 * estado da própria tool `task` manda no fim (`completed`/`error`); enquanto
 * ela corre, vale o estado da sessão filha (`session.status`/`session.idle`:
 * `idle` conta como `completed`).
 */
export type UiSubagentStatus = "pending" | "running" | "completed" | "error"

/**
 * Sessão filha (`session.children`) ligada a uma tool `task` da sessão pai
 * (T16): título da filha, estado actual e tools que ela já usou. O webview
 * mostra-a num bloco colapsável dentro da part da tool.
 */
export interface UiSubagent {
  sessionID: string
  title: string
  status: UiSubagentStatus
  tools: UiToolSummary[]
}

/**
 * Diff de um ficheiro alterado por uma tool de edição (T37), pronto a
 * desenhar inline no chat: o patch unificado truncado a ~20k chars (o
 * parsing/apresentação em hunks é de `src/core/inlineDiff.ts`), as
 * contagens `+`/`-` e se o ficheiro nasceu nesta sessão/turno. Vem do
 * `state.metadata` da tool (`filediff`/`diff`, forma confirmada no servidor
 * real 1.19.6 — ver `harness/runs/T37.md`); sem metadata, a extensão cai
 * para o `session.diff` do ficheiro (T20). `file` é relativizado pela
 * extensão contra o working set/workspace antes de chegar ao webview.
 */
export interface UiFileDiff {
  file: string
  /** Patch unificado truncado a ~20k chars. */
  patch: string
  additions: number
  deletions: number
  /** `true` quando o ficheiro foi criado pela alteração (`--- /dev/null`). */
  isNew: boolean
}

/** Vista simplificada de uma part do OpenCode, pronta a desenhar. */
export type UiPart =
  | { id: string; messageID: string; type: "text"; text: string }
  | { id: string; messageID: string; type: "reasoning"; text: string }
  | {
      id: string
      messageID: string
      type: "tool"
      tool: string
      status: "pending" | "running" | "completed" | "error"
      title?: string
      /** Input da tool em JSON compacto, truncado a 2000 chars. */
      input?: string
      /** Output ou erro, truncado a 4000 chars. */
      output?: string
      /**
       * Sessão filha quando a tool é `task` (T16), já ligada pela extensão;
       * omitida enquanto a filha não é conhecida. As actualizações chegam
       * como um `partUpdate` novo da mesma part.
       */
      subagent?: UiSubagent
      /**
       * Diff inline da alteração quando a tool edita ficheiros
       * (`edit`/`write`/`patch`/`apply_patch`/`multiedit`, T37): a extensão
       * tira-o do `state.metadata` da tool e, sem metadata, do
       * `session.diff` do ficheiro. Omitido nas restantes tools e enquanto
       * a alteração não é conhecida.
       */
      diff?: UiFileDiff
    }
  | { id: string; messageID: string; type: "patch"; files: string[] }
  | {
      id: string
      messageID: string
      type: "step-finish"
      cost?: number
      tokens?: { input: number; output: number; reasoning: number; cacheRead: number; cacheWrite: number }
      /**
       * Variante de esforço usada no prompt desta volta (T41), quando
       * conhecida (a extensão anexa-a à part ao vivo e ao repor o
       * histórico): é o que a linha de total do turno mostra a seguir ao
       * custo (`… · $0,00 · high`). Ausente no "Padrão" e nos turnos
       * anteriores a esta versão.
       */
      variant?: string
    }

/** Opção do menu de slash commands (`/` no input): incorporado ou do projeto (`GET /command`). */
export interface SlashCommandOption {
  name: string
  description: string
  source: "builtin" | "project"
}

/** Resumo de uma sessão do servidor, para a lista de sessões. */
export interface SessionSummary {
  id: string
  title: string
  /** Última actividade em ms (epoch); 0 quando desconhecida. */
  updatedAt: number
}

/**
 * Item da lista de tarefas do agente (`Todo` do SDK v1, já convertido): uma
 * linha acima do input. `cancelled` fica na lista convertida mas não é
 * mostrado (ver `visibleTodos` em `src/core/todos.ts`).
 */
export type UiTodoStatus = "pending" | "in_progress" | "completed" | "cancelled"

export interface UiTodo {
  id: string
  content: string
  status: UiTodoStatus
  /** Prioridade quando o servidor a traz reconhecível; omitida nos outros casos. */
  priority?: "high" | "medium" | "low"
}

/**
 * Uso de contexto e custo da sessão activa para o cabeçalho (T15), calculado
 * na extensão (`src/core/contextUsage.ts`): `tokensUsed` são os tokens da
 * última resposta (`input + cache`), `limit` o limite de contexto do modelo
 * em uso (`config.providers`) quando conhecido, `percent` a percentagem
 * inteira contra esse limite e `totalCost` o custo acumulado dos
 * `step-finish` da sessão. `warning` liga a partir de 80% (o cabeçalho mostra
 * então o botão para `/compact`, que reutiliza a mensagem `slash` existente);
 * `label` é o texto pronto a mostrar (vazio quando ainda não há uso).
 */
export interface ContextUsage {
  tokensUsed: number
  limit?: number
  percent?: number
  totalCost: number
  warning: boolean
  label: string
}

/**
 * Modo de permissão do chat (seletor no cabeçalho; `Shift+Tab` no input cicla):
 * - `ask`: perguntas como hoje (nada é aprovado automaticamente);
 * - `acceptEdits`: as permissões `edit` são aprovadas automaticamente com
 *   `always` (nesta sessão); as outras — `bash` incluído — continuam a perguntar;
 * - `auto` (T65): cada pedido é julgado por um classificador em sessão
 *   temporária (deny list primeiro, depois a resposta do modelo); um
 *   `allow` responde `once` e um `ask` mostra o cartão normal;
 * - `plan`: agente `plan` (só planeia); permissões continuam a perguntar.
 */
export type PermissionMode = "ask" | "acceptEdits" | "auto" | "plan"

/**
 * Efeito do modo/agente actual sobre uma tool (T39, `/tools`), calculado na
 * extensão (`src/core/toolsList.ts`) a partir do `config.permission` do
 * servidor (`client.config.get()`, SDK v1; o `config.agent.<agente>.permission`
 * do agente activo ganha ao global) e, por cima dele, do modo actual. Só
 * três chaves de permissão existem (SDK v1 `Config.permission`): `edit`,
 * `bash` e `webfetch` — as restantes tools (`read`, `glob`, `grep`, `list`,
 * `todowrite`, `task`, `skill`, `question`, …) nunca levantam um pedido de
 * permissão. Mapa tool -> chave: `edit`/`write`/`patch`/`apply_patch`/
 * `multiedit` -> `edit`; `bash` -> `bash`; `webfetch` -> `webfetch`.
 * - `free`: sem permissão necessária (tool sem chave) ou chave com `allow`;
 * - `auto`: chave com `ask`, mas auto-aprovada pelo modo actual
 *   (`acceptEdits` + chave `edit`, a regra `autoReply` de T14);
 * - `ask`: chave com `ask` que seria perguntada ao utilizador (`bash` e
 *   `webfetch` nunca são auto-aprovadas, nem em `acceptEdits`);
 * - `deny`: chave com `deny` — ou, sem valor na config do servidor, a chave
 *   `edit` no agente `plan` (por omissão o `plan` não edita, salvo se a
 *   config do servidor disser outra coisa);
 * - `pattern`: `bash` com um mapa por comando na config (`"depende do
 *   comando"` — cada comando pode ter a sua regra `allow`/`ask`/`deny`).
 * Valor em falta na config = omissão do OpenCode 1.19.6, confirmada no
 * servidor real: `allow` (sem config, a sessão base do e2e cria ficheiros
 * sem nenhum pedido de permissão), excepto a `edit` do agente `plan`, que
 * é `deny` por omissão (ver `harness/runs/T39.md`).
 */
export type ToolPermissionEffect = "free" | "auto" | "ask" | "deny" | "pattern"

/**
 * Uma tool que o servidor oferece ao modelo activo (T39), já convertida:
 * `name` é o id da tool, `summary` a primeira frase da descrição,
 * `description` a descrição completa e `parameters` os nomes dos parâmetros
 * (as chaves do esquema JSON). Sem descrição conhecida (reserva pelos ids),
 * `summary`/`description` vêm vazios.
 */
export interface UiToolInfo {
  name: string
  summary: string
  description: string
  parameters: string[]
  permission: ToolPermissionEffect
}

/**
 * Lista de ferramentas do modelo/agente actuais para o bloco `/tools` (T39):
 * cabeçalho `Tools · <modelID> · N` e uma linha de resumo das permissões
 * (`summary`, em pt-PT) saem daqui já formatados pelo núcleo. É uma
 * fotografia do momento em que o comando correu — não entra no histórico.
 */
export interface UiToolsList {
  /** `"provider/modelo"` consultado ao servidor. */
  modelID: string
  agent: AgentName
  mode: PermissionMode
  /** Resumo de uma linha (pt-PT): livres, as que perguntam, auto-aprovam, ficam negadas ou dependem do comando — só os grupos não vazios. */
  summary: string
  tools: UiToolInfo[]
}

/**
 * Resumo de um agente do servidor para a pílula do agente (T52) e para o
 * bloco `/agents`: nome, modo (`primary`/`subagent`/`all`; ausente conta
 * como `all` na conversão do núcleo) e descrição de uma linha. No bloco
 * `/agents` junta-se o modelo próprio (`"provider/modelo"` ou ausente =
 * "modelo da conversa"), o resumo de permissões em pt-PT (`permissionSummary`,
 * de `src/core/agents.ts` a reutilizar a lógica de `toolsList.ts`) e a
 * origem (`builtIn`); na pílula só interessam nome e descrição.
 */
export interface UiAgentInfo {
  name: string
  mode: "primary" | "subagent" | "all"
  /** Descrição numa linha, limitada; vazia quando o agente não tem. */
  description: string
  /** `"provider/modelo"` do agente quando ele o define; ausente = modelo da conversa. */
  modelID?: string
  /** Resumo de permissões de uma linha (pt-PT), para o bloco `/agents`. */
  permissionSummary?: string
  /** `true` quando é um agente incorporado do OpenCode. */
  builtIn?: boolean
}

/**
 * Agentes configurados no servidor (T52) para a pílula do agente e o
 * `/agents`: fotografia do momento, fora do histórico. `primary` são os
 * que a pílula oferece (modo `primary`/`all`, por esta ordem do núcleo:
 * `build`, `plan`, depois alfabético); `agents` é a lista completa por
 * resolver (para o `/agents`), também ordenada com os dois incorporados
 * à frente.
 */
export interface UiAgentsList {
  agents: UiAgentInfo[]
  primary: UiAgentInfo[]
}

/** Origem de uma skill: dentro do projeto, global (pasta pessoal) ou incorporada no OpenCode. */
export type UiSkillOrigin = "project" | "global" | "builtin"

/** Uma skill carregada pelo servidor, para o bloco `/skills` (sem o corpo do SKILL.md). */
export interface UiSkillInfo {
  name: string
  /** Descrição numa linha (pode vir vazia). */
  description: string
  origin: UiSkillOrigin
  /** Caminho a mostrar: relativo ao projeto, com `~` para a pasta pessoal, ou "incorporada". */
  location: string
}

/** Skills carregadas, para o bloco `/skills`: fotografia do momento, fora do histórico. */
export interface UiSkillsList {
  skills: UiSkillInfo[]
}

/**
 * Estado de um servidor MCP para a pílula e o painel `/mcp` (T53), já
 * convertido em `src/core/mcp.ts` a partir da forma do SDK v1 1.19.6
 * (`{status: "connected"|"disabled"|"failed"|"needs_auth"|"needs_client_registration", error?}`):
 * `label` é o texto pt-PT pronto a mostrar (ligado, falhou, desativado,
 * precisa de autenticação…); `error` traz o texto do servidor truncado
 * quando `failed`; `managed` marca o servidor `graphify` injectado pela
 * extensão (T45) — "gerido pela extensão", não removível nesta UI.
 */
export type UiMcpStatus = "connected" | "disabled" | "failed" | "needs_auth" | "needs_client_registration"

export interface UiMcpServer {
  name: string
  status: UiMcpStatus
  label: string
  error?: string
  managed: boolean
}

/**
 * Resumo das problemas MCP para a pílula do compositor (T53): só os
 * servidores `failed` (+ registo de cliente falhado) e `needs_auth`
 * contam. `label` é o texto pronto (`MCP: 1 com erro`); sem problemas a
 * mensagem nem chega ao webview (a pílula esconde-se).
 */
export interface UiMcpSummary {
  failed: number
  needsAuth: number
  label: string
}

/**
 * Mensagem em fila enquanto o agente está ocupado (T18), tal como o webview
 * a mostra acima do input: só id, texto e a fotografia dos chips com que foi
 * escrita. O modelo/agente/parts ficam na extensão (ver `QueuedSend` em
 * `src/core/queue.ts`); entrar em fila consome os chips do input nessa
 * altura, e a bolha só aparece quando a mensagem é mesmo enviada (`idle`).
 */
export interface QueuedMessage {
  id: string
  text: string
  chips: ContextChip[]
}

/**
 * Ficheiro alterado pela sessão activa para a secção "Alterações" (T20):
 * caminho tal como o servidor o devolve e contagens `+`/`-`. Os conteúdos
 * completos e os patches ficam na extensão — o webview nunca os recebe, nem
 * precisa deles para mostrar a lista.
 */
export interface UiFileChange {
  file: string
  additions: number
  deletions: number
  /**
   * `true` quando o patch da alteração já não bate no ficheiro actual (o
   * ficheiro mudou depois do agente): o botão "Desfazer" fica desactivado
   * com essa explicação. Omitido nos restantes casos.
   */
  undoDisabled?: boolean
  /**
   * `true` quando a sessão criou o ficheiro (T37): a barra do working set
   * marca-o como novo. Omitido nos restantes casos.
   */
  isNew?: boolean
  /**
   * `true` quando o utilizador marcou o ficheiro como revisto (T69): a
   * marca vive na extensão (por sessão, em `workspaceState`, com um hash
   * do conteúdo revisto) e o webview só a mostra — a linha colapsa. Omitido
   * nos restantes casos.
   */
  reviewed?: boolean
  /**
   * `true` quando o ficheiro é de teste (T69: `*.test.*`, `*.spec.*` ou um
   * segmento `test`/`tests`/`__tests__`): decidido na extensão
   * (`isTestFile` em `src/core/changesView.ts`) e agrupado no fim, sob o
   * subtítulo "Testes". Omitido nos restantes casos.
   */
  isTest?: boolean
}

/**
 * Marcador de uma conversa (T50): uma resposta do assistente marcada pelo
 * utilizador ("Marcar"), guardada na extensão em `workspaceState`
 * (`BOOKMARKS_KEY` de `src/core/export.ts`) e enviada ao webview da sessão
 * dona (`bookmarks`). `excerpt` é um resumo de uma linha para a lista do
 * `/bookmarks`; `createdAt` é o momento em que foi marcado (epoch ms).
 */
export interface UiBookmark {
  sessionID: string
  messageID: string
  excerpt: string
  createdAt: number
}

/**
 * Barra de revisão do plano (T56): o último turno do assistente em modo
 * Plan com texto, pronto a reverter ("Abrir plano" / "Implementar" /
 * "Rejeitar"). `messageID` é o turno; `opened` passa a `true` quando o
 * documento Markdown foi aberto — só então a barra mostra também
 * "Enviar feedback". Sem `messageID` válido, a mensagem `planReview`
 * traz `review: null` e a barra esconde-se.
 */
export interface UiPlanReview {
  messageID: string
  /** `true` depois de o documento do plano ter sido aberto nesta sessão. */
  opened: boolean
}

// T59: side questions `/btw` — dissociable side card above the composer.
/** Snapshot of the side-question card (T59): question, streamed answer text, state and auto-reject note. */
export interface UiSideQuestion {
  state: "busy" | "done" | "error"
  question: string
  text: string
  reasoning?: string
  error?: string
  /** Set when the fork asked for a permission/question that was auto-rejected (read-only plan agent). */
  autoRejected?: string
}

export interface PermissionRequest {
  id: string
  sessionID: string
  /** Tipo de permissão do OpenCode, ex.: "edit", "bash", "webfetch". */
  type: string
  title: string
  /** Detalhe extra (comando, ficheiro), já em texto. */
  detail?: string
  /** Padrões pedidos (`patterns` do servidor): servem para herdar um "Permitir sempre". */
  patterns?: string[]
  /** Padrões que o servidor guarda com "Permitir sempre" (`always`). */
  always?: string[]
  /** Título do subagente quando o pedido vem de uma sessão filha (a resposta vai para essa sessão). */
  subagent?: string
  /** Comando completo do pedido (T62): valor integral de `metadata.command`, sem truncar — o `detail` é truncado e não serve para decidir. */
  command?: string
  /** Caminho completo do pedido (T62): valor integral de `metadata.filepath`, sem truncar. */
  filepath?: string
}

/** Uma opção de uma pergunta do agente (tool `question` do OpenCode 1.19.6). */
export interface QuestionOption {
  label: string
  description?: string
}

/** Uma pergunta de um pedido `question.asked`, já normalizada (`toQuestionRequest`). */
export interface QuestionItem {
  question: string
  /** Rótulo curto (separador do cartão). */
  header: string
  options: QuestionOption[]
  /** Escolha múltipla (`multiple` do servidor; omisso = uma só). */
  multiple: boolean
  /** Resposta escrita permitida (`custom` do servidor; omisso = permitida). */
  custom: boolean
}

/**
 * Pedido da tool `question` (evento `question.asked`, fora do SDK v1): o
 * agente fica parado até `POST /question/{id}/reply` ou `/reject`.
 */
export interface QuestionRequest {
  id: string
  sessionID: string
  questions: QuestionItem[]
  /** `tool.callID` da part `question` que fez a pergunta, quando vem. */
  callID?: string
  /** Título do subagente quando a pergunta vem de uma sessão filha. */
  subagent?: string
}

// ---------- Webview -> Extensão ----------
export type FromWebview =
  | { type: "ready" }
  /**
   * Modelo escolhido no seletor (T26): avisa a extensão, que assim sabe o
   * modelo activo para a barra de estado. O webview manda isto ao trocar o
   * seletor à mão e ao receber `init`/`models` com o modelo efectivo (o
   * guardado no estado da vista quando existe na lista, senão o predefinido);
   * a escolha continua guardada no estado da vista como antes (`S.model`).
   */
  | { type: "selectModel"; modelID: string }
  /**
   * Clique na pílula do modelo da barra do compositor (T35): a extensão
   * abre o mesmo seletor QuickPick do `/model` (T26, `pickModel`) e confirma
   * a escolha com `modelChanged`. Substitui o `<select>` do cabeçalho.
   */
  | { type: "pickModel" }
  /**
   * Escolha no menu da pílula do esforço (T41): `variant` é o nome
   * escolhido para `modelID`, ou ausente para o "Padrão" (sem `variant`
   * no prompt). A extensão valida contra as variantes oferecidas pelo
   * modelo, guarda por modelo em `workspaceState` e confirma com
   * `effortChanged`; o webview não guarda a escolha no estado da vista.
   */
  | { type: "setEffort"; modelID: string; variant?: string }
  /**
   * Escolha do agente na pílula do agente (T52): `agent` é o nome escolhido
   * (um primário da lista `agentsChanged`). A extensão valida contra os
   * agentes conhecidos, guarda por conversa em `workspaceState` e confirma
   * com `agentChanged`; escolher outro agente sai do modo Plan. Sem `agent`
   * (pílula clicada antes de a lista chegar), a extensão responde com a
   * lista atual em `agentsChanged` sem trocar nada.
   */
  | { type: "setAgent"; agent?: string }
  /**
   * Clique na pílula do estilo de saída da barra do compositor (T70): a
   * extensão abre o mesmo QuickPick do `/output-style` e confirma a escolha
   * com `outputStyleChanged`. A pílula só aparece com estilo ≠ "Padrão"; a
   * escolha vive na extensão (por sessão, em `workspaceState`).
   */
  | { type: "pickOutputStyle" }
  /**
   * Acção "Criar agente…" do bloco `/agents` (T52): a extensão pede o nome
   * num InputBox, abre (cria se faltar) `.opencode/agent/<nome>.md` com o
   * modelo de frontmatter e, ao guardar, oferece reiniciar o servidor para
   * o agente ser apanhado. Sem caminho nenhum no webview.
   */
  | { type: "createAgent" }
  /**
   * Envio do compositor (T18/T55): `delivery` diz como a mensagem entra com
   * o agente ocupado — ausente/`queue` põe-na em fila (Enter, "Pôr na fila"),
   * `steer` entrega-a já a meio da volta ("Orientar", Ctrl+Enter; o servidor
   * 1.19.6 aceita o `prompt_async` a meio da volta e responde quando a tool
   * actual acaba) e `stopAndSend` aborta a volta actual e envia já
   * ("Parar e enviar", Ctrl+Shift+Enter). Sem agente ocupado, todas valem
   * como envio directo (a extensão resolve com `resolveSendDelivery`).
   */
  | { type: "send"; text: string; modelID: string; agent: AgentName; delivery?: "queue" | "steer" | "stopAndSend" }
  /**
   * Comando shell do modo `!` (T48): `command` já sem o `!` inicial,
   * normalizado pelo webview (`parseShellInput` em `src/core/shell.ts`).
   * A extensão valida de novo e chama `runShell` da bridge
   * (`session.shell` do SDK v1) — nunca corre nada no host da extensão
   * nem pede permissão (foi o utilizador quem escreveu o comando).
   * Com o agente ocupado o comando entra na fila normal (T18), porque o
   * servidor 1.19.6 rejeita `shell` a meio de uma volta (sonda T48).
   * `modelID`/`agent` são os do compositor, como no `send`.
   */
  | { type: "shell"; command: string; modelID: string; agent: AgentName }
  /** Remover uma mensagem da fila (T18): a extensão tira-a e confirma com `queueChanged`. */
  | { type: "removeQueued"; id: string }
  /**
   * Reordenar a fila (T55, drag-and-drop): a extensão move o item `id` para
   * `toIndex` (0-based) e confirma com `queueChanged`.
   */
  | { type: "reorderQueued"; id: string; toIndex: number }
  /**
   * "Enviar agora" de um item em fila (T55): a extensão tira-o da fila e
   * entrega-o já como steer (a meio da volta, quando ocupado) ou directo
   * (quando idle); confirma com `queueChanged`.
   */
  | { type: "sendQueuedNow"; id: string }
  /**
   * "Editar" de um item em fila (T55): a extensão tira-o da fila e devolve
   * o texto e os chips ao compositor (`queuedEdit`), para o utilizador os
   * editar e reenviar; confirma com `queueChanged`.
   */
  | { type: "editQueued"; id: string }
  /**
   * Botão "Retomar fila" da fila pausada (revisão T18): a extensão levanta a
   * pausa de um erro de quota/`session.error` e volta a drenar ao `idle`;
   * confirma com `queueChanged` (`paused: false`). Enviar uma mensagem à mão
   * (`send`) também retoma, sem botão.
   */
  | { type: "resumeQueue" }
  /** Botão "Limpar" da fila pausada (revisão T18): esvazia a fila e levanta a pausa; confirma com `queueChanged`. */
  | { type: "clearQueue" }
  /** Slash command confirmado no input: `name` sem `/`, `args` é o resto da linha. */
  | { type: "slash"; name: string; args: string; modelID: string; agent: AgentName }
  | { type: "abort" }
  | { type: "newSession" }
  /** Botão "Sessões": a extensão lista as sessões (`listSessions` da bridge) num QuickPick para retomar/apagar. */
  | { type: "listSessions" }
  | { type: "removeChip"; id: string }
  /** Imagem colada ou largada no chat (T51): a extensão valida-a e responde com `chips`. */
  | { type: "attachImage"; mime: string; filename: string; dataBase64: string }
  /**
   * Clique no chip esbatido do contexto implícito (T21): a extensão activa a
   * sugestão que ela própria tem guardada (ficheiro/selecção do editor
   * activo) — o webview não manda caminho nem texto nenhum — e confirma com
   * `chips` (o chip explícito) e `implicitContext` (`null` enquanto ele
   * estiver anexado).
   */
  | { type: "activateImplicitContext" }
  /**
   * Fragmento escrito depois de `@` no input (sem o `@`); a extensão responde com `mentionResults` para esta query.
   * Com a query vazia (logo após o `@`), a extensão lista ficheiros do workspace com `vscode.workspace.findFiles`
   * (até 50, com exclusão explícita das pastas pesadas e das chaves de `search.exclude` a `true`, ordenados por
   * profundidade e depois alfabeticamente) em vez de chamar o servidor (T33).
   * T58: a mesma mensagem resolve as categorias novas (`parseMentionQuery` em
   * `core/mentions.ts`): `terminal`/`problemas` imediatos, `url:<https URL>`
   * fechado com Espaço/Enter (sem consulta), e texto normal passa a pesquisar
   * ficheiros, pastas (`find.files` com `dirs: "true"`) e símbolos
   * (`find.symbols`); a resposta carrega `items` e mantém `files` por
   * compatibilidade com as vistas antigas.
   */
  | { type: "mentionQuery"; query: string }
  /** Ficheiro escolhido no menu `@`: vira chip de ficheiro (`fileToPart` na extensão, que valida o caminho). */
  | { type: "addFileChip"; path: string }
  /**
   * Item escolhido no menu `@` (T58), já resolvido: `file` anexa como
   * `addFileChip`; `folder` anexa a lista de ficheiros da pasta (capped,
   * com aviso em pt-PT quando cortada); `symbol` valida que o caminho é do
   * projeto e anexa o ficheiro com a linha; `terminal`/`problems`/
   * `problemsAll` fotografam o estado actual na extensão. O webview só
   * manda o item que a extensão lhe deu (value/symbol/line), nunca monta
   * textos de prompt.
   */
  | {
      type: "addMentionChip"
      item: Pick<UiMentionItem, "kind" | "label" | "value" | "symbol" | "line" | "symbolKind">
    }
  /**
   * URL escolhida no menu `@` (T58, `@url:<https URL>` fechado): a extensão
   * valida com `safeExternalUrl` e anexa um chip de texto com instrução para
   * o agente ir buscar o URL — nunca o busca ela própria.
   */
  | { type: "addUrlChip"; url: string }
  /**
   * Item `@browser` do menu `@` (T68): a extensão pede o URL num
   * InputBox (http/https apenas, validado com `safeExternalUrl`), lê o
   * estado do MCP `playwright` com `mcpStatus()` e, só quando ele está
   * `connected`, anexa um chip de texto (`browser`/`browserAttachmentText`)
   * que pede ao agente para abrir o URL com as ferramentas Playwright.
   * Quando não está ligado, nenhum chip é anexado e um aviso pt-PT
   * oferece "Adicionar preset" (ou "Ligar" quando ele existe desligado).
   * Cancelar não faz nada. O webview nunca manda URL aqui: o URL é
   * pedido e validado na extensão.
   */
  | { type: "addBrowserChip" }
  /**
   * URL fechado `@browser:<https URL>` (T68): a extensão valida com
   * `safeExternalUrl`, lê o estado do MCP `playwright` e anexa o mesmo
   * chip de texto do `addBrowserChip` — sem chip quando não está ligado,
   * com o mesmo aviso pt-PT.
   */
  | { type: "addBrowserUrlChip"; url: string }
  | { type: "permissionReply"; permissionID: string; sessionID: string; response: "once" | "always" | "reject" }
  /**
   * "Sempre neste projeto" do cartão de permissão (T65): o webview manda só
   * o pedido e o âmbito; a extensão tira o tipo e os padrões do pedido que
   * ela própria tem pendente, mostra as regras exactas numa confirmação
   * modal e, só depois de confirmar, as escreve no `opencode.json` do
   * projeto e responde `always` à sessão em curso. Cancelar ou falhar a
   * escrita não responde nada — o cartão volta a ficar activo
   * (`permissionFailed`), sem erro no caso de cancelamento.
   */
  | { type: "permissionAlwaysProject"; permissionID: string; sessionID: string }
  /**
   * Resposta a uma pergunta do agente: `answers` tem uma lista de rótulos
   * por pergunta, pela ordem do pedido (texto escrito entra como rótulo).
   * A extensão valida (`validateQuestionAnswers`) e envia a
   * `POST /question/{id}/reply`; o cartão fecha com `questionResolved`.
   */
  | { type: "questionReply"; questionID: string; answers: string[][] }
  /**
   * "Ignorar" (ou Esc) no cartão da pergunta: `POST /question/{id}/reject`.
   * No 1.19.6 a tool termina em erro e o agente pára a volta (confirmado contra o servidor real).
   */
  | { type: "questionReject"; questionID: string }
  /**
   * Botão "Voltar a este ponto" de uma mensagem do utilizador (T17):
   * `session.revert` a partir dessa mensagem, com a mesma confirmação modal
   * do `/undo`. A extensão valida que o id é mesmo uma mensagem do utilizador
   * desta sessão antes de chamar o servidor.
   */
  | { type: "revertToMessage"; messageID: string }
  // T64: checkpoint variants from the rewind menu ("Voltar a este ponto" opens it):
  // codeAndConversation posts revertToMessage above (unchanged); conversationOnly
  // forks at the message and switches to the fork (files untouched); codeOnly
  // undoes the file changes from that message onward (conversation kept, modal
  // confirmation listing the files); summarizeFromHere forks, summarizes the fork
  // with the current model and switches to it. The extension validates the id
  // against the active session history and the variant before doing anything.
  | {
      type: "checkpointVariant"
      messageID: string
      variant: "conversationOnly" | "codeOnly" | "summarizeFromHere"
    }
  /**
   * Botão "Ramificar aqui" de uma mensagem do utilizador (T47):
   * `session.fork` a partir dessa mensagem (exclusivo: o ramo fica com o
   * que vem antes dela), sem tocar na sessão original. A extensão valida
   * que o id é mesmo uma mensagem do utilizador desta sessão (a mesma
   * guarda do `revertToMessage`) e, depois de ramificar, oferece
   * "Abrir num separador" ou "Mudar para aqui" numa notificação.
   */
  | { type: "forkFromMessage"; messageID: string }
  /**
   * Botão "Editar" de uma mensagem do utilizador (T54): pede o texto
   * original, os chips de contexto e as imagens reutilizáveis dessa
   * mensagem para o editor inline. A extensão valida que o id é mesmo
   * uma mensagem do utilizador desta sessão (a mesma guarda do
   * `revertToMessage`) e responde com `editUserMessage` (Extensão ->
   * Webview); sem sessão ou fora do histórico, responde com `error`.
   * Sem imagens reutilizáveis (T51 não fundido), `images` vai vazio.
   */
  | { type: "editUserMessage"; messageID: string }
  /**
   * "Reenviar" do editor inline de uma mensagem (T54): `text` é o texto
   * editado (a extensão volta a validar que não vem vazio). A extensão
   * confirma com o texto adaptado do checkpoint ("As alterações a
   * ficheiros feitas a partir deste pedido vão ser desfeitas"),
   * reverte a sessão a partir de `messageID` e envia o texto editado
   * com o modelo/agente/esforço actuais da conversa, pelo caminho de
   * envio normal (fila, chips e checkpoints incluídos). Se o revert
   * falhar, nada é enviado e vem um `error` em pt-PT.
   */
  | { type: "resendEditedMessage"; messageID: string; text: string; modelID: string; agent: AgentName }
  /** Botão "Refazer" da barra de checkpoint (T17): `session.unrevert`, com a mesma confirmação modal do `/redo`. */
  | { type: "redoRevert" }
  /** Seletor de modo / `Shift+Tab` no input: a extensão guarda o modo só em memória (cada arranque começa em `ask`) e confirma com `modeChanged`. */
  | { type: "setMode"; mode: PermissionMode }
  /** Botão "Ver diff" de um ficheiro da secção "Alterações" (T20): abre `vscode.diff` entre o documento virtual `opencode-before:` (conteúdo de antes reconstruído do patch) e o ficheiro actual; se o patch já não bater, mostra o patch cru (linguagem `diff`) em vez do diff. */
  | { type: "viewFileDiff"; file: string }
  /**
   * Botão "Ver todas" da barra de alterações (T69): a extensão abre o
   * multi-diff do VS Code (`vscode.changes`) com todas as alterações
   * visíveis da sessão, original contra o ficheiro em disco.
   */
  | { type: "viewAllChanges" }
  /**
   * Checkbox "Revisto" de um ficheiro da barra de alterações (T69): a
   * extensão valida que o ficheiro é uma alteração visível, guarda a
   * marca (com um hash do conteúdo) por sessão em `workspaceState` e
   * confirma com `fileChanges`.
   */
  | { type: "setFileReviewed"; file: string; reviewed: boolean }
  /**
   * Botão "Enviar comentários (N)" da barra de alterações (T69): pede à
   * extensão que envie os comentários pendentes dos diffs como um só
   * prompt ao agente desta conversa.
   */
  | { type: "sendDiffComments" }
  /** Botão "Manter" de um ficheiro da secção "Alterações" (T20): tira-o da lista sem tocar no disco; a extensão confirma com `fileChanges`. */
  | { type: "keepFileChange"; file: string }
  /**
   * Botão "Desfazer" de um ficheiro da secção "Alterações" (T20): a extensão
   * repõe o conteúdo de antes — reconstruído aplicando o patch do servidor
   * ao contrário ao ficheiro actual, ou o `before` na forma legada — só
   * nesse ficheiro, com `vscode.workspace.fs` e confirmação, nunca
   * `session.revert`, que mexe no projecto inteiro. Se o patch já não bater
   * no ficheiro, a extensão não escreve nada. Confirma com `fileChanges`.
   */
  | { type: "undoFileChange"; file: string }
  /**
   * Botão "Manter tudo" da barra do working set (T37): tira todos os
   * ficheiros visíveis da lista sem tocar no disco; a extensão confirma
   * com `fileChanges`.
   */
  | { type: "keepAllFileChanges" }
  /**
   * Botão "Desfazer tudo" da barra do working set (T37): repõe o conteúdo
   * de antes de todos os ficheiros visíveis, com uma só confirmação modal
   * e as mesmas guardas do `undoFileChange` ficheiro a ficheiro
   * (`reverseApply`, `workspace.fs`, recusa com editor sujo, nunca
   * `session.revert`); os que falharem ficam listados na mensagem de erro.
   */
  | { type: "undoAllFileChanges" }
  /** `path` pode trazer `@`, `#L10-20` ou `:42`; `startLine`/`endLine` (1-based) são a forma explícita dessas linhas. */
  | { type: "openFile"; path: string; startLine?: number; endLine?: number }
  /**
   * Botão "Inserir no cursor" de um bloco de código (T24): a extensão
   * insere `text` — o código tal como está desenhado, sem a nova linha
   * final da cerca — no cursor/seleção do editor activo. Sem editor
   * activo, ou com o bloco vazio, avisa no chat e não toca em nada.
   * `language` é a info string do bloco, só para registo; não decide nada.
   */
  | { type: "insertCodeBlock"; text: string; language: string }
  /**
   * Botão "Aplicar ao ficheiro" de um bloco de código (T24): `file` é o
   * caminho candidato que o webview encontrou (na info string do bloco
   * ou na linha de cima; a detecção duplica `src/core/codeBlocks.ts`).
   * A extensão volta a validar tudo: o caminho passa por
   * `isInsideFolders`, o diff entre o ficheiro actual e o código do
   * bloco abre primeiro (documento virtual `opencode-apply:`, do mesmo
   * padrão do `opencode-before:` do T20) e o ficheiro só é escrito
   * depois de o utilizador confirmar nesse diff — cancelar não escreve
   * nada. `text` é o código tal como está desenhado.
   */
  | { type: "applyCodeBlock"; text: string; language: string; file: string }
  /**
   * Botão "Correr no terminal" de um bloco de código (T24, só nas
   * linguagens `bash`/`sh`/`powershell`/`ps1`/`cmd`): a extensão manda
   * `text` para o terminal novo ou para o terminal "OpenCode" SEM
   * executar (`sendText` com `addNewLine=false`) e só o executa — com
   * a nova linha — depois de uma confirmação modal que mostra o
   * comando. Numa linha só, o comando fica escrito no terminal e
   * cancelar deixa-o por executar; com várias linhas, a confirmação
   * vem antes do envio (os newlines internos executariam linhas do
   * meio ao enviar) e cancelar não envia nada. Nunca executa
   * automaticamente, e a linguagem é revalidada na extensão antes de
   * tocar no terminal.
   */
  | { type: "runCodeBlock"; text: string; language: string }
  /** Só `http:`/`https:` são abertos; a validação é feita na extensão (`safeExternalUrl`). */
  | { type: "openExternal"; url: string }
  /**
   * Botão "Agentes" do cabeçalho (T44): abre a página do agent-traces no
   * Simple Browser, com a sessão desta conversa. `sessionID` ausente abre
   * sem sessão escolhida; a extensão decide o URL (`core/agentsView.ts`) e
   * garante o servidor (`src/traces.ts`) — o webview nunca monta URLs.
   */
  | { type: "showAgents"; sessionID?: string }
  /**
   * Acção secundária "Ver no trace" da lista de subagentes da pílula (T44):
   * abre a mesma página com `session` = sessão filha da tool `task`. A
   * extensão valida o id contra os subagentes conhecidos desta conversa
   * antes de abrir.
   */
  | { type: "showSubagentTrace"; sessionID: string }
  // T63: "Parar" de uma tarefa (botão na linha da tool task / lista do
  // `/tasks`). `sessionID` é a sessão filha; a extensão valida-a contra
  // os subagentes a correr desta conversa antes de abortar.
  | { type: "stopTask"; sessionID: string }
  // T63: clique na pílula "N tarefas" do compositor: a extensão abre o
  // mesmo QuickPick do comando slash `/tasks`.
  | { type: "openTasks" }
  /**
   * Clique na pílula do grafo (T45): sem grafo gera (extract + cluster-only)
   * e reinicia o servidor para o MCP ser apanhado; com grafo desactualizado
   * corre `graphify update`. Com grafo fresco não faz nada de especial além
   * de confirmar o estado. A extensão decide pela fotografia em disco.
   */
  | { type: "buildGraph" }
  /**
   * Botão "Copiar" de um turno do assistente (T50): pede o Markdown do turno
   * ao servidor (`turnToMarkdown` sobre as parts já convertidas) e mete-o no
   * clipboard da extensão (`vscode.env.clipboard`). Sem `messageID`, é o
   * último turno do assistente (o mesmo do `/copy`).
   */
  | { type: "copyTurn"; messageID?: string }
  /**
   * Botão "Copiar" de uma mensagem do utilizador (T50): o texto tal qual ela
   * foi escrita, resolvido contra o histórico da sessão activa (`userTurnToMarkdown`).
   */
  | { type: "copyUserMessage"; messageID: string }
  /**
   * Botão "Marcar"/"Desmarcar" de um turno do assistente (T50): alterna o
   * marcador `(sessão, mensagem)` no `workspaceState` e confirma com
   * `bookmarks`. Sem `messageID`, é o último turno do assistente.
   */
   | { type: "toggleBookmark"; messageID?: string }
  /**
   * Clique na pílula MCP da barra do compositor (T53): a extensão abre o
   * painel `/mcp` (QuickPick com Ligar/Desligar/Autenticar/Ver ferramentas e
   * "Adicionar servidor…"). Só aparece pílula quando há servidor falhado ou
   * a precisar de autenticação.
   */
   | { type: "manageMcp" }
   /**
    * Acções da barra de revisão do plano (T56): "Abrir plano" pede o
    * documento Markdown editável (untitled `plan-<curto>.md`) do turno
    * indicado; "Implementar" sai do Plan e envia o texto do documento;
    * "Enviar feedback" fica no Plan e envia o diff + comentários;
    * "Rejeitar" fecha a barra. `messageID` é o turno do assistente do
    * plano; a extensão valida-o contra o histórico da sessão activa
    * (guarda `hasPlanTurn` de `src/core/planReview.ts`) antes de tocar em
    * qualquer coisa. `modelID`/`agent` dos envios são os do compositor,
    * como no `send`; o texto do documento só viaja nestas acções — a
    * extensão nunca lê o editor por baixo.
    */
   | { type: "openPlanReview"; messageID: string }
   | { type: "implementPlan"; messageID: string; modelID: string; agent: AgentName }
   | { type: "sendPlanFeedback"; messageID: string; modelID: string; agent: AgentName }
   | { type: "rejectPlan"; messageID: string }
  /**
   * Botão "Manter" da barra da quick chat (T60): torna a conversa ordinária
   * — a sessão criada aqui deixa de ser apagada ao fechar e a barra some.
   * Sem campos: a extensão sabe da conversa que recebeu a mensagem.
   */
   | { type: "keepQuickChat" }
   // T59: dismiss the side-question card; the extension deletes the fork.
   | { type: "dismissSideQuestion" }
  /**
   * Microphone button of the composer (T71): asks to start or stop
   * dictation for this conversation. `recording` is the state the
   * button shows (`dictationState`, never a webview guess): the
   * extension starts only when asked to start and stops only when
   * asked to stop; a stop request with nothing active does nothing.
   * The extension (`src/voice.ts`) owns the untitled document, the
   * dictation start/stop commands and the silence timers. The
   * dictated text itself only ever comes back as `dictatedText`
   * (inserted at the caret), never from the webview. The palette
   * command `opencodeChat.toggleDictation` has no such state: it
   * toggles whatever the active conversation is doing.
   */
  | { type: "toggleDictation"; recording: boolean }

/**
 * Estado do grafo do projeto (T45) para a pílula da barra do compositor,
 * calculado na extensão (`src/core/graph.ts`): `missing` sem
 * `graphify-out/graph.json`, `fresh` quando o commit de construção bate
 * com o `HEAD` (ou sem git/commit conhecido) e `stale` quando não bate.
 * `label`/`title` já vêm formatados (pt-PT); `now` é o epoch do envio,
 * para a idade ser recalculada no webview a cada minuto sem nova ronda.
 */
export interface UiGraphState {
  status: "missing" | "fresh" | "stale"
  label: string
  title: string
  /** Hora do `graph.json` (epoch ms); ausente sem grafo ou sem data válida. */
  builtAt?: number
  /** Epoch do envio desta fotografia. */
  now: number
}

// ---------- Extensão -> Webview ----------
// T63: resumo de uma tarefa em execução para a pílula "N tarefas" do
// compositor e para a lista do `/tasks` (a lista completa e os botões
// vivem na extensão; aqui só viaja a fotografia).
export interface UiRunningTask {
  kind: "subagent" | "bash"
  /** Part da tool na sessão pai (o bloco a focar com "Ver"). */
  partID: string
  /** Mensagem dona da part. */
  messageID: string
  /** Título de uma linha (subagente ou comando bash), já limpo. */
  title: string
  /** Sessão filha, só nos subagentes com ligação conhecida já validada. */
  sessionID?: string
  /** Epoch (ms) em que a tarefa foi vista a correr pela primeira vez. */
  startedAt?: number
  /** Só subagentes com sessão conhecida: o único "Parar" que o servidor aceita. */
  canStop: boolean
}

export type ToWebview =
  | {
      type: "init"
      models: ModelOption[]
      defaultModelID: string
      defaultAgent: AgentName
      /** Modo de permissão actual da extensão em memória (`ask` em cada arranque; repõe-se ao recriar a vista). */
      mode: PermissionMode
    }
  /**
   * Lista de modelos actualizada (T26): os modelos de `config.providers` depois
   * de filtrar/ordenar por `opencodeChat.models`, ou a lista recalculada ao
   * mudar essa definição — substitui as opções do seletor sem tocar no resto
   * do `init` (agente/modo/sessão). O webview mantém o modelo guardado quando
   * ele existe na lista nova (senão o `defaultModelID`, o primeiro) e confirma
   * com `selectModel`.
   */
  | { type: "models"; models: ModelOption[]; defaultModelID: string }
  | { type: "status"; state: "starting" | "ready" | "busy" | "idle" | "error"; message?: string }
  /** `label` é o texto do separador (omissão mantém "Nova sessão"); usado pelo `/undo`/`/redo` e pelos checkpoints (T17). Esconde a barra do "Refazer": um `redoAvailable` a seguir pode voltar a mostrá-la. */
  | { type: "sessionReset"; sessionID: string; label?: string }
  /**
   * Há mensagens revertidas para refazer (`Session.revert` no servidor, ou um
   * revert acabado de fazer nesta vista): `true` mostra a barra com o botão
   * "Refazer" (T17), `false` esconde-a. Substitui o estado anterior, como os
   * `todos` e o `contextUsage`.
   */
  | { type: "redoAvailable"; available: boolean }
  /** Lista completa do menu de slash commands (incorporados + projeto), para o webview filtrar. */
  | { type: "slashCommands"; commands: SlashCommandOption[] }
  | { type: "agentChanged"; agent: AgentName }
  /** Modo de permissão actual (confirmação do `setMode`, do `/plan`/`/build` e do `init`). */
  | { type: "modeChanged"; mode: PermissionMode }
  /**
   * Início da sessão activa para a pílula de tempo da barra do compositor
   * (T35): `startedAt` é o epoch (ms) da primeira mensagem do utilizador
   * conhecido pela extensão (do histórico reposto ou do primeiro envio ao
   * vivo); ausente quando ainda não há nenhuma mensagem. Substitui o
   * anterior, como os `todos`/`contextUsage` — o webview formata e actualiza
   * a cada minuto a partir daqui (`formatSessionElapsed`).
   */
  | { type: "sessionTime"; startedAt?: number }
  | { type: "modelChanged"; modelID: string }
  /**
   * Esforço de um modelo (T41): as variantes que ele oferece (por ordem
   * do servidor; vazia esconde a pílula) e a escolhida, já restaurada da
   * guarda por modelo — ausente é o "Padrão". Vai no `init`/chegada do
   * catálogo, ao mudar de modelo, ao escolher na pílula, no
   * `opencodeChat.cycleEffort` e no `/effort`. O webview guarda-o por
   * `modelID` e mostra o do modelo activo.
   */
  | { type: "effortChanged"; modelID: string; variants: string[]; variant?: string }
  /**
   * Mensagem do utilizador mostrada logo ao enviar. `id` é provisório (UUID)
   * nas enviadas ao vivo, ou o real (`msg_…`) quando vem do histórico.
   * `createdAt` (epoch ms, `time.created` do servidor) é a hora local que o
   * hover mostra no `title` da mensagem (T50); ausente sem data conhecida.
   */
  | { type: "userMessage"; id: string; text: string; chips: ContextChip[]; createdAt?: number }
  /**
   * O servidor já deu id real à mensagem enviada ao vivo (T17): o webview
   * troca o id do bloco (`data-message-id`) de `tempID` para `messageID`,
   * para o botão "Voltar a este ponto" usar o id do servidor. Sem bloco
   * com esse provisório (a vista foi reposta entretanto), é ignorada.
   */
  | { type: "userMessageID"; tempID: string; messageID: string }
  /**
   * Texto original de uma mensagem do utilizador (T54), em resposta ao
   * `editUserMessage` do webview: é o que o editor inline pré-preenche,
   * com os chips de contexto da mensagem em leitura (os webview mostra-os
   * tal como ficaram no envio original) e as imagens reutilizáveis
   * (`{mime, filename, url}` das file-parts do servidor; vazio sem T51
   * ou sem imagens na mensagem). Não entra no histórico: é só a
   * fotografia para a edição.
   */
  | {
      type: "editUserMessage"
      messageID: string
      text: string
      chips: ContextChip[]
      images: { mime: string; filename?: string; url: string }[]
    }
  /**
   * Cria ou substitui uma part (identificada por part.id). `createdAt`
   * (epoch ms) é o `time.created` da mensagem do assistente a que a part
   * pertence: alimenta o `title` com a hora local no hover do turno (T50).
   * Ausente ao vivo e nas mensagens sem data conhecida.
   */
  | { type: "partUpdate"; part: UiPart; createdAt?: number }
  /** Acrescenta texto a uma part text/reasoning em streaming. */
  | { type: "partDelta"; partID: string; messageID: string; partType: "text" | "reasoning"; delta: string }
  | { type: "permission"; request: PermissionRequest }
  | { type: "permissionResolved"; permissionID: string }
  /**
   * Falha ao responder a um pedido de permissão (T33): a extensão não
   * conseguiu enviar a resposta (sem ligação, sessão diferente da activa ou
   * erro do servidor). O webview volta a activar os botões do cartão do
   * `permissionID` (desactivados no clique) para se poder tentar outra vez,
   * e mostra `message` como aviso de erro; o pedido continua pendente.
   */
  | { type: "permissionFailed"; permissionID: string; message: string }
  /** Pergunta do agente à espera de resposta: o webview mostra o cartão (repetido = ignorado). */
  | { type: "question"; request: QuestionRequest }
  /**
   * Pergunta fechada (`question.replied`/`question.rejected`): o cartão
   * passa a resumo. `answers` presente = respondida; ausente = ignorada.
   */
  | { type: "questionResolved"; questionID: string; answers?: string[][] }
  /** A resposta à pergunta não chegou ao servidor: reactivar o cartão e mostrar o erro. */
  | { type: "questionFailed"; questionID: string; message: string }
  /** Lista completa de tarefas da sessão activa (substitui a anterior); vazia esconde a secção. */
  | { type: "todos"; todos: UiTodo[] }
  /**
   * Lista completa de ficheiros alterados pela sessão activa (T20, secção
   * "Alterações"; T37: barra do working set por cima do compositor);
   * substitui a anterior, vazia esconde a barra. Vem do evento
   * `session.diff`, do endpoint `session.diff` ao ressincronizar, e das
   * acções "Manter"/"Desfazer" (uma a uma ou todas) já aplicadas.
   */
  | { type: "fileChanges"; files: UiFileChange[] }
  /**
   * Número de comentários pendentes nos diffs desta conversa (T69):
   * `count > 0` mostra o botão "Enviar comentários (N)" na barra de
   * alterações; `0` esconde-o. Reenviado quando a vista é recriada
   * (`ready`) e quando a sessão muda.
   */
  | { type: "diffComments"; count: number }
  /**
   * Marcadores da conversa activa (T50): a lista completa dos marcadores
   * desta sessão (`{sessionID, messageID, excerpt, createdAt}`), que
   * substitui a anterior, como os `todos`/`fileChanges`. Vai no
   * `init`/ressincronização e depois de cada "Marcar" bem-sucedido; o
   * webview marca os turnos correspondentes e mantém o botão "Desmarcar".
   */
  | { type: "bookmarks"; bookmarks: UiBookmark[] }
  /**
   * Rola o chat até à mensagem indicada (T50, escolha da lista
   * `/bookmarks`): o webview encontra o bloco por `data-message-id`
   * (utilizador) ou pelo bloco do assistente com essa mensagem e destaca-o.
   * Sem bloco visível (sessão ainda a carregar), é ignorada.
   */
  | { type: "scrollToMessage"; messageID: string }
  /**
   * T63: tarefas em execução desta conversa (subagentes a correr e bash a
   * correr), fotografia completa que substitui a anterior — alimenta a
   * pílula "N tarefas" (escondida com a lista vazia) e os tempos da lista
   * do `/tasks`. Vem do histórico reposto, das parts ao vivo e do
   * temporizador de um minuto do webview (que só repinta textos).
   */
  | { type: "runningTasks"; tasks: UiRunningTask[] }
  /**
   * T63: rola o chat até ao bloco da part indicada (o "Ver" de uma tarefa
   * da lista do `/tasks`): o webview expande a linha da tool e faz scroll
   * até ela. Sem bloco visível, é ignorada.
   */
  | { type: "scrollToPart"; partID: string }
  /**
   * Resultado local do `/tools` (T39): a lista de ferramentas do modelo
   * activo, para o bloco colapsável no fim do chat. Não é uma part nem uma
   * mensagem do servidor — cada invocação acrescenta um bloco novo.
   */
  | { type: "toolsList"; list: UiToolsList }
  /** Resultado local do `/skills`: as skills carregadas, num bloco colapsável como o do `/tools`. */
  | { type: "skillsList"; list: UiSkillsList }
  /**
   * Agentes primários disponíveis e agente ativo da conversa (T52): vai no
   * `init`/chegada da lista, ao escolher na pílula e no `/agents` (que
   * confirma pelo bloco `agentsList` a seguir). `agent` é sempre um
   * primário válido (o guardado, ou o predefinido quando o guardado já não
   * existe na lista); o webview guarda a lista para pintar a pílula e o
   * menu, e usa `agent` como o agente a enviar.
   */
  | { type: "agentsChanged"; agents: UiAgentInfo[]; agent: AgentName }
  /**
   * Resultado local do `/agents` (T52): a lista completa de agentes, para o
   * bloco colapsável no fim do chat. Substitui nada: cada invocação
   * acrescenta um bloco novo, como o `/tools`.
   */
  | { type: "agentsList"; list: UiAgentsList }
  /**
   * Lista completa de mensagens em fila (T18); substitui a anterior, vazia
   * esconde a secção. `paused` (revisão T18) vem a `true` quando um erro de
   * quota ou um `session.error` parou a fila: o webview mostra "Fila pausada"
   * com o número de mensagens e os botões "Retomar fila"/"Limpar".
   */
  | { type: "queueChanged"; items: QueuedMessage[]; paused: boolean }
  /**
   * Texto e chips de um item em fila devolvidos ao compositor pelo
   * "Editar" da fila (T55): o webview repõe-os no input (o texto substitui o
   * rascunho actual; os chips voltam como chips normais). O modelo/agente do
   * item original ficam na extensão — é o compositor actual que reenvia.
   */
  | { type: "queuedEdit"; text: string; chips: ContextChip[] }
  /**
   * Texto devolvido ao compositor quando uma nota de memória rápida (`#`,
   * T66) não foi guardada (cancelamento ou falha de escrita): o webview
   * repõe `text` no input SÓ se ele ainda estiver vazio, para o texto do
   * utilizador nunca se perder nem pisar um rascunho novo.
   */
  | { type: "restoreDraft"; text: string }
  /** Tokens da última resposta contra o limite do modelo e custo acumulado da sessão (T15); substitui o anterior. */
  | { type: "contextUsage"; usage: ContextUsage }
  | { type: "chips"; chips: ContextChip[] }
  /**
   * Sugestão de contexto implícito actual (T21); substitui a anterior e
   * `null` esconde o chip esbatido. A extensão só a volta a enviar quando
   * muda (ficheiro/selecção activos, chips explícitos, ou a definição
   * `opencodeChat.implicitContext` desligada).
   */
  | { type: "implicitContext"; suggestion: ImplicitContextSuggestion | null }
  /**
   * Sugestões do menu `@` para a query pedida (caminhos relativos; o servidor dá no máximo 20 e a lista do
   * workspace para a query vazia até 50, dos quais o webview mostra os primeiros 20); o webview ignora respostas obsoletas.
   * T58: `items` traz as categorias (ficheiros, pastas, símbolos e os
   * anexos imediatos) e `files` fica como projecção dos caminhos de
   * ficheiro dos `items` para vistas antigas. Sem `items` (vista antiga a
   * falar com extensão antiga), o webview trata `files` como ficheiros.
   */
  | { type: "mentionResults"; query: string; files: string[]; items?: UiMentionItem[] }
  /**
   * Fotografia do grafo do projeto (T45): substitui a anterior, como os
   * `todos`/`contextUsage`. Vai no `init`/ressincronização e depois de
   * gerar/actualizar; com `building: true` a pílula mostra "A gerar…".
   */
  | { type: "graphChanged"; graph: UiGraphState; building?: boolean }
  /**
   * Pedido de navegação do transcript emitido pelos comandos/keybindings
   * da extensão (T49), já resolvido para a conversa visível pela
   * `ChatRuntime`: `find` abre a barra de procura da webview, `findNext`/
   * `findPrevious` avançam/recuam nos matches, e `promptPrevious`/
   * `promptNext`/`codePrevious`/`codeNext` saltam entre mensagens do
   * utilizador e blocos de código. O matching/highlighting vive todo no
   * webview (`media/chat.js`, cópia de `src/core/find.ts`); aqui só viaja o
   * comando. Nunca é um `FromWebview`: a webview não manda isto à extensão.
   */
  | { type: "navigate"; action: "find" | "findNext" | "findPrevious" | "promptPrevious" | "promptNext" | "codePrevious" | "codeNext" }
  /**
   * Fotografia dos servidores MCP do servidor (T53): substitui a anterior,
   * como os `todos`/`graphChanged`. Alimenta a pílula do compositor
   * ("MCP: 1 com erro", só quando há falhados ou a precisar de
   * autenticação). Vai no `init`/ressincronização e depois de cada acção do
   * painel `/mcp`.
   */
   | { type: "mcpChanged"; servers: UiMcpServer[]; summary: UiMcpSummary | null }
   /**
    * Barra de revisão do plano (T56): vai no `idle` de um turno Plan com
    * texto — ou já no `init`/reposição quando o último turno já é um
    * plano. `messageID` é o turno do assistente; `opened` é `true` assim
    * que o documento foi aberto (a barra passa a mostrar também "Enviar
    * feedback"). Substitui a anterior, como os `bookmarks`/`todos`; sem
    * plano (ou depois de "Rejeitar"), `null` esconde-a.
    */
   | { type: "planReview"; review: UiPlanReview | null }
  /**
   * Barra da quick chat (T60): `quick: true` mostra a barra efémera
   * ("a sessão é apagada ao fechar" + "Manter"); `false` esconde-a (depois
   * de "Manter"). Substitui a anterior, como os `bookmarks`/`todos`.
   */
   | { type: "quickChat"; quick: boolean }
   /**
    * Linha compacta genérica no chat (T62): aviso informativo ou de erro,
    * renderizada com `textContent`. Reutilizada por tarefas futuras (T65);
    * a extensão também a regista no canal de saída.
    */
   | { type: "noticeRow"; level: "info" | "warning"; text: string }
   /**
    * Cartão de pergunta lateral (T59, `/btw`): fotografia completa da
    * resposta em streaming no fork; substitui a anterior. Ausente/`null`
    * esconde o cartão (a mensagem `sideQuestion` com `card: null` fecha-o).
    */
   | { type: "sideQuestion"; card: UiSideQuestion | null }
   /**
    * Estilo de saída activo desta sessão (T70): id estável (`default`,
    * `concise`, `explanatory`, `learning`, `custom:<ficheiro>`) e rótulo
    * pt-PT já resolvido pela extensão (nome do ficheiro de estilo ou o
    * incorporado). Substitui o anterior, como os `todos`/`bookmarks`; vai
    * no `init`/ressincronização e depois de cada escolha. A pílula do
    * compositor só aparece com estilo ≠ "Padrão" (`id !== "default"`).
    */
   | { type: "outputStyleChanged"; styleID: string; label: string }
   /**
    * Linha de estado personalizada (T70): primeira linha da saída do comando
    * `opencodeChat.statusLine.command`, já limpa (ANSI fora, máx. 120
    * caracteres) pela extensão — aqui só texto. Substitui a anterior;
    * vazia/espaços escondem a linha na barra do compositor.
    */
   | { type: "statusLine"; text: string }
  /**
   * Dictation state (T71), from the extension only: the microphone
   * button's `aria-pressed`/title come from here, never from a
   * webview guess. `error` (pt-PT) is the failure that stopped the
   * dictation, shown in the chat by the webview.
   */
  | { type: "dictationState"; recording: boolean; error?: string }
  // T73: proxy alias data for the composer model pill (real model behind
  // each alias). `modelID` is "provider/alias", only for models in the
  // model list; `detail` is the same text as the picker detail. Replaces
  // the previous list; an empty list clears it. No key, no URL.
  | { type: "modelAliases"; aliases: { modelID: string; model: string | null; detail: string }[] }
  /**
   * Dictated text finished (T71): the webview inserts it at the
   * composer caret (never replacing, never sending automatically).
   * The extension validates nothing here — the webview only ever
   * receives this message, it never sends dictated text back.
   */
  | { type: "dictatedText"; text: string }
  /** The chat view has the focus again (T71): put the caret in the composer. */
  | { type: "focusComposer" }
   | { type: "error"; message: string }
