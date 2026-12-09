/**
 * Code actions (T23): o `CodeActionProvider` da extensão oferece, na
 * lâmpada do editor, "Corrigir com OpenCode" para os diagnósticos da
 * gama pedida (quick fix) e "Explicar com OpenCode" para uma seleção
 * (refactor). Executar uma acção é enviar uma mensagem nova ao agente:
 * a de corrigir leva a mensagem do erro, o ficheiro e as linhas — e o
 * agente `build`, que pode editar —; a de explicar leva a seleção como
 * contexto e o agente `plan`, de só leitura, porque explicar não pede
 * edições. No fim da volta de corrigir, a espera do diff do inline
 * (T22) abre o ficheiro alterado, tal como no `Ctrl+I`.
 *
 * Lógica pura (sem imports de `vscode`), testável em Node: quem lê o
 * documento, os diagnósticos e a seleção é a extensão
 * (`src/extension.ts`), que entrega aqui só formas simples em texto
 * (gamas 0-based, como `vscode.Range`) e recebe de volta as decisões —
 * que acções oferecer, os textos dos prompts e a validação do payload
 * que viaja nos argumentos do comando. Entradas malformadas são
 * ignoradas ou aparadas (diagnóstico sem mensagem nem gama não gera
 * acção; coordenadas negativas ou fracionárias são fixadas por baixo),
 * nunca rebentam o menu de acções por causa de um diagnóstico estranho.
 *
 * A regra da última linha quando a gama termina na coluna 0 de uma
 * linha posterior à primeira (a gama não inclui essa linha) é a mesma
 * de `lineRange` em `src/context.ts`, duplicada de propósito — como a
 * normalização em `inlineChat.ts`, os módulos `core/` só se importam
 * entre si com tipos, porque os testes correm os `.ts` directamente.
 */
import type { AgentName } from "../protocol"

/** Gama em texto simples, 0-based como `vscode.Range` (linhas e colunas). */
export interface TextRangeLike {
  startLine: number
  startCharacter: number
  endLine: number
  endCharacter: number
}

/** Diagnóstico em texto simples, já convertida do `vscode.Diagnostic`. */
export interface DiagnosticLike {
  message: string
  range: TextRangeLike
  /** Rótulo pronto a mostrar ("Erro", "Aviso"…), quando conhecido. */
  severity?: string
  source?: string
  code?: string | number
}

/** Diagnóstico já validado e aparado, pronta para o prompt e o payload. */
export interface NormalizedDiagnostic {
  message: string
  range: TextRangeLike
  severity?: string
  source?: string
  code?: string | number
}

/** Intenção de uma acção de código: corrigir um diagnóstico ou explicar uma seleção. */
export type CodeActionIntent = "fix" | "explain"

export const FIX_ACTION_TITLE = "Corrigir com OpenCode"
export const EXPLAIN_ACTION_TITLE = "Explicar com OpenCode"

/** Acção planeada pelo núcleo; a extensão embrulha-a num `vscode.CodeAction`. */
export interface PlannedCodeAction {
  intent: CodeActionIntent
  title: string
  /** Valor do `CodeActionKind`: `"quickfix"` para corrigir, `"refactor"` para explicar. */
  kindValue: "quickfix" | "refactor"
  /** Gama alvo (0-based): a seleção pedida; do 1.º diagnóstico quando a gama não valida. */
  range: TextRangeLike
  /** Diagnósticos a corrigir (vazia na acção de explicar). */
  diagnostics: NormalizedDiagnostic[]
}

