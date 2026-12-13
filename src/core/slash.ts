/**
 * Lógica pura dos slash commands (sem imports de `vscode`, testável em Node):
 * parsing de `/comando argumentos`, catálogo de comandos incorporados,
 * conversão dos comandos do projeto vindos de `GET /command` do SDK v1,
 * filtragem do menu e auxiliares do `/undo`/`/redo` e dos checkpoints (T17):
 * última mensagem do utilizador, mensagens visíveis antes de um revert,
 * confirmação de uma mensagem do utilizador e ponto de retorno da sessão.
 *
 * Só importa tipos do protocolo: um import de valor sem extensão não
 * resolveria quando o Node corre os testes `.ts` como ESM.
 */
import type { ModelOption, SlashCommandOption } from "../protocol"

/** O que um slash command faz: um incorporado, um comando do projeto ou nenhum reconhecido. */
export type SlashKind =
  | "new"
  | "sessions"
  | "compact"
  | "model"
  | "effort"
  | "plan"
  | "build"
  | "tools"
  | "agents"
  | "skills"
  | "undo"
  | "redo"
  | "init"
  | "fork"
  | "rename"
  | "copy"
  | "export"
  | "bookmarks"
  | "mcp"
  | "hooks"
  | "memory"
  | "review-plan"
  | "btw" // T59: side question
  // T63: /tasks lists running subagents and bash tools (local only).
  | "tasks"
  | "output-style"
  | "permissions"
  | "plugins"
  | "command"
  | "unknown"

/** Resultado de `parseSlash`: nome tal como foi escrito (sem `/`), resto da linha e espécie. */
export interface ParsedSlash {
  name: string
  args: string
  kind: SlashKind
}

/** Nome (minúsculas, sem `/`) -> espécie, para os comandos incorporados. */
const BUILTIN_KINDS: Record<string, SlashKind> = {
  new: "new",
  sessions: "sessions",
  compact: "compact",
  model: "model",
  effort: "effort",
  plan: "plan",
  build: "build",
  tools: "tools",
  agents: "agents",
  skills: "skills",
  undo: "undo",
  redo: "redo",
  init: "init",
  fork: "fork",
  rename: "rename",
  copy: "copy",
  export: "export",
  bookmarks: "bookmarks",
  mcp: "mcp",
  hooks: "hooks",
  memory: "memory",
  "review-plan": "review-plan",
  btw: "btw", // T59: side question
  // T63
  tasks: "tasks",
  "output-style": "output-style",
  permissions: "permissions",
  plugins: "plugins",
}

/** Comandos incorporados do menu, por esta ordem (o `/model` abre o seletor; `/plan`/`/build` mudam o agente). */
export const BUILTIN_SLASH_COMMANDS: readonly SlashCommandOption[] = [
  { name: "new", description: "Nova sessão", source: "builtin" },
  { name: "sessions", description: "Listar sessões", source: "builtin" },
  { name: "compact", description: "Resumir a sessão (compactar contexto)", source: "builtin" },
  { name: "model", description: "Escolher o modelo", source: "builtin" },
  { name: "effort", description: "Escolher o esforço (variante) do modelo", source: "builtin" },
  { name: "plan", description: "Mudar para o agente plan", source: "builtin" },
  { name: "build", description: "Mudar para o agente build", source: "builtin" },
  { name: "tools", description: "Listar as ferramentas do modelo", source: "builtin" },
  { name: "agents", description: "Listar os agentes configurados", source: "builtin" },
  { name: "skills", description: "Listar as skills carregadas", source: "builtin" },
  { name: "undo", description: "Desfazer a última mensagem", source: "builtin" },
  { name: "redo", description: "Refazer a última mensagem desfeita", source: "builtin" },
  { name: "init", description: "Criar ou atualizar o AGENTS.md", source: "builtin" },
  { name: "fork", description: "Ramificar a sessão", source: "builtin" },
  { name: "rename", description: "Mudar o nome da sessão", source: "builtin" },
  { name: "copy", description: "Copiar a última resposta", source: "builtin" },
  { name: "export", description: "Exportar a conversa", source: "builtin" },
  { name: "bookmarks", description: "Ver respostas marcadas", source: "builtin" },
  { name: "mcp", description: "Gerir servidores MCP", source: "builtin" },
  { name: "hooks", description: "Ver hooks do ciclo de vida", source: "builtin" },
  { name: "memory", description: "Memória e regras do projeto", source: "builtin" },
  { name: "review-plan", description: "Rever plano", source: "builtin" },
  // T59: side question (fork + plan agent, card above the composer)
  { name: "btw", description: "Pergunta lateral sem entrar na conversa", source: "builtin" },
  // T63
  { name: "tasks", description: "Tarefas em execução", source: "builtin" },
  { name: "output-style", description: "Escolher o estilo de saída", source: "builtin" },
  { name: "permissions", description: "Regras de permissão do projeto", source: "builtin" },
  { name: "plugins", description: "Gerir plugins do projeto", source: "builtin" },
]

