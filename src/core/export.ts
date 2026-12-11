/**
 * Lógica pura de copiar/exportar/marcar mensagens (T50, sem imports de
 * `vscode`, testável em Node):
 *
 * - serialização Markdown de um turno do assistente (texto verbatim, tools
 *   como uma linha `> tool: summary` cada) e de uma mensagem do utilizador;
 * - serialização Markdown/JSON da conversa inteira (`/export`);
 * - nome de ficheiro por omissão seguro para Windows (`<título>.md`);
 * - operações da lista de marcadores (`/bookmarks`): acrescentar/tirar,
 *   normalizar a lista lida do `workspaceState` e filtrar por sessão.
 *
 * As entradas são tolerantes, como nas restantes regras do núcleo: campos em
 * falta ou de outro tipo contam como ausentes e nada lança. As parts são a
 * forma já convertida da UI (`UiPart` do protocolo), para o copiar de um
 * turno e o exportar Markdown poderem reusar o que o webview/bridge já têm;
 * o JSON do export, porém, é a lista crua do servidor (`session.messages`,
 * forma confirmada contra o 1.19.6 real — ver `harness/runs/T50.md`), que a
 * extensão só passa por aqui para texto.
 *
 * Só importa tipos do protocolo: um import de valor sem extensão não
 * resolveria quando o Node corre os testes `.ts` como ESM.
 */
import type { UiPart } from "../protocol"

/** Marcador (bookmark) de uma mensagem: onde está e um excerto para a lista. */
export interface Bookmark {
  sessionID: string
  messageID: string
  excerpt: string
  createdAt: number
}

const EXCERPT_MAX = 120
const TITLE_MAX = 80
export const BOOKMARKS_KEY = "opencodeChat.bookmarks"

// ---------- utilitários tolerantes ----------

function asRecord(v: unknown): Record<string, unknown> | undefined {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined
}

function textField(rec: Record<string, unknown>, key: string): string | undefined {
  const v = rec[key]
  return typeof v === "string" && v !== "" ? v : undefined
}

function positiveNumber(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) && v > 0 ? v : undefined
}

/** Uma linha só, com espaços colapsados e truncada com reticências; `undefined` sem texto. */
function oneLine(v: unknown, max: number): string | undefined {
  if (typeof v !== "string") return undefined
  const cleaned = v.trim().replace(/\s+/g, " ")
  if (!cleaned) return undefined
  return cleaned.length > max ? cleaned.slice(0, max) + "…" : cleaned
}

// ---------- turno -> Markdown ----------

/** Forma mínima de uma part tool para a linha `> tool: summary`. */
export interface ExportToolLike {
  tool?: unknown
  title?: unknown
  input?: unknown
  output?: unknown
  status?: unknown
}

function toolSummaryLine(part: ExportToolLike): string {
  const tool =
    typeof part.tool === "string" && part.tool.trim() !== "" ? part.tool.trim() : "tool"
  // Resumo: título da tool, ou a primeira linha do input/output legível.
  const fromTitle = oneLine(part.title, 200)
  let detail: string | undefined = fromTitle
  if (!detail && typeof part.input === "string" && part.input.trim() !== "") {
    // input chega em JSON compacto; a primeira linha legível serve como pista
    detail = oneLine(part.input.trim().split(/\r\n|\r|\n/)[0], 200)
  }
  if (!detail && typeof part.output === "string" && part.output.trim() !== "") {
    detail = oneLine(part.output.trim().split(/\r\n|\r|\n/)[0], 200)
  }
  const status =
    typeof part.status === "string" && part.status.trim() !== "" && part.status.trim().toLowerCase() !== "completed"
      ? ` (${part.status.trim().toLowerCase()})`
      : ""
  return detail ? `> ${tool}${status}: ${detail}` : `> ${tool}${status}`
}

/**
 * Turno do assistente em Markdown (para "Copiar" e `/copy`):
 * parts `text` verbatim (incluindo cercas de código, sem escapar),
 * `reasoning` fora (é pensamento provisório, não resposta), `tool` como uma
 * linha `> tool: summary` cada e o resto fora (step-finish, patch).
 * Blocos juntam-se com uma linha em branco; turno vazio devolve `""`.
 */
export interface BookmarkableTurn {
  messageID: string
  text: string
}

