/**
 * Diff comments (T69): ONE `CommentController` for the whole extension.
 * Commenting is offered only on the modified side (`file:` scheme) of a
 * diff opened through "Ver diff" or "Ver todas" of a conversation, while
 * the file is still in that conversation's change list — never in every
 * editor of the workspace. The conversation that opened the diff owns
 * the comment, even if another conversation later changed the same file.
 *
 * Texts the thread shows are plain strings authored by the user; the
 * manager keeps the range live (VS Code moves only the marker, not the range)
 * so the prompt reads the 1-based lines at SEND time. Sending goes
 * through the owning conversation's normal queue path (busy = queued),
 * via the `send` the host registers — the manager itself never resolves
 * conversations: each conversation registers ONE stable host (see
 * `registerHost`) and the manager only ever reads its own `hosts` map.
 *
 * This file imports only types from `conversation.ts` (cycle-safe).
 */
import * as vscode from "vscode"
import { shiftLineRange } from "./core/changesView"
import { fileChangeKey } from "./core/diff"

/** Stable id of the extension's one comment controller (menus key on it). */
export const DIFF_COMMENT_CONTROLLER_ID = "opencodeChat.diff"

/**
 * Port of a conversation towards the manager (avoids a value cycle).
 * Every conversation registers its host at construction (main runtime and
 * worktree runtimes alike); the manager never looks hosts up elsewhere.
 */
export interface DiffCommentHost {
  conversationID: string
  sessionID: () => string | undefined
  /** Is this file still a visible change of this conversation? */
  isVisibleChange: (file: string) => boolean
  /** Canonical display path for a server path. */
  displayFile: (file: string) => string
  /** Posts the pending count to that conversation's webview. */
  postCount: (count: number) => void
  /** Sends this conversation's pending comments (the conversation's own send path). */
  send: () => Promise<unknown>
  disposed: () => boolean
}

/** One pending comment with its live thread, as collected at send time. */
export interface PendingDiffComment {
  file: string
  startLine: number
  endLine?: number
  text: string
  thread: vscode.CommentThread
}

interface PendingComment {
  conversationID: string
  sessionID: string
  /** Canonical server path of the change. */
  file: string
  thread: vscode.CommentThread
}

function threadText(thread: vscode.CommentThread): string {
  const comment = thread.comments[0]
  if (!comment) return ""
  return typeof comment.body === "string" ? comment.body : comment.body.value
}

export class DiffCommentsManager implements vscode.Disposable {
  private readonly controller: vscode.CommentController
  /** All live threads, keyed by the vscode thread object. */
  private readonly threads = new Map<vscode.CommentThread, PendingComment>()
  /** Hosts by conversation id (registered by each conversation at construction). */
  private readonly hosts = new Map<string, DiffCommentHost>()
  /** Diffs opened per document uri (the conversation/session/file triple that made it commentable). */
  private readonly opened = new Map<string, { conversationID: string; sessionID: string; file: string }>()

  private readonly changeListener: vscode.Disposable

  constructor() {
    this.changeListener = vscode.workspace.onDidChangeTextDocument((e) => this.followText(e))
    this.controller = vscode.comments.createCommentController(DIFF_COMMENT_CONTROLLER_ID, "OpenCode: comentários")
    this.controller.commentingRangeProvider = {
      provideCommentingRanges: (document: vscode.TextDocument) => {
        if (document.uri.scheme !== "file") return []
        const record = this.recordFor(document.uri)
        return record ? [new vscode.Range(0, 0, Math.max(document.lineCount - 1, 0), 0)] : []
      },
    }
    this.controller.options = { prompt: "Escrever comentário", placeHolder: "Comentário para o agente" }
  }

  /** Moves the comments of a document with its text (see `shiftLineRange`). */
  private followText(e: vscode.TextDocumentChangeEvent): void {
    if (this.threads.size === 0 || e.contentChanges.length === 0) return
    const uri = e.document.uri.toString()
    const edits = e.contentChanges.map((c) => ({
      startLine: c.range.start.line,
      endLine: c.range.end.line,
      endCharacter: c.range.end.character,
      text: c.text,
    }))
    const last = Math.max(e.document.lineCount - 1, 0)
    for (const thread of this.threads.keys()) {
      if (!thread.range || thread.uri.toString() !== uri) continue
      const before = { start: thread.range.start.line, end: thread.range.end.line }
      const after = shiftLineRange(before, edits)
      if (after.start === before.start && after.end === before.end) continue
      thread.range = new vscode.Range(Math.min(after.start, last), 0, Math.min(after.end, last), 0)
    }
  }