const PROJECT_DESCRIPTION_FALLBACK = "Comando do projeto"
const DESCRIPTION_MAX = 120

/** Espécie de um nome incorporado (sem `/`, qualquer caixa) ou `undefined` se não for incorporado. */
export function builtinSlashKind(name: string): SlashKind | undefined {
  return BUILTIN_KINDS[name.trim().replace(/^\//, "").toLowerCase()]
}

/**
 * Analisa um texto de slash command: só conta quando começa por `/` (sem
 * espaços à frente). O nome é a primeira palavra, tal como foi escrita; os
 * argumentos são o resto da linha, com as pontas aparadas (o interior fica
 * como está). Sem nome (`"/"`) a espécie é `"unknown"`; um nome que não seja
 * incorporado é `"command"` — quem chama confirma contra os comandos do
 * projeto, porque o parser não conhece essa lista. A caixa do nome não
 * importa para os incorporados (`"/NEW"` é `new`).
 */
export function parseSlash(text: string): ParsedSlash | undefined {
  if (!text.startsWith("/")) return undefined
  const m = /^\/([^\s]*)(?:\s+([\s\S]*))?$/.exec(text)
  if (!m) return undefined
  const name = m[1]
  const args = (m[2] ?? "").trim()
  const builtin = builtinSlashKind(name)
  const kind: SlashKind = builtin ?? (name === "" ? "unknown" : "command")
  return { name, args, kind }
}

/**
 * Fragmento que o utilizador está a escrever para o menu, ou `undefined`
 * quando o menu deve estar fechado: só enquanto o texto é uma única palavra
 * começada por `/` (um espaço — argumentos a começar — fecha o menu).
 * `"/"` devolve `""` (menu aberto com todos os comandos).
 */
export function slashMenuQuery(text: string): string | undefined {
  if (!text.startsWith("/") || /\s/.test(text)) return undefined
  return text.slice(1)
}

/** Minúsculas sem diacríticos, para filtrar "sessoes" sobre "sessões". */
function fold(s: string): string {
  return s.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase()
}

function asRecord(v: unknown): Record<string, unknown> | undefined {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined
}

/** Nome limpo de um comando: sem espaços nas pontas nem `/` inicial; vazio se não for utilizável. */
function cleanName(v: unknown): string {
  if (typeof v !== "string") return ""
  return v.trim().replace(/^\//, "").trim()
}

function cleanDescription(v: unknown): string {
  if (typeof v !== "string") return PROJECT_DESCRIPTION_FALLBACK
  const cleaned = v.trim().replace(/\s+/g, " ")
  if (!cleaned) return PROJECT_DESCRIPTION_FALLBACK
  return cleaned.length > DESCRIPTION_MAX ? cleaned.slice(0, DESCRIPTION_MAX) + "…" : cleaned
}

/**
 * Converte a lista de `GET /command` (`{name, description?, template, …}` do
 * SDK v1) em opções do projeto: descarta entradas sem nome utilizável e as
 * que colidem com um incorporado (o incorporado ganha — é ele que o parser
 * reconhece), fica com a primeira de cada nome repetido (caixa ignorada) e
 * ordena por nome. Entrada que não seja uma lista vale por lista vazia.
 */
export function toProjectSlashCommands(raw: unknown): SlashCommandOption[] {
  if (!Array.isArray(raw)) return []
  const seen = new Set<string>()
  const out: SlashCommandOption[] = []
  for (const item of raw) {
    const rec = asRecord(item)
    const name = rec ? cleanName(rec.name) : ""
    if (!name) continue
    const key = name.toLowerCase()
    if (BUILTIN_KINDS[key] !== undefined || seen.has(key)) continue
    seen.add(key)
    out.push({ name, description: cleanDescription(rec?.description), source: "project" })
  }
  return out.sort((a, b) => a.name.localeCompare(b.name, "pt-PT"))
}

/**
 * Lista completa do menu: incorporados primeiro (na ordem do catálogo), depois
 * os do projeto já convertidos — sem duplicar nomes de incorporados nem
 * repetidos, por ordem de nome. Devolve objectos novos, nunca os de entrada.
 */
export function slashCommandOptions(project: readonly SlashCommandOption[]): SlashCommandOption[] {
  const builtinNames = new Set(BUILTIN_SLASH_COMMANDS.map((c) => c.name.toLowerCase()))
  const seen = new Set<string>()
  const extra: SlashCommandOption[] = []
  for (const item of project) {
    const name = cleanName(item?.name)
    if (!name) continue
    const key = name.toLowerCase()
    if (builtinNames.has(key) || seen.has(key)) continue
    seen.add(key)
    extra.push({ name, description: cleanDescription(item.description), source: "project" })
  }
  extra.sort((a, b) => a.name.localeCompare(b.name, "pt-PT"))
  return [...BUILTIN_SLASH_COMMANDS.map((c) => ({ ...c })), ...extra]
}

/**
 * Filtra o menu pelo fragmento escrito (sem `/`): primeiro os nomes com esse
 * prefixo; se nenhum começa assim, os nomes ou descrições que o contêm
 * algures — tudo sem caixa nem diacríticos. O primeiro nível evita que
 * "sess" também traga os comandos cuja descrição menciona "sessão".
 * Fragmento vazio devolve a lista toda, por esta ordem.
 */
export function filterSlashCommands(
  commands: readonly SlashCommandOption[],
  query: string,
): SlashCommandOption[] {
  const q = fold(query.trim().replace(/^\//, ""))
  if (!q) return [...commands]
  const byPrefix = commands.filter((c) => fold(c.name).startsWith(q))
  if (byPrefix.length > 0) return byPrefix
  return commands.filter((c) => fold(c.name).includes(q) || fold(c.description).includes(q))
}

/**
 * Última mensagem do utilizador de um histórico já convertido (as do
 * assistente não trazem `id` nesse formato), ou `undefined` se não houver
 * nenhuma. É o alvo do `/undo`.
 */
export function lastUserMessageID(
  messages: readonly { role: string; id?: string }[],
): string | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]
    if (m.role === "user" && m.id) return m.id
  }
  return undefined
}

/**
 * `true` se `messageID` é de uma mensagem do utilizador desta lista já
 * convertida. É a guarda do "Voltar a este ponto" (T17): o webview só manda
 * o id que viu na mensagem, e ids que o servidor não conhece nessa sessão —
 * por exemplo o UUID provisório de uma bolha que ainda não foi associada
 * ao id real (ou de uma invocação de slash, que nunca o é), que nunca
 * chega ao histórico com esse id — não podem ir para o `session.revert`.
 * Id do assistente, id vazio e lista vazia valem `false`.
 */
/**
 * Última mensagem do assistente de um histórico já convertido (T50): o alvo
 * do `/copy` e do "Marcar" sem mensagem indicada. As do utilizador não
 * trazem `parts` nesse formato; sem nenhuma, devolve `undefined`.
 */
export function lastAssistantMessageID(
  messages: readonly { role: string; parts?: readonly { messageID?: string }[] }[],
): string | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]
    if (m.role !== "assistant") continue
    for (const p of m.parts ?? []) {
      if (p && typeof p.messageID === "string" && p.messageID !== "") return p.messageID
    }
  }
  return undefined
}