/**
 * Turno do assistente identificado por `messageID` (T50), com o texto
 * final dele (as parts `text` unidas) para o excerto do marcador. Turnos
 * sem texto (só tools) contam com o Markdown do turno como excerto.
 */
export function assistantTurnOf(
  messages: readonly { role: string; parts?: readonly UiPart[] }[] | null | undefined,
  messageID?: string,
): BookmarkableTurn | undefined {
  if (!Array.isArray(messages)) return undefined
  let last: BookmarkableTurn | undefined
  for (const m of messages) {
    if (!m || m.role !== "assistant" || !Array.isArray(m.parts)) continue
    const mid = m.parts[0]?.messageID
    if (typeof mid !== "string" || mid === "") continue
    const text = m.parts.flatMap((p: UiPart) => (p.type === "text" ? [p.text] : [])).join("")
    last = { messageID: mid, text: text || turnToMarkdown(m.parts) }
    if (messageID !== undefined && mid === messageID) return last
  }
  return messageID === undefined ? last : undefined
}

export function turnToMarkdown(parts: readonly UiPart[] | null | undefined): string {
  if (!Array.isArray(parts)) return ""
  const blocks: string[] = []
  for (const part of parts) {
    if (!part || typeof part !== "object") continue
    if (part.type === "text") {
      const text = typeof part.text === "string" ? part.text : ""
      if (text.trim() !== "") blocks.push(text)
    } else if (part.type === "tool") {
      blocks.push(toolSummaryLine(part))
    }
    // reasoning/step-finish/patch: fora do Markdown copiado
  }
  return blocks.join("\n\n")
}

/** Mensagem do utilizador em Markdown: o texto verbatim (chips ficam de fora). */
export function userTurnToMarkdown(text: unknown): string {
  return typeof text === "string" ? text : ""
}

// ---------- conversa -> Markdown / JSON ----------

/** Mensagem convertida para o export Markdown (forma de `bridge.history`). */
export interface ExportMessage {
  role: unknown
  /** Texto do utilizador (role `user`). */
  text?: unknown
  /** Parts do assistente (role `assistant`). */
  parts?: readonly UiPart[]
}

/**
 * Conversa inteira em Markdown (`/export`): um cabeçalho `# <título>` e, por
 * mensagem, o texto do utilizador tal qual e o turno do assistente como em
 * `turnToMarkdown`. Robusto a mensagens irreconhecíveis ou turnos vazios
 * (saltam); conversa vazia devolve só o cabeçalho (ou `""` sem título).
 */
export function conversationToMarkdown(
  messages: readonly ExportMessage[] | null | undefined,
  title?: unknown,
): string {
  const head = oneLine(typeof title === "string" ? title : undefined, TITLE_MAX)
  const blocks: string[] = []
  if (head) blocks.push("# " + head)
  if (Array.isArray(messages)) {
    for (const m of messages) {
      if (!m || typeof m !== "object") continue
      if (m.role === "user") {
        const text = userTurnToMarkdown(m.text)
        if (text.trim() !== "") blocks.push(text)
      } else if (m.role === "assistant") {
        const md = turnToMarkdown(m.parts)
        if (md.trim() !== "") blocks.push(md)
      }
    }
  }
  return blocks.join("\n\n")
}

/**
 * Conversa inteira em JSON (`/export`): a lista crua do servidor
 * (`session.messages`: `{info, parts}` por mensagem, forma real confirmada
 * na sonda T50), pretty-printed com 2 espaços. Entrada que não seja lista
 * vale por `[]` — nunca lança.
 */
export function conversationToJson(rawMessages: unknown): string {
  return JSON.stringify(Array.isArray(rawMessages) ? rawMessages : [], null, 2)
}

/**
 * Nome de ficheiro por omissão do export: `<título>.md` (ou `.json` com
 * `extension`), limpo para Windows — sem caracteres inválidos
 * (`< > : " / \ | ? *` e controlos), sem pontos/espaços finais e sem nomes
 * reservados (`CON`, `PRN`, …); título vazio/ilegível cai para `sessao`.
 * Trunca a 80 caracteres para não estourar limites de caminho.
 */
