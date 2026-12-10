/**
 * Lógica pura do grafo do projeto (graphify, T45, sem imports de `vscode`,
 * testável em Node): caminhos e comandos do `graphify`/`graphify-mcp`, o
 * fragmento de config do MCP para o `opencode serve`, o commit de construção
 * do `GRAPH_REPORT.md`, a actualidade do grafo e os rótulos da pílula.
 *
 * O graphify está instalado fora da extensão (venv própria:
 * `~\.graphify\venv\Scripts\graphify.exe`, ver `docs/PLAN.md`
 * T45) e constrói `graphify-out/graph.json` localmente a partir de ASTs
 * (tree-sitter), sem LLM: `graphify extract <ws> --code-only` com
 * `GRAPHIFY_BACKEND=none`, `graphify cluster-only <ws>` para o relatório e
 * `graphify update <ws>` incremental. Os comandos escrevem avisos no stderr:
 * quem os corre julga só pelo código de saída.
 *
 * Formato do MCP confirmado no servidor real 1.19.6 (sondas T45, servidor
 * com `OPENCODE_CONFIG_CONTENT` e `graphify-mcp.exe <graph.json>`):
 * `GET /mcp` responde `{"graphify":{"status":"connected"}}` e o modelo vê
 * as 13 tools do MCP com o prefixo `<servidor>_<tool>` — ex.:
 * `graphify_query_graph`, `graphify_graph_stats`, …, `graphify_list_prs`.
 * Desactivar uma tool faz-se com `tools: {"<servidor>_<tool>": false}` na
 * config (as ferramentas de PR saem assim da lista visível ao modelo; sem
 * o prefixo não têm efeito). `tool.ids()`/`tool.list()` NÃO incluem tools
 * de MCP — a lista do `/tools` continua só com as incorporadas.
 *
 * O commit de construção só existe quando a pasta é um repositório git na
 * altura da extracção: o `cluster-only` escreve em `GRAPH_REPORT.md`
 * (secção "Graph Freshness") a linha ``- Built from commit: `<hash curto>` ``.
 * Sem git (ou sem relatório) não há essa linha: a actualidade cai então
 * para a hora do ficheiro `graph.json`. Um hash curto casa com o `HEAD`
 * quando é prefixo dele (ou igual, ignorando caixa/espaços).
 */

// ---------- definições ----------

/** Caminho por omissão do `graphify.exe` da venv (T45); vazio na definição quer dizer "procurar no PATH". */
export const DEFAULT_GRAPHIFY_PATH = "~\\.graphify\\venv\\Scripts\\graphify.exe"

/** Nome do servidor MCP do grafo na config do OpenCode (o prefixo das tools). */
export const GRAPH_MCP_SERVER = "graphify"

/** Tools do MCP graphify desactivadas por omissão (as de PRs do GitHub, sem custo aqui). */
export const GRAPH_DISABLED_TOOLS = ["list_prs", "get_pr_impact", "triage_prs"] as const

/**
 * Definição `opencodeChat.graph.graphifyPath` limpa: texto aparado ou
 * `undefined` quando vazio/inválido — quem chama usa então o "procurar
 * `graphify` no PATH" (nunca o caminho por defeito da venv, que só vale
 * como `default` declarado no manifesto).
 */
export function cleanGraphifyPath(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined
  const trimmed = value.trim()
  return trimmed || undefined
}

/** Definição `opencodeChat.graph.enabled` limpa: só `false` explícito desliga; o resto vale ligado. */
export function cleanGraphEnabled(value: unknown): boolean {
  return value !== false
}

// ---------- caminhos ----------

/** Segue um caminho de segmentos com `/` (independente da plataforma, para montar caminhos do workspace). */
function joinPosix(base: string, ...parts: string[]): string {
  let out = typeof base === "string" ? base.replace(/\\/g, "/").replace(/\/+$/, "") : ""
  for (const part of parts) {
    const clean = String(part).replace(/\\/g, "/").replace(/^\/+/, "").replace(/\/+$/, "")
    if (!clean) continue
    out = out ? `${out}/${clean}` : clean
  }
  return out
}

/** Pasta `graphify-out/` de um workspace (caminho com `/`, para existir/`stat` em qualquer plataforma). */
export function graphOutDir(workspace: unknown): string {
  if (typeof workspace !== "string" || workspace.trim() === "") return ""
  return joinPosix(workspace.trim(), "graphify-out")
}

