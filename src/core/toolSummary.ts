/**
 * Lógica pura das tools compactas (T36, sem imports de `vscode`, testável em
 * Node): verbo e argumento curto de cada tool, resumo de uma linha do
 * resultado, agrupamento de tools de leitura seguidas e formatação de
 * tokens/custo/duração para a linha de custo por turno.
 *
 * As entradas são tolerantes, como nas restantes regras do núcleo: campos em
 * falta ou de outro tipo contam como ausentes e nada lança. O `input` de uma
 * part da UI chega em JSON compacto (truncado a 2000 chars pela bridge), por
 * isso o JSON que não analisar cai para o título da tool.
 *
 * O webview (`media/chat.js`, JS puro sem imports) duplica estas funções,
 * como faz com as outras regras do núcleo.
 */

/** Forma mínima de uma part tool (ou do resumo de uma tool da filha) para esta lógica. */
export interface ToolLikePart {
  id?: unknown
  type?: unknown
  tool?: unknown
  status?: unknown
  title?: unknown
  input?: unknown
  output?: unknown
  subagent?: {
    sessionID?: unknown
    title?: unknown
    status?: unknown
    agent?: unknown
    tools?: readonly ToolLikePart[]
  } | null
  /** Diff inline estruturado (T37), quando a bridge o traz. */
  diff?: { additions?: unknown; deletions?: unknown } | null
}

/** Linha completa de uma tool, já desenhada em verbo/argumento/extra. */
export interface ToolLine {
  verb: string
  argument: string
  extra?: string
  label: string
  mono: boolean
  isTask: boolean
}

export interface ToolLineOptions {
  durationMs?: unknown
}

/** Forma mínima de uma part `step-finish` para os totais por turno. */
export interface StepFinishLikePart {
  id?: unknown
  type?: unknown
  /** Variante de esforço da volta (T41), quando a bridge a anexa à part. */
  variant?: unknown
  cost?: unknown
  tokens?: {
    input?: unknown
    output?: unknown
    reasoning?: unknown
    cacheRead?: unknown
    cacheWrite?: unknown
    cache?: { read?: unknown; write?: unknown } | null
  } | null
}

/** Totais somados de uma ou mais parts `step-finish`. */
export interface TurnTotals {
  input: number
  output: number
  reasoning: number
  cacheRead: number
  cacheWrite: number
  cost: number
}

const ARG_MAX = 80
const SUMMARY_MAX = 80

const VERB_BY_TOOL: Record<string, string> = {
  read: "Read",
  bash: "Bash",
  edit: "Edit",
  write: "Write",
  patch: "Patch",
  apply_patch: "Patch",
  applypatch: "Patch",
  multiedit: "Edit",
  glob: "Glob",
  grep: "Grep",
  list: "List",
  ls: "List",
  task: "Task",
  skill: "Skill",
  webfetch: "WebFetch",
  websearch: "WebSearch",
  todowrite: "TodoWrite",
  todoread: "TodoRead",
  question: "Question",
}

const EDIT_TOOLS = new Set(["edit", "write", "patch", "apply_patch", "applypatch", "multiedit"])

/** Tools de leitura que se agrupam quando seguidas (o plano dá as quatro). */
export const READING_TOOLS: readonly string[] = ["read", "glob", "grep", "list"]

// ---------- utilitários tolerantes ----------

function asRecord(v: unknown): Record<string, unknown> | undefined {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined
}

function textField(rec: Record<string, unknown>, key: string): string | undefined {
  const v = rec[key]
  return typeof v === "string" && v !== "" ? v : undefined
}

function firstText(rec: Record<string, unknown> | undefined, keys: readonly string[]): string | undefined {
  if (!rec) return undefined
  for (const key of keys) {
    const v = textField(rec, key)
    if (v) return v
  }
  return undefined
}

/** Uma linha só, com espaços colapsados e truncada com reticências; undefined sem texto. */
function cleanOneLine(v: unknown, max = ARG_MAX): string | undefined {
  if (typeof v !== "string") return undefined
  const cleaned = v.trim().replace(/\s+/g, " ")
  if (!cleaned) return undefined
  return cleaned.length > max ? cleaned.slice(0, max) + "…" : cleaned
}

