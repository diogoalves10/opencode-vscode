/**
 * Pure logic for side questions (`/btw`, T59): parsing the question, the
 * prompt sent to the fork, the "Perguntar sobre isto" quote formatting and
 * the title marker that marks a fork session as a side-question session.
 * No `vscode` imports, so it runs under `node --test`.
 *
 * A side question forks the current session (whole session, no messageID),
 * renames the fork with {@link SIDE_QUESTION_MARKER} and asks there with the
 * same model and the read-only `plan` agent. The marker is what lets the
 * session list, the retention pruning and the crash cleanup on activation
 * recognise (and hide/delete) those forks afterwards.
 */

/** Title prefix of a side-question fork session, e.g. `[btw] porque falhou?`. */
export const SIDE_QUESTION_MARKER = "[btw]"

/** Agent used for side questions: `plan` is read-only, so a side answer never changes the project. */
export const SIDE_QUESTION_AGENT = "plan"

/** Maximum length of a side question (chars); longer input is rejected, not silently cut. */
export const SIDE_QUESTION_MAX_LENGTH = 8000

/** Maximum length of the quoted selection prefilled into the composer (chars). */
export const SIDE_QUESTION_QUOTE_MAX_LENGTH = 4000

const TITLE_MAX = 120
const TITLE_QUESTION_MAX = 80

/** A cleaned question: trimmed at the ends, internal line breaks kept; `undefined` when nothing usable remains. */
export function cleanSideQuestion(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined
  const cleaned = value.replace(/\r\n?/g, "\n").trim()
  return cleaned === "" ? undefined : cleaned
}

/** Result of `parseBtwArgs`: a usable question, an empty one, or an overlong one. */
export type BtwArgsResult =
  | { kind: "question"; question: string }
  | { kind: "empty" }
  | { kind: "too-long"; question: string }

/**
 * Parses the arguments of `/btw <question>` (already without the command
 * name, or the raw args string from `parseSlash`): empty/whitespace and
 * non-string input are `"empty"`; over {@link SIDE_QUESTION_MAX_LENGTH}
 * chars is `"too-long"` (the caller shows an error instead of truncating).
 */
export function parseBtwArgs(args: unknown): BtwArgsResult {
  const question = cleanSideQuestion(args)
  if (question === undefined) return { kind: "empty" }
  if (question.length > SIDE_QUESTION_MAX_LENGTH) return { kind: "too-long", question }
  return { kind: "question", question }
}

/**
 * The prompt sent to the fork: a short pt-PT instruction (answer from the
 * copied context only, read-only) followed by the question verbatim.
 * `undefined` for an empty question — the caller must not send anything.
 */
export function buildSideQuestionPrompt(question: unknown): string | undefined {
  const clean = cleanSideQuestion(question)
  if (clean === undefined) return undefined
  return (
    "Pergunta lateral sobre a conversa atual: não faz parte da conversa principal. " +
    "Responde de forma direta e breve, só com base no contexto acima. " +
    "Não edites ficheiros, não corras comandos nem faças alterações: neste pedido és apenas de leitura.\n\n" +
    clean
  )
}

/** One-line short label of a question (whitespace collapsed, truncated); empty question gives the generic label. */
export function sideQuestionShortLabel(question: unknown): string {
  const clean = cleanSideQuestion(question)
  if (clean === undefined) return "Pergunta lateral"
  const oneLine = clean.replace(/\s+/g, " ").trim()
  return oneLine.length > TITLE_QUESTION_MAX ? oneLine.slice(0, TITLE_QUESTION_MAX) + "…" : oneLine
}

/** Fork title for a side question: `[btw] <short question>`, within the usual title limit. */
export function sideQuestionTitle(question: unknown): string {
  const title = `${SIDE_QUESTION_MARKER} ${sideQuestionShortLabel(question)}`
  return title.length > TITLE_MAX ? title.slice(0, TITLE_MAX) + "…" : title
}

/**
 * Whether a session title marks a side-question fork (`[btw] …`, any case,
 * leading spaces ignored). Non-strings and titles that merely mention the
 * marker later on are not side-question sessions.
 */
export function isSideQuestionSession(title: unknown): boolean {
  if (typeof title !== "string") return false
  return title.trimStart().toLowerCase().startsWith(SIDE_QUESTION_MARKER)
}

/**
 * The sessions that are not side-question forks, in the original order and
 * without mutating the input. Used to keep forks out of the session list
 * and out of the `maxSessions` retention count.
 */
export function withoutSideQuestionSessions<T extends { title: string }>(sessions: readonly T[]): T[] {
  return (sessions ?? []).filter((s) => s && !isSideQuestionSession(s.title))
}

/**
 * Composer prefill for "Perguntar sobre isto" (T59): `/btw` plus the
 * selected text as `> ` quote lines. Leading/trailing blank lines drop,
 * CRLF normalises, blank lines inside become a bare `>`, and an overlong
 * selection is cut at the last line boundary within
 * {@link SIDE_QUESTION_QUOTE_MAX_LENGTH} chars. `undefined` when there is
 * no text to quote.
 */
export function formatBtwQuote(selected: unknown): string | undefined {
  if (typeof selected !== "string") return undefined
  const lines = selected.replace(/\r\n?/g, "\n").split("\n")
  while (lines.length > 0 && lines[0].trim() === "") lines.shift()
  while (lines.length > 0 && lines[lines.length - 1].trim() === "") lines.pop()
  if (lines.length === 0) return undefined
  let body = lines.map((l) => (l.trim() === "" ? ">" : `> ${l.replace(/\s+$/u, "")}`)).join("\n")
  if (body.length > SIDE_QUESTION_QUOTE_MAX_LENGTH) {
    const cut = body.slice(0, SIDE_QUESTION_QUOTE_MAX_LENGTH)
    const lastBreak = cut.lastIndexOf("\n")
    body = (lastBreak > 0 ? cut.slice(0, lastBreak) : cut).replace(/\s+$/u, "")
  }
  return `/btw \n${body}`
}
