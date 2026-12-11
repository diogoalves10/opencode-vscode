/**
 * Lógica pura dos agentes configurados do servidor (T52, sem imports de
 * `vscode`, testável em Node): conversão da resposta de `client.app.agents()`
 * (SDK v1 `GET /agent`, itens `Agent`) na lista da pílula do agente e do
 * bloco `/agents`, resolução do agente activo (guardado na conversa vs.
 * predefinido vs. `build`), parsing mínimo do frontmatter dos ficheiros
 * `.opencode/agent/*.md` do projeto (para saber quais são subagentes na
 * config de arranque, antes de o servidor responder) e o modelo do ficheiro
 * novo do "Criar agente…".
 *
 * A forma real do servidor 1.19.6 (sonda T52, `harness/.tmp/probe-T52/`):
 * `GET /agent` devolve a lista resolvida com `{name, mode, description?,
 * model?: {providerID, modelID}, permission: [{permission, pattern,
 * action}], tools?, builtIn?}` — a `permission` vem como LISTA de regras
 * (não o registo dos tipos do SDK v1, que declara `tools`/`builtIn` mas não
 * a lista); `tools`/`builtIn` vêm omitidos quando não aplicam. Nada aqui
 * lança com entradas estranhas: campos em falta ou de outro tipo contam
 * como ausentes.
 *
 * O resumo de permissões por agente (`permissionSummaryForAgent`) reutiliza
 * a cascata do `/tools` (`effectivePermissionValue` de `src/core/toolsList.ts`,
 * importada aqui com extensão explícita como os restantes imports de valor
 * entre módulos do núcleo) aplicada às três chaves de permissão, mais as
 * regras resolvidas da lista `permission` do próprio agente quando a forma
 * é a lista do servidor real (a última regra `*`/`permission` ganha).
 */
import type { AgentName, UiAgentInfo, UiAgentsList } from "../protocol"
import { effectivePermissionValue, type ToolPermissionKey } from "./toolsList.ts"

const DESCRIPTION_MAX = 400
const NAME_MAX = 64

/** Nome limpo de um agente: texto aparado e não vazio; o resto vale `undefined`. */
export function normalizeAgentName(value: unknown): AgentName | undefined {
  if (typeof value !== "string") return undefined
  const name = value.trim()
  return name !== "" ? name : undefined
}

/** Agente predefinido válido: o texto aparado, ou `build` quando não for utilizável. */
export function defaultAgentName(value: unknown): AgentName {
  return normalizeAgentName(value) ?? "build"
}

function asRecord(v: unknown): Record<string, unknown> | undefined {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined
}

function textField(rec: Record<string, unknown>, key: string): string | undefined {
  const v = rec[key]
  return typeof v === "string" && v.trim() !== "" ? v.trim() : undefined
}

function cleanDescription(v: unknown): string {
  if (typeof v !== "string") return ""
  const s = v.trim().replace(/\s+/g, " ")
  return s.length > DESCRIPTION_MAX ? s.slice(0, DESCRIPTION_MAX) + "…" : s
}

/** Modo de um agente: `primary`/`subagent`/`all`; outro valor (ou ausente) conta como `all`. */
export function agentModeOf(value: unknown): UiAgentInfo["mode"] {
  return value === "primary" || value === "subagent" ? value : "all"
}

/** `"provider/modelo"` de um agente a partir do seu `model` declarado; ausente sem forma válida. */
function modelIDOf(rec: Record<string, unknown>): string | undefined {
  const model = asRecord(rec.model)
  if (!model) return undefined
  const providerID = textField(model, "providerID")
  const modelID = textField(model, "modelID") ?? textField(model, "id")
  if (providerID && modelID) return `${providerID}/${modelID}`
  return undefined
}

const AGENT_ORDER: Record<string, number> = { build: 0, plan: 1 }

/** Ordem da pílula e do `/agents`: `build`, `plan`, depois alfabético (pt-PT). */
function compareAgents(a: UiAgentInfo, b: UiAgentInfo): number {
  const ra = AGENT_ORDER[a.name] ?? 2
  const rb = AGENT_ORDER[b.name] ?? 2
  if (ra !== rb) return ra - rb
  return a.name.localeCompare(b.name, "pt-PT")
}

/**
 * Resumo de permissões de um agente numa linha (pt-PT), para o `/agents`:
 * quando a lista resolvida do servidor traz `permission` como lista de
 * regras (`{permission, pattern, action}`), vale a última regra de cada
 * chave (`edit`, `bash`, `webfetch`) — é a forma que o servidor aplica; sem
 * lista, cai para a cascata do `/tools` sobre a `config` crua (agente ->
 * global -> omissão, com a `edit` do `plan` negada por omissão). Texto como
 * `"edit nega · bash pergunta · webfetch livre"`, só com as chaves que
 * decidem alguma coisa (todas as três quando nenhuma regra existe).
 */
