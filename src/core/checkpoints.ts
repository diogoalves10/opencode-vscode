/**
 * Associação entre o id provisório de uma mensagem enviada ao vivo e o id
 * real que o servidor lhe dá (T17, revisão): sem isto, o botão "Voltar a
 * este ponto" só funcionava nas mensagens vindas do histórico, porque a
 * bolha otimista leva um UUID que o servidor não conhece.
 *
 * A extensão mostra a bolha logo ao enviar, com um id provisório, e o
 * servidor responde depois com `message.updated` (`role === "user"`) já com
 * o id real (`msg_…`). Esta fila guarda os provisórios por enviar ainda por
 * associar, por ordem de envio: cada id real que chega da sessão activa
 * associa-se ao provisório mais antigo pendente. Chegadas sem provisório
 * pendente — mensagens de slash commands e de comandos do projeto, que
 * também geram mensagens do utilizador no servidor mas não passam por
 * `send`, ou repetições que a bridge já devia ter filtrado — são ignoradas
 * e não consomem nada da fila.
 *
 * Lógica pura (sem imports de `vscode`), testável em Node.
 */

/** Um provisório já associado ao id real do servidor. */
export interface UserMessageAssociation {
  /** Id provisório (UUID) com que a bolha foi mostrada ao webview. */
  tempID: string
  /** Id real do servidor (`msg_…`) para essa mesma mensagem. */
  messageID: string
}

export class PendingUserMessageIDs {
  /** Sessão dona da fila; `undefined` enquanto nenhuma é conhecida. */
  private sessionID: string | undefined
  /** Ids provisórios ainda por associar, por ordem de envio. */
  private queue: string[] = []
  /** Provisório -> real, das associações já feitas nesta sessão. */
  private readonly realByTemp = new Map<string, string>()
  /** Ids reais já associados, para uma repetição não consumir outro provisório. */
  private readonly associatedReal = new Set<string>()

  /**
   * Fixa a sessão activa. Mudar para outra sessão (ou para nenhuma) descarta
   * a fila e as associações da anterior; repetir a mesma sessão não mexe
   * em nada. É o mesmo contrato de `PendingPermissions.setSession`.
   */
  setSession(sessionID: string | undefined): void {
    if (sessionID === this.sessionID) return
    this.sessionID = sessionID
    this.clear()
  }

  /** Esvazia a fila e as associações, mantendo a sessão fixada. */
  clear(): void {
    this.queue = []
    this.realByTemp.clear()
    this.associatedReal.clear()
  }

  /**
   * Põe um id provisório no fim da fila, quando uma mensagem é enviada
   * nesta sessão. Sem sessão conhecida, a do envio passa a ser a activa;
   * envio de outra sessão, id vazio ou id já pendente/associado são
   * ignorados. Devolve `true` se ficou pendente.
   */
  add(tempID: string, sessionID: string): boolean {
    if (!tempID || !sessionID) return false
    if (this.sessionID === undefined) this.sessionID = sessionID
    if (sessionID !== this.sessionID) return false
    if (this.queue.includes(tempID) || this.realByTemp.has(tempID)) return false
    this.queue.push(tempID)
    return true
  }

  /**
   * Tira um provisório da fila sem o associar (o envio falhou no servidor:
   * esse id nunca vai chegar, e deixá-lo na fila roubaria o id real da
   * mensagem seguinte). Id já associado ou desconhecido não faz nada.
   * Devolve `true` se estava pendente.
   */
  discard(tempID: string): boolean {
    const idx = this.queue.indexOf(tempID)
    if (idx < 0) return false
    this.queue.splice(idx, 1)
    return true
  }

  /**
   * Associa o id real que acabou de chegar ao provisório mais antigo
   * pendente e devolve a associação, para a extensão a mandar ao webview
   * (`userMessageID`). Sem pendente, de outra sessão, com id vazio ou com
   * um id real já associado devolve `undefined` (ignorar) e não consome
   * nada da fila — é o caso das mensagens que os slash commands e os
   * comandos do projeto geram no servidor sem passar por `send`.
   */
  associate(sessionID: string, messageID: string): UserMessageAssociation | undefined {
    if (!messageID || sessionID !== this.sessionID) return undefined
    if (this.associatedReal.has(messageID)) return undefined
    const tempID = this.queue.shift()
    if (tempID === undefined) return undefined
    this.realByTemp.set(tempID, messageID)
    this.associatedReal.add(messageID)
    return { tempID, messageID }
  }