/** Caminho absoluto do `graph.json` do workspace (o argumento do `graphify-mcp`). */
export function graphJsonPath(workspace: unknown): string {
  const dir = graphOutDir(workspace)
  return dir ? joinPosix(dir, "graph.json") : ""
}

/** Caminho do `GRAPH_REPORT.md` do workspace (de onde sai o commit de construção). */
export function graphReportPath(workspace: unknown): string {
  const dir = graphOutDir(workspace)
  return dir ? joinPosix(dir, "GRAPH_REPORT.md") : ""
}

// ---------- resolução dos executáveis ----------

/**
 * Executável do graphify a correr: o da definição (aparado) quando há
 * texto, senão `graphify` (procurado no PATH pelo sistema). A definição
 * declara o caminho da venv como valor por omissão no manifesto (T45);
 * pô-la vazia força a procura no PATH.
 */
export function resolveGraphifyExe(value: unknown): string {
  return cleanGraphifyPath(value) ?? "graphify"
}

/**
 * Executável do servidor MCP a partir do do graphify: `<pasta>\graphify-mcp.exe`
 * ao lado do `graphify(.exe)`; sem pasta (procura no PATH), `graphify-mcp`.
 * Caminhos com espaços passam como um argumento só — quem chama usa
 * `execFile`/`spawn` com a lista de argumentos, nunca uma shell.
 */
export function graphifyMcpExe(graphifyExe: unknown): string {
  const exe = resolveGraphifyExe(graphifyExe)
  const slash = Math.max(exe.lastIndexOf("\\"), exe.lastIndexOf("/"))
  if (slash < 0) return "graphify-mcp"
  const dir = exe.slice(0, slash)
  const tail = exe.slice(slash + 1)
  const name = /\.exe$/i.test(tail) ? "graphify-mcp.exe" : "graphify-mcp"
  return `${dir}\\${name}`
}

// ---------- comandos do graphify ----------

/** Argumentos de `graphify extract <ws> --code-only` (só código, nunca texto para um LLM). */
export function graphExtractArgs(workspace: unknown): string[] {
  return ["extract", typeof workspace === "string" ? workspace.trim() : "", "--code-only"]
}

/** Argumentos de `graphify cluster-only <ws>` (escreve o `GRAPH_REPORT.md`). */
export function graphClusterArgs(workspace: unknown): string[] {
  return ["cluster-only", typeof workspace === "string" ? workspace.trim() : ""]
}

/** Argumentos de `graphify update <ws>` (incremental, só os ficheiros mudados). */
export function graphUpdateArgs(workspace: unknown): string[] {
  return ["update", typeof workspace === "string" ? workspace.trim() : ""]
}

/**
 * Variáveis de ambiente das extracções: `GRAPHIFY_BACKEND=none` sempre —
 * sem backend não há chamadas a LLM nenhumas (o modo `--code-only` do
 * extract, e o cluster sem nomeação de comunidades por LLM).
 */
export function graphEnv(base: Record<string, string | undefined> | undefined): Record<string, string> {
  const out: Record<string, string> = {}
  if (base) {
    for (const [k, v] of Object.entries(base)) {
      if (typeof v === "string") out[k] = v
    }
  }
  out.GRAPHIFY_BACKEND = "none"
  return out
}

// ---------- fragmento de config do MCP ----------

/** Fragmento `mcp` + `tools` da config do `opencode serve` para o grafo (só quando há `graph.json`). */
export interface GraphMcpConfig {
  mcp: {
    graphify: {
      type: "local"
      command: string[]
      enabled: true
      timeout: number
    }
  }
  /** Tools desactivadas: `{"graphify_list_prs": false, …}` (formato confirmado no servidor real). */
  tools: Record<string, boolean>
}

/**
 * Fragmento de config a juntar ao `OPENCODE_CONFIG_CONTENT` do servidor
 * quando o workspace já tem um grafo: servidor MCP local `graphify` a
 * correr o `graphify-mcp.exe` sobre o `graph.json` absoluto, com as três
 * tools de PR desactivadas (`tools` por `<servidor>_<tool>`). Sem
 * workspace, sem `graph.json` ou com a definição desligada devolve
 * `undefined` — projectos sem grafo não pagam nada.
 */
