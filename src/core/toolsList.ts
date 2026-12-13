/**
 * Lógica pura da lista de ferramentas do `/tools` (T39, sem imports de
 * `vscode`, testável em Node): converte a resposta de `GET
 * /experimental/tool` do SDK v1 (`tool.list`, itens `{id, description,
 * parameters}`, com `parameters` desconhecido nos tipos) na lista da UI —
 * primeira frase da descrição, descrição completa limpa e nomes dos
 * parâmetros — e anota, por tool, o efeito do modo/agente actuais.
 *
 * A classificação de permissões lê o `config.permission` do servidor
 * (resposta de `client.config.get()`, SDK v1, passada em `config`): só
 * `edit`, `bash` e `webfetch` são chaves de permissão — as tools sem chave
 * (`read`, `glob`, `grep`, `list`, `todowrite`, `task`, `skill`, `question`,
 * …) nunca levantam um pedido e são `free`. O valor do agente activo
 * (`config.agent.<nome>.permission`) ganha ao global (`config.permission`);
 * valor em falta ou inválido cai para o seguinte e, no fim, para a omissão
 * do OpenCode 1.19.6 confirmada no servidor real (sonda `--tools`:
 * `config.get()` sem `permission` nem agentes, e as regras resolvidas dos
 * agentes com `*` = `allow` no `build` e `edit` = `deny` no `plan`; o
 * cenário base do e2e, sem config forçada, cria ficheiros sem nenhum pedido
 * de permissão): `allow` para as três chaves, excepto a `edit` do agente
 * `plan`, que é `deny` — salvo se a config do servidor disser outra coisa.
 * Por cima do valor, `acceptEdits` só auto-aprova um `ask` da chave `edit`
 * (a regra `autoReply` de `src/core/permissions.ts`, aqui duplicada sem
 * import de valor entre módulos do núcleo — ver a nota em `slash.ts`; os
 * testes conferem a equivalência). `bash` com mapa por comando na config
 * é `pattern` ("depende do comando"), em qualquer modo.
 *
 * Entradas tolerantes, como nas restantes regras do núcleo: campos em falta
 * ou de outro tipo contam como ausentes e nada lança. A pseudo-tool interna
 * `invalid` do servidor sai sempre da lista (e da contagem `N`). Sem tools com
 * descrição (lista vazia ou inválida), `buildToolsList` cai para os ids de
 * `GET /experimental/tool/ids` (`tool.ids`): nomes sem descrição nem
 * parâmetros.
 */
import type {
  AgentName,
  PermissionMode,
  ToolPermissionEffect,
  UiToolInfo,
  UiToolsList,
} from "../protocol"

const DESCRIPTION_MAX = 8000
const SUMMARY_MAX = 160
const PARAMETERS_MAX = 40

/** Tools de edição (as mesmas de `toolSummary.ts`): negadas no agente `plan`, permissão `edit`. */
const EDIT_TOOL_NAMES: ReadonlySet<string> = new Set([
  "edit",
  "write",
  "patch",
  "apply_patch",
  "applypatch",
  "multiedit",
])

// ---------- utilitários tolerantes ----------

function asRecord(v: unknown): Record<string, unknown> | undefined {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined
}

function textField(rec: Record<string, unknown>, key: string): string | undefined {
  const v = rec[key]
  return typeof v === "string" && v.trim() !== "" ? v.trim() : undefined
}

function cleanName(v: unknown): string {
  return typeof v === "string" ? v.trim() : ""
}

/** Chave normalizada de uma tool (caixa/espaços/`-` ignorados), como em `toolSummary.ts`. */
function toolKey(tool: unknown): string {
  return typeof tool === "string" ? tool.trim().toLowerCase().replace(/[\s-]+/g, "_") : ""
}

function asAgent(v: unknown): AgentName {
  // T52: qualquer nome de agente primário é válido (texto aparado e não
  // vazio, tal como `normalizeAgentName` em `core/agents.ts`); vazio ou de
  // outro tipo conta como o predefinido `build`.
  return typeof v === "string" && v.trim() !== "" ? v.trim() : "build"
}