  /** Id real já associado a um provisório desta sessão, ou `undefined`. */
  realIDFor(tempID: string): string | undefined {
    return this.realByTemp.get(tempID)
  }

  /** Cópia dos provisórios ainda por associar, por ordem de envio. */
  pending(): string[] {
    return [...this.queue]
  }

  /** Sessão dona da fila, ou `undefined` enquanto nenhuma é conhecida. */
  get currentSessionID(): string | undefined {
    return this.sessionID
  }
}

// ---------- Editar um pedido anterior e reenviar (T54) ----------

/**
 * Guarda de "Editar" por mensagem (T54): o mesmo critério do "Voltar a
 * este ponto" (T17) — o id é o real do servidor, conhecido no histórico
 * da conversa — mais o estado ao vivo: sem sessão em curso, fora de uma
 * invocação de slash (`/` no texto, que nunca tem id associado nesta
 * vista), sem pendente temporário por associar e com a conversa livre.
 * O webview chama-a para mostrar/desactivar o botão e a extensão
 * volta a validá-la antes de tocar na sessão (`editUserMessage`).
 */
export interface EditableUserMessageInput {
  /** Texto (já unido) da mensagem do utilizador no histórico. */
  text: string | undefined
  /** A conversa está a correr uma volta (`busy`)? */
  busy: boolean
  /** Há algum provisório ainda por associar ao id real do servidor? */
  hasPendingTempID: boolean
}

/** Sim se a mensagem pode ser editada e reenviada (ver `EditableUserMessageInput`). */
export function canEditUserMessage(input: EditableUserMessageInput): boolean {
  if (input.text === undefined || input.text.trim() === "") return false
  if (input.text.startsWith("/")) return false
  if (input.hasPendingTempID) return false
  return !input.busy
}

/** Texto a pré-preencher no editor inline: o original, sem aparar (T54). */
export function editPrefillText(text: string | undefined): string {
  return typeof text === "string" ? text : ""
}

/**
 * Texto editado pronto a reenviar, ou `undefined` quando não há nada
 * para enviar (vazio ou só espaços). O interior fica como está — só as
 * pontas são aparadas, como num envio normal.
 */
export function editedTextToSend(edited: string | undefined): string | undefined {
  if (typeof edited !== "string") return undefined
  const trimmed = edited.trim()
  return trimmed === "" ? undefined : trimmed
}

/**
 * Part de ficheiro reutilizável de uma mensagem anterior (T54): forma
 * crua de `FilePart` do SDK v1 (`{type:"file", mime, filename?, url}`),
 * tal como chega em `session.messages`. Só o que o servidor devolve é
 * reutilizado — ids/sessão/mensagem/fonte de quem o criou ficam de
 * fora, e uma part sem `mime`/`url` utilizáveis (ou `url` que não seja
 * `data:`/`http:`/`https:`/`file:`) é descartada em vez de ir.
 */
export interface ReusableFilePart {
  type: "file"
  mime: string
  filename?: string
  url: string
}

function asRecord(v: unknown): Record<string, unknown> | undefined {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined
}

function isReusableFileURL(url: string): boolean {
  if (url.startsWith("data:")) return true
  try {
    const u = new URL(url)
    return u.protocol === "http:" || u.protocol === "https:" || u.protocol === "file:"
  } catch {
    return false
  }
}

/** Construir as parts de ficheiro reutilizáveis de uma mensagem crua do servidor. */
export function reusableFileParts(rawMessage: unknown): ReusableFilePart[] {
  const rec = asRecord(rawMessage)
  const parts = rec?.parts
  if (!Array.isArray(parts)) return []
  const out: ReusableFilePart[] = []
  for (const part of parts) {
    const p = asRecord(part)
    if (!p || p.type !== "file") continue
    const mime = typeof p.mime === "string" ? p.mime.trim() : ""
    const url = typeof p.url === "string" ? p.url.trim() : ""
    if (!mime || !url || !isReusableFileURL(url)) continue
    const filename = typeof p.filename === "string" && p.filename.trim() !== "" ? p.filename.trim() : undefined
    out.push(filename ? { type: "file", mime, filename, url } : { type: "file", mime, url })
  }
  return out
}

/**
 * Parts finais de um reenvio editado (T54): as imagens reutilizadas
 * primeiro (a mesma posição relativa que tinham no envio original de
 * T51) e o texto editado no fim; sem imagens, é só o texto. Parts sem
 * forma reutilizável são descartadas por `reusableFileParts`.
 */
