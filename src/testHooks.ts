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

/**
 * Modal warning with the given actions; a queued test answer replaces the dialog.
 * T65: an options object `{ modal: true, detail }` may be passed as the
 * second argument (the long explanation under the message); it is only a
 * display option and never changes the answer contract.
 */
export async function showModal(
  message: string,
  optionsOrFirst: { modal?: boolean; detail?: string } | string,
  ...rest: string[]
): Promise<string | undefined> {
  const detail =
    typeof optionsOrFirst === "object" && optionsOrFirst !== null ? optionsOrFirst.detail : undefined
  const items =
    typeof optionsOrFirst === "string" ? [optionsOrFirst, ...rest] : rest
  if (queuedAnswers.length > 0) {
    const answer = queuedAnswers.shift()
    return answer !== undefined && items.includes(answer) ? answer : undefined
  }
  if (detail !== undefined) {
    return vscode.window.showWarningMessage(message, { modal: true, detail }, ...items)
  }
  return vscode.window.showWarningMessage(message, { modal: true }, ...items)
}