/**
 * `true` se `messageID` é de uma mensagem do assistente desta lista já
 * convertida (T50): a guarda do "Copiar"/"Marcar" de um turno. Id do
 * utilizador, id vazio e lista vazia valem `false`.
 */
export function hasAssistantMessage(
  messages: readonly { role: string; parts?: readonly { messageID?: string }[] }[],
  messageID: string,
): boolean {
  if (!messageID) return false
  return messages.some(
    (m) =>
      m.role === "assistant" &&
      (m.parts ?? []).some((p) => p && p.messageID === messageID),
  )
}

export function hasUserMessage(
  messages: readonly { role: string; id?: string }[],
  messageID: string,
): boolean {
  if (!messageID) return false
  return messages.some((m) => m.role === "user" && m.id === messageID)
}

/**
 * Ponto de retorno de uma sessão do servidor (`Session.revert.messageID` do
 * SDK v1): a partir desta mensagem a sessão está revertida e um
 * `session.unrevert` repõe tudo. Devolve `undefined` sem revert ou com forma
 * inesperada. É a mesma leitura que o corte do histórico (`sliceBeforeRevert`)
 * faz e que alimenta o botão "Refazer" (T17).
 */
export function revertMessageIDOf(session: unknown): string | undefined {
  const revert = asRecord(session)?.revert
  const rec = asRecord(revert)
  const id = rec?.messageID
  return typeof id === "string" && id !== "" ? id : undefined
}

