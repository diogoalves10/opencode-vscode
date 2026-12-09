/**
 * Acções nos blocos de código do chat (T24): "Copiar" (já existia no
 * webview), "Inserir no cursor", "Aplicar ao ficheiro" e "Correr no
 * terminal".
 *
 * Lógica pura (sem imports de `vscode`, testável em Node): decidir que
 * botões mostrar (só há "Aplicar ao ficheiro" quando se encontra um
 * caminho — na info string do bloco ou na linha de cima — e só há
 * "Correr no terminal" para `bash`, `sh`, `powershell`, `ps1` e `cmd`),
 * validar o texto/linguagem que o webview manda e preparar a prévia do
 * comando para a confirmação. Quem executa é a extensão (`chatView.ts`):
 * o "Aplicar" mostra antes o diff (documento virtual `opencode-apply:`,
 * do mesmo padrão do `opencode-before:` do T20) e só grava depois de o
 * utilizador confirmar, com o caminho sempre dentro do workspace; o
 * "Correr" manda o texto para o terminal sem executar e só o executa
 * depois de uma confirmação modal — nunca automaticamente.
 *
 * A detecção do caminho e das linguagens shell está duplicada em
 * `media/chat.js` (JS puro sem imports), tal como `links.ts`/`slash.ts`
 * já são duplicados lá: o webview decide que botões desenhar, mas a
 * extensão volta a validar tudo o que ele enviar. Módulo `core/` só
 * importa tipos dos outros módulos, por isso a limpeza do sufixo de
 * linha (`:42`, `#L10-20`) repete aqui a regra de `parseFileRef`
 * (`src/core/paths.ts`) em vez de o importar em runtime — os testes
 * correm os `.ts` directamente e as importações entre módulos `core/`
 * são só de tipos.
 */

/** Linguagens de shell em que "Correr no terminal" aparece (T24). */
export const SHELL_LANGUAGES: readonly string[] = ["bash", "sh", "powershell", "ps1", "cmd"]

/** Nome do terminal criado pela extensão para o "Correr no terminal" (a instância guarda-se e reutiliza-se só essa — T32). */
export const TERMINAL_NAME = "OpenCode"

/** Plano de um bloco de código para o webview/extensão: linguagem, shell e caminho quando há. */
export interface CodeBlockPlan {
  /** Primeira palavra da info string, normalizada (a extensão do caminho quando a info é um caminho). */
  language: string
  /** A linguagem é uma das shell de `SHELL_LANGUAGES`? */
  shell: boolean
  /** Caminho candidato (info string primeiro, linha de cima depois), sem sufixo de linha. */
  file?: string
}

/** Texto aparado não vazio, ou `undefined` se não for texto utilizável como código. */
function toText(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value : undefined
}

/**
 * O código de um bloco tal como foi desenhado, ou `undefined` quando ele
 * está vazio (só espaços conta como vazio: inserir/aplicar/correr nada
 * não faz sentido nenhum). Devolve o texto original, sem aparar — quem
 * insere/aplica escreve exactamente o que está no bloco.
 */
export function usableCodeText(text: unknown): string | undefined {
  return typeof text === "string" && text.trim() !== "" ? text : undefined
}

/** Extensão (`ts` de `src/a.ts`, `sh` de `.sh`) de um nome/caminho, ou `undefined` sem ponto utilizável. */
function extensionOf(name: string): string | undefined {
  const base = name.slice(Math.max(name.lastIndexOf("/"), name.lastIndexOf("\\")) + 1)
  const dot = base.lastIndexOf(".")
  if (dot < 0) return undefined
  const ext = base.slice(dot + 1)
  // ".ts" (só extensão, como linguagem) vale; "a." não.
  return /^[A-Za-z][\w]{0,9}$/.test(ext) ? ext.toLowerCase() : undefined
}

/**
 * Linguagem de um bloco a partir da info string: a primeira palavra,
 * em minúsculas. Quando a primeira palavra é um caminho/nome com
 * extensão (`src/run.sh`), a linguagem é essa extensão — é assim que
 * um bloco aberto com o caminho na info string continua a poder ser
 * corrido quando é um script de shell. Sem info string, `""`.
 */
