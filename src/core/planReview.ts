/**
 * Lógica pura da revisão do plano (T56, sem imports de `vscode`, testável
 * em Node):
 *
 * - extrair o texto do plano das parts do assistente de um turno;
 * - construir o prompt de implementação (`Implementar`) e o prompt de
 *   feedback (`Enviar feedback`: diff linha a linha do original contra o
 *   editado + comentários do utilizador);
 * - detectar comentários do utilizador no documento editado: linhas que
 *   começam com `> ` e blocos `<!-- -->`.
 *
 * As entradas são tolerantes, como nas restantes regras do núcleo: campos
 * em falta ou de outro tipo contam como ausentes e nada lança. O diff de
 * linhas reutiliza `unifiedPatchFromBeforeAfter` de `src/core/inlineDiff.ts`
 * (feito para patches de ficheiros, mas serve qualquer texto com um nome de
 * cabeçalho artificial); quando o patch não se consegue sintetizar (textos
 * iguais ou demasiado grandes para o teto LCS daquela função), o resumo cai
 * para a contagem de linhas `+`/`-`/`~` sem patch completo.
 *
 * Só importa tipos do protocolo e funções de valor dos outros módulos do
 * núcleo com extensão explícita (`.ts`): um import de valor sem extensão não
 * resolveria quando o Node corre os testes como ESM.
 */
import type { UiPart } from "../protocol"
import { unifiedPatchFromBeforeAfter } from "./inlineDiff.ts"

const PLAN_TEXT_MAX = 200_000
const COMMENTS_MAX = 20_000
const FEEDBACK_DIFF_MAX = 20_000

export interface PlanTurn {
  /** Id da mensagem do assistente (`msg_…` nas parts que trazem texto/tool). */
  messageID: string
  /** Texto do plano (parts `text` unidas, como em `turnToMarkdown`). */
  text: string
}

function asRecord(v: unknown): Record<string, unknown> | undefined {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined
}

/**
 * Texto do plano de um turno do assistente: as parts `text` unidas
 * verbatim, tal como `turnToMarkdown` em `src/core/export.ts` — sem
 * tools, sem reasoning, sem step-finish. Turno vazio (ou só com texto em
 * branco) devolve `""`.
 */
export function planTextOfParts(parts: readonly UiPart[] | null | undefined): string {
  if (!Array.isArray(parts)) return ""
  const text = parts
    .flatMap((p) => (p && p.type === "text" && typeof p.text === "string" ? [p.text] : []))
    .join("")
  return text.trim() === "" ? "" : text
}

/**
 * Último turno do assistente com texto de plano não vazio do histórico já
 * convertido (`bridge.history`), no formato de `assistantTurnOf` em
 * `core/export.ts`. Com `messageID`, só esse turno conta. Turnos só de
 * tools (assinaturas de part vazias incluídas) são saltados, como nas
 * outras procuras de turno.
 */
export function lastPlanTurn(
  messages: readonly { role: string; parts?: readonly UiPart[] }[] | null | undefined,
  messageID?: string,
): PlanTurn | undefined {
  if (!Array.isArray(messages)) return undefined
  let last: PlanTurn | undefined
  for (const m of messages) {
    if (!m || m.role !== "assistant" || !Array.isArray(m.parts)) continue
    const wanted = typeof messageID === "string" && messageID.trim() !== "" ? messageID.trim() : undefined
    if (wanted !== undefined) {
      const own = m.parts.find(
        (p: UiPart) => p && typeof (p as { messageID?: unknown }).messageID === "string" && (p as { messageID?: string }).messageID === wanted,
      )
      if (!own) continue
    }
    const text = planTextOfParts(m.parts as readonly UiPart[])
    if (text.trim() === "") continue
    const mid = m.parts.find(
      (p: UiPart) => p && typeof (p as { messageID?: unknown }).messageID === "string" && (p as { messageID?: string }).messageID !== "",
    ) as { messageID?: string } | undefined
    const id = wanted ?? mid?.messageID
    if (!id) continue
    last = { messageID: id, text }
    if (wanted !== undefined) return last
  }
  return messageID === undefined || (typeof messageID === "string" && messageID.trim() === "") ? last : undefined
}

/**
 * Nome do documento untitled do plano: `plan-<curto>.md`, onde `<curto>`
 * são os primeiros 8 caracteres alfanuméricos do id da sessão (sem o
 * prefixo `ses_` quando ele existe). Id vazio ou ilegível cai para
 * `plan-sessao.md`. Com `messageID`, junta os últimos 6 caracteres dele:
 * cada plano da sessão tem o seu documento.
 */
