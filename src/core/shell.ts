/**
 * Modo shell do compositor (T48, `!` como no Claude Code): deteção e
 * normalização puras do texto do input, sem imports de `vscode`, para
 * correr em testes Node. O webview (`media/chat.js`) duplica estas regras
 * em JS puro (mesmo padrão de `src/core/slash.ts` e `src/core/mentions.ts`)
 * — manter as duas cópias em sincronia.
 *
 * Um comando shell entra de duas maneiras (ver `media/chat.js`): o modo
 * dedicado (chip "Shell", texto sem o `!` inicial) e o texto normal que
 * começa por `!`. Nos dois casos a extensão recebe a mensagem `shell` do
 * protocolo e chama a bridge `runShell`, que usa o `session.shell` do SDK
 * v1: nunca corre nada no host da extensão.
 *
 * Sem prompt de permissão: foi o utilizador quem escreveu o comando (como
 * nos dois produtos de referência). O servidor 1.19.6 rejeita `shell`
 * com `SessionBusyError` a meio de uma volta (sonda T48), por isso um
 * comando com o agente ocupado entra na fila normal (T18).
 */

/** Tamanho máximo de um comando shell (chars): além disto, `parseShellInput` rejeita. */
export const SHELL_COMMAND_MAX_LENGTH = 4000

/** Resultado de `parseShellInput`: comando válido, vazio, ou longo demais. */
export type ShellInputResult =
  | { kind: "shell"; command: string }
  | { kind: "empty" }
  | { kind: "too-long"; command: string }

/**
 * Normaliza o texto de um comando shell: tira um `!` inicial se estiver
 * presente (o modo dedicado já o removeu; o texto normal que começa por
 * `!` chega com ele), apara os espaços das pontas e rejeita comandos
 * vazios ou acima de `SHELL_COMMAND_MAX_LENGTH`. Texto `null`/não-string
 * ou só espaços conta como vazio. O comando devolvido nunca traz o `!`.
 */
export function parseShellInput(raw: unknown): ShellInputResult {
  if (typeof raw !== "string") return { kind: "empty" }
  const trimmed = raw.trim()
  const withoutBang = trimmed.startsWith("!") ? trimmed.slice(1).trim() : trimmed
  if (withoutBang === "") return { kind: "empty" }
  if (withoutBang.length > SHELL_COMMAND_MAX_LENGTH) return { kind: "too-long", command: withoutBang }
  return { kind: "shell", command: withoutBang }
}

/** O texto é um comando shell à Copilot (começa por `!`)? Espaços à cabeça contam. */
export function isShellText(text: unknown): boolean {
  return typeof text === "string" && text.trimStart().startsWith("!")
}

/** Texto da bolha de um comando shell em fila/resultado: `! ` + comando. */
export function shellBubbleText(command: string): string {
  return `! ${command}`
}