export function normalizeLanguage(info: unknown): string {
  const text = toText(info)
  if (!text) return ""
  const first = text.trim().split(/\s+/)[0].replace(/^[`"'*]+|[`"'*:]+$/g, "").toLowerCase()
  if (!first) return ""
  if (first.includes("/") || first.includes("\\") || extensionOf(first) !== undefined) {
    return extensionOf(first) ?? first
  }
  return first
}

/** A info string (ou a linguagem solta) é um shell em que se pode correr no terminal? */
export function isShellLanguage(info: unknown): boolean {
  return SHELL_LANGUAGES.includes(normalizeLanguage(info))
}

interface CandidateToken {
  /** Token limpo, sem decoração nem sufixo de linha. */
  value: string
  /** Veio embrulhado em crases ou negrito (`` `a.ts` ``, `**a.ts**`). */
  wrapped: boolean
  /** Trouxe um sufixo de linha (`:42`, `#L10-20`) antes de o limpar. */
  hadLineSuffix: boolean
}

function isWrappedToken(token: string): boolean {
  return (
    (token.startsWith("`") && token.endsWith("`") && token.length >= 2) ||
    (token.startsWith("**") && token.endsWith("**") && token.length >= 4) ||
    (token.startsWith("__") && token.endsWith("__") && token.length >= 4)
  )
}

/**
 * Limpa um token candidato a caminho: tira as decorações à volta
 * (crases, negrito, aspas, `@` inicial, pontuação final de frase) e o
 * sufixo de linha (`:42`, `:42:5`, `#L10-20`, a mesma regra de
 * `parseFileRef`). Um `:` colado a uma única letra é uma drive do
 * Windows (`C:42`), não uma linha — esse fica como está e é rejeitado
 * a seguir por não parecer caminho. Devolve `undefined` se não sobrar
 * nada.
 */
function cleanCandidateToken(raw: string): CandidateToken | undefined {
  let token = raw.trim()
  if (!token) return undefined
  const wrapped = isWrappedToken(token)
  // A pontuação final da frase (a vírgula/ponto depois do caminho) sai
  // antes das decorações: "`src/a.ts`." tem de perder o ponto primeiro.
  token = token.replace(/[.,;:!?)\]}]+$/, "")
  token = token.replace(/^(?:\*\*|__)+/, "").replace(/(?:\*\*|__)+$/, "")
  token = token.replace(/^[`"'@#>*+\-–—]+/, "").replace(/[`"']+$/, "")
  token = token.replace(/[.,;:!?)\]}]+$/, "")
  if (token.startsWith("title=")) token = token.slice("title=".length).replace(/^["']|["']$/g, "")
  if (!token) return undefined
  const hadLineSuffix = /#L\d/i.test(token) || /:\d+(?:-\d+)?(?::\d+)?$/.test(token)
  if (!/^[A-Za-z]:\d+$/.test(token)) {
    token = token.replace(/#L.*$/i, "").replace(/:\d+(?:-\d+)?(?::\d+)?$/, "")
  }
  if (!token) return undefined
  return { value: token, wrapped, hadLineSuffix }
}

/** Tem extensão utilizável no basename? (`a.ts` sim; `.ts` não.) */
function hasExtension(candidate: string): boolean {
  const base = candidate.slice(Math.max(candidate.lastIndexOf("/"), candidate.lastIndexOf("\\")) + 1)
  const dot = base.lastIndexOf(".")
  return dot > 0 && /^[A-Za-z][\w]{0,9}$/.test(base.slice(dot + 1))
}

/**
 * O candidato parece um caminho de ficheiro? Com separador, sim quando
 * o basename tem extensão ou quando o caminho é inequívoco (absoluto,
 * `./`/`../`, drive, ou pelo menos duas pastas — `src/lib/Makefile`
 * sim, `bash/sh` não). Sem separador é preciso mais contexto
 * (`bareOk`): embrulhado, com sufixo de linha, sozinho na linha/info
 * string — é isto que mantém "Node.js" numa frase de fora, como em
 * `isFileReference` de `src/core/links.ts`. URLs nunca são caminho.
 */
function isPathLikeCandidate(candidate: string, bareOk: boolean): boolean {
  if (!candidate || candidate.includes("://") || /\s/.test(candidate)) return false
  if (candidate.startsWith("-")) return false
  const sepCount = (candidate.match(/[/\\]/g) ?? []).length
  if (sepCount > 0) {
    const base = candidate.slice(Math.max(candidate.lastIndexOf("/"), candidate.lastIndexOf("\\")) + 1)
    if (!base) return false
    if (hasExtension(candidate)) return true
    return (
      sepCount >= 2 ||
      candidate.startsWith("/") ||
      candidate.startsWith("\\") ||
      candidate.startsWith("./") ||
      candidate.startsWith(".\\") ||
      candidate.startsWith("../") ||
      candidate.startsWith("..\\") ||
      /^[A-Za-z]:[/\\]/.test(candidate)
    )
  }
  return bareOk && hasExtension(candidate)
}

/**
 * Caminho na info string do bloco (```src/a.ts, ```ts src/a.ts,
 * ```ts title=src/a.ts): o primeiro token com aspecto de caminho, já
 * sem sufixo de linha. Na info string um nome solto com extensão já é
 * caminho — aquele espaço é dedicado ao bloco. A linguagem solta
 * (`ts`, `typescript`, `c++`) não tem separador nem extensão e fica de
 * fora, tal como uma só extensão (`.ts`).
 */
export function filePathFromInfoString(info: unknown): string | undefined {
  const text = toText(info)
  if (!text) return undefined
  for (const raw of text.trim().split(/\s+/)) {
    const candidate = cleanCandidateToken(raw)
    if (candidate && isPathLikeCandidate(candidate.value, true)) return candidate.value
  }
  return undefined
}

/**
 * Caminho na linha de cima do bloco: procura da direita para a
 * esquerda o último token com aspecto de caminho (`src/a.ts`,
 * `**src/a.ts**`, `` `src/a.ts` ``, `Ficheiro: src/a.ts`, até
 * `Ver src/a.ts:42 para detalhes`). Um nome solto sem pasta só conta
 * embrulhado, com sufixo de linha ou sozinho na linha — para não
 * apanhar palavras como "Node.js" da frase anterior. Devolve o
 * candidato limpo; quem o usa ainda tem de o validar contra o
 * workspace (`isInsideFolders`), porque `../a.ts` passa aqui e é
 * travado lá.
 */
export function filePathFromPrecedingLine(line: unknown): string | undefined {
  const text = toText(line)
  if (!text) return undefined
  const raws = text.trim().split(/\s+/)
  const loneLine = raws.length === 1
  for (let i = raws.length - 1; i >= 0; i--) {
    const candidate = cleanCandidateToken(raws[i])
    if (!candidate) continue
    const bareOk = candidate.wrapped || candidate.hadLineSuffix || loneLine
    if (isPathLikeCandidate(candidate.value, bareOk)) return candidate.value
  }
  return undefined
}

/**
 * O caminho de um bloco: o da info string primeiro (é do bloco), o da
 * linha de cima depois. `undefined` quando nenhum dos dois tem um —
 * sem caminho não há botão "Aplicar ao ficheiro".
 */
export function codeBlockFilePath(info: unknown, precedingLine?: unknown): string | undefined {
  return filePathFromInfoString(info) ?? filePathFromPrecedingLine(precedingLine)
}

/** Plano completo de um bloco: linguagem normalizada, se é shell e o caminho quando há. */
export function planCodeBlock(info: unknown, precedingLine?: unknown): CodeBlockPlan {
  const language = normalizeLanguage(info)
  const file = codeBlockFilePath(info, precedingLine)
  return {
    language,
    shell: SHELL_LANGUAGES.includes(language),
    ...(file ? { file } : {}),
  }
}

/**
 * O que "Correr no terminal" precisa para correr: linguagem shell
 * (normalizada) e o texto do bloco como está. `undefined` quando a
 * linguagem não é uma das cinco shell ou o bloco está vazio — a
 * extensão não manda nada ao terminal nesses casos.
 */
export function prepareRunInTerminal(
  language: unknown,
  text: unknown,
): { language: string; text: string } | undefined {
  const code = usableCodeText(text)
  const normalized = normalizeLanguage(language)
  if (!code || !SHELL_LANGUAGES.includes(normalized)) return undefined
  return { language: normalized, text: code }
}

/** Limite (caracteres) da prévia do "Correr no terminal": acima disto recusa-se correr (T32). */
export const COMMAND_PREVIEW_MAX_LENGTH = 1000

/**
 * Prévia do comando para a confirmação modal do "Correr no terminal":
 * o texto como está quando cabe até `maxLength` caracteres; `undefined`
 * quando excede (ou quando o texto não é uma string utilizável).
 *
 * Acima do limite não há prévia truncada em silêncio (T32): a modal
 * mostra sempre o comando inteiro que vai ser executado, por isso um
 * bloco maior recusa-se correr — quem chama (`runCodeBlock`) avisa para
 * copiar o bloco e colá-lo no terminal à mão, onde se vê o texto todo.
 */
export function commandPreview(
  text: unknown,
  maxLength = COMMAND_PREVIEW_MAX_LENGTH,
): string | undefined {
  if (typeof text !== "string") return undefined
  const max =
    Number.isFinite(maxLength) && maxLength > 0 ? Math.floor(maxLength) : COMMAND_PREVIEW_MAX_LENGTH
  return text.length <= max ? text : undefined
}