export function permissionSummaryForAgent(
  agent: unknown,
  config?: unknown,
): string {
  const rec = asRecord(agent)
  const name = normalizeAgentName(rec?.name) ?? "build"
  const isPlan = name === "plan"
  const keys: ToolPermissionKey[] = ["edit", "bash", "webfetch"]
  const labels: Record<string, string> = {
    allow: "livre",
    ask: "pergunta",
    deny: "nega",
    pattern: "depende do comando",
  }
  const fromRules = resolvedPermissionFromRules(rec?.permission)
  const bits: string[] = []
  for (const key of keys) {
    const value =
      fromRules?.[key] ?? effectivePermissionValue(key, isPlan ? "plan" : name, isPlan, config)
    bits.push(`${key} ${labels[value] ?? value}`)
  }
  return bits.join(" · ")
}

/** Último valor resolvido de cada chave numa lista de regras do servidor; `undefined` sem lista válida. */
function resolvedPermissionFromRules(
  value: unknown,
): Partial<Record<ToolPermissionKey, "allow" | "ask" | "deny" | "pattern">> | undefined {
  if (!Array.isArray(value)) return undefined
  const keys: ToolPermissionKey[] = ["edit", "bash", "webfetch"]
  const out: Partial<Record<ToolPermissionKey, "allow" | "ask" | "deny" | "pattern">> = {}
  for (const item of value) {
    const rule = asRecord(item)
    const permission = textField(rule ?? {}, "permission")?.toLowerCase()
    const action = textField(rule ?? {}, "action")?.toLowerCase()
    if (!permission || !action) continue
    if (permission === "*") {
      for (const key of keys) {
        if (action === "allow" || action === "ask" || action === "deny") out[key] = action
      }
      continue
    }
    if (keys.includes(permission as ToolPermissionKey)) {
      if (action === "allow" || action === "ask" || action === "deny") {
        out[permission as ToolPermissionKey] = action
      }
    }
  }
  return Object.keys(out).length > 0 ? out : undefined
}

/**
 * Converte a resposta crua de `GET /agent` na fotografia da UI: uma entrada
 * por agente com nome utilizável (a primeira de cada nome repetido), com
 * descrição numa linha, modelo próprio quando declarado, resumo de
 * permissões e `builtIn` quando o servidor o traz. `primary` são os que a
 * pílula oferece (modo `primary`/`all`, sem `disable: true`), pela ordem
 * `build`, `plan`, depois alfabético; `agents` é a lista completa pela
 * mesma ordem. Sem lista válida, as duas listas vêm vazias (a pílula cai
 * para `build`/`plan`).
 */
export function toUiAgentsList(raw: unknown, config?: unknown): UiAgentsList {
  const agents: UiAgentInfo[] = []
  const seen = new Set<string>()
  const disabled = new Set<string>()
  if (Array.isArray(raw)) {
    for (const item of raw) {
      const rec = asRecord(item)
      const name = rec ? normalizeAgentName(rec.name) : undefined
      if (!rec || !name || seen.has(name)) continue
      // `hidden`: agentes internos do OpenCode (compaction, summary, title),
      // que o servidor declara `primary` mas não são para escolher.
      if (rec.hidden === true) continue
      seen.add(name)
      if (rec.disable === true) disabled.add(name)
      const modelID = modelIDOf(rec)
      const agent: UiAgentInfo = {
        name,
        mode: agentModeOf(rec.mode),
        description: cleanDescription(rec.description),
        permissionSummary: permissionSummaryForAgent(rec, config),
        ...(modelID ? { modelID } : {}),
        ...(rec.builtIn === true ? { builtIn: true } : {}),
      }
      agents.push(agent)
    }
  }
  agents.sort(compareAgents)
  const primary = agents.filter((a) => a.mode !== "subagent" && !disabled.has(a.name))
  return { agents, primary }
}

/**
 * Agente activo de uma conversa (T52): o guardado, quando ainda é um
 * primário da lista conhecida; senão o predefinido da definição (quando é
 * primário conhecido), senão `build` (se existir na lista), senão o
 * primeiro primário, senão o próprio nome aparado/guardado, e por fim
 * `build`. Sem lista conhecida (servidor ainda a arrancar), vale o guardado
 * ou o predefinido, como antes.
 */