function asMode(v: unknown): PermissionMode {
  return v === "acceptEdits" || v === "auto" || v === "plan" ? v : "ask"
}

// ---------- descrição ----------

/**
 * Descrição completa limpa para o detalhe expandido: aparada, com espaços
 * repetidos dentro de cada linha colapsados (os parágrafos ficam), sem
 * linhas em branco repetidas e truncada às `DESCRIPTION_MAX` com reticências.
 * Não-string ou vazia vale `""`.
 */
export function cleanToolDescription(value: unknown): string {
  if (typeof value !== "string") return ""
  const lines = value.replace(/\r\n?/g, "\n").split("\n")
  const cleaned: string[] = []
  for (const raw of lines) {
    const line = raw.replace(/[ \t]+/g, " ").trim()
    if (line === "") {
      if (cleaned.length > 0 && cleaned[cleaned.length - 1] !== "") cleaned.push("")
      continue
    }
    cleaned.push(line)
  }
  while (cleaned.length > 0 && cleaned[cleaned.length - 1] === "") cleaned.pop()
  const text = cleaned.join("\n")
  return text.length > DESCRIPTION_MAX ? text.slice(0, DESCRIPTION_MAX) + "…" : text
}

/**
 * Primeira frase de um texto (a descrição de uma tool): linhas de título e
 * o marcador de lista inicial saem, espaços colapsados numa linha, até ao
 * primeiro `.`/`!`/`?` seguido de espaço ou do fim; sem terminador, o texto
 * todo. Trunca a `SUMMARY_MAX` com reticências. Não-string ou vazia vale `""`.
 */
export function firstSentence(value: unknown): string {
  if (typeof value !== "string") return ""
  // Linhas de título à cabeça (`## …`, observadas em descrições de tools) não
  // são a primeira frase: a frase começa na primeira linha de conteúdo.
  const lines = value
    .split(/\r\n?|\n/)
    .map((line) => line.trim())
    .filter((line) => line !== "")
  while (lines.length > 0 && lines[0].startsWith("#")) lines.shift()
  // O marcador de lista inicial (`- …`, nas descrições em bullets do servidor
  // real) também sai, para o resumo começar no texto.
  const text = lines.join(" ").replace(/\s+/g, " ").replace(/^(?:[-*•·]\s+)+/, "")
  if (!text) return ""
  const m = /^[^.!?]*[.!?](?=\s|$)/.exec(text)
  const sentence = m ? m[0] : text
  return sentence.length > SUMMARY_MAX ? sentence.slice(0, SUMMARY_MAX) + "…" : sentence
}

// ---------- parâmetros ----------

function parameterNamesFromRecord(rec: Record<string, unknown>): string[] {
  const properties = asRecord(rec.properties)
  if (properties) return Object.keys(properties)
  // Forma de mapa directo nome -> esquema (sem `type` de esquema JSON à
  // volta): as chaves são os nomes, excepto as chaves de esquema.
  if (typeof rec.type === "string") return []
  return Object.keys(rec).filter((k) => !k.startsWith("$"))
}

/**
 * Nomes dos parâmetros de uma tool a partir do esquema desconhecido de
 * `tool.list`: as chaves de `properties` de um esquema JSON, por ordem;
 * um mapa directo nome -> esquema vale pelas suas chaves (sem chaves `$…`);
 * uma lista de nomes ou de registos com `name` vale por esses nomes. Uma
 * string com JSON analisável é tentada primeiro. Forma irreconhecível,
 * vazia ou inválida vale lista vazia.
 */