  /**
   * Called after a diff was opened for `file` by this conversation:
   * remembering the (conversation, session, file) triple makes only
   * THIS conversation's host commentable on that editor.
   */
  noteOpenedDiff(conversationID: string, sessionID: string | undefined, uri: vscode.Uri, file: string): void {
    if (uri.scheme !== "file" || !sessionID) return
    const host = this.hosts.get(conversationID)
    const canonical = host?.displayFile(file) ?? file
    this.opened.set(uri.toString(), { conversationID, sessionID, file: canonical })
  }

  /** The opening record for a document, if it is still valid (same session + visible change). */
  private recordFor(uri: vscode.Uri): { conversationID: string; sessionID: string; file: string } | undefined {
    const record = this.opened.get(uri.toString())
    if (!record) return undefined
    const host = this.hosts.get(record.conversationID)
    if (!host || host.disposed()) return undefined
    if (host.sessionID() !== record.sessionID) return undefined
    if (!host.isVisibleChange(record.file)) return undefined
    return record
  }

  /** Host registered for a conversation, if any (conversations register at construction). */
  hostFor(conversationID: string): DiffCommentHost | undefined {
    return this.hosts.get(conversationID)
  }

  registerHost(host: DiffCommentHost): void {
    this.hosts.set(host.conversationID, host)
  }

  /**
   * Turns a (still empty) thread into a pending comment and registers it.
   * THE single creation path: the reply-editor command below and
   * `addCommentFromText` (test support) both end here.
   */
  private createComment(
    thread: vscode.CommentThread,
    conversationID: string,
    sessionID: string,
    file: string,
    text: string,
  ): vscode.CommentThread {
    thread.canReply = false
    thread.label = "Comentário"
    const comment: vscode.Comment = { body: text, mode: vscode.CommentMode.Preview, author: { name: "Tu" } }
    thread.comments = [comment]
    this.threads.set(thread, { conversationID, sessionID, file, thread })
    this.notifyCount(conversationID)
    return thread
  }

  /** Creates a thread exactly as the command does after the reply (test support shares this path). */
  async addCommentFromText(conversationID: string, uri: vscode.Uri, range: vscode.Range, text: string): Promise<vscode.CommentThread> {
    const record = this.recordFor(uri)
    if (!record || record.conversationID !== conversationID) {
      throw new Error("Este ficheiro não está num diff desta conversa.")
    }
    const body = text.trim()
    if (body === "") throw new Error("O comentário está vazio.")
    const thread = this.controller.createCommentThread(uri, range, [])
    return this.createComment(thread, record.conversationID, record.sessionID, record.file, body)
  }

  /**
   * The "Adicionar comentário" command (comments/commentThread/context):
   * VS Code passes a `CommentReply` — the thread under the reply editor
   * and the text the user ALREADY typed there. Empty text does nothing
   * (the thread stays open); a file that is no longer commentable loses
   * the thread, with a pt-PT notice. The argument is revalidated: a
   * keybinding can call the command with anything.
   */
  async addCommentCommand(reply: vscode.CommentReply): Promise<void> {
    const candidate = reply as Partial<vscode.CommentReply> | undefined
    const thread = candidate?.thread
    if (!thread || typeof thread !== "object" || !thread.uri) return
    const body = typeof candidate?.text === "string" ? candidate.text.trim() : ""
    if (body === "") return
    const record = this.recordFor(thread.uri)
    if (!record) {
      thread.dispose()
      void vscode.window.showInformationMessage("Este ficheiro já não está nas alterações desta conversa.")
      return
    }
    this.createComment(thread, record.conversationID, record.sessionID, record.file, body)
  }

  /** The "Apagar" command on a thread title: disposes that thread only. */
  deleteCommentCommand(thread: vscode.CommentThread | undefined): void {
    if (!thread || typeof thread !== "object") return
    const record = this.threads.get(thread)
    thread.dispose()
    if (record) {
      this.threads.delete(thread)
      this.notifyCount(record.conversationID)
    }
  }

  /**
   * The "Enviar comentários ao agente" command (thread title + palette):
   * sends the owning conversation's pending comments as one prompt
   * through its normal queue path; the thread given (if any) decides
   * which conversation. Without a thread (palette), the conversation
   * with pending comments is used when exactly one has any.
   */
  async sendFromCommand(thread?: vscode.CommentThread): Promise<void> {
    let conversationID: string | undefined
    if (thread && typeof thread === "object") {
      conversationID = this.threads.get(thread)?.conversationID
      if (!conversationID) return
    } else {
      conversationID = this.onlyConversationWithComments()
      if (!conversationID) {
        void vscode.window.showInformationMessage(
          this.threads.size > 0
            ? "Há comentários em várias conversas: usa o botão de enviar no título de um comentário."
            : "Não há comentários pendentes para enviar.",
        )
        return
      }
    }
    const host = this.hosts.get(conversationID)
    if (!host) return
    await host.send()
  }

