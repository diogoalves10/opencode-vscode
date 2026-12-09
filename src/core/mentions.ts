/**
 * Lógica pura das menções `@` (sem imports de `vscode`, testável em Node):
 * onde está a menção que está a ser escrita junto ao cursor, como remover o
 * fragmento quando a escolha vira um chip e como limpar a lista de
 * `find.files` do SDK v1 antes de chegar ao webview.
 *
 * Só importa tipos do protocolo: um import de valor sem extensão não
 * resolveria quando o Node corre os testes `.ts` como ESM.
 */

/** Debounce (ms) entre parar de escrever a menção e pedir sugestões à extensão. */
export const MENTION_DEBOUNCE_MS = 150

/** Máximo de resultados mostrados no menu de menções. */
export const MENTION_MAX_RESULTS = 20

/**
 * Query vazia (logo após o `@`): a extensão lista ficheiros do workspace
 * com a API do VS Code (`vscode.workspace.findFiles`, até este limite)
 * em vez de chamar o servidor — `find.files` com query vazia devolve `[]`
 * e o menu abria vazio (T33). O webview continua a mostrar só os primeiros
 * `MENTION_MAX_RESULTS`.
 */
export const EMPTY_MENTION_MAX_FILES = 50

/**
 * Pastas pesadas ou geradas que a query vazia nunca mostra: excluídas
 * explicitamente no `findFiles` da extensão. Sem `exclude`, a API do
 * VS Code só aplica `files.exclude`, onde por omissão nem `node_modules`
 * nem `.git`, `dist`, `out` ou `.vscode-test` estão — e essas pastas
 * enchiam os 50 lugares do menu logo após o `@` (correção T33).
 */
export const EMPTY_MENTION_EXCLUDE_DIRS: readonly string[] = [
  "node_modules",
  ".git",
  "dist",
  "out",
  "build",
  ".vscode-test",
  "coverage",
]

/**
 * Glob de exclusão para o `findFiles` da query vazia: um único grupo plano
 * `{item,…}`, com um item por cada pasta de `EMPTY_MENTION_EXCLUDE_DIRS`
 * (dois asteriscos, nome da pasta, dois asteriscos) e as chaves de
 * `search.exclude` com valor `true` achatadas nesse mesmo grupo, para
 * padrões como o dos ficheiros `.log` em qualquer pasta manterem o
 * significado que têm na definição.
 * O glob do VS Code não suporta grupos `{}` aninhados, por isso nada de
 * chaveta dentro de chaveta: sem extras o resultado continua a ser o grupo
 * plano só com as pastas base, e chaves de `search.exclude` que contenham
 * `{` ou `}` são ignoradas (não dá para as achatar sem aninhar). Chaves com
 * outro valor (incluindo `false`), vazias ou repetidas também caem; entrada
 * que não seja um objecto vale apenas pelo grupo base. Função pura: quem lê
 * a definição é a extensão
 * (`workspace.getConfiguration("search").get("exclude")`).
 */
export function buildWorkspaceMentionExcludeGlob(searchExclude: unknown): string {
  const items = EMPTY_MENTION_EXCLUDE_DIRS.map((dir) => `**/${dir}/**`)
  if (!searchExclude || typeof searchExclude !== "object" || Array.isArray(searchExclude)) {
    return `{${items.join(",")}}`
  }
  const seen = new Set<string>(items)
  for (const [pattern, enabled] of Object.entries(searchExclude as Record<string, unknown>)) {
    if (enabled !== true) continue
    const trimmed = pattern.trim()
    if (!trimmed || seen.has(trimmed)) continue
    if (trimmed.includes("{") || trimmed.includes("}")) continue
    seen.add(trimmed)
    items.push(trimmed)
  }
  return `{${items.join(",")}}`
}

/**
 * Fragmento de menção junto ao cursor: `start` é o índice do `@`, `end` é o
 * fim do token (o primeiro espaço a seguir ao cursor, ou o fim do texto) e
 * `query` é o que foi escrito entre o `@` e o cursor.
 */
export interface MentionFragment {
  start: number
  end: number
  query: string
}

/**
 * Fragmento `@…` que está a ser escrito na posição `caret`, ou `undefined`
 * quando não há menção: o cursor vem depois de um espaço sem `@` antes, ou o
 * `@` está colado a uma palavra/caminho/email (`foo@bar`, `src/@x`). O `@`
 * tem de estar no início do texto ou precedido de um carácter que não faça
 * parte de palavra nem de caminho (espaço, parêntese, aspa, …). A query é o
 * texto entre o `@` e o cursor, mesmo com o cursor a meio do token; `end`
 * cobre o token inteiro para a escolha poder remover o fragmento todo.
 */
export function mentionAtCursor(text: string, caret: number): MentionFragment | undefined {
  const at = Math.max(0, Math.min(caret, text.length))
  let i = at - 1
  while (i >= 0 && !/\s/.test(text[i]) && text[i] !== "@") i--
  if (i < 0 || text[i] !== "@") return undefined
  if (i > 0 && /[\w.@\/\\-]/.test(text[i - 1])) return undefined
  let end = at
  while (end < text.length && !/\s/.test(text[end])) end++
  return { start: i, end, query: text.slice(i + 1, at) }
}

/**
 * Remove o fragmento da menção do texto quando a escolha vira um chip (o
 * caminho vai no chip, não no texto). Se sobrarem dois espaços onde o
 * fragmento estava, fica um; no início do texto também não fica espaço
 * solto antes do resto.
 */