export function planDocumentName(sessionID: unknown, messageID?: unknown): string {
  const raw = typeof sessionID === "string" ? sessionID.trim() : ""
  const withoutPrefix = raw.replace(/^ses_/i, "")
  const alnum = withoutPrefix.replace(/[^0-9a-zA-Z]/g, "")
  const short = alnum.slice(0, 8) || "sessao"
  const turn = typeof messageID === "string" ? messageID.replace(/[^0-9a-zA-Z]/g, "").slice(-6) : ""
  return turn ? `plan-${short}-${turn}.md` : `plan-${short}.md`
}

/**
 * Documento inicial do plano: o texto do plano tal qual, com um cabeçalho
 * curto (pt-PT) que ensina as duas formas de comentar. O cabeçalho sai
 * quando o documento volta do utilizador (`stripPlanDocumentHeader`), para
 * o diff e o prompt de implementação compararem só o plano.
 */
export function planDocumentText(planText: unknown): string {
  const text = typeof planText === "string" ? planText : ""
  if (text.trim() === "") return ""
  const header = [
    "<!-- Plano gerado pelo agente plan.",
    "Edita-o livremente. Os teus comentários vão como linhas a começar por",
    "`> ` ou em blocos de comentário HTML. \"Implementar\" usa o texto abaixo",
    "desta nota; \"Enviar feedback\" manda as alterações e os comentários",
    "ao agente para rever o plano. -->",
    "",
  ].join("\n")
  return `${header}\n${text.replace(/\s+$/, "")}\n`
}

/**
 * Tira o cabeçalho inicial de `planDocumentText` do documento editado.
 * Sem cabeçalho (ou com um documento começado pelo utilizador), devolve o
 * texto tal qual ela — trim só quando o cabeçalho estava presente.
 */
export function stripPlanDocumentHeader(documentText: unknown): string {
  const text = typeof documentText === "string" ? documentText.replace(/\r\n/g, "\n") : ""
  if (!text.startsWith("<!-- Plano gerado pelo agente plan.")) return text
  const close = text.indexOf("-->")
  if (close < 0) return text
  return text.slice(close + 3).replace(/^\s*\n/, "").replace(/\s+$/, "")
}

/** Um comentário do utilizador dentro do documento do plano editado. */
export interface PlanComment {
  /** Texto limpo do comentário (sem o `> ` inicial nem os marcadores HTML). */
  text: string
  /** Linha (1-based) no documento onde o comentário começa. */
  line: number
}

function cleanCommentLines(lines: string[]): string {
  return lines
    .map((l) => l.trim())
    .filter((l) => l !== "")
    .join("\n")
    .trim()
}

/**
 * Extrai os comentários do utilizador do documento do plano: linhas que
 * começam com `> ` (a linha é o texto depois do prefixo; linhas `>` vazias
 * fecham? não — cada linha `> ` é um comentário na sua linha) e blocos
 * `<!-- ... -->` (multi-linha incluídos; um bloco sem fecho vai até ao fim
 * do documento). O cabeçalho inicial do documento (`planDocumentText`) não
 * é um comentário: é saltado tal qual. Linhas e blocos vazios depois do
 * trim não contam. Ordem é a do documento.
 */
export function planCommentsOf(documentText: unknown): PlanComment[] {
  if (typeof documentText !== "string") return []
  let text = documentText.replace(/\r\n/g, "\n")
  // O cabeçalho inicial não é feedback do utilizador.
  if (text.startsWith("<!-- Plano gerado pelo agente plan.")) {
    const close = text.indexOf("-->")
    if (close >= 0) {
      // Mantém as quebras de linha do cabeçalho para os números de linha
      // continuarem a apontar para o documento original do utilizador.
      const header = text.slice(0, close + 3)
      const headerNewlines = (header.match(/\n/g) ?? []).length
      text = "\n".repeat(headerNewlines) + text.slice(close + 3)
    }
  }
  const lines = text.split("\n")
  const out: PlanComment[] = []
  let i = 0
  while (i < lines.length) {
    const line = lines[i]
    const trimmed = line.trim()
    if (trimmed.startsWith("<!--")) {
      const startLine = i + 1
      const body: string[] = []
      const firstClose = trimmed.indexOf("-->", 4)
      if (firstClose >= 0) {
        body.push(trimmed.slice(4, firstClose))
        i++
      } else {
        body.push(trimmed.slice(4))
        i++
        while (i < lines.length) {
          const closeIdx = lines[i].indexOf("-->")
          if (closeIdx >= 0) {
            body.push(lines[i].slice(0, closeIdx))
            i++
            break
          }
          body.push(lines[i])
          i++
        }
      }
      const clean = cleanCommentLines(body)
      if (clean) out.push({ text: clean, line: startLine })
      continue
    }
    if (/^>\s?/.test(trimmed) && trimmed !== ">") {
      const clean = trimmed.replace(/^>\s?/, "").trim()
      if (clean) out.push({ text: clean, line: i + 1 })
    }
    i++
  }
  return out
}

