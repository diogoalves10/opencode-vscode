/**
 * Mensagem de commit (T25): lógica pura (sem imports de `vscode`), testável
 * em Node — escolher entre o diff em stage e o diff total, cortá-lo a
 * 30 000 caracteres (com aviso no prompt), montar o prompt para a sessão
 * temporária e limpar a resposta do modelo antes de ela ir para a caixa
 * de input do Source Control.
 *
 * A sessão temporária corre com o agente `plan` (só planeia: nunca tem
 * ferramentas que mexam em ficheiros) e o diff vai inteiro dentro do
 * próprio prompt — o prompt diz explicitamente para responder só com a
 * mensagem, sem explicações. Mesmo assim a resposta é limpa aqui
 * (`cleanCommitMessage`): cercas de código à volta, aspas à volta da
 * mensagem toda e texto antes do `feat:`/`fix:` (ou outro tipo
 * convencional) saem, porque o modelo nem sempre obedece à primeira.
 */

/**
 * Escolha do repositório git para a mensagem de commit (T33): entre as
 * raízes dos repositórios que a API `vscode.git` conhece, o que cobre
 * `cwd` (a raiz à volta de `cwd`, ou `cwd` à volta da raiz — repositório
 * aninhado na pasta do workspace). Sem correspondência, `roots[0]` só
 * vale quando há exactamente um repositório; com zero ou vários sem
 * correspondência, lançar erro em português de Portugal em vez de
 * escrever a mensagem na caixa de input do repositório errado.
 * `platform === "win32"` compara sem caixa e com `/` ou `\`; devolve a
 * raiz tal como foi dada em `roots`.
 */
export function selectGitRepositoryRoot(
  roots: readonly string[],
  cwd: string,
  platform: string,
): string {
  const fold = platform === "win32"
  const norm = (p: string): string => {
    const slashed = (typeof p === "string" ? p : "").replace(/\\/g, "/").replace(/\/+$/, "")
    return fold ? slashed.toLowerCase() : slashed
  }
  const list = (Array.isArray(roots) ? roots : []).filter((r): r is string => typeof r === "string" && r !== "")
  const target = norm(cwd)
  const match = list.find((root) => {
    const normalized = norm(root)
    if (normalized === "" || target === "") return false
    return target === normalized || target.startsWith(`${normalized}/`) || normalized.startsWith(`${target}/`)
  })
  if (match !== undefined) return match
  if (list.length === 1) return list[0]
  throw new Error(
    "Não foi possível identificar o repositório git desta pasta. Abre o repositório no Source Control e tenta outra vez.",
  )
}

/** Caracteres máximos do diff dentro do prompt da mensagem de commit (T25). */
export const COMMIT_DIFF_MAX_CHARS = 30_000

/** Diff já preparado para o prompt: texto cortado, se passou do limite. */
export interface PreparedCommitDiff {
  diff: string
  /** true quando o diff original passou do limite e foi cortado. */
  truncated: boolean
  /** Caracteres do diff original, antes do corte. */
  totalChars: number
}

/**
 * Corta o diff a `maxChars` (30 000 por omissão): o que passar fica de
 * fora e `truncated` avisa quem monta o prompt, para o aviso ir junto.
 * Um diff com exactamente o limite não é cortado.
 */
export function prepareCommitDiff(
  diff: string,
  maxChars: number = COMMIT_DIFF_MAX_CHARS,
): PreparedCommitDiff {
  const text = typeof diff === "string" ? diff : ""
  if (text.length <= maxChars) return { diff: text, truncated: false, totalChars: text.length }
  return { diff: text.slice(0, maxChars), truncated: true, totalChars: text.length }
}

/**
 * Qual dos dois diffs usar (T25): o de `git diff --cached` quando há algo
 * em stage; sem nada em stage, o diff total (contra `HEAD`; o chamador
 * faz fallback para `git diff` simples quando o repo ainda não tem
 * commits). Só espaços/newlines contam como "vazio" nos dois.
 */
export function pickCommitDiff(cached: string, total: string): string {
  const staged = typeof cached === "string" ? cached : ""
  if (staged.trim() !== "") return staged
  return typeof total === "string" ? total : ""
}

/**
 * Prompt da sessão temporária: o diff vai dentro da mensagem, cortado a
 * 30 000 caracteres com aviso quando cortou, e a instrução é explícita —
 * agente `plan` (sem ferramentas que mexam em ficheiros) e resposta só
 * com a mensagem de commit, sem cercas, sem aspas e sem explicações.
 */
export function buildCommitPrompt(diff: string, maxChars: number = COMMIT_DIFF_MAX_CHARS): string {
  const prepared = prepareCommitDiff(diff, maxChars)
  const lines = [
    "Escreve a mensagem de commit para as alterações seguintes, em português de Portugal.",
    'Usa o formato Conventional Commits (ex.: "feat: ...", "fix: ..."), com uma linha de assunto curta e, se fizer sentido, um corpo breve separado por uma linha em branco.',
    "Responde só com a mensagem de commit: sem cercas de código, sem aspas à volta e sem explicações antes ou depois.",
    "Não uses ferramentas nem alteres ficheiros nenhuns: a tua resposta é só a mensagem de commit.",
  ]
  if (prepared.truncated) {
    lines.push(
      `Atenção: o diff foi cortado a ${maxChars} caracteres (tinha ${prepared.totalChars}); baseia-te só na parte incluída a seguir.`,
    )
  }
  lines.push("", "----- BEGIN DIFF -----", prepared.diff, "----- END DIFF -----")
  return lines.join("\n")
}

/** Tipos Conventional Commits reconhecidos ao limpar a resposta. */
const CONVENTIONAL_TYPES = [
  "feat",
  "fix",
  "chore",
  "docs",
  "style",
  "refactor",
  "perf",
  "test",
  "build",
  "ci",
  "revert",
]