export function toolParameterNames(parameters: unknown): string[] {
  let value: unknown = parameters
  if (typeof value === "string" && value.trim() !== "") {
    try {
      value = JSON.parse(value)
    } catch {
      return []
    }
  }
  const names: string[] = []
  const seen = new Set<string>()
  const push = (raw: unknown) => {
    const name = cleanName(raw)
    if (!name || seen.has(name) || names.length >= PARAMETERS_MAX) return
    seen.add(name)
    names.push(name)
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      const rec = asRecord(item)
      push(rec ? textField(rec, "name") : item)
    }
    return names
  }
  const rec = asRecord(value)
  if (!rec) return []
  for (const name of parameterNamesFromRecord(rec)) push(name)
  return names
}

// ---------- permissões por tool ----------

/** Verdadeiro para as tools de edição (`edit`, `write`, `patch`, …), sem caixa nem espaços à volta. */
export function isEditTool(tool: unknown): boolean {
  return EDIT_TOOL_NAMES.has(toolKey(tool))
}

/** Chaves de permissão do servidor (SDK v1 `Config.permission`): só estas três levantam pedidos. */
export type ToolPermissionKey = "edit" | "bash" | "webfetch"

/**
 * Chave de permissão de uma tool: as de edição partilham `edit`;
 * `bash` -> `bash`, `webfetch` -> `webfetch`; tudo o resto (`read`,
 * `glob`, `grep`, `list`, `todowrite`, `task`, `skill`, `question`, …)
 * não tem chave (`undefined`) e nunca levanta um pedido de permissão.
 */
export function permissionKeyForTool(tool: unknown): ToolPermissionKey | undefined {
  const key = toolKey(tool)
  if (!key) return undefined
  if (EDIT_TOOL_NAMES.has(key)) return "edit"
  if (key === "bash") return "bash"
  if (key === "webfetch") return "webfetch"
  return undefined
}

/** A pseudo-tool interna `invalid` do servidor ("Do not use"): nunca entra na lista nem na contagem. */
function isInvalidPseudoTool(tool: unknown): boolean {
  return toolKey(tool) === "invalid"
}

/** Valor de permissão efectivo já normalizado; `pattern` é o mapa por comando da `bash`. */
type EffectivePermission = "allow" | "ask" | "deny" | "pattern"

/**
 * Valor de uma chave num registo `permission` da config: `allow`/`ask`/
 * `deny` (sem caixa nem espaços à volta) ou, só para a `bash`, um mapa por
 * comando (um objecto) que vale `pattern`.
 * Ausente, de outro tipo ou com outro texto conta como ausente (`undefined`),
 * para quem chama cair para o nível seguinte (agente -> global -> omissão).
 */
function permissionValueOf(record: Record<string, unknown> | undefined, key: ToolPermissionKey): EffectivePermission | undefined {
  if (!record || !Object.prototype.hasOwnProperty.call(record, key)) return undefined
  const raw = record[key]
  if (typeof raw === "string") {
    const v = raw.trim().toLowerCase()
    return v === "allow" || v === "ask" || v === "deny" ? v : undefined
  }
  if (key === "bash" && asRecord(raw)) return "pattern"
  return undefined
}

/**
 * Valor efectivo de uma chave na config do servidor (crua, desconhecida nos
 * tipos além da forma SDK v1 `Config`): o `config.agent.<agente>.permission`
 * do agente em uso (já resolvido para `plan` quando o modo é `plan`) ganha
 * ao `config.permission` global; sem valor válido em nenhum dos dois, vale
 * a omissão do OpenCode 1.19.6 confirmada no servidor real — `allow`, excepto
 * a `edit` no contexto `plan`, que é `deny` (ver a nota no cabeçalho).
 *
 * Exportada para o resumo por agente do `/agents` (T52, `core/agents.ts`):
 * o valor resolvido de uma chave para um agente concreto, com a mesma
 * cascata agente -> global -> omissão.
 */
