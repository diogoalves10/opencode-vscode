/**
 * Pure display helpers for the Claude Code plugin import (T72, run 2 review):
 * run-modal lines with their limits, conflict summary, the one-sentence
 * import summary, the chat notice text and refused-MCP reasons. Plugin
 * content is hostile: every name/command shown goes through
 * `escapeCommandForDisplay` so it cannot fake modal or document lines.
 * No `vscode` import; host text stays pt-PT.
 */
import { escapeCommandForDisplay } from "./hooks.ts"

/** Escaped one-line form of a command/name line for display. */
export function escapedLine(text: string): string {
  return escapeCommandForDisplay(text)
}

// ---------- run-commands modal (step 4) ----------

/** One executable line of a plan, as shown in the run modal. */
export interface RunLike {
  kind: string
  name: string
  command: string
  envVars: readonly string[]
}

/** All run lines of a plan, each with its variables (escaped). */
export function runLines(runs: readonly RunLike[]): string[] {
  return runs.map((run) => {
    const vars = run.envVars.length > 0 ? ` (env: ${run.envVars.map(escapedLine).join(", ")})` : ""
    return `${run.kind}: ${escapedLine(run.name)} — ${escapedLine(run.command)}${vars}`
  })
}

export const RUN_MODAL_MAX_LINES = 15
export const RUN_MODAL_MAX_LINE = 200

/** Shortens one very long line, with a clear mark saying it was cut. */
export function truncateRunLine(line: string, max: number = RUN_MODAL_MAX_LINE): string {
  if (line.length <= max) return line
  return `${line.slice(0, max)}… [linha cortada: ${line.length} caracteres]`
}

/** `true` when the full list does not fit the modal. */
export function needsRunDocument(lines: readonly string[]): boolean {
  return lines.length > RUN_MODAL_MAX_LINES || lines.some((l) => l.length > RUN_MODAL_MAX_LINE)
}

export interface RunModalDetail {
  /** Modal detail text: at most 15 lines, each at most the limit, plus marks. */
  detail: string
  /** How many lines were omitted after the first 15 (0 when none). */
  omittedLines: number
  /** `true` when at least one shown line was shortened. */
  truncatedLine: boolean
}

/**
 * Builds the run-modal detail: the first 15 lines, each shortened when
 * very long, plus "… e mais N" when lines were omitted. Never cuts silently.
 */
export function runModalDetail(lines: readonly string[]): RunModalDetail {
  const shown = lines.slice(0, RUN_MODAL_MAX_LINES)
  const omittedLines = Math.max(0, lines.length - shown.length)
  const detailLines = shown.map((l) => truncateRunLine(l))
  if (omittedLines > 0) detailLines.push(`… e mais ${omittedLines} linha(s)`)
  return {
    detail: detailLines.join("\n"),
    omittedLines,
    truncatedLine: shown.some((l) => l.length > RUN_MODAL_MAX_LINE),
  }
}

// ---------- conflicts modal (step 6) ----------

/** One conflict row (label only; the decision key stays with the caller). */
export interface ConflictLabel {
  label: string
}

function conflictSection(
  title: string,
  count: number,
  labels: readonly string[],
  parts: string[],
): void {
  if (count === 0) return
  parts.push(`${title} (${count}):`)
  for (const label of labels.slice(0, 10)) parts.push(`- ${escapedLine(label)}`)
  if (count > 10) parts.push(`- … e mais ${count - 10}`)
}

/**
 * Conflict summary for the one modal: file conflicts, skill-folder
 * conflicts and MCP name conflicts, each capped at 10 shown rows with
 * "… e mais N". Hostile labels are escaped.
 */
export function conflictSummary(
  fileConflicts: readonly ConflictLabel[],
  mcpConflicts: readonly string[],
  skillFolderConflicts: readonly ConflictLabel[],
): string {
  const parts: string[] = []
  conflictSection("Ficheiros que já existem", fileConflicts.length, fileConflicts.map((c) => c.label), parts)
  conflictSection("Pastas de skill que já existem", skillFolderConflicts.length, skillFolderConflicts.map((c) => c.label), parts)
  conflictSection("Servidores MCP com o mesmo nome", mcpConflicts.length, [...mcpConflicts], parts)
  return parts.join("\n")
}

// ---------- import summary (step 8) ----------

export interface ImportCounts {
  filesWritten: number
  filesSkipped: number
  filesFailed: number
  refused: number
  mcpWritten: string[]
  mcpSkipped: string[]
  mcpError?: string
  hooksWritten: boolean
  hooksError?: string
}

