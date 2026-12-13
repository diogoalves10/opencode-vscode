/**
 * Quick Chat (T60, part 3): pure helpers for the ephemeral quick-chat tab —
 * which sessions a quick chat created itself, which ids are still pending
 * deletion, and how the maxSessions pruning must treat them. No `vscode`
 * imports, testable in Node.
 *
 * Rules kept here (the VS Code side in src/conversation.ts / src/chatPanels.ts
 * only applies them):
 * - a quick chat deletes ONLY sessions it created itself; a session opened
 *   here from the session list, forked or resumed is never in the set;
 * - "Manter" (keep) removes the ids from the pending set and stops marking
 *   later sessions of that tab as ephemeral: the sessions are kept after
 *   close and never deleted;
 * - ids that could not be deleted yet (window closed / server down) stay in
 *   workspaceState and are retried on the next successful connection;
 * - an id open in any conversation is never deleted;
 * - ephemeral quick-chat sessions never count against `maxSessions` pruning
 *   of the user's real sessions: they are removed from the list before the
 *   retain/prune calculation (they are not protected ids in it), so an open
 *   quick chat never pushes a real session out — and they are never pruned
 *   themselves (a quick chat deletes them on close).
 */

const WS_KEY = "opencodeChat.quickChat.pendingDelete"

/** Workspace-state key holding the pending-deletion ids of quick chats. */
export const QUICK_CHAT_PENDING_KEY = WS_KEY

function cleanID(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined
}

/** Validates a stored pending-deletion list: strings only, trimmed, de-duplicated. */
export function cleanPendingDeleteIDs(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  const out: string[] = []
  const seen = new Set<string>()
  for (const v of value) {
    const id = cleanID(v)
    if (!id || seen.has(id)) continue
    seen.add(id)
    out.push(id)
  }
  return out
}

/** Adds ids to a pending list (de-duplicated, order preserved). */
export function addPendingDeleteIDs(current: readonly string[], ids: readonly string[]): string[] {
  const out = cleanPendingDeleteIDs(current)
  const seen = new Set(out)
  for (const raw of ids) {
    const id = cleanID(raw)
    if (id && !seen.has(id)) {
      seen.add(id)
      out.push(id)
    }
  }
  return out
}

/** Removes ids from a pending list. */
export function removePendingDeleteIDs(current: readonly string[], ids: readonly string[]): string[] {
  const drop = new Set(ids.map((v) => cleanID(v)).filter((v): v is string => v !== undefined))
  return cleanPendingDeleteIDs(current).filter((id) => !drop.has(id))
}

/**
 * The ids a close may actually delete: tracked ids that no conversation
 * owns right now. Anything owned elsewhere (another tab opened the same
 * session) is kept pending for a later retry once it is no longer open —
 * never deleted blindly.
 */
export function deletablePendingIDs(
  current: readonly string[],
  openOwners: ReadonlyMap<string, string> | ((id: string) => string | undefined),
): string[] {
  const ownerOf = (id: string): string | undefined =>
    typeof openOwners === "function" ? openOwners(id) : openOwners.get(id)
  return cleanPendingDeleteIDs(current).filter((id) => ownerOf(id) === undefined)
}

/** Whether a session of a quick chat is its own (created here) and still deletable on close. */
export function shouldDeleteQuickSession(input: {
  createdByQuickChat: ReadonlySet<string>
  sessionID: string | undefined
  kept: boolean
}): boolean {
  if (input.kept) return false
  const id = cleanID(input.sessionID)
  if (!id) return false
  return input.createdByQuickChat.has(id)
}

/** How a conversation got its session; only "created" ones are ephemeral. */
export type QuickChatSessionOrigin = "created" | "adopted" | "forked" | "resumed" | "moved"

/**
 * Whether a delete failure means the session no longer exists on the server
 * (404): the id then leaves the pending list for good instead of being
 * retried forever. Matches the SDK error text shapes ("404", "Not Found")
 * anywhere in the message.
 */
export function isSessionGoneError(err: unknown): boolean {
  const message = err instanceof Error ? err.message : typeof err === "string" ? err : ""
  if (!message) return false
  return /\b404\b|not found|não encontrada|nao encontrada/i.test(message)
}

/** The items whose id is not in `ids`. */
export function excludeIds<T extends { id: string }>(items: readonly T[], ids: Iterable<string>): T[] {
  const drop = new Set([...ids].map((v) => cleanID(v)).filter((v): v is string => v !== undefined))
  if (drop.size === 0) return [...items]
  return items.filter((item) => !drop.has(item.id))
}