/**
 * Resumo linha a linha do diff entre o plano original e o documento
 * editado (sem o cabeçalho inicial). Usa o patch unificado de
 * `core/diff.ts`/`core/inlineDiff.ts` quando ele se sintetiza; textos
 * iguais devolvem `""`. Quando a síntese falha (textos acima do teto LCS,
 * ex.: planos muito grandes), cai para a contagem simples `+`/`-`/`~` por
 * posição — nunca lança. O resultado é truncado a
 * `FEEDBACK_DIFF_MAX` caracteres.
 */
export function planDiffSummary(original: unknown, edited: unknown): string {
  const before = typeof original === "string" ? original.replace(/\r\n/g, "\n") : ""
  const afterRaw = typeof edited === "string" ? edited : ""
  const after = stripPlanDocumentHeader(afterRaw).replace(/\r\n/g, "\n")
  const a = before.replace(/\s+$/, "")
  const b = after.replace(/\s+$/, "")
  if (a === b) return ""
  const patch = unifiedPatchFromBeforeAfter("plano.md", before, stripPlanDocumentHeader(afterRaw))
  if (patch) {
    return patch.length > FEEDBACK_DIFF_MAX ? patch.slice(0, FEEDBACK_DIFF_MAX) + "\n…" : patch
  }
  const aLines = before.split("\n")
  const bLines = after.split("\n")
  const parts: string[] = []
  const max = Math.max(aLines.length, bLines.length)
  let adds = 0
  let dels = 0
  let changed = 0
  for (let idx = 0; idx < max; idx++) {
    const x = aLines[idx]
    const y = bLines[idx]
    if (x === y) continue
    if (x === undefined) adds++
    else if (y === undefined) dels++
    else changed++
  }
  parts.push(`Resumo: +${adds} linhas, -${dels} linhas, ~${changed} linhas alteradas.`)
  const shown: string[] = []
  for (let idx = 0; idx < max && shown.length < 60; idx++) {
    const x = aLines[idx]
    const y = bLines[idx]
    if (x === y) continue
    if (x !== undefined) shown.push(`-${x}`)
    if (y !== undefined) shown.push(`+${y}`)
  }
  if (shown.length) parts.push(shown.join("\n"))
  const joined = parts.join("\n")
  return joined.length > FEEDBACK_DIFF_MAX ? joined.slice(0, FEEDBACK_DIFF_MAX) + "\n…" : joined
}

/**
 * Prompt do "Implementar" (T56): a instrução pt-PT seguida do texto actual
 * do documento (editado ou original, já sem o cabeçalho inicial). Texto
 * vazio depois do trim devolve `""` — quem chama não envia nada.
 */
export function buildImplementPrompt(documentText: unknown): string {
  const body = stripPlanDocumentHeader(
    typeof documentText === "string" ? documentText : "",
  ).trim()
  if (!body) return ""
  const capped = body.length > PLAN_TEXT_MAX ? body.slice(0, PLAN_TEXT_MAX) + "\n…" : body
  return `Implementa o plano seguinte.\n\n${capped}`
}

/**
 * Prompt do "Enviar feedback" (T56): pede um plano revisto, com o diff
 * entre o original e o editado e os comentários do utilizador. Sem diff
 * nem comentários devolve `""` — quem chama avisa em vez de enviar.
 */
export function buildFeedbackPrompt(originalPlan: unknown, documentText: unknown): string {
  const original = typeof originalPlan === "string" ? originalPlan : ""
  const edited =
    typeof documentText === "string" ? stripPlanDocumentHeader(documentText) : ""
  const comments = planCommentsOf(documentText)
  const diff = planDiffSummary(original, edited)
  if (!diff && comments.length === 0) return ""
  const sections: string[] = [
    "Revi o plano e editei o documento. Por favor, apresenta um plano revisto.",
  ]
  if (diff) sections.push("Alterações que fiz ao plano:\n\n" + diff)
  if (comments.length > 0) {
    const listed = comments
      .map((c) => `- (linha ${c.line}) ${c.text.replace(/\n/g, " ")}`)
      .join("\n")
    const capped =
      listed.length > COMMENTS_MAX ? listed.slice(0, COMMENTS_MAX) + "\n…" : listed
    sections.push("Os meus comentários:\n\n" + capped)
  }
  return sections.join("\n\n")
}

/**
 * Guarda do "Rejeitar"/da barra de revisão (T56): a revisão só existe para
 * um turno do assistente com texto de plano conhecido desta sessão.
 * `messageID` vazio ou desconhecido vale `false` — o mesmo contrato de
 * `hasAssistantMessage` em `core/slash.ts`, aplicado ao texto do plano.
 */
export function hasPlanTurn(
  messages: readonly { role: string; parts?: readonly UiPart[] }[] | null | undefined,
  messageID: unknown,
): boolean {
  if (typeof messageID !== "string" || messageID.trim() === "") return false
  return lastPlanTurn(messages, messageID.trim()) !== undefined
}