/**
 * Mensagens visíveis antes de um revert: tudo antes da primeira com o
 * `revert.messageID` da sessão (essa e as seguintes estão desfeitas; o
 * `/redo` repõe-as todas ao limpar o revert). Sem revert, ou se a mensagem
 * não estiver na lista, devolve a lista toda. Procura por posição, não
 * compara ids como texto. Não mexe na lista de entrada.
 */
export function sliceBeforeRevert<T>(
  items: readonly T[],
  revertMessageID: string | undefined,
  idOf: (item: T) => string,
): T[] {
  if (!revertMessageID) return [...items]
  const idx = items.findIndex((item) => idOf(item) === revertMessageID)
  return idx < 0 ? [...items] : items.slice(0, idx)
}

/**
 * ID de mensagem no formato que o servidor aceita no `session.init`:
 * `"msg_"` + 26 caracteres alfanuméricos (a forma dos IDs reais, ex.:
 * `msg_00000000000000000000000000`). Um UUID puro é rejeitado com
 * `Expected a string starting with "msg"` (confirmado no servidor real
 * pelo cenário slash do e2e). A partir de um UUID: os primeiros 26
 * caracteres alfanuméricos dele, sem os traços.
 */
export function toServerMessageID(uuid: string): string {
  return `msg_${uuid.replace(/[^0-9a-zA-Z]/g, "").slice(0, 26)}`
}

/**
 * Modelo de `/model <texto>`: exato por `modelID` ou rótulo primeiro, depois
 * por inclusão nos dois (caixa e diacríticos ignorados). `undefined` se
 * nenhum modelo corresponder — ou se o texto vier vazio.
 */
export function findModelOption(
  models: readonly ModelOption[],
  query: string,
): ModelOption | undefined {
  const q = fold(query.trim())
  if (!q) return undefined
  return (
    models.find((m) => fold(m.modelID) === q) ??
    models.find((m) => fold(m.label) === q) ??
    models.find((m) => fold(m.modelID).includes(q) || fold(m.label).includes(q))
  )
}