function firstLine(v: unknown): string | undefined {
  if (typeof v !== "string") return undefined
  for (const line of v.split(/\r\n|\r|\n/)) {
    const trimmed = line.trim()
    if (trimmed) return trimmed
  }
  return undefined
}

function countField(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.floor(v) : 0
}

function costField(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0
}

// ---------- nome/verbo da tool ----------

function normalizedToolKey(tool: unknown): string {
  if (typeof tool !== "string") return ""
  return tool.trim().toLowerCase().replace(/[\s-]+/g, "_")
}

/** Verdadeiro só para a tool `task` (sem caixa nem espaços à volta). */
export function isTaskToolName(tool: unknown): boolean {
  return typeof tool === "string" && tool.trim().toLowerCase() === "task"
}

/** Verdadeiro para as tools de leitura do agrupamento (`read`, `glob`, `grep`, `list`). */
export function isReadingTool(tool: unknown): boolean {
  if (typeof tool !== "string") return false
  return READING_TOOLS.includes(tool.trim().toLowerCase())
}

/**
 * Verbo curto da linha: o nome conhecido em PascalCase (`Read`, `Bash`,
 * `Edit`, `Skill`, `Grep`, como nos exemplos do plano) e, para os outros,
 * o nome tal como veio com a primeira letra em maiúscula. Sem nome legível
 * vale `Tool`.
 */
export function toolVerb(tool: unknown): string {
  if (typeof tool !== "string" || !tool.trim()) return "Tool"
  const known = VERB_BY_TOOL[normalizedToolKey(tool)]
  if (known) return known
  const trimmed = tool.trim()
  return trimmed.charAt(0).toUpperCase() + trimmed.slice(1)
}

/**
 * Input de uma tool já analisado: aceita o JSON compacto da part da UI
 * (que pode vir truncado a 2000 chars e então não analisar) ou um registo
 * directo. Qualquer outra forma devolve `undefined`.
 */
export function parseToolInput(input: unknown): Record<string, unknown> | undefined {
  const direct = asRecord(input)
  if (direct) return direct
  if (typeof input !== "string" || !input.trim()) return undefined
  try {
    return asRecord(JSON.parse(input))
  } catch {
    return undefined
  }
}