/** One short sentence with the counts (VS Code strips line breaks in notifications). */
export function summarySentence(counts: ImportCounts): string {
  const parts = [
    `Importação concluída: ${counts.filesWritten} ficheiro(s) escrito(s), ${counts.filesSkipped} ignorado(s), ${counts.filesFailed} com falha, ${counts.refused} recusado(s)`,
  ]
  if (counts.mcpWritten.length > 0 || counts.mcpSkipped.length > 0 || counts.mcpError !== undefined) {
    parts.push(
      `MCP: ${counts.mcpWritten.length} escrito(s), ${counts.mcpSkipped.length} ignorado(s)`,
    )
  }
  if (counts.hooksWritten) parts.push("hooks escritos")
  else if (counts.hooksError !== undefined) parts.push("hooks não escritos")
  return parts.join("; ") + "."
}

/**
 * Chat notice row: the same short sentence plus, when they apply, that
 * hooks must be approved in /hooks (exit code 2 does not block) and that
 * the plugin folder must stay where it is.
 */
export function importNoticeText(
  sentence: string,
  opts: { hooksWritten: boolean; usesPluginRoot: boolean },
): string {
  const extra: string[] = []
  if (opts.hooksWritten) {
    extra.push("aprova os hooks em /hooks antes de correrem (o código de saída 2 não bloqueia)")
  }
  if (opts.usesPluginRoot) {
    extra.push("a pasta do plugin tem de ficar onde está")
  }
  return extra.length > 0 ? `${sentence} Nota: ${extra.join("; ")}.` : sentence
}

export interface ImportDetailArgs {
  written: readonly string[]
  skipped: ReadonlyArray<{ target: string; reason: string }>
  failed: ReadonlyArray<{ target: string; reason: string }>
  refused: ReadonlyArray<{ rel: string; source: string; reason: string }>
  warnings: readonly string[]
  mcpSkipped: readonly string[]
  mcpWritten: readonly string[]
  mcpError?: string
  hooksError?: string
  hooksWritten: boolean
}

/** Full detail lines for the read-only summary document (all escaped). */
export function importDetailLines(args: ImportDetailArgs): string[] {
  const lines: string[] = []
  for (const t of args.written) lines.push(`Escrito: ${escapedLine(t)}`)
  for (const s of args.skipped) lines.push(`Ignorado: ${escapedLine(s.target)}: ${escapedLine(s.reason)}`)
  for (const f of args.failed) lines.push(`Falhou: ${escapedLine(f.target)}: ${escapedLine(f.reason)}`)
  for (const r of args.refused) lines.push(`Recusado: ${escapedLine(r.rel || r.source)}: ${escapedLine(r.reason)}`)
  for (const w of args.warnings) lines.push(`Aviso: ${escapedLine(w)}`)
  for (const n of args.mcpWritten) lines.push(`Servidor MCP escrito: ${escapedLine(n)}`)
  for (const n of args.mcpSkipped) lines.push(`Servidor MCP ignorado (já existia): ${escapedLine(n)}`)
  if (args.mcpError !== undefined) lines.push(`Erro MCP: ${escapedLine(args.mcpError)}`)
  if (args.hooksWritten) lines.push("Hooks escritos em .opencode/chat-hooks.json: aprova-os em /hooks antes de correrem.")
  if (args.hooksError !== undefined && !args.hooksWritten) lines.push(`Hooks não escritos: ${escapedLine(args.hooksError)}`)
  return lines
}

/**
 * Refused MCP servers with the true conversion reason of each: the
 * `convertMcpJson` warnings captured for that server (one conversion per
 * server by the caller), joined; never a generic "recusado na conversão".
 */
export function refusedMcpEntries(
  servers: readonly { name: string }[],
  convertedNames: ReadonlySet<string>,
  warningsByName: ReadonlyMap<string, readonly string[]>,
): Array<{ source: string; rel: string; reason: string }> {
  const out: Array<{ source: string; rel: string; reason: string }> = []
  for (const s of servers) {
    if (convertedNames.has(s.name)) continue
    const reasons = warningsByName.get(s.name) ?? []
    const reason =
      reasons.length > 0
        ? reasons.join(" ")
        : `Servidor MCP «${s.name}» recusado: nem «command» nem «url» válidos.`
    out.push({ source: s.name, rel: s.name, reason })
  }
  return out
}