export function removeMentionFragment(text: string, fragment: MentionFragment): string {
  const before = text.slice(0, fragment.start)
  let after = text.slice(fragment.end)
  if (after.startsWith(" ") && (before.endsWith(" ") || before === "")) after = after.slice(1)
  return before + after
}

/** Query de menção vazia (ou não-texto): resolve-se pelo workspace, não pelo servidor (T33). */
export function isEmptyMentionQuery(query: unknown): boolean {
  return typeof query !== "string" || query.trim() === ""
}

/**
 * Caminhos absolutos do workspace (ex.: `Uri.fsPath` de `findFiles`) em
 * sugestões relativas do menu `@` para a query vazia (T33): cada caminho
 * dentro de uma das pastas (`platform` decide a caixa — `"win32"` compara
 * sem caixa) vira o resto relativo a essa pasta; os de fora caem, tal como
 * vazios, não-texto e segmentos `..`. Repetidos com a mesma forma limpa
 * caem (a primeira ocorrência ganha) e o resultado é cortado a `limit`
 * (`EMPTY_MENTION_MAX_FILES` por omissão — mais do que os 20 mostrados,
 * porque este ramo não passa pelo servidor). Um caminho já relativo fica
 * como está (limpo), para quem chamar com resultados já relativos.
 *
 * O resultado vem ordenado por profundidade — menos pastas primeiro, para
 * os ficheiros da raiz aparecerem antes dos aninhados — e depois por ordem
 * alfabética do caminho relativo; o corte a `limit` aplica-se depois
 * dessa ordenação, para os lugares finais serem os mais rasos e não os
 * primeiros a chegar de `findFiles`.
 */
export function workspaceMentionResults(
  filePaths: readonly unknown[],
  folders: readonly string[],
  limit: number = EMPTY_MENTION_MAX_FILES,
  platform: string = process.platform,
): string[] {
  if (!Array.isArray(filePaths)) return []
  const cap = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : 0
  if (cap === 0) return []
  const foldCase = platform === "win32"
  const norm = (p: string): string => {
    const slashed = p.trim().replace(/\\/g, "/").replace(/\/+$/, "")
    return foldCase ? slashed.toLowerCase() : slashed
  }
  const folderNorms = (Array.isArray(folders) ? folders : [])
    .filter((f): f is string => typeof f === "string")
    .map(norm)
    .filter((f) => f !== "")
  const seen = new Set<string>()
  const out: string[] = []
  for (const item of filePaths) {
    if (typeof item !== "string") continue
    const cleaned = item.trim().replace(/^@/, "").replace(/\\/g, "/")
    if (!cleaned) continue
    const slashed = cleaned.replace(/\/+$/, "")
    const comparable = norm(slashed)
    let relative: string | undefined
    for (const folder of folderNorms) {
      if (comparable.startsWith(`${folder}/`)) {
        // `folder` e `comparable` têm o mesmo comprimento que as formas
        // originais (só muda a caixa no Windows): o resto é o relativo.
        relative = slashed.slice(folder.length + 1)
        break
      }
    }
    if (relative === undefined) {
      // Já relativo (sem `/` inicial nem drive): fica como está. Absoluto
      // fora das pastas é de fora do workspace e cai.
      const isAbsolute = cleaned.startsWith("/") || /^[A-Za-z]:\//.test(cleaned)
      if (isAbsolute) continue
      relative = cleaned
    }
    relative = relative.replace(/^\.\//, "")
    if (!relative || relative.split("/").includes("..")) continue
    if (seen.has(relative)) continue
    seen.add(relative)
    out.push(relative)
  }
  // Raiz primeiro: menos segmentos (menos pastas) à frente; dentro da
  // mesma profundidade, ordem alfabética simples (comparação de cadeias,
  // independente do locale). O corte a `cap` vem depois da ordenação.
  out.sort((a, b) => {
    const depth = a.split("/").length - b.split("/").length
    if (depth !== 0) return depth
    return a < b ? -1 : a > b ? 1 : 0
  })
  return out.slice(0, cap)
}

/**
 * Converte a resposta de `find.files` (array de caminhos do SDK v1) em
 * sugestões do menu: normaliza `\` para `/`, tira um `@` ou `./` inicial,
 * descarta vazios, não-texto e caminhos com um segmento `..`, elimina
 * repetidos (a primeira ocorrência ganha) e limita a `limit` resultados
 * (nunca mais do que MENTION_MAX_RESULTS). Entrada que não seja uma lista
 * vale por lista vazia.
 */
export function toMentionResults(raw: unknown, limit: number = MENTION_MAX_RESULTS): string[] {
  if (!Array.isArray(raw)) return []
  const cap = Math.max(0, Math.min(Math.floor(limit), MENTION_MAX_RESULTS))
  if (cap === 0) return []
  const seen = new Set<string>()
  const out: string[] = []
  for (const item of raw) {
    if (typeof item !== "string") continue
    const cleaned = item.trim().replace(/^@/, "").replace(/^\.\//, "").replace(/\\/g, "/")
    if (!cleaned) continue
    if (cleaned.split("/").includes("..")) continue
    if (seen.has(cleaned)) continue
    seen.add(cleaned)
    out.push(cleaned)
    if (out.length >= cap) break
  }
  return out
}