export type EditResendPart =
  | { type: "text"; text: string }
  | { type: "file"; mime: string; filename?: string; url: string }

export function buildEditResendParts(editedText: string, rawMessage: unknown): EditResendPart[] {
  const files = reusableFileParts(rawMessage)
  return [...files, { type: "text", text: editedText }]
}

// ---------- Checkpoint variants from the rewind menu (T64) ----------

import { fileChangeKey, isCreatedFileChange, mergeFileChanges, type FileChange } from "./diff.ts"

/** The four ways to go back to a user message from the rewind menu (T64). */
export type CheckpointVariant = "codeAndConversation" | "conversationOnly" | "codeOnly" | "summarizeFromHere"

/** Validates a variant string coming from the webview; anything else is refused. */
export function isCheckpointVariant(value: unknown): value is CheckpointVariant {
  return (
    value === "codeAndConversation" ||
    value === "conversationOnly" ||
    value === "codeOnly" ||
    value === "summarizeFromHere"
  )
}

/** One row of the rewind menu: label, description and whether it is enabled. */
export interface CheckpointMenuItem {
  variant: CheckpointVariant
  label: string
  description: string
  enabled: boolean
  /** pt-PT reason shown as tooltip when the item is disabled; absent when enabled. */
  disabledReason?: string
}

/**
 * Pure model of the "Voltar a este ponto" menu (T64): fixed order and labels,
 * `codeOnly` disabled when nothing can be undone from that message onward
 * (no file changes at/after it) and every item disabled while busy. The
 * webview renders this model (a copy in `media/chat.js`) and posts the chosen
 * `variant`; the extension re-derives it before acting.
 */
export function checkpointMenuModel(input: {
  busy: boolean
  hasCodeChanges: boolean
  hasServerID: boolean
}): CheckpointMenuItem[] {
  const busyReason = "Espera que o agente termine ou para-o primeiro."
  const noIDReason = "Só mensagens com id do servidor têm ponto de retorno."
  const noCodeReason = "Nenhuma alteração de ficheiros a partir desta mensagem."
  const disabledReason = (codeOnly: boolean): string | undefined => {
    if (!input.hasServerID) return noIDReason
    if (input.busy) return busyReason
    if (codeOnly && !input.hasCodeChanges) return noCodeReason
    return undefined
  }
  const item = (
    variant: CheckpointVariant,
    label: string,
    description: string,
    codeOnly: boolean,
  ): CheckpointMenuItem => {
    const reason = disabledReason(codeOnly)
    return { variant, label, description, enabled: reason === undefined, ...(reason ? { disabledReason: reason } : {}) }
  }
  return [
    item("codeAndConversation", "Código e conversa", "Repõe a conversa e os ficheiros antes desta mensagem", false),
    item("conversationOnly", "Só a conversa", "Volta a conversa a este ponto; os ficheiros ficam como estão", false),
    item("codeOnly", "Só o código", "Desfaz as alterações de ficheiros a partir desta mensagem; a conversa fica", true),
    item("summarizeFromHere", "Resumir a partir daqui", "Ramifica aqui e resume o ramo com o modelo atual", false),
  ]
}

/**
 * What the server exposes per message for the code-only variant (T64): the
 * per-user-message `info.summary.diffs` lists of `session.messages` — the
 * same source `getDiff` aggregates for the whole session (see
 * `src/opencodeClient.ts`: on the real 1.19.6 binary the `session.diff`
 * endpoint/event arrive empty or cumulative without a `messageID`, while
 * the per-message summaries are the reliable per-turn source). One entry per
 * raw message, in session order; malformed entries are skipped.
 */
export interface MessageFileChanges {
  /** Raw server message id (`msg_…` for user messages). */
  id: string
  role: string
  /** File changes attributed to this message (usually empty outside user turns). */
  changes: FileChange[]
}

function toFileChangeFromCheckpoint(raw: unknown): FileChange | undefined {
  const rec = asRecord(raw)
  if (!rec) return undefined
  const rawPath = typeof rec.file === "string" ? rec.file : typeof rec.path === "string" ? rec.path : ""
  const file = rawPath.trim()
  if (!file) return undefined
  const count = (v: unknown): number =>
    typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.floor(v) : 0
  const patch = typeof rec.patch === "string" && rec.patch !== "" ? rec.patch : undefined
  const status = typeof rec.status === "string" && rec.status.trim() !== "" ? rec.status.trim() : undefined
  return {
    file,
    before: typeof rec.before === "string" ? rec.before : "",
    after: typeof rec.after === "string" ? rec.after : "",
    patches: patch ? [patch] : [],
    ...(status ? { status } : {}),
    additions: count(rec.additions),
    deletions: count(rec.deletions),
  }
}