export function graphMcpConfig(input: {
  workspace?: unknown
  hasGraph?: unknown
  enabled?: unknown
  graphifyPath?: unknown
}): GraphMcpConfig | undefined {
  const workspace = typeof input?.workspace === "string" ? input.workspace.trim() : ""
  if (!workspace || input?.hasGraph !== true || !cleanGraphEnabled(input?.enabled)) return undefined
  const tools: Record<string, boolean> = {}
  for (const tool of GRAPH_DISABLED_TOOLS) tools[`${GRAPH_MCP_SERVER}_${tool}`] = false
  return {
    mcp: {
      [GRAPH_MCP_SERVER]: {
        type: "local",
        command: [graphifyMcpExe(input?.graphifyPath), graphJsonPath(workspace)],
        enabled: true,
        timeout: 30_000,
      },
    },
    tools,
  }
}

/**
 * Config para o `OPENCODE_CONFIG_CONTENT` de um arranque do servidor: o
 * fragmento do grafo juntado a uma config já existente (ex.: a `{"url":…}`
 * que o utilizador possa ter), sem apagar chaves `mcp`/`tools` alheias.
 * Sem grafo devolve a config dada, tal como está (ou `undefined`).
 */
export function mergeGraphConfig(
  existing: Record<string, unknown> | undefined,
  fragment: GraphMcpConfig | undefined,
): Record<string, unknown> | undefined {
  if (!fragment) return existing
  const base: Record<string, unknown> = existing && typeof existing === "object" ? { ...existing } : {}
  const baseMcp =
    base.mcp && typeof base.mcp === "object" && !Array.isArray(base.mcp)
      ? (base.mcp as Record<string, unknown>)
      : {}
  const baseTools =
    base.tools && typeof base.tools === "object" && !Array.isArray(base.tools)
      ? (base.tools as Record<string, unknown>)
      : {}
  base.mcp = { ...baseMcp, ...fragment.mcp }
  base.tools = { ...baseTools, ...fragment.tools }
  return base
}

// ---------- commit de construção e actualidade ----------

/**
 * Hash do commit de construção do relatório, da linha
 * ``- Built from commit: `<hash>` `` (secção "Graph Freshness" do
 * `GRAPH_REPORT.md` do graphify 0.9.129). Sem essa linha — relatório de
 * pasta sem git, relatório antigo ou texto estranho — devolve
 * `undefined`.
 */
export function parseBuiltFromCommit(report: unknown): string | undefined {
  if (typeof report !== "string" || report.trim() === "") return undefined
  // Aceita com ou sem crases à volta do hash e em qualquer linha do relatório.
  const m = /Built from commit:\s*`?([0-9a-fA-F]{4,64})`?/i.exec(report)
  return m ? m[1].toLowerCase() : undefined
}

/** Um hash curto do relatório casa com o `HEAD`? (prefixo, ignorando caixa e espaços; vazio nunca casa). */
export function commitMatchesHead(builtFromCommit: unknown, head: unknown): boolean {
  if (typeof builtFromCommit !== "string" || typeof head !== "string") return false
  const built = builtFromCommit.trim().toLowerCase()
  const current = head.trim().toLowerCase()
  if (!built || !current) return false
  return current === built || current.startsWith(built)
}

/** Estado do grafo para a pílula: sem grafo, actual ou desactualizado. */
export type GraphStatus = "missing" | "fresh" | "stale"

/**
 * Actualidade do grafo: sem `graph.json` é `missing`; com commit de
 * construção conhecido, fresco só quando ele casa com o `HEAD`; sem
 * commit (sem git, ou `HEAD` desconhecido) fresco — é a hora do ficheiro
 * que manda no rótulo, não na decisão. Quem chama passa `hasGraph` da
 * existência do ficheiro e o `HEAD` lido com `git rev-parse HEAD`
 * (`undefined` sem git/sem repositório).
 */
export function graphStatus(input: {
  hasGraph?: unknown
  builtFromCommit?: unknown
  head?: unknown
}): GraphStatus {
  if (input?.hasGraph !== true) return "missing"
  const built = typeof input.builtFromCommit === "string" ? input.builtFromCommit.trim() : ""
  if (built && typeof input.head === "string" && input.head.trim() !== "") {
    return commitMatchesHead(built, input.head) ? "fresh" : "stale"
  }
  return "fresh"
}

// ---------- rótulos da pílula ----------