export function effectivePermissionValue(
  key: ToolPermissionKey,
  agent: AgentName,
  isPlan: boolean,
  config: unknown,
): EffectivePermission {
  return effectivePermission(key, agent, isPlan, config)
}
function effectivePermission(
  key: ToolPermissionKey,
  agent: AgentName,
  isPlan: boolean,
  config: unknown,
): EffectivePermission {
  const cfg = asRecord(config)
  const agentPermission = asRecord(asRecord(asRecord(cfg?.agent)?.[agent])?.permission)
  const fromAgent = permissionValueOf(agentPermission, key)
  if (fromAgent !== undefined) return fromAgent
  const fromGlobal = permissionValueOf(asRecord(cfg?.permission), key)
  if (fromGlobal !== undefined) return fromGlobal
  return key === "edit" && isPlan ? "deny" : "allow"
}

/**
 * Efeito do modo/agente/config actuais sobre uma tool (T39): sem chave de
 * permissão é sempre `free`; com chave, manda o valor efectivo na config
 * do servidor (ver `effectivePermission`) — `allow` -> `free`, `deny` ->
 * `deny`, mapa por comando da `bash` -> `pattern`, e `ask` -> `auto` só
 * quando o modo auto-aprova a chave `edit` em `acceptEdits` (`autoReply`
 * de T14: `bash`/`webfetch` nunca), senão `ask`. Agente/modo desconhecidos
 * contam como `build`/`ask`; o contexto `plan` é o agente `plan` ou o modo
 * `plan` (a vista já traduz o modo `plan` para o agente `plan`). Desde o
 * T52 qualquer agente primário passou a ser válido (`AgentName` é texto
 * livre): a config `config.agent.<agente>.permission` desse agente ganha
 * ao global tal como a do `build`, e o contexto `plan` continua a ser só o
 * agente `plan` ou o modo `plan`.
 */
export function toolPermissionEffect(
  tool: unknown,
  mode: unknown,
  agent: unknown,
  config?: unknown,
): ToolPermissionEffect {
  const key = permissionKeyForTool(tool)
  if (!key) return "free"
  const m = asMode(mode)
  const a = asAgent(agent)
  const isPlan = a === "plan" || m === "plan"
  const value = effectivePermission(key, isPlan ? "plan" : a, isPlan, config)
  if (value === "pattern") return "pattern"
  if (value === "deny") return "deny"
  if (value === "allow") return "free"
  return (m === "acceptEdits" && key === "edit") || m === "auto" ? "auto" : "ask"
}

/** Rótulo curto em português de Portugal de cada efeito, para a linha da tool. */
export function toolPermissionEffectLabel(effect: unknown): string {
  switch (effect) {
    case "free":
      return "livre"
    case "auto":
      return "automática"
    case "pattern":
      return "depende do comando"
    case "deny":
      return "negada"
    default:
      return "pergunta"
  }
}

// ---------- cabeçalho e resumo ----------

/**
 * Cabeçalho do bloco (`Tools · <modelo> · N`); sem modelo conhecido,
 * `Tools · N`. A pseudo-tool `invalid` nunca conta para `N`.
 */
export function toolsListHeader(list: { modelID?: unknown; tools?: readonly unknown[] } | null | undefined): string {
  const modelID = cleanName(list?.modelID)
  const items = Array.isArray(list?.tools) ? list.tools : []
  const n = items.filter((tool) => {
    if (typeof tool === "string") return !isInvalidPseudoTool(tool)
    const rec = asRecord(tool)
    return !(rec && isInvalidPseudoTool(rec.name ?? rec.id))
  }).length
  return modelID ? `Tools · ${modelID} · ${n}` : `Tools · ${n}`
}

/**
 * Resumo de uma linha das permissões da lista (pt-PT), só com os grupos não
 * vazios, nesta ordem: as livres pela contagem, e nomeadas as que perguntam,
 * as automáticas, as negadas e as que dependem do comando — ex.: `Livres: 8
 * · Perguntam: bash, webfetch · Automáticas: edit, write`. A pseudo-tool
 * `invalid` sai do resumo. Lista vazia ou inválida diz que não há ferramentas.
 */