/** Payload validado que viaja nos argumentos do comando da acção. */
export interface CodeActionPayload {
  intent: CodeActionIntent
  /** URI do documento em texto (`uri.toString()`), para o reabrir ao executar. */
  uri: string
  /** Caminho relativo ao workspace, com barras, ex.: `"src/a.ts"`. */
  fileLabel: string
  /** Gama alvo (0-based) na fotografia do documento ao oferecer a acção. */
  range: TextRangeLike
  /** Diagnósticos a corrigir (vazia na acção de explicar). */
  diagnostics: NormalizedDiagnostic[]
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

/** Inteiro `>= 0` de um número (aparado por baixo), ou `undefined` se não for número finito. */
function toNonNegativeInt(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined
  return Math.max(0, Math.floor(value))
}

/** Texto aparado não vazio, ou `undefined`. */
function toText(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined
  const text = value.trim()
  return text === "" ? undefined : text
}

/**
 * Gama validada de uma forma desconhecida: as quatro coordenadas têm de
 * ser números finitos (fixadas a inteiros `>= 0`) e o fim nunca fica
 * antes do início — um fim recuado vale pelo início (gama vazia).
 */
export function normalizeRange(value: unknown): TextRangeLike | undefined {
  if (!isRecord(value)) return undefined
  const startLine = toNonNegativeInt(value.startLine)
  const startCharacter = toNonNegativeInt(value.startCharacter)
  const endLine = toNonNegativeInt(value.endLine)
  const endCharacter = toNonNegativeInt(value.endCharacter)
  if (
    startLine === undefined ||
    startCharacter === undefined ||
    endLine === undefined ||
    endCharacter === undefined
  ) {
    return undefined
  }
  if (endLine < startLine || (endLine === startLine && endCharacter < startCharacter)) {
    return { startLine, startCharacter, endLine: startLine, endCharacter: startCharacter }
  }
  return { startLine, startCharacter, endLine, endCharacter }
}

function normalizeCode(value: unknown): string | number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value
  return toText(value)
}

/** Um diagnóstico validado, ou `undefined` quando não tem mensagem nem gama utilizáveis. */
export function normalizeDiagnostic(value: unknown): NormalizedDiagnostic | undefined {
  if (!isRecord(value)) return undefined
  const message = toText(value.message)
  const range = normalizeRange(value.range)
  if (!message || !range) return undefined
  const severity = toText(value.severity)
  const source = toText(value.source)
  const code = normalizeCode(value.code)
  return {
    message,
    range,
    ...(severity ? { severity } : {}),
    ...(source ? { source } : {}),
    ...(code !== undefined ? { code } : {}),
  }
}

/**
 * Diagnósticos utilizáveis de uma lista desconhecida, sem duplicados
 * exactos (mensagem, gama, severidade, fonte e código): o VS Code pode
 * repetir o mesmo diagnóstico no contexto e um menu com a mesma acção
 * duas vezes não ajuda ninguém.
 */
export function normalizeDiagnostics(diagnostics: readonly unknown[]): NormalizedDiagnostic[] {
  if (!Array.isArray(diagnostics)) return []
  const seen = new Set<string>()
  const result: NormalizedDiagnostic[] = []
  for (const value of diagnostics) {
    const diagnostic = normalizeDiagnostic(value)
    if (!diagnostic) continue
    const key = JSON.stringify([
      diagnostic.message,
      diagnostic.range,
      diagnostic.severity ?? "",
      diagnostic.source ?? "",
      diagnostic.code ?? "",
      typeof diagnostic.code,
    ])
    if (seen.has(key)) continue
    seen.add(key)
    result.push(diagnostic)
  }
  return result
}

/**
 * Linhas visíveis (1-based) de uma gama: quando ela termina na coluna 0
 * de uma linha posterior à primeira, essa última linha fica de fora —
 * a mesma regra de `lineRange` em `src/context.ts`.
 */
export function displayLines(range: TextRangeLike): { start: number; end: number } {
  const normalized = normalizeRange(range) ?? {
    startLine: 0,
    startCharacter: 0,
    endLine: 0,
    endCharacter: 0,
  }
  const endLine =
    normalized.endCharacter === 0 && normalized.endLine > normalized.startLine
      ? normalized.endLine - 1
      : normalized.endLine
  return { start: normalized.startLine + 1, end: endLine + 1 }
}