/** Referência a ficheiro plausível num texto (com extensão); a primeira que aparecer. */
function fileRefFromText(text: unknown): string | undefined {
  if (typeof text !== "string") return undefined
  for (const raw of text.split(/\s+/)) {
    const token = raw.replace(/^[@`"'([{<]+/, "").replace(/[`"'()[\]{}<>.,;]+$/, "")
    if (!token || token.includes("://")) continue
    const suffix = /(:\d+(?:-\d+)?(?::\d+)?|#L\d+(?:-\d+)?)$/.exec(token)
    const bare = suffix ? token.slice(0, token.length - suffix[0].length) : token
    const sep = Math.max(bare.lastIndexOf("/"), bare.lastIndexOf("\\"))
    const base = sep >= 0 ? bare.slice(sep + 1) : bare
    const dot = base.lastIndexOf(".")
    if (dot <= 0) continue
    if (/^[A-Za-z][\w]{0,9}$/.test(base.slice(dot + 1))) return token
  }
  return undefined
}

const FILE_KEYS = ["filePath", "filepath", "file_path", "path", "file", "filename", "fileName"] as const

function fileArgument(rec: Record<string, unknown> | undefined, title: unknown): string | undefined {
  const fromInput = firstText(rec, FILE_KEYS)
  if (fromInput) return cleanOneLine(fromInput, 100000) ?? fromInput.trim()
  const fromTitle = fileRefFromText(title)
  if (fromTitle) return fromTitle
  return cleanOneLine(title)
}

// ---------- argumento curto por tool ----------

function quotePattern(pattern: string): string {
  const trimmed = pattern.trim()
  if (!trimmed) return ""
  if (
    trimmed.length >= 2 &&
    ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'")))
  ) {
    return trimmed
  }
  return trimmed.includes('"') ? trimmed : '"' + trimmed + '"'
}

function taskArgument(part: ToolLikePart, rec: Record<string, unknown> | undefined, durationMs: unknown): string {
  const sub = asRecord(part.subagent) ?? undefined
  const title =
    cleanOneLine(sub?.title) ??
    cleanOneLine(part.title) ??
    cleanOneLine(firstText(rec, ["description", "title"])) ??
    "Subagente"
  const pieces: string[] = [title]
  const agent =
    cleanOneLine(firstText(rec, ["subagent_type", "subagentType", "agent_type", "agentType", "agent", "subagent"]), 40) ??
    cleanOneLine(sub ? textField(sub, "agent") : undefined, 40)
  if (agent) pieces.push(agent)
  const tools = sub?.tools
  if (Array.isArray(tools)) {
    pieces.push(tools.length === 1 ? "1 tool" : String(tools.length) + " tools")
  }
  const duration = formatDurationMs(durationMs)
  if (duration) pieces.push(duration)
  return pieces.join(" · ")
}

/** Argumento curto de uma tool (sem o verbo). */
export function toolArgument(part: ToolLikePart): string {
  const rec = parseToolInput(part.input)
  const key = normalizedToolKey(part.tool)
  if (isTaskToolName(part.tool)) return taskArgument(part, rec, undefined)
  switch (key) {
    case "bash": {
      const command = firstLine(firstText(rec, ["command", "cmd"]))
      return command ? cleanOneLine(command) ?? command : cleanOneLine(firstLine(part.title)) ?? ""
    }
    case "read":
    case "edit":
    case "write":
    case "patch":
    case "apply_patch":
    case "applypatch":
    case "multiedit":
      return fileArgument(rec, part.title) ?? ""
    case "glob": {
      const pattern = cleanOneLine(firstText(rec, ["pattern", "glob"]))
      const where = cleanOneLine(firstText(rec, ["path", "dir", "directory"]))
      if (pattern && where && where !== pattern) return pattern + " em " + where
      return pattern ?? fileArgument(rec, part.title) ?? ""
    }
    case "grep": {
      const pattern = firstText(rec, ["pattern", "query", "regex"])
      const where = cleanOneLine(firstText(rec, ["path", "dir", "directory", "include"]))
      const quoted = pattern ? quotePattern(pattern) : undefined
      if (quoted && where) return quoted + " em " + where
      return quoted ?? fileArgument(rec, part.title) ?? ""
    }
    case "list":
    case "ls": {
      const dir = firstText(rec, ["path", "dir", "directory", "filepath", "filePath"])
      if (dir) return cleanOneLine(dir, 100000) ?? dir.trim()
      return fileRefFromText(part.title) ?? cleanOneLine(part.title) ?? ""
    }
    case "skill":
      return cleanOneLine(firstText(rec, ["name", "skill", "skillName", "id"])) ?? cleanOneLine(part.title) ?? ""
    case "webfetch":
      return cleanOneLine(firstText(rec, ["url", "href"])) ?? cleanOneLine(firstLine(part.title)) ?? ""
    case "websearch":
      return cleanOneLine(firstText(rec, ["query", "q", "prompt"])) ?? cleanOneLine(firstLine(part.title)) ?? ""
    case "question": {
      // Tool `question` (1.19.6): os cabeçalhos das perguntas, não o JSON.
      const questions = rec?.questions
      if (Array.isArray(questions)) {
        const headers = questions
          .map((q) => cleanOneLine(firstText(q && typeof q === "object" ? (q as Record<string, unknown>) : undefined, ["header", "question"])))
          .filter((t): t is string => t !== undefined)
        if (headers.length) return headers.join(" · ")
      }
      return cleanOneLine(part.title) ?? ""
    }
    case "todowrite":
    case "todoread": {
      const todos = rec?.todos
      if (Array.isArray(todos)) return todos.length === 1 ? "1 tarefa" : String(todos.length) + " tarefas"
      return cleanOneLine(part.title) ?? ""
    }
    default: {
      const fromInput =
        fileArgument(rec, undefined) ??
        cleanOneLine(firstLine(firstText(rec, ["command", "cmd"]))) ??
        cleanOneLine(firstText(rec, ["pattern", "query", "q", "url", "href", "name"])) ??
        cleanOneLine(firstText(rec, ["description"])) ??
        cleanOneLine(firstLine(firstText(rec, ["prompt"])))
      if (fromInput) return fromInput
      return fileRefFromText(part.title) ?? cleanOneLine(part.title) ?? ""
    }
  }
}

/**
 * Contagens de um output que é um diff unificado (traz marcador `@@`, `--- `
 * ou `diff --git`): contam-se as linhas `+`/`-` fora dos cabeçalhos. Sem
 * marcador de diff não se inventam contagens.
 */
export function diffCountsFromOutput(output: unknown): { additions: number; deletions: number } | undefined {
  if (typeof output !== "string" || !output) return undefined
  const lines = output.split(/\r\n|\r|\n/)
  const looksLikeDiff = lines.some(
    (line) => line.startsWith("@@ ") || line.startsWith("@@ -") || line.startsWith("--- ") || line.startsWith("diff --git "),
  )
  if (!looksLikeDiff) return undefined
  let additions = 0
  let deletions = 0
  for (const line of lines) {
    if (line.startsWith("+") && !line.startsWith("+++")) additions++
    else if (line.startsWith("-") && !line.startsWith("---")) deletions++
  }
  if (additions === 0 && deletions === 0) return undefined
  return { additions, deletions }
}

/**
 * Linha completa de uma tool (T36): verbo + argumento curto, com o extra
 * `+N −M` (sinal menos U+2212) das tools de edição quando o output traz um
 * diff, e o formato `Task título · agente · N tools · duração` na tool
 * `task` (só entram os pedaços conhecidos; `durationMs` só quando válido).
 */
export function toolLine(part: ToolLikePart, options: ToolLineOptions = {}): ToolLine {
  const verb = toolVerb(part.tool)
  const isTask = isTaskToolName(part.tool)
  const argument = isTask ? taskArgument(part, parseToolInput(part.input), options.durationMs) : toolArgument(part)
  let extra: string | undefined
  if (!isTask && EDIT_TOOLS.has(normalizedToolKey(part.tool))) {
    // T37: as contagens do `diff` estruturado ganham às do output; sem
    // diff, vale o output como antes. Sem alterações não há extra.
    const d = part.diff
    const fromDiff =
      d && typeof d.additions === "number" && typeof d.deletions === "number"
        ? { additions: d.additions, deletions: d.deletions }
        : undefined
    const counts = fromDiff ?? diffCountsFromOutput(part.output)
    if (counts && (counts.additions > 0 || counts.deletions > 0)) {
      extra = "+" + counts.additions + " −" + counts.deletions
    }
  }
  const label = [verb, argument, extra].filter((piece) => piece && piece !== "").join(" ")
  const line: ToolLine = { verb, argument, label, mono: normalizedToolKey(part.tool) === "bash", isTask }
  if (extra) line.extra = extra
  return line
}

/** Só a linha completa de uma tool (ver `toolLine`). */
export function toolLineLabel(part: ToolLikePart, options: ToolLineOptions = {}): string {
  return toolLine(part, options).label
}

// ---------- resumo recolhido ----------

function outputLines(output: string): string[] {
  const normalized = output.replace(/\r\n/g, "\n").replace(/\r/g, "\n")
  const body = normalized.endsWith("\n") ? normalized.slice(0, -1) : normalized
  return body === "" ? [] : body.split("\n")
}

function countNonEmptyLines(output: string): number {
  return outputLines(output).filter((line) => line.trim() !== "").length
}

function plural(n: number, singular: string, pluralForm: string): string {
  return n === 1 ? singular : pluralForm
}

/**
 * Resumo de uma linha do resultado, pronto com o prefixo recolhido: `read`
 * conta linhas, `glob` ficheiros, `grep` correspondências e um erro mostra
 * a primeira linha do erro. Edições não têm resumo (as contagens do diff já
 * vão no argumento); a correr ou pendente, nada.
 */
export function formatToolResultSummary(part: ToolLikePart): string | undefined {
  const status = typeof part.status === "string" ? part.status.trim().toLowerCase() : ""
  const output = typeof part.output === "string" ? part.output : undefined
  if (status === "error") {
    const line = cleanOneLine(firstLine(output), SUMMARY_MAX)
    return line ? "⎿ erro: " + line : "⎿ erro"
  }
  if (status !== "completed" || !output || !output.trim()) return undefined
  const key = normalizedToolKey(part.tool)
  switch (key) {
    case "read": {
      const n = outputLines(output).length
      if (n === 0) return undefined
      const plus = output.endsWith("…") ? "+" : ""
      return "⎿ " + n + plus + " " + plural(n, "linha", "linhas")
    }
    case "glob": {
      let n: number | undefined
      try {
        const value: unknown = JSON.parse(output.trim())
        if (Array.isArray(value)) n = value.length
      } catch {
        // não é JSON: contam-se as linhas não vazias abaixo
      }
      if (n === undefined) {
        const first = firstLine(output) ?? ""
        n = /^(no files?|nenhum ficheiro)/i.test(first) ? 0 : countNonEmptyLines(output)
      }
      return n === 0 ? "⎿ 0 ficheiros" : "⎿ " + n + " " + plural(n, "ficheiro", "ficheiros")
    }
    case "list":
    case "ls": {
      const n = countNonEmptyLines(output)
      return n === 0 ? undefined : "⎿ " + n + " " + plural(n, "entrada", "entradas")
    }
    case "grep": {
      const first = firstLine(output) ?? ""
      const announced = /(\d[\d ]*)\s*(matches|match|correspond[êe]ncias?|resultados?)/i.exec(first)
      let n: number | undefined
      if (announced) {
        const parsed = Number.parseInt(announced[1].replace(/\s/g, ""), 10)
        if (Number.isFinite(parsed)) n = parsed
      }
      if (n === undefined) {
        const withLineNumbers = outputLines(output).filter((line) => /:\d+:/.test(line)).length
        n = withLineNumbers > 0 ? withLineNumbers : countNonEmptyLines(output)
      }
      return "⎿ " + n + " " + plural(n, "correspondência", "correspondências")
    }
    case "edit":
    case "write":
    case "patch":
    case "apply_patch":
    case "applypatch":
    case "multiedit":
    case "skill":
    case "task":
      return undefined
    default: {
      const line = cleanOneLine(firstLine(output), SUMMARY_MAX)
      if (!line) return undefined
      if (key !== "bash" && (line.startsWith("{") || line.startsWith("["))) return undefined
      return "⎿ " + line
    }
  }
}

// ---------- agrupamento de leituras ----------

export interface ReadingGroupCounts {
  read: number
  grep: number
  glob: number
  list: number
  total: number
}

/** Contagem por tipo de uma lista de tools (só as de leitura contam). */
export function readingGroupCounts(parts: readonly ToolLikePart[]): ReadingGroupCounts {
  const counts: ReadingGroupCounts = { read: 0, grep: 0, glob: 0, list: 0, total: 0 }
  for (const part of parts) {
    const key = typeof part?.tool === "string" ? part.tool.trim().toLowerCase() : ""
    if (key === "read" || key === "grep" || key === "glob" || key === "list" || key === "ls") {
      const bucket = key === "ls" ? "list" : key
      if (bucket === "read") counts.read++
      else if (bucket === "grep") counts.grep++
      else if (bucket === "glob") counts.glob++
      else counts.list++
      counts.total++
    }
  }
  return counts
}

/**
 * Rótulo de um grupo de leituras seguidas, ex.: `Leu 3 ficheiros, pesquisou
 * 2 padrões`. Só para grupos de duas ou mais tools de leitura; com outra
 * tool misturada (ou menos de duas) devolve `undefined`.
 */
export function readingGroupLabel(parts: readonly ToolLikePart[]): string | undefined {
  if (!Array.isArray(parts) || parts.length < 2) return undefined
  if (parts.some((part) => !part || !isReadingTool(part.tool) || (part.type !== undefined && part.type !== "tool"))) {
    return undefined
  }
  const counts = readingGroupCounts(parts)
  const bits: string[] = []
  if (counts.read > 0) bits.push("Leu " + counts.read + " " + plural(counts.read, "ficheiro", "ficheiros"))
  if (counts.grep > 0) bits.push("pesquisou " + counts.grep + " " + plural(counts.grep, "padrão", "padrões"))
  if (counts.glob > 0) bits.push("encontrou " + counts.glob + " " + plural(counts.glob, "ficheiro", "ficheiros"))
  if (counts.list > 0) bits.push("listou " + counts.list + " " + plural(counts.list, "pasta", "pastas"))
  return bits.length ? bits.join(", ") : undefined
}

/**
 * Grupos (corridas de duas ou mais) de tools de leitura seguidas numa lista
 * ordenada de parts: qualquer outra part quebra a corrida. Corridas de uma
 * só ficam de fora (mostram-se como linha individual).
 */
export function readingGroups<T extends ToolLikePart>(parts: readonly T[]): T[][] {
  const groups: T[][] = []
  let run: T[] = []
  const flush = () => {
    if (run.length >= 2) groups.push(run)
    run = []
  }
  for (const part of parts) {
    const isTool = !part || part.type === undefined || part.type === "tool"
    if (part && isTool && isReadingTool(part.tool)) run.push(part)
    else flush()
  }
  flush()
  return groups
}

/**
 * Estado agregado de um grupo de leituras para o ponto da linha: o erro
 * manda, depois a correr, depois pendente; sem nenhum destes, concluído.
 */
export function readingGroupStatus(parts: readonly ToolLikePart[]): "pending" | "running" | "completed" | "error" {
  let sawRunning = false
  let sawPending = false
  for (const part of parts) {
    const status = typeof part?.status === "string" ? part.status.trim().toLowerCase() : ""
    if (status === "error") return "error"
    if (status === "running") sawRunning = true
    else if (status !== "completed") sawPending = true
  }
  if (sawRunning) return "running"
  if (sawPending) return "pending"
  return "completed"
}

// ---------- tokens, custo e duração ----------

function formatScaled(n: number, divisor: number, suffix: string): string {
  const tenths = Math.round(n / (divisor / 10))
  const whole = Math.floor(tenths / 10)
  const dec = tenths % 10
  return dec === 0 ? String(whole) + suffix : String(whole) + "," + dec + suffix
}

/**
 * Tokens compactos (`28,6k`): inteiros abaixo de mil, uma casa decimal com
 * vírgula em milhares (`1,5k`) e milhões (`1,5M`), sem a casa quando é zero
 * (`1k`). Inválidos valem `0`.
 */
export function formatCompactTokens(value: unknown): string {
  const n = countField(value)
  if (n < 1000) return String(n)
  if (n < 1000000) {
    const text = formatScaled(n, 1000, "k")
    return text === "1000k" ? "1M" : text
  }
  return formatScaled(n, 1000000, "M")
}

/** Custo do turno com duas casas e vírgula, ao estilo do exemplo (`$0,00`). */
export function formatTurnCost(value: unknown): string {
  return "$" + costField(value).toFixed(2).replace(".", ",")
}

/**
 * Duração compacta (`12s`, `2m05s`, `1h05m`); inválida ou negativa devolve
 * `undefined` (quem chama omite a duração). Segundos truncam para baixo.
 */
export function formatDurationMs(value: unknown): string | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return undefined
  const totalSeconds = Math.floor(value / 1000)
  if (totalSeconds < 60) return String(totalSeconds) + "s"
  const minutes = Math.floor(totalSeconds / 60)
  if (minutes < 60) return String(minutes) + "m" + String(totalSeconds % 60).padStart(2, "0") + "s"
  const restMinutes = minutes % 60
  return String(Math.floor(minutes / 60)) + "h" + String(restMinutes).padStart(2, "0") + "m"
}

// ---------- totais por turno (step-finish) ----------

function cleanStepFinish(part: StepFinishLikePart): TurnTotals | undefined {
  if (!part || typeof part !== "object" || part.type !== "step-finish") return undefined
  const tokens = asRecord(part.tokens) ?? undefined
  const cache = asRecord(tokens?.cache) ?? undefined
  const cacheRead = tokens && tokens.cacheRead !== undefined ? countField(tokens.cacheRead) : countField(cache?.read)
  const cacheWrite =
    tokens && tokens.cacheWrite !== undefined ? countField(tokens.cacheWrite) : countField(cache?.write)
  return {
    input: countField(tokens?.input),
    output: countField(tokens?.output),
    reasoning: countField(tokens?.reasoning),
    cacheRead,
    cacheWrite,
    cost: costField(part.cost),
  }
}

function dedupeStepFinishes(parts: readonly StepFinishLikePart[]): StepFinishLikePart[] {
  const byID = new Map<string, StepFinishLikePart>()
  let anonymous = 0
  for (const part of parts) {
    if (!cleanStepFinish(part)) continue
    const id = typeof part.id === "string" && part.id !== "" ? part.id : "__anon_" + anonymous++
    byID.set(id, part)
  }
  return [...byID.values()]
}

/**
 * Soma os `step-finish` de um turno (as parts de uma mensagem do assistente):
 * tokens e custo somam, com a mesma part repetida (mesmo id) a substituir a
 * anterior em vez de duplicar. O resto das parts é ignorado.
 */
export function sumStepFinishParts(parts: readonly StepFinishLikePart[]): TurnTotals {
  const totals: TurnTotals = { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, cost: 0 }
  for (const part of dedupeStepFinishes(parts)) {
    const clean = cleanStepFinish(part)
    if (!clean) continue
    totals.input += clean.input
    totals.output += clean.output
    totals.reasoning += clean.reasoning
    totals.cacheRead += clean.cacheRead
    totals.cacheWrite += clean.cacheWrite
    totals.cost += clean.cost
  }
  totals.cost = Math.round(totals.cost * 1e6) / 1e6
  return totals
}

/**
 * Linha discreta de custo no fim de cada turno, ao estilo do exemplo
 * (`in 28,6k · out 167 · $0,00`): só `in`/`out`/custo, e só quando há algum
 * total para mostrar (cache e reasoning vivem no detalhe por passo). Com
 * a variante de esforço usada na volta (T41, `variant` das parts
 * `step-finish`), ela fecha a linha: `… · $0,00 · high`.
 */
export function formatTurnTotal(
  totals: Partial<TurnTotals> | null | undefined,
  variant?: unknown,
): string {
  if (!totals || typeof totals !== "object") return ""
  const input = countField(totals.input)
  const output = countField(totals.output)
  const cost = costField(totals.cost)
  if (input === 0 && output === 0 && cost === 0) return ""
  const bits: string[] = []
  if (input > 0) bits.push("in " + formatCompactTokens(input))
  if (output > 0) bits.push("out " + formatCompactTokens(output))
  bits.push(formatTurnCost(cost))
  const name = typeof variant === "string" ? variant.trim().replace(/\s+/g, " ") : ""
  if (name) bits.push(name)
  return bits.join(" · ")
}

/** Detalhe de um passo para o `title` da linha de custo: tokens com cache e custo. */
export function stepFinishTitle(part: StepFinishLikePart): string {
  const totals = cleanStepFinish(part)
  if (!totals) return ""
  const bits: string[] = []
  if (totals.input > 0) bits.push("in " + formatCompactTokens(totals.input))
  if (totals.output > 0) bits.push("out " + formatCompactTokens(totals.output))
  if (totals.reasoning > 0) bits.push("reasoning " + formatCompactTokens(totals.reasoning))
  const cache = totals.cacheRead + totals.cacheWrite
  if (cache > 0) bits.push("cache " + formatCompactTokens(cache))
  bits.push(formatTurnCost(totals.cost))
  return bits.join(" · ")
}

/** Detalhe por passo (um `stepFinishTitle` por linha) para o `title` da linha do turno. */
export function turnDetailTitle(parts: readonly StepFinishLikePart[]): string {
  return dedupeStepFinishes(parts)
    .map((part) => stepFinishTitle(part))
    .filter((line) => line !== "")
    .join("\n")
}