export function formatToolsPermissionSummary(
  tools: readonly { name?: unknown; permission?: unknown }[] | null | undefined,
): string {
  if (!Array.isArray(tools) || tools.length === 0) return "Nenhuma ferramenta disponível para este modelo."
  const ask: string[] = []
  const auto: string[] = []
  const deny: string[] = []
  const pattern: string[] = []
  let free = 0
  for (const tool of tools) {
    const name = cleanName(tool?.name)
    if (!name || isInvalidPseudoTool(name)) continue
    if (tool?.permission === "free") free++
    else if (tool?.permission === "auto") auto.push(name)
    else if (tool?.permission === "deny") deny.push(name)
    else if (tool?.permission === "pattern") pattern.push(name)
    else ask.push(name)
  }
  const bits: string[] = []
  if (free > 0) bits.push("Livres: " + String(free))
  if (ask.length > 0) bits.push("Perguntam: " + ask.join(", "))
  if (auto.length > 0) bits.push("Automáticas: " + auto.join(", "))
  if (deny.length > 0) bits.push("Negadas: " + deny.join(", "))
  if (pattern.length > 0) bits.push("Depende do comando: " + pattern.join(", "))
  return bits.length > 0 ? bits.join(" · ") : "Nenhuma ferramenta disponível para este modelo."
}

// ---------- construção da lista ----------

/** Entrada de `buildToolsList`: as respostas cruas dos dois endpoints e o contexto actual. */
export interface BuildToolsListInput {
  /** `"provider/modelo"` consultado; vazio ou inválido fica `""`. */
  modelID?: unknown
  agent?: unknown
  mode?: unknown
  /** Resposta de `tool.list` (`GET /experimental/tool`), se houver. */
  tools?: unknown
  /** Resposta de `tool.ids` (`GET /experimental/tool/ids`), para a reserva. */
  ids?: unknown
  /**
   * Resposta de `config.get()` (`GET /config`, SDK v1 `Config`): de onde sai
   * o `permission` efectivo de cada tool (agente activo ganha ao global).
   * Em falta ou inválida, valem as omissões do servidor (ver o cabeçalho).
   */
  config?: unknown
}

/**
 * Constrói a lista da UI do `/tools` a partir das respostas cruas: uma
 * entrada por tool com nome utilizável (a primeira de cada nome repetido,
 * sem a pseudo-tool `invalid`), na ordem do servidor — `summary` é a
 * primeira frase de `description`, `parameters` os nomes do esquema e
 * `permission` o efeito do modo/agente/config actuais.
 * Sem nenhuma tool válida da lista, cai para os `ids` (nomes sem descrição
 * nem parâmetros). Nada lança com entradas estranhas.
 */
export function buildToolsList(input: BuildToolsListInput): UiToolsList {
  const agent = asAgent(input?.agent)
  const mode = asMode(input?.mode)
  const tools: UiToolInfo[] = []
  const seen = new Set<string>()
  if (Array.isArray(input?.tools)) {
    for (const item of input.tools) {
      const rec = asRecord(item)
      if (!rec) continue
      const name = textField(rec, "id") ?? textField(rec, "name")
      if (!name || isInvalidPseudoTool(name) || seen.has(name)) continue
      seen.add(name)
      const description = cleanToolDescription(rec.description)
      tools.push({
        name,
        summary: firstSentence(description),
        description,
        parameters: toolParameterNames(rec.parameters),
        permission: toolPermissionEffect(name, mode, agent, input?.config),
      })
    }
  }
  if (tools.length === 0 && Array.isArray(input?.ids)) {
    for (const item of input.ids) {
      const name = cleanName(item)
      if (!name || isInvalidPseudoTool(name) || seen.has(name)) continue
      seen.add(name)
      tools.push({
        name,
        summary: "",
        description: "",
        parameters: [],
        permission: toolPermissionEffect(name, mode, agent, input?.config),
      })
    }
  }
  return {
    modelID: cleanName(input?.modelID),
    agent,
    mode,
    summary: formatToolsPermissionSummary(tools),
    tools,
  }
}