export function exportFileName(title: unknown, extension: "md" | "json" = "md"): string {
  const ext = extension === "json" ? "json" : "md"
  let base = typeof title === "string" ? title.trim().replace(/\s+/g, " ") : ""
  base = base.replace(/[<>:"/\\|?*\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim()
  base = base.replace(/\.+$/, "").trim()
  if (base.length > TITLE_MAX) base = base.slice(0, TITLE_MAX).replace(/\.+$/, "").trim()
  if (!base) base = "sessao"
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i.test(base)) base = base + " sessao"
  return `${base}.${ext}`
}

// ---------- marcadores ----------

/** Excerto curto de uma mensagem para a lista de marcadores (uma linha). */
export function bookmarkExcerpt(text: unknown): string {
  return oneLine(text, EXCERPT_MAX) ?? ""
}

/** Marcador novo a partir dos dados da mensagem; `undefined` sem sessão/id. */
export function makeBookmark(
  sessionID: unknown,
  messageID: unknown,
  text: unknown,
  createdAt?: unknown,
): Bookmark | undefined {
  const sid = typeof sessionID === "string" ? sessionID.trim() : ""
  const mid = typeof messageID === "string" ? messageID.trim() : ""
  if (!sid || !mid) return undefined
  return {
    sessionID: sid,
    messageID: mid,
    excerpt: bookmarkExcerpt(text),
    createdAt: positiveNumber(createdAt) ?? Date.now(),
  }
}

/**
 * Lista de marcadores tolerante ao que estiver guardado no `workspaceState`:
 * descarta entradas sem sessão/id, normaliza excerpt/data e deduplica por
 * `(sessionID,messageID)` ficando com a mais recente. Não-lista vale `[]`.
 */
export function cleanBookmarks(raw: unknown): Bookmark[] {
  if (!Array.isArray(raw)) return []
  const byKey = new Map<string, Bookmark>()
  for (const item of raw) {
    const rec = asRecord(item)
    if (!rec) continue
    const bm = makeBookmark(rec.sessionID, rec.messageID, rec.excerpt, rec.createdAt)
    if (!bm) continue
    // o excerto já guardado pode vir com o texto inteiro: re-limpa
    bm.excerpt = bookmarkExcerpt(bm.excerpt)
    const key = bm.sessionID + "\n" + bm.messageID
    const prev = byKey.get(key)
    if (!prev || bm.createdAt >= prev.createdAt) byKey.set(key, bm)
  }
  return [...byKey.values()]
}

/** Marcadores de uma sessão, por ordem de criação (mais recentes primeiro). */
export function bookmarksForSession(
  bookmarks: readonly Bookmark[] | null | undefined,
  sessionID: unknown,
): Bookmark[] {
  const sid = typeof sessionID === "string" ? sessionID.trim() : ""
  if (!sid || !Array.isArray(bookmarks)) return []
  return bookmarks
    .filter((b) => b && b.sessionID === sid)
    .sort((a, b) => b.createdAt - a.createdAt)
}

/**
 * Alterna um marcador: se `(sessionID,messageID)` já está na lista, sai;
 * senão entra. Devolve `{bookmarks, bookmarked}` (o novo estado). Cap de
 * segurança: além de 200 marcadores, os mais antigos caem (a lista vive no
 * `workspaceState` e não deve crescer sem limite).
 */
export function toggleBookmark(
  bookmarks: readonly Bookmark[],
  candidate: Bookmark,
): { bookmarks: Bookmark[]; bookmarked: boolean } {
  const list = cleanBookmarks(bookmarks)
  const idx = list.findIndex(
    (b) => b.sessionID === candidate.sessionID && b.messageID === candidate.messageID,
  )
  if (idx >= 0) {
    list.splice(idx, 1)
    return { bookmarks: list, bookmarked: false }
  }
  list.push(candidate)
  list.sort((a, b) => b.createdAt - a.createdAt)
  return { bookmarks: list.slice(0, 200), bookmarked: true }
}

/** Verdadeiro quando a mensagem está marcada. */
export function isBookmarked(
  bookmarks: readonly Bookmark[] | null | undefined,
  sessionID: unknown,
  messageID: unknown,
): boolean {
  if (!Array.isArray(bookmarks)) return false
  const sid = typeof sessionID === "string" ? sessionID.trim() : ""
  const mid = typeof messageID === "string" ? messageID.trim() : ""
  if (!sid || !mid) return false
  return bookmarks.some((b) => b && b.sessionID === sid && b.messageID === mid)
}