/**
 * Reads the per-message `info.summary.diffs` out of raw `session.messages`
 * entries (`{info:{id,role,summary?{diffs?}}, parts}`) into per-message
 * file changes, in session order. Unknown shapes yield no changes instead
 * of throwing (the code-only variant then simply has nothing to undo).
 */
export function perMessageFileChanges(rawMessages: unknown): MessageFileChanges[] {
  if (!Array.isArray(rawMessages)) return []
  const out: MessageFileChanges[] = []
  for (const raw of rawMessages) {
    const entry = asRecord(raw)
    const info = entry ? asRecord(entry.info) : undefined
    const id = info && typeof info.id === "string" ? info.id : ""
    const role = info && typeof info.role === "string" ? info.role : ""
    const summary = info ? asRecord(info.summary) : undefined
    const rawDiffs = summary && Array.isArray(summary.diffs) ? summary.diffs : []
    const changes: FileChange[] = []
    for (const diff of rawDiffs) {
      const change = toFileChangeFromCheckpoint(diff)
      if (change) changes.push(change)
    }
    out.push({ id, role, changes })
  }
  return out
}

/**
 * The merged per-file changes to reverse for "Só o código" (T64): every
 * change attributed to the target user message or a later one, grouped per
 * file with `mergeFileChanges` (patches kept in application order), in
 * first-appearance order. `undefined` when the target is not in the list
 * (unknown/stale id) or nothing was changed at/after it — both mean there is
 * nothing to undo, with distinct messages decided by the caller.
 */
export function collectCodeChangesFromMessage(
  perMessage: readonly MessageFileChanges[],
  messageID: string,
): FileChange[] | undefined {
  const target = typeof messageID === "string" ? messageID.trim() : ""
  if (!target) return undefined
  const start = perMessage.findIndex((m) => m.id === target && m.role === "user")
  if (start < 0) return undefined
  const slice: FileChange[] = []
  for (let i = start; i < perMessage.length; i++) slice.push(...perMessage[i].changes)
  if (slice.length === 0) return []
  return mergeFileChanges(slice)
}

/**
 * Files (by `fileChangeKey`) changed by a message BEFORE the target user
 * message (T64). For those files the session-wide working-set entry also
 * holds the earlier patches, so "Só o código" must reverse only the
 * collected at/after patches and never the whole-session entry.
 */
export function filesChangedBeforeMessage(perMessage: readonly MessageFileChanges[], messageID: string): Set<string> {
  const out = new Set<string>()
  const target = typeof messageID === "string" ? messageID.trim() : ""
  const start = perMessage.findIndex((m) => m.id === target && m.role === "user")
  if (start < 0) return out
  for (let i = 0; i < start; i++) for (const c of perMessage[i].changes) out.add(fileChangeKey(c.file))
  return out
}

/** Whether the target message owns at least one file change at/after it (menu enablement). */
export function hasCodeChangesFromMessage(perMessage: readonly MessageFileChanges[], messageID: string): boolean {
  const collected = collectCodeChangesFromMessage(perMessage, messageID)
  return collected !== undefined && collected.length > 0
}

/** pt-PT verb for a file in the code-only confirmation list (T64). */
export function checkpointChangeVerb(change: FileChange): "criado" | "apagado" | "modificado" {
  if (change.status === "deleted") return "apagado"
  if (isCreatedFileChange(change)) return "criado"
  return "modificado"
}

/**
 * Builds the modal confirmation text for "Só o código" (T64): pt-PT, lists
 * every file with its created/modified/deleted verb, and warns that files
 * changed by hand afterwards are left undone. Pure text building so the
 * wiring in `conversation.ts` stays thin and the wording is unit-tested.
 */
export function buildCodeOnlyConfirmMessage(changes: readonly FileChange[]): string {
  const lines = changes.map((change) => `• ${change.file} (${checkpointChangeVerb(change)})`)
  const intro = `Desfazer as alterações de código feitas a partir desta mensagem em ${changes.length} ficheiro(s)? A conversa fica como está.`
  const outro =
    "Ficheiros alterados à mão depois do agente não são desfeitos e ficam listados no fim.\n\n" + lines.join("\n")
  return `${intro}\n${outro}`
}