/** Qualquer `tipo:`/`tipo(scope):` no texto, para procurar a primeira linha de assunto. */
const CONVENTIONAL_ANYWHERE = new RegExp(
  `(${CONVENTIONAL_TYPES.join("|")})(\\([^)\\n]*\\))?!?:\\s`,
  "g",
)

/**
 * Índice onde começa a mensagem a sério: a primeira ocorrência de um tipo
 * convencional que esteja no início da sua linha (só aspas/espaços antes)
 * ou logo depois de uma introdução fechada por `:`/`!`/`—` na mesma linha
 * ("Aqui vai: fix: …"). Um `fix:` no meio de uma frase ("isto faz fix:
 * nada") não conta. Sem nenhuma ocorrência válida, devolve `text.length`
 * (nada a cortar).
 */
function conventionalStartIndex(text: string): { index: number; openQuote?: string } {
  CONVENTIONAL_ANYWHERE.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = CONVENTIONAL_ANYWHERE.exec(text)) !== null) {
    const lineStart = text.lastIndexOf("\n", match.index - 1) + 1
    const beforeOnLine = text.slice(lineStart, match.index)
    if (/^["'“«*\s]*$/.test(beforeOnLine) || /[:!—-]\s*$/.test(beforeOnLine)) {
      const trimmedBefore = beforeOnLine.trimEnd()
      const last = trimmedBefore[trimmedBefore.length - 1]
      const openQuote = QUOTE_PAIRS.some(([open]) => open === last) ? last : undefined
      return { index: match.index, openQuote }
    }
  }
  return { index: text.length }
}

/** Pares de aspas que embrulham a mensagem toda (ou o assunto, sozinho). */
const QUOTE_PAIRS: Array<[string, string]> = [
  ['"', '"'],
  ["'", "'"],
  ["“", "”"],
  ["«", "»"],
]

/** Tira as cercas ``` de abertura/fecho que embrulham o texto todo. */
function stripOuterFences(text: string): string {
  let out = text
  for (;;) {
    const trimmed = out.trim()
    const lines = trimmed.split(/\r?\n/)
    if (lines.length >= 2 && /^```/.test(lines[0].trim()) && lines[lines.length - 1].trim() === "```") {
      out = lines.slice(1, -1).join("\n")
      continue
    }
    if (lines.length >= 1 && /^```/.test(lines[0].trim())) {
      // Cerca de abertura sem fecho (ou só com texto): fica o resto.
      out = lines.slice(1).join("\n")
      continue
    }
    if (lines.length >= 2 && lines[lines.length - 1].trim() === "```") {
      out = lines.slice(0, -1).join("\n")
      continue
    }
    return trimmed
  }
}

/** Tira uma camada de aspas à volta do texto todo, se as houver. */
function stripOuterQuotes(text: string): string {
  const trimmed = text.trim()
  if (trimmed.length < 2) return trimmed
  for (const [open, close] of QUOTE_PAIRS) {
    if (trimmed.startsWith(open) && trimmed.endsWith(close)) {
      return trimmed.slice(open.length, trimmed.length - close.length).trim()
    }
  }
  return trimmed
}

/**
 * Limpa a resposta do modelo para ir directa para a caixa de commit:
 * cercas ``` à volta fora, uma camada de aspas à volta fora, e texto
 * antes da primeira linha Conventional Commits (`feat:`/`fix:` ou outro
 * tipo, com ou sem scope/`!`) fora — é o "Claro! Aqui está: feat: …" que
 * sobra quando o modelo ignora o "responde só com a mensagem". Sem
 * nenhum tipo convencional reconhecível, o texto fica como está (só
 * cercas/aspas saem), para não comer uma mensagem em prosa válida.
 * Corpo depois do assunto é preservado tal como veio.
 */
export function cleanCommitMessage(raw: string): string {
  if (typeof raw !== "string") return ""
  let text = stripOuterQuotes(stripOuterFences(raw))
  const { index: start, openQuote } = conventionalStartIndex(text)
  if (start < text.length) text = text.slice(start)
  text = stripOuterQuotes(stripOuterFences(text))
  // Depois de cortar o preâmbulo pode sobrar a aspa de fecho da citação
  // original no fim (a abertura era o char antes do tipo, cortado com o
  // preâmbulo): se havia essa abertura, a fecho correspondente sai também.
  if (openQuote) {
    const pair = QUOTE_PAIRS.find(([open]) => open === openQuote)
    if (pair && text.endsWith(pair[1])) text = text.slice(0, text.length - pair[1].length).trimEnd()
  }
  return text.trim()
}

/** Entrada mínima de histórico para extrair o texto do assistente. */
export interface CommitHistoryEntry {
  role: string
  parts?: ReadonlyArray<{ type?: string; text?: string }> | undefined
}

/**
 * Texto das parts `text` das mensagens do assistente, por ordem, unidas
 * por newline entre mensagens. Serve tanto para o histórico já convertido
 * da bridge (parts da UI) como para as mensagens cruas do servidor no
 * e2e (mapeadas para `{role, parts}`): parts do utilizador, de reasoning
 * e de tools ficam de fora — a mensagem de commit é só o texto final.
 */
export function assistantTextFromHistory(history: readonly CommitHistoryEntry[]): string {
  const texts: string[] = []
  for (const entry of history) {
    if (!entry || entry.role !== "assistant" || !Array.isArray(entry.parts)) continue
    const own = entry.parts
      .filter((p) => p && p.type === "text" && typeof p.text === "string")
      .map((p) => p.text as string)
      .join("")
    if (own !== "") texts.push(own)
  }
  return texts.join("\n")
}
