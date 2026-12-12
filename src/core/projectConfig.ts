/**
 * Pure logic for updating the project `opencode.json` (T62, shared helper for
 * T65/T72): parse the existing file, apply a change, and serialise the result
 * preserving the other keys' formatting choices — indent, final line break,
 * CRLF line endings and BOM when present. No `vscode` imports and no disk
 * access: the host side (read/write, path checks) lives in
 * `src/projectConfig.ts`, which serialises parallel calls there.
 *
 * Refusals are pt-PT messages the caller shows as-is: invalid JSON (the
 * message kept from the original MCP save flow), a lone `opencode.jsonc`
 * (this helper only ever writes `opencode.json`), and a real path outside
 * the workspace.
 */
import { detectJsonIndent, parseProjectConfig } from "./mcp.ts"

/** Present pt-PT message for an `opencode.json` that is not valid JSON (kept from T53). */
export const PROJECT_CONFIG_INVALID_MESSAGE =
  "O opencode.json do projeto não é JSON válido (comentários não são aceites aqui). Corrige-o e tenta outra vez."

/** Refusal when the resolved config path is outside the workspace folders. */
export const PROJECT_CONFIG_OUTSIDE_MESSAGE =
  "O opencode.json está fora da pasta do projeto; não vou escrever nele."

/** Refusal when only `opencode.jsonc` exists: this helper never writes the `.jsonc`. */
export const PROJECT_CONFIG_JSONC_ONLY_MESSAGE =
  "Existe um opencode.jsonc nesta pasta, mas não um opencode.json. Este gesto só escreve no opencode.json: cria o ficheiro opencode.json (vazio ou {}) ou converte o .jsonc primeiro."

/**
 * A change to the project config: returns the new config object, or
 * `undefined` to write nothing (the caller then reports "not written").
 */
export type ProjectConfigChange = (config: Record<string, unknown>) => Record<string, unknown> | undefined

/** What the pure update needs to know about the file on disk. */
export interface ProjectConfigTextInput {
  /** Exact file text, or `undefined` when the file does not exist. */
  text?: string
  /** Whether an `opencode.jsonc` sits next to where `opencode.json` would go. */
  hasJsonc?: boolean
  /** Whether the real target path is inside the workspace folders (host-checked). */
  insideWorkspace?: boolean
}

/** Outcome of the pure update. */
export type ProjectConfigTextUpdate =
  | { kind: "write"; content: string }
  | { kind: "noop" }
  | { kind: "error"; message: string }

function isRecordValue(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v)
}

/**
 * Applies `change` to the project config text and serialises the result.
 * A missing file counts as `{}` (a fresh write gets 2-space indent and a
 * final line break); an existing file keeps its indent, its CRLF endings,
 * its BOM and whether it ended with a line break. Every other key of the
 * parsed object is the change's own business (it receives the whole config).
 */
export function updateProjectConfigText(
  input: ProjectConfigTextInput,
  change: ProjectConfigChange,
): ProjectConfigTextUpdate {
  if (input.insideWorkspace === false) {
    return { kind: "error", message: PROJECT_CONFIG_OUTSIDE_MESSAGE }
  }
  const rawText = input.text
  if (rawText === undefined && input.hasJsonc === true) {
    return { kind: "error", message: PROJECT_CONFIG_JSONC_ONLY_MESSAGE }
  }
  const hadBom = typeof rawText === "string" && rawText.startsWith("\uFEFF")
  const text = hadBom && typeof rawText === "string" ? rawText.slice(1) : rawText
  let config: Record<string, unknown>
  if (text === undefined || text.trim() === "") {
    config = {}
  } else {
    const parsed = parseProjectConfig(text)
    if (parsed === undefined) {
      return { kind: "error", message: PROJECT_CONFIG_INVALID_MESSAGE }
    }
    config = parsed
  }
  const next = change({ ...config })
  if (next === undefined) return { kind: "noop" }
  if (!isRecordValue(next)) {
    return { kind: "error", message: PROJECT_CONFIG_INVALID_MESSAGE }
  }
  const indent = text === undefined ? "  " : detectJsonIndent(text)
  const crlf = typeof text === "string" && text.includes("\r\n")
  let body = JSON.stringify(next, null, indent)
  if (crlf) body = body.replace(/\n/g, "\r\n")
  const hadFinalBreak = text === undefined || (typeof text === "string" && /\r?\n$/.test(text))
  const content = (hadBom ? "\uFEFF" : "") + body + (hadFinalBreak ? (crlf ? "\r\n" : "\n") : "")
  return { kind: "write", content }
}
