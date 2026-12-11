/**
 * Perguntas do agente (tool `question` do OpenCode 1.19.6): conversão dos
 * eventos `question.asked` / `question.replied` / `question.rejected` e
 * validação das respostas do cartão. Lógica pura, sem `vscode`.
 *
 * Forma do servidor (esquema do binário 1.19.6; os tipos só existem no SDK v2):
 * - `question.asked`: `{id, sessionID, questions: QuestionInfo[], tool?: {messageID, callID}}`
 *   com `QuestionInfo = {question, header, options: {label, description}[], multiple?, custom?}`;
 * - `question.replied`: `{sessionID, requestID, answers: string[][]}`;
 * - `question.rejected`: `{sessionID, requestID}`.
 * A resposta é `POST /question/{requestID}/reply` com `{answers}` (uma lista
 * de rótulos por pergunta, pela ordem) e a recusa `POST /question/{requestID}/reject`.
 */
import type { QuestionItem, QuestionOption, QuestionRequest } from "../protocol"

/** Tamanho máximo de uma resposta escrita (o resto é cortado). */
export const QUESTION_ANSWER_MAX = 2000

/**
 * Subagentes do OpenCode 1.19.6 a quem a tool `question` fica negada no
 * arranque do servidor. Como no Claude Code (o AskUserQuestion é retirado a
 * todos os subagentes, mesmo listado no `tools`): um subagente não pergunta
 * ao utilizador — devolve o relatório e é o agente principal quem pergunta.
 */
export const NO_QUESTION_SUBAGENTS = ["general", "explore"] as const

function plainRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined
}

/**
 * Junta à config do `OPENCODE_CONFIG_CONTENT` a regra
 * `agent.<subagente>.permission.question = "deny"` para cada subagente de
 * `NO_QUESTION_SUBAGENTS`, mantendo o resto da config de cada agente. Uma
 * `permission` em texto (`"allow"`) vira `{"*": "allow", question: "deny"}`.
 *
 * Desde o T52, `extraSubagents` tem também os nomes dos agentes do projeto
 * definidos como `mode: subagent` nos ficheiros `.opencode/agent/*.md`
 * (lidos do disco no arranque do servidor, parseados por
 * `projectSubagentAgentNames` em `core/agents.ts`): qualquer subagente,
 * incorporado ou personalizado, fica sem a tool `question`.
 */
export function withSubagentQuestionDeny(
  existing: Record<string, unknown> | undefined,
  extraSubagents?: readonly string[],
): Record<string, unknown> {
  const base: Record<string, unknown> = existing ? { ...existing } : {}
  const agents: Record<string, unknown> = { ...(plainRecord(base.agent) ?? {}) }
  const names = [...NO_QUESTION_SUBAGENTS, ...(extraSubagents ?? [])]
  for (const name of names) {
    const agent: Record<string, unknown> = { ...(plainRecord(agents[name]) ?? {}) }
    const current = agent.permission
    const permission: Record<string, unknown> =
      typeof current === "string" ? { "*": current } : { ...(plainRecord(current) ?? {}) }
    permission.question = "deny"
    agent.permission = permission
    agents[name] = agent
  }
  base.agent = agents
  return base
}

/**
 * Uma pergunta só se mostra se vier da sessão da própria conversa (o
 * agente principal). De uma sessão filha (subagente) é recusada logo, sem
 * cartão: os subagentes não perguntam, como no Claude Code.
 */
export function isSubagentQuestion(request: { sessionID: string }, conversationSessionID: string | undefined): boolean {
  return conversationSessionID !== undefined && request.sessionID !== conversationSessionID
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {}
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined
}

function toOption(value: unknown): QuestionOption | undefined {
  const rec = record(value)
  const label = text(rec.label)
  if (!label) return undefined
  const description = text(rec.description)
  return description ? { label, description } : { label }
}

function toItem(value: unknown): QuestionItem | undefined {
  const rec = record(value)
  const question = text(rec.question)
  if (!question) return undefined
  const options = Array.isArray(rec.options)
    ? rec.options.map(toOption).filter((o): o is QuestionOption => o !== undefined)
    : []
  return {
    question,
    header: text(rec.header) ?? "Pergunta",
    options,
    multiple: rec.multiple === true,
    // Omisso no servidor = resposta escrita permitida ("default: true").
    custom: rec.custom !== false,
  }
}

