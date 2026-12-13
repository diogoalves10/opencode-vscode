/**
 * Terminal ask (T60, part 2): pure logic for the `opencodeChat.terminalAsk`
 * command — the prompt sent to a temporary `plan` session and the strict
 * extraction of a single shell command from the reply. No `vscode` imports,
 * testable in Node.
 *
 * Safety is the point of `extractSingleCommand`: the accepted command is
 * later handed to `Terminal.sendText`, and a newline inside it would run
 * more commands than the one shown in the confirmation. So only these
 * forms are accepted:
 * - one fenced block whose body is a single line (the fence may carry a
 *   language tag; the tag is ignored), possibly surrounded by blank lines;
 * - a one-line fence (```cmd```) on a single line;
 * - a whole reply wrapped in single backticks (`cmd`).
 * Unfenced text is never accepted — no prose heuristic can tell a command
 * from a sentence in another language. Rejected also: several lines,
 * several fenced blocks, prose around the excerpt, control characters
 * (C0 except tab, C1, U+2028/U+2029/U+0085), bidirectional controls and
 * zero-width characters, which could hide the real command behind the
 * confirmed text. A leading `$ ` / `PS> ` shell prompt is stripped.
 */

/** Context for the terminal prompt: the shell/environment of the captured terminal. */
export interface TerminalPromptContext {
  /** Shell name, e.g. "pwsh", "powershell", "bash", "zsh" (used verbatim in the prompt). */
  shell?: string
  /** Platform tag, e.g. "win32", "linux", "darwin". */
  platform?: string
  /** Working directory the command will run in. */
  cwd?: string
}

/** Display name for the target shell used in the prompt; "" when unknown. */
function shellName(ctx: TerminalPromptContext): string {
  return typeof ctx.shell === "string" && ctx.shell.trim() !== "" ? ctx.shell.trim() : ""
}

/**
 * Builds the prompt for the temporary `plan` session: the user request plus
 * a strict contract — reply with exactly one shell command, on one line,
 * inside a single fenced code block, with no explanation and no tools.
 * The shell/platform/cwd are included when known so the command fits the
 * terminal it will be inserted into.
 */
export function buildTerminalPrompt(request: string, ctx: TerminalPromptContext = {}): string {
  const lines: string[] = []
  lines.push("Responde só com um comando de shell para o pedido seguinte.")
  lines.push(
    "Regras (obrigatórias):",
    "- Responde com exactamente um comando, numa só linha.",
    "- Põe o comando dentro de uma única cerca de código (```), sem linguagem indicada.",
    "- Sem explicações antes ou depois, sem texto extra.",
    "- Não uses ferramentas nem alteres ficheiros nenhuns: a tua resposta é só o comando.",
  )
  const shell = shellName(ctx)
  if (shell) {
    lines.push(`- O comando corre no shell "${shell}"${ctx.platform ? ` (plataforma ${ctx.platform.trim()})` : ""}; usa a sintaxe dele.`)
  } else if (ctx.platform && ctx.platform.trim() !== "") {
    lines.push(`- Plataforma: ${ctx.platform.trim()}; usa a sintaxe do shell dessa plataforma.`)
  }
  if (typeof ctx.cwd === "string" && ctx.cwd.trim() !== "") {
    lines.push(`- O comando corre na pasta: ${ctx.cwd.trim()}`)
  }
  lines.push("", "----- BEGIN PEDIDO -----", (typeof request === "string" ? request : "").trim(), "----- END PEDIDO -----")
  return lines.join("\n")
}

/** A `$` / `PS>` prompt prefix at the start of the (single) command line. */
const PROMPT_PREFIX = /^(?:\$\s+|PS>\s*)/i

/**
 * Control characters that must never reach `sendText`: C0 except tab (and
 * the CR/LF of the reply envelope, already normalised), C1 controls
 * (U+007F–U+009F including U+0085), the line/paragraph separators, and the
 * invisible-direction family: bidi controls (U+202A–U+202E, U+2066–U+2069),
 * LRM/RLM (U+200E/U+200F) and zero-width characters (U+200B–U+200D,
 * U+FEFF). A tab is kept: shells accept it and it cannot hide a command.
 */
const BAD_CONTROL =
  /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F-\x9F\u2028\u2029\u202A-\u202E\u2066-\u2069\u200E\u200F\u200B-\u200D\uFEFF]/

/** Strips a leading shell prompt and surrounding whitespace; `undefined` when nothing usable remains. */
function cleanCommand(line: string): string | undefined {
  const withoutPrompt = line.replace(PROMPT_PREFIX, "")
  const cmd = withoutPrompt.trim()
  if (cmd === "" || cmd.includes("\n") || BAD_CONTROL.test(cmd)) return undefined
  return cmd
}

/**
 * Extracts the single command from the model reply, or `undefined` when the
 * reply is not exactly one command in one of the accepted forms:
 * - one fenced block whose body is a single line (blank lines around the
 *   block or inside it are tolerated; prose around the block is not);
 * - a one-line fence (```cmd```) — alone on its line;
 * - a whole reply in single backticks (`cmd`).
 * Unfenced text is rejected outright. A leading `$ `/`PS> ` prompt is
 * stripped before returning.
 */
export function extractSingleCommand(reply: unknown): string | undefined {
  if (typeof reply !== "string") return undefined
  const text = reply.replace(/\r\n/g, "\n").replace(/\r/g, "\n")
  if (BAD_CONTROL.test(text)) return undefined
  const trimmed = text.trim()
  if (trimmed === "") return undefined

  const lines = trimmed.split("\n")
  const fenceIdx = lines.map((l, i) => (l.trimStart().startsWith("```") ? i : -1)).filter((i) => i >= 0)

  if (fenceIdx.length > 0) {
    // A one-line fence (```cmd```) with nothing else around it.
    if (lines.length === 1) return cleanCommand(oneLineFence(trimmed) ?? "")
    // Otherwise the whole trimmed reply must be exactly one fenced block.
    if (fenceIdx.length !== 2) return undefined
    const [openIdx, closeIdx] = fenceIdx
    // Nothing but blank lines may surround the block (prose around a fence is rejected).
    const before = lines.slice(0, openIdx).join("").trim()
    const after = lines.slice(closeIdx + 1).join("").trim()
    if (before !== "" || after !== "") return undefined
    const body = lines.slice(openIdx + 1, closeIdx)
    // The command itself must be a single line (blank lines around it are tolerated).
    const nonEmpty = body.filter((l) => l.trim() !== "")
    if (nonEmpty.length !== 1) return undefined
    return cleanCommand(nonEmpty[0])
  }

  // Whole reply in single backticks: `cmd`.
  const ticked = /^`([^`]+)`$/.exec(trimmed)
  if (!ticked) return undefined
  const inner = ticked[1]
  if (inner.includes("\n") || inner.trim() !== inner || inner === "") return undefined
  return cleanCommand(inner)
}

/** The command inside a one-line fence (```cmd```), or `undefined` when the line is not exactly that. */
function oneLineFence(line: string): string | undefined {
  const m = /^```([^`]+)```$/.exec(line.trim())
  return m ? m[1] : undefined
}
