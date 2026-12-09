import { randomUUID } from "node:crypto"
import * as vscode from "vscode"
import type { PromptPart } from "./bridgeTypes"
import type { ContextChip } from "./protocol"

export interface ChipWithPart {
  chip: ContextChip
  part: PromptPart
}

const MAX_SELECTION_CHARS = 20 * 1024

/** Caminho relativo ao workspace, sempre com barras normais. */
function relativePath(uri: vscode.Uri): string {
  return vscode.workspace.asRelativePath(uri, false).replace(/\\/g, "/")
}

/** Intervalo de linhas (1-based); exclui a última linha se a seleção termina na coluna 0. */
function lineRange(selection: vscode.Selection): { start: number; end: number } {
  const start = selection.start.line + 1
  const endsAtColumn0 = selection.end.character === 0 && selection.end.line > selection.start.line
  const end = endsAtColumn0 ? selection.end.line : selection.end.line + 1
  return { start, end }
}

export function formatSelectionRef(editor: vscode.TextEditor): string {
  const { start, end } = lineRange(editor.selection)
  const range = start === end ? `#L${start}` : `#L${start}-${end}`
  return `@${relativePath(editor.document.uri)}${range}`
}

/** Limita o texto selecionado a 20 KB, avisando quando é cortado. */
function capText(text: string): string {
  if (text.length <= MAX_SELECTION_CHARS) return text
  return `${text.slice(0, MAX_SELECTION_CHARS)}\n[truncado]`
}

export function selectionToPart(editor: vscode.TextEditor): ChipWithPart {
  const ref = formatSelectionRef(editor)
  const text = capText(editor.document.getText(editor.selection))
  const lang = editor.document.languageId
  return {
    chip: { id: randomUUID(), label: ref.slice(1), kind: "selection" },
    part: { type: "text", text: `${ref}\n\`\`\`${lang}\n${text}\n\`\`\`` },
  }
}

/**
 * Rótulos do contexto implícito (T21) para o candidato de
 * `src/core/implicitContext.ts`: o ficheiro do editor e, havendo selecção
 * activa, a referência dela sem o `@` inicial. Quem decide (sugerir a
 * selecção em vez do ficheiro, desligado, chip igual já anexado) é o núcleo
 * puro; aqui só se lê o editor.
 */
export function implicitCandidateForEditor(editor: vscode.TextEditor): {
  fileLabel: string
  selectionLabel?: string
} {
  const fileLabel = relativePath(editor.document.uri)
  if (editor.selection.isEmpty) return { fileLabel }
  return { fileLabel, selectionLabel: formatSelectionRef(editor).slice(1) }
}

export function fileToPart(uri: vscode.Uri): ChipWithPart {
  const filename = relativePath(uri)
  return {
    chip: { id: randomUUID(), label: filename, kind: "file" },
    part: { type: "file", mime: "text/plain", filename, url: uri.toString() },
  }
}