/**
 * `question.asked` -> `QuestionRequest`. Tolerante: perguntas sem texto caem
 * fora; sem `id`, sem `sessionID` ou sem nenhuma pergunta válida devolve
 * `undefined` (nada para mostrar). Uma pergunta sem opções nem resposta
 * escrita não teria como ser respondida: passa a aceitar texto.
 */
export function toQuestionRequest(props: unknown): QuestionRequest | undefined {
  const rec = record(props)
  const id = text(rec.id)
  const sessionID = text(rec.sessionID)
  if (!id || !sessionID) return undefined
  const questions = (Array.isArray(rec.questions) ? rec.questions : [])
    .map(toItem)
    .filter((q): q is QuestionItem => q !== undefined)
    .map((q) => (q.options.length === 0 && !q.custom ? { ...q, custom: true } : q))
  if (questions.length === 0) return undefined
  const request: QuestionRequest = { id, sessionID, questions }
  const callID = text(record(rec.tool).callID)
  if (callID) request.callID = callID
  return request
}

/** Lista de respostas (`string[][]`) só com textos; o resto cai fora. */
export function toAnswerLists(value: unknown): string[][] {
  if (!Array.isArray(value)) return []
  return value.map((answer) =>
    Array.isArray(answer) ? answer.filter((a): a is string => typeof a === "string") : [],
  )
}

/**
 * `question.replied` / `question.rejected` -> resolução. `answers` só vem
 * na resposta; numa recusa fica ausente. `undefined` sem `requestID`.
 */
export function toQuestionResolved(
  type: string,
  props: unknown,
): { sessionID?: string; questionID: string; answers?: string[][] } | undefined {
  const rec = record(props)
  const questionID = text(rec.requestID) ?? text(rec.id)
  if (!questionID) return undefined
  const sessionID = text(rec.sessionID)
  const resolved: { sessionID?: string; questionID: string; answers?: string[][] } = { questionID }
  if (sessionID) resolved.sessionID = sessionID
  if (type === "question.replied") resolved.answers = toAnswerLists(rec.answers)
  return resolved
}

/**
 * Valida e limpa as respostas do cartão contra o pedido: uma lista por
 * pergunta, pela ordem; cada rótulo aparado e sem repetidos; numa pergunta
 * de escolha única, uma só resposta; texto fora das opções só se a pergunta
 * aceita resposta escrita (cortado a `QUESTION_ANSWER_MAX`). Devolve as
 * respostas prontas a enviar, ou uma mensagem de erro em pt-PT.
 */
export function validateQuestionAnswers(
  request: QuestionRequest,
  answers: unknown,
): { answers: string[][] } | { error: string } {
  if (!Array.isArray(answers) || answers.length !== request.questions.length) {
    return { error: "Resposta inválida: o número de respostas não corresponde às perguntas." }
  }
  const clean: string[][] = []
  for (let i = 0; i < request.questions.length; i++) {
    const item = request.questions[i]
    const raw = answers[i]
    if (!Array.isArray(raw)) return { error: `Resposta inválida para "${item.header}".` }
    const labels: string[] = []
    for (const value of raw) {
      if (typeof value !== "string") return { error: `Resposta inválida para "${item.header}".` }
      const trimmed = value.trim()
      if (!trimmed || labels.includes(trimmed)) continue
      const isOption = item.options.some((o) => o.label === trimmed)
      if (!isOption && !item.custom) {
        return { error: `"${item.header}" só aceita as opções propostas.` }
      }
      labels.push(isOption ? trimmed : trimmed.slice(0, QUESTION_ANSWER_MAX))
    }
    if (labels.length === 0) return { error: `Falta responder a "${item.header}".` }
    if (!item.multiple && labels.length > 1) {
      return { error: `"${item.header}" só aceita uma resposta.` }
    }
    clean.push(labels)
  }
  return { answers: clean }
}