export function resolveActiveAgent(input: {
  saved?: unknown
  defaultAgent?: unknown
  primary?: readonly UiAgentInfo[]
}): AgentName {
  const primary = (input.primary ?? []).map((a) => a?.name).filter((n): n is string => typeof n === "string" && n.trim() !== "")
  const saved = normalizeAgentName(input.saved)
  if (saved && (primary.length === 0 || primary.includes(saved))) return saved
  const fallback = normalizeAgentName(input.defaultAgent)
  if (fallback && (primary.length === 0 || primary.includes(fallback))) return fallback
  if (primary.includes("build")) return "build"
  if (primary.length > 0) return primary[0]
  return saved ?? fallback ?? "build"
}

/** Verdadeiro quando `name` é um primário da lista conhecida (ou a lista é desconhecida e o nome é utilizável). */
export function isKnownPrimaryAgent(name: unknown, primary: readonly UiAgentInfo[]): boolean {
  const clean = normalizeAgentName(name)
  if (!clean) return false
  if (!Array.isArray(primary) || primary.length === 0) return true
  return primary.some((a) => a?.name === clean)
}

// ---------- ficheiros .opencode/agent/*.md (projecto) ----------

/**
 * Nome de agente utilizável para um ficheiro novo ("Criar agente…"): texto
 * aparado, sem barras nem quebras, até `NAME_MAX` chars; `undefined` quando
 * não serve de nome de ficheiro. O nome do agente no servidor é o nome do
 * ficheiro sem `.md`, por isso os separadores de caminho saem fora.
 */
export function cleanAgentFileName(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined
  const name = value.trim().replace(/\.md$/i, "").trim()
  if (!name || /[/\\]/.test(name) || /[\r\n]/.test(name)) return undefined
  return name.length > NAME_MAX ? name.slice(0, NAME_MAX) : name
}

/**
 * Modelo do ficheiro novo de um agente (T52): frontmatter com `description`,
 * `mode: primary`, `model` (quando indicado) e `tools`, e o corpo a
 * preencher. `tools` entra como mapa YAML de duas chaves-linha (o formato
 * que o servidor aceita nos `.opencode/agent/*.md`); `model` é
 * `"provider/modelo"` tal como se escreve na config.
 */
export function agentFileTemplate(name: string, modelID?: string): string {
  const clean = cleanAgentFileName(name) ?? "novo-agente"
  const model = modelID && modelID.trim() !== "" ? modelID.trim() : undefined
  const lines = ["---", `description: Descreve quando usar o agente ${clean}`, "mode: primary"]
  if (model) lines.push(`model: ${model}`)
  lines.push("tools:", "  write: true", "  edit: true", "---", "", `Escreve aqui as instruções do agente ${clean}.`, "")
  return lines.join("\n")
}

/**
 * Modo declarado no frontmatter de um ficheiro de agente do projeto, ou
 * `undefined` sem frontmatter/modo reconhecível. Parsing mínimo, só para a
 * config de arranque: abre nos primeiros `---`, lê linhas `chave: valor` até
 * ao fecho `---` (as nested ignoram-se: importa só o `mode` de topo) e
 * devolve `primary`/`subagent`/`all`. Uma entrada de lista ou um valor com
 * aspas vale pelo texto limpo.
 */
export function agentModeFromFrontmatter(content: unknown): UiAgentInfo["mode"] | undefined {
  if (typeof content !== "string") return undefined
  const lines = content.replace(/^\uFEFF/, "").split(/\r\n?|\n/)
  if (lines[0]?.trim() !== "---") return undefined
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i]
    if (line.trim() === "---" || line.trim() === "...") break
    const m = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(line)
    if (!m || m[1].toLowerCase() !== "mode") continue
    const raw = m[2].trim().replace(/^["']|["']$/g, "").trim().toLowerCase()
    return raw === "primary" || raw === "subagent" || raw === "all" ? raw : undefined
  }
  return undefined
}

/**
 * Nomes dos agentes do projeto definidos como subagentes nos ficheiros
 * `.opencode/agent/*.md` (T52): a partir de `{nome, conteudo}` já lidos do
 * disco, fica com os cujo frontmatter declara `mode: subagent`. É a lista
 * que a config de arranque junta à estática para negar a tool `question`
 * (`withSubagentQuestionDeny` alargado em `src/core/questions.ts`) — sem
 * esperar pela resposta do servidor, que ainda não arrancou.
 */
export function projectSubagentAgentNames(
  files: readonly { name?: unknown; content?: unknown }[] | null | undefined,
): string[] {
  if (!Array.isArray(files)) return []
  const out: string[] = []
  const seen = new Set<string>()
  for (const file of files) {
    const name = normalizeAgentName(file?.name)
    if (!name || seen.has(name)) continue
    if (agentModeFromFrontmatter(file?.content) === "subagent") {
      seen.add(name)
      out.push(name)
    }
  }
  return out
}
