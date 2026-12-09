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
