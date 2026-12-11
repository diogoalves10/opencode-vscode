import { randomUUID } from "node:crypto"
import * as vscode from "vscode"
import type { PromptPart } from "./bridgeTypes"
import { imageMimeOfPath } from "./core/attachments"
import type { ContextChip } from "./protocol"

export interface ChipWithPart {
  chip: ContextChip
  part: PromptPart
}

const MAX_SELECTION_CHARS = 20 * 1024

/** Caminho relativo ao workspace, sempre com barras normais. */
export function relativePath(uri: vscode.Uri): string {
  return vscode.workspace.asRelativePath(uri, false).replace(/\\/g, "/")
}

/** Intervalo de linhas (1-based); exclui a última linha se a gama termina na coluna 0. */
function lineRange(range: vscode.Range): { start: number; end: number } {
  const start = range.start.line + 1
  const endsAtColumn0 = range.end.character === 0 && range.end.line > range.start.line
  const end = endsAtColumn0 ? range.end.line : range.end.line + 1
  return { start, end }
}

/** Referência `@ficheiro#L10-20` de uma gama arbitrária do documento. */
export function formatRangeRef(uri: vscode.Uri, range: vscode.Range): string {
  const { start, end } = lineRange(range)
  const suffix = start === end ? `#L${start}` : `#L${start}-${end}`
  return `@${relativePath(uri)}${suffix}`
}

export function formatSelectionRef(editor: vscode.TextEditor): string {
  return formatRangeRef(editor.document.uri, editor.selection)
}

/** Limita o texto selecionado a 20 KB, avisando quando é cortado. */
function capText(text: string): string {
  if (text.length <= MAX_SELECTION_CHARS) return text
  return `${text.slice(0, MAX_SELECTION_CHARS)}\n[truncado]`
}

/**
 * Chip+part de uma gama arbitrária do documento (T23): o mesmo formato
 * da seleção do editor, mas da gama dada — um diagnóstico ou a seleção
 * fotografada ao oferecer a acção — em vez da seleção actual, que ao
 * executar pode já ser outra (ou nenhuma).
 */
export function rangeToPart(document: vscode.TextDocument, range: vscode.Range): ChipWithPart {
  const ref = formatRangeRef(document.uri, range)
  const text = capText(document.getText(range))
  const lang = document.languageId
  return {
    chip: { id: randomUUID(), label: ref.slice(1), kind: "selection" },
    part: { type: "text", text: `${ref}\n\`\`\`${lang}\n${text}\n\`\`\`` },
  }
}

export function selectionToPart(editor: vscode.TextEditor): ChipWithPart {
  return rangeToPart(editor.document, editor.selection)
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
    part: { type: "file", mime: imageMimeOfPath(filename) ?? "text/plain", filename, url: uri.toString() },
  }
}
