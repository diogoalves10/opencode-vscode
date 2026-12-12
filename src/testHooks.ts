import * as vscode from "vscode"

/**
 * Answers for modal prompts, used ONLY by the integration suites (the
 * `opencodeChat._test.modalAnswers` command that fills it exists only in the
 * test bundle). Empty in production, so `showModal` is a plain modal warning.
 */
const queuedAnswers: (string | undefined)[] = []

export function queueModalAnswers(answers: unknown): void {
  if (!Array.isArray(answers)) return
  for (const a of answers) queuedAnswers.push(typeof a === "string" ? a : undefined)
}

/** Modal warning with the given actions; a queued test answer replaces the dialog. */
export async function showModal(message: string, ...items: string[]): Promise<string | undefined> {
  if (queuedAnswers.length > 0) {
    const answer = queuedAnswers.shift()
    return answer !== undefined && items.includes(answer) ? answer : undefined
  }
  return vscode.window.showWarningMessage(message, { modal: true }, ...items)
}