function validEpoch(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined
}

/**
 * Idade do grafo em texto curto (pt-PT): `agora`, `há 5 min`, `há 2 h`,
 * `há 3 d`. Sem data válida devolve `""` (quem chama mostra só "Grafo").
 * Relógio atrás da data conta como `agora`.
 */
export function formatGraphAge(mtime: unknown, now: unknown): string {
  const at = validEpoch(mtime)
  if (at === undefined) return ""
  const current = validEpoch(now) ?? at
  const seconds = Math.max(0, Math.floor((current - at) / 1000))
  if (seconds < 60) return "agora"
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return "há " + minutes + (minutes === 1 ? " min" : " min")
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return "há " + hours + " h"
  const days = Math.floor(hours / 24)
  return "há " + days + (days === 1 ? " d" : " d")
}

/**
 * Rótulo visível da pílula do grafo: `Grafo: não gerado` sem grafo,
 * `Grafo: desatualizado` quando o commit não bate com o `HEAD` e
 * `Grafo: há 2 h` (com a idade da hora do `graph.json`) quando está
 * fresco. Sem data válida, fresco mostra só `Grafo`.
 */
export function graphPillLabel(input: {
  hasGraph?: unknown
  builtFromCommit?: unknown
  head?: unknown
  graphMtime?: unknown
  now?: unknown
}): string {
  const status = graphStatus(input)
  if (status === "missing") return "Grafo: não gerado"
  if (status === "stale") return "Grafo: desatualizado"
  const age = formatGraphAge(input?.graphMtime, input?.now)
  return age ? `Grafo: ${age}` : "Grafo"
}

/** Título/`aria-label` da pílula: o rótulo visível mais a acção (gerar/actualizar). */
export function graphPillTitle(input: {
  hasGraph?: unknown
  builtFromCommit?: unknown
  head?: unknown
  graphMtime?: unknown
  now?: unknown
}): string {
  const label = graphPillLabel(input)
  if (label === "Grafo: não gerado") return "Grafo do projeto não gerado. Gerar o grafo"
  if (label === "Grafo: desatualizado") return "Grafo do projeto desatualizado. Atualizar o grafo"
  return `${label}. Grafo do projeto`
}

// ---------- erros ----------

/** Última linha não vazia de uma saída (stderr do graphify), para a mensagem de erro. */
export function lastStderrLine(output: unknown): string {
  if (typeof output !== "string" || output.trim() === "") return ""
  const lines = output.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)
  return lines.length > 0 ? lines[lines.length - 1] : ""
}

/**
 * Mensagem (pt-PT) para uma extracção actualização que falhou: o código de
 * saída e a última linha do stderr. O `ENOENT` (executável em falta) sai
 * com o caminho esperado (o da venv por defeito) e a dica da definição.
 */
export function graphCommandError(input: {
  code?: unknown
  enoent?: unknown
  exe?: unknown
  stderr?: unknown
  stdout?: unknown
}): string {
  const exe =
    typeof input?.exe === "string" && input.exe.trim() !== ""
      ? input.exe.trim()
      : DEFAULT_GRAPHIFY_PATH
  if (input?.enoent === true) {
    return `O graphify não foi encontrado: ${exe}. Instala-o na venv em ~\\.graphify\\venv (pip install graphifyy) ou corrige "opencodeChat.graph.graphifyPath" nas definições (vazio = procurar "graphify" no PATH).`
  }
  const code = typeof input?.code === "number" && Number.isFinite(input.code) ? Math.trunc(input.code) : undefined
  const detail = lastStderrLine(input?.stderr) || lastStderrLine(input?.stdout)
  const head =
    code !== undefined
      ? `A extracção do grafo falhou (código ${code}).`
      : "A extracção do grafo falhou."
  return detail ? `${head} ${detail}` : head
}

/**
 * Deve oferecer-se acrescentar `graphify-out/` ao `.gitignore`? Só quando
 * há um `.gitignore` ou um repositório git: a pasta não está listada e
 * ainda não está ignorada pelo git (`git check-ignore`).
 */
export function shouldOfferGitignore(input: {
  hasGitignore?: unknown
  alreadyIgnored?: unknown
  gitAvailable?: unknown
}): boolean {
  if (input?.alreadyIgnored === true) return false
  return input?.hasGitignore === true || input?.gitAvailable === true
}