  /** The single conversation with pending comments (palette sends need one). */
  private onlyConversationWithComments(): string | undefined {
    const ids = new Set<string>()
    for (const r of this.threads.values()) ids.add(r.conversationID)
    return ids.size === 1 ? [...ids][0] : undefined
  }

  /** Pending comments of one conversation, with ranges read at send time (threads included). */
  commentsFor(host: DiffCommentHost): PendingDiffComment[] {
    const out: PendingDiffComment[] = []
    for (const record of this.threads.values()) {
      if (record.conversationID !== host.conversationID) continue
      if (host.sessionID() !== record.sessionID) continue
      if (!record.thread.range) continue
      const text = threadText(record.thread)
      if (text.trim() === "") continue
      const start = record.thread.range.start.line + 1
      const end = record.thread.range.end.line + 1
      out.push({
        file: record.file,
        startLine: start,
        ...(end > start ? { endLine: end } : {}),
        text,
        thread: record.thread,
      })
    }
    return out
  }

  /** Pending comment count of one conversation (bar button). */
  countFor(host: DiffCommentHost): number {
    let n = 0
    for (const record of this.threads.values()) {
      if (record.conversationID !== host.conversationID) continue
      if (host.sessionID() !== record.sessionID) continue
      n++
    }
    return n
  }

  /**
   * Clears exactly these threads (the ones a send included): a comment
   * written while that send was in flight is not in the list and must
   * survive. Counts of the affected conversations are reposted.
   */
  clearThreads(threads: readonly vscode.CommentThread[]): void {
    const affected = new Set<string>()
    for (const thread of threads) {
      const record = this.threads.get(thread)
      if (!record) continue
      this.threads.delete(thread)
      thread.dispose()
      affected.add(record.conversationID)
    }
    for (const id of affected) this.notifyCount(id)
  }

  /**
   * Drops a conversation's comments on a SESSION CHANGE: threads and
   * count go, but the host (and its opened-diff records) stays — the
   * conversation continues, possibly in another session.
   */
  clearConversation(conversationID: string): void {
    const doomed: vscode.CommentThread[] = []
    for (const [thread, record] of this.threads) {
      if (record.conversationID === conversationID) doomed.push(thread)
    }
    for (const thread of doomed) {
      this.threads.delete(thread)
      thread.dispose()
    }
    this.notifyCount(conversationID)
  }

  /**
   * Drops a DISPOSED conversation entirely: its threads, its host and
   * its opened-diff records (the conversation will never comment again).
   */
  unregisterHost(conversationID: string): void {
    this.clearConversation(conversationID)
    for (const [uri, record] of [...this.opened]) {
      if (record.conversationID === conversationID) this.opened.delete(uri)
    }
    this.hosts.delete(conversationID)
  }

  /** Drops every comment of a deleted session (hosts stay; counts are reposted). */
  dropSession(sessionID: string): void {
    const doomed: [vscode.CommentThread, PendingComment][] = []
    for (const [thread, record] of this.threads) {
      if (record.sessionID === sessionID) doomed.push([thread, record])
    }
    const affected = new Set<string>()
    for (const [thread, record] of doomed) {
      this.threads.delete(thread)
      thread.dispose()
      affected.add(record.conversationID)
    }
    for (const id of affected) this.notifyCount(id)
  }

  /**
   * Drops a file's comments of a conversation (the file left the list:
   * "Manter"/"Desfazer"). Matches by `fileChangeKey` so absolute and
   * relative spellings of the same change drop together.
   */
  dropFile(conversationID: string, file: string): void {
    const key = fileChangeKey(file)
    const doomed: vscode.CommentThread[] = []
    for (const [thread, record] of this.threads) {
      if (record.conversationID !== conversationID) continue
      if (fileChangeKey(record.file) === key) doomed.push(thread)
    }
    if (doomed.length === 0) return
    for (const thread of doomed) {
      this.threads.delete(thread)
      thread.dispose()
    }
    this.notifyCount(conversationID)
  }

  private notifyCount(conversationID: string): void {
    const host = this.hosts.get(conversationID)
    if (!host) return
    host.postCount(this.countFor(host))
  }

  /**
   * Test support (`_test.changesView`/`_test.addDiffComment`): the pending
   * comments of a conversation as `{file, line, text}` (send-time lines).
   */
  testComments(conversationID: string): { file: string; line: number; text: string }[] {
    const host = this.hostFor(conversationID)
    if (!host) return []
    return this.commentsFor(host).map((c) => ({ file: c.file, line: c.startLine, text: c.text }))
  }

  dispose(): void {
    for (const thread of [...this.threads.keys()]) thread.dispose()
    this.threads.clear()
    this.opened.clear()
    this.hosts.clear()
    this.changeListener.dispose()
    this.controller.dispose()
  }
}