/** Sufixo `#L10` ou `#L10-20` (1-based) da gama, como nos chips de seleção. */
export function lineRangeLabel(range: TextRangeLike): string {
  const { start, end } = displayLines(range)
  return start === end ? `#L${start}` : `#L${start}-${end}`
}

/** Referência `ficheiro#L10-20` pronta para o prompt. */
export function formatFileLineRef(fileLabel: string, range: TextRangeLike): string {
  return `${fileLabel.trim()}${lineRangeLabel(range)}`
}

/** A gama é vazia (cursor sem seleção)? */
export function isEmptyRange(range: TextRangeLike): boolean {
  return range.startLine === range.endLine && range.startCharacter === range.endCharacter
}

/**
 * O pedido de um tipo de acção (`context.only`) casa com o tipo oferecido?
 * Sem pedido vale tudo; um pedido genérico (`"refactor"`) casa com
 * acções desse tipo e dos subtipos (`"refactor.extract"`), mas um pedido
 * específico não casa com o tipo genérico — pedir subtipos de refactor
 * não mostra o explicar, que é um refactor genérico. É o VS Code quem
 * volta a filtrar o que mostramos, isto só evita oferecer à toa.
 */
function kindMatches(only: string | undefined, offered: string): boolean {
  if (only === undefined || only === "") return true
  return offered === only || offered.startsWith(`${only}.`)
}

/** Entrada do planeamento: diagnósticos do contexto, gama pedida e tipo pedido. */
export interface PlanCodeActionsInput {
  diagnostics: readonly unknown[]
  range: unknown
  only?: string
}

/**
 * Acções a oferecer para a gama pedida: "Corrigir com OpenCode" quando
 * há diagnósticos utilizáveis no contexto (uma só acção, com todos —
 * corrigir um por um em mensagens separadas obrigaria a voltar à
 * lâmpada por cada erro) e "Explicar com OpenCode" quando a gama pedida
 * é uma seleção não vazia. Corrigir vem primeiro.
 */
export function planCodeActions(input: PlanCodeActionsInput): PlannedCodeAction[] {
  const diagnostics = normalizeDiagnostics(input.diagnostics ?? [])
  const requestedRange = normalizeRange(input.range)
  const range = requestedRange ?? diagnostics[0]?.range ?? {
    startLine: 0,
    startCharacter: 0,
    endLine: 0,
    endCharacter: 0,
  }
  const actions: PlannedCodeAction[] = []
  if (diagnostics.length > 0 && kindMatches(input.only, "quickfix")) {
    actions.push({
      intent: "fix",
      title: FIX_ACTION_TITLE,
      kindValue: "quickfix",
      range,
      diagnostics,
    })
  }
  // Explicar é para a seleção pedida: sem gama válida não há seleção
  // para explicar, mesmo que um diagnóstico tenha gama própria.
  if (requestedRange && !isEmptyRange(requestedRange) && kindMatches(input.only, "refactor")) {
    actions.push({
      intent: "explain",
      title: EXPLAIN_ACTION_TITLE,
      kindValue: "refactor",
      range,
      diagnostics: [],
    })
  }
  return actions
}

/** Agente de cada intenção: corrigir edita (`build`); explicar só lê (`plan`). */
export function agentForCodeAction(intent: CodeActionIntent): AgentName {
  return intent === "fix" ? "build" : "plan"
}

function diagnosticDetails(diagnostic: NormalizedDiagnostic): string {
  const parts = [diagnostic.severity, diagnostic.source, diagnostic.code?.toString()]
    .map((p) => (typeof p === "string" ? p.trim() : ""))
    .filter((p) => p !== "")
  return parts.length > 0 ? ` (${parts.join("; ")})` : ""
}

