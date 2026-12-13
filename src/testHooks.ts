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

/**
 * Dictation test overrides (T71, test bundle only — the same discipline
 * as `queuedAnswers` above: empty in production). The integration
 * suite replaces the "is the Speech extension installed" check and
 * the dictation start/stop commands, then plays the part of the
 * Speech extension by editing the dictation document itself (the
 * controller in `src/voice.ts` only listens to its changes). Set
 * through the `opencodeChat._test.dictation` command, which exists
 * only in the test bundle (`src/testCommands.ts`).
 */
export interface DictationTestOverrides {
  /** Replaces the `getExtension("ms-vscode.vscode-speech")` check. */
  speechInstalled?: boolean
  /** Replaces the `executeCommand` runner for the dictation commands. */
  executeCommand?: (command: string, ...args: unknown[]) => Promise<unknown>
}

/** Active dictation overrides; `undefined` in production (real checks). */
export let testDictationOverrides: DictationTestOverrides | undefined

/** Validates a `_test.dictation` payload; malformed fields count as absent. */
export function setTestDictationOverrides(value: unknown): DictationTestOverrides | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    testDictationOverrides = undefined
    return undefined
  }
  const rec = value as Record<string, unknown>
  const next: DictationTestOverrides = {}
  if (typeof rec.speechInstalled === "boolean") next.speechInstalled = rec.speechInstalled
  if (typeof rec.executeCommand === "function") {
    next.executeCommand = rec.executeCommand as DictationTestOverrides["executeCommand"]
  }
  testDictationOverrides = next
  return next
}