/**
 * Texto da mensagem de corrigir: o ficheiro e as linhas de cada
 * diagnóstico, com os detalhes quando o servidor os traz (severidade,
 * fonte, código) e a mensagem do erro. `undefined` sem ficheiro ou sem
 * diagnóstico utilizável — a extensão não envia nada nesses casos.
 */
export function buildFixPrompt(
  fileLabel: unknown,
  diagnostics: readonly unknown[],
): string | undefined {
  const file = toText(fileLabel)
  const usable = normalizeDiagnostics(diagnostics)
  if (!file || usable.length === 0) return undefined
  if (usable.length === 1) {
    const diagnostic = usable[0]
    const ref = formatFileLineRef(file, diagnostic.range)
    return `Corrige este erro em ${ref}${diagnosticDetails(diagnostic)}:\n\n${diagnostic.message}`
  }
  const lines = usable.map(
    (d) => `- ${formatFileLineRef(file, d.range)}${diagnosticDetails(d)}: ${d.message}`,
  )
  return `Corrige estes diagnósticos:\n${lines.join("\n")}`
}

/**
 * Texto da mensagem de explicar: a seleção vai como contexto (chip de
 * seleção no envio); aqui fica só o pedido com a referência dela.
 * `undefined` sem ficheiro ou gama válida.
 */
export function buildExplainPrompt(fileLabel: unknown, range: unknown): string | undefined {
  const file = toText(fileLabel)
  const usable = normalizeRange(range)
  if (!file || !usable) return undefined
  return `Explica a seleção em ${formatFileLineRef(file, usable)}.`
}

/**
 * Gama aparada ao documento actual: o documento pode ter encolhido
 * entre oferecer a acção e executá-la, e as linhas fora do fim vão
 * para a última linha (as colunas ficam como estão — quem lê o texto
 * é o `vscode.Range`, que o VS Code próprio apara ao ler). Se nem o
 * início da gama existe já, a gama colapsa para vazia nessa última
 * linha, para quem chama poder recusar a acção em vez de ler texto
 * que já não é o fotografado. Um contador de linhas inválido vale por
 * um documento de uma linha.
 */
export function clampRangeToLineCount(
  range: unknown,
  lineCount: unknown,
): TextRangeLike | undefined {
  const usable = normalizeRange(range)
  if (!usable) return undefined
  const lines = toNonNegativeInt(lineCount)
  const last = lines === undefined || lines === 0 ? 0 : lines - 1
  if (usable.startLine > last) {
    return {
      startLine: last,
      startCharacter: usable.startCharacter,
      endLine: last,
      endCharacter: usable.startCharacter,
    }
  }
  return {
    startLine: usable.startLine,
    startCharacter: usable.startCharacter,
    endLine: Math.min(usable.endLine, last),
    endCharacter: usable.endCharacter,
  }
}

/**
 * Valida o payload que a extensão meteu nos argumentos do comando (ou
 * o que vier de fora, se o comando for invocado à mão): intenção
 * conhecida, URI e ficheiro não vazios, gama válida e, para corrigir,
 * pelo menos um diagnóstico utilizável. Na acção de explicar os
 * diagnósticos são deitados fora. `undefined` quando não dá para
 * executar nada com segurança.
 */
export function parseCodeActionPayload(raw: unknown): CodeActionPayload | undefined {
  if (!isRecord(raw)) return undefined
  const intent = raw.intent === "fix" || raw.intent === "explain" ? raw.intent : undefined
  const uri = toText(raw.uri)
  const fileLabel = toText(raw.fileLabel)
  const range = normalizeRange(raw.range)
  if (!intent || !uri || !fileLabel || !range) return undefined
  if (intent === "explain") {
    return { intent, uri, fileLabel, range, diagnostics: [] }
  }
  const diagnostics = normalizeDiagnostics(Array.isArray(raw.diagnostics) ? raw.diagnostics : [])
  if (diagnostics.length === 0) return undefined
  return { intent, uri, fileLabel, range, diagnostics }
}
