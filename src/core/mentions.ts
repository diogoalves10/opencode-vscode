/**
 * Lógica pura das menções `@` (sem imports de `vscode`, testável em Node):
 * onde está a menção que está a ser escrita junto ao cursor, como remover o
 * fragmento quando a escolha vira um chip e como limpar a lista de
 * `find.files` do SDK v1 antes de chegar ao webview.
 *
 * Só importa tipos do protocolo: um import de valor sem extensão não
 * resolveria quando o Node corre os testes `.ts` como ESM.
 */
import type { ContextChip, UiMentionItem } from "../protocol"
import { safeExternalUrl } from "./links.ts"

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
 * Lógica pura das menções ricas (T58): categorias depois dos ficheiros
 * (pastas, símbolos, `@terminal`, `@problemas`, `@url:<https URL>`),
 * caps e serialização de cada anexo — sem imports de `vscode`.
 */

/** Máximo de ficheiros anexados por uma pasta (T58), antes de cortar com aviso. */
export const FOLDER_MAX_FILES = 50

/** Máximo de bytes totais anexados por uma pasta (T58): 200 KB. */
export const FOLDER_MAX_BYTES = 200 * 1024

/** Máximo de linhas do terminal anexadas (T58): as últimas 200 linhas. */
export const TERMINAL_MAX_LINES = 200

/** Máximo de diagnósticos anexados (T58): 100 entradas. */
export const PROBLEMS_MAX = 100

/** Máximo de resultados de cada categoria no menu `@` (T58). */
export const MENTION_CATEGORY_LIMIT = 10

/** Palavra-chave do anexo imediato do terminal. */
export const TERMINAL_MENTION = "terminal"

/** Palavra-chave dos problemas do ficheiro activo (`@problemas`). */
export const PROBLEMS_MENTION = "problemas"

/** Sufixo que alarga os problemas ao workspace (`@problemas:todos`). */
export const PROBLEMS_ALL_SUFFIX = ":todos"

/** Prefixo do anexo de URL (`@url:<https URL>`). */
export const URL_MENTION_PREFIX = "url:"

/** Query normalizada para comparar com as palavras-chave (T58). */
export function foldMentionQuery(query: string): string {
  return query
    .trim()
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
}

/**
 * Classifica a query do `@` (T58): `terminal`/`problemas`/`problemas:todos`
 * são anexos imediatos (sem consulta), `url:<https URL>` só fecha com um
 * URL válido (nunca consultado), e o resto é pesquisa normal de ficheiros,
 * pastas e símbolos. `problemas:todos` sem o sufixo exacto cai para
 * pesquisa — só o `:todos` literal alarga ao workspace.
 */
export type MentionQueryKind =
  | { kind: "terminal" }
  | { kind: "problems"; scope: "workspace" | "active" }
  | { kind: "url"; url: string }
  | { kind: "search"; query: string }

export function parseMentionQuery(query: unknown): MentionQueryKind {
  const raw = typeof query === "string" ? query : ""
  const folded = foldMentionQuery(raw)
  if (folded === TERMINAL_MENTION) return { kind: "terminal" }
  if (folded === PROBLEMS_MENTION) return { kind: "problems", scope: "active" }
  if (folded === `${PROBLEMS_MENTION}${PROBLEMS_ALL_SUFFIX}`) return { kind: "problems", scope: "workspace" }
  if (folded.startsWith(URL_MENTION_PREFIX)) {
    const url = safeExternalUrl(raw.slice(raw.indexOf(":") + 1))
    if (url) return { kind: "url", url }
  }
  return { kind: "search", query: raw.trim() }
}

/**
 * Itens imediatos do menu `@` (T58/T68): os anexos que não precisam de
 * consulta nem de servidor. Com a query vazia mostram-se os quatro
 * (`@terminal`, `@problemas`, `@problemas:todos`, `@browser`) para serem
 * descoberta; a filtrar, só os que casam com o texto escrito.
 * `@browser` pede o URL à extensão (T68) e só vira chip com o MCP
 * `playwright` ligado.
 */
export function immediateMentionItems(query: string): UiMentionItem[] {
  const folded = foldMentionQuery(query)
  const all: UiMentionItem[] = [
    { kind: "terminal", label: "@terminal", detail: "Saída recente do terminal activo" },
    { kind: "problems", label: "@problemas", detail: "Diagnósticos do ficheiro activo" },
    { kind: "problemsAll", label: "@problemas:todos", detail: "Diagnósticos de todo o workspace" },
    { kind: "browser", label: "@browser", detail: "Abrir um URL com o navegador (Playwright)" },
  ]
  if (folded === "") return all
  return all.filter((i) => foldMentionQuery(i.label.slice(1)).startsWith(folded) || foldMentionQuery(i.label.slice(1)).includes(folded))
}

/** Aviso em pt-PT quando o anexo de uma pasta corta ficheiros ou bytes (T58). */
export function folderCapWarning(kept: number, totalFiles: number, keptBytes: number, totalBytes: number): string | undefined {
  const filesCapped = totalFiles > kept
  const bytesCapped = totalBytes > keptBytes
  if (!filesCapped && !bytesCapped) return undefined
  const bits: string[] = []
  if (filesCapped) bits.push(`só os primeiros ${kept} de ${totalFiles} ficheiros`)
  if (bytesCapped) bits.push("só os primeiros 200 KB")
  return `Pasta grande: anexados ${bits.join(" e ")}.`
}

/**
 * Serializa o anexo de uma pasta (T58): um part de texto com a lista dos
 * caminhos dos ficheiros anexados (que já entram como file parts) e, quando
 * para além do cap, o aviso em pt-PT. `files` chega já cortado pelo chamador.
 */
export function folderAttachmentText(folderLabel: string, files: readonly string[], warning?: string): string {
  const list = files.length ? files.join("\n") : "(sem ficheiros legíveis)"
  const head = `Pasta @${folderLabel} anexada com ${files.length} ${files.length === 1 ? "ficheiro" : "ficheiros"}:`
  return warning ? `${head}\n${list}\nAviso: ${warning}` : `${head}\n${list}`
}

/** Texto do anexo de terminal (T58): cabeçalho + últimas linhas, aparado. */
export function terminalAttachmentText(lines: readonly string[]): string {
  const capped = lines.slice(-TERMINAL_MAX_LINES)
  return `Saída do terminal (últimas ${capped.length} linhas):\n${capped.join("\n")}`
}

/** Diagnóstico em texto simples para o anexo de problemas (T58). */
export interface ProblemDiag {
  fileLabel: string
  line: number
  severity: string
  message: string
  source?: string
  code?: string | number
}

/** Serializa os diagnósticos (T58): um por linha, cortado a `PROBLEMS_MAX`. */
export function problemsAttachmentText(diags: readonly ProblemDiag[]): { text: string; kept: number; total: number; capped: boolean } {
  const total = diags.length
  const kept = diags.slice(0, PROBLEMS_MAX)
  const lines = kept.map((d) => {
    const bits = [`${d.fileLabel}:${d.line}`, d.severity, d.message]
    if (d.source) bits.push(`(${d.source})`)
    if (d.code !== undefined && d.code !== "") bits.push(`[${String(d.code)}]`)
    return bits.join(" ")
  })
  const extra = total > kept.length ? `\n(+${total - kept.length} mais, cortado a ${PROBLEMS_MAX})` : ""
  return { text: lines.join("\n") + extra, kept: kept.length, total, capped: total > kept.length }
}

/** Serializa o anexo de URL (T58): URL + instrução para o agente a ir buscar. Nunca buscada aqui. */
export function urlAttachmentText(url: string): string {
  return `URL para ires buscar e usares como contexto: ${url}\nUsa a tua ferramenta de busca/fetch para ler o conteúdo deste URL antes de responder.`
}

/**
 * Rótulo pt-PT de um tipo de símbolo do LSP (kind numérico do servidor),
 * para a linha do menu e para o chip. Desconhecido cai para "Símbolo".
 */
export function symbolKindLabel(kind: unknown): string {
  const labels: Record<number, string> = {
    1: "Ficheiro",
    2: "Módulo",
    3: "Namespace",
    4: "Pacote",
    5: "Classe",
    6: "Método",
    7: "Propriedade",
    8: "Campo",
    9: "Construtor",
    10: "Enum",
    11: "Interface",
    12: "Função",
    13: "Variável",
    14: "Constante",
    15: "Texto",
    16: "Número",
    17: "Booleano",
    18: "Array",
    19: "Objeto",
    20: "Tecla",
    21: "Nulo",
    22: "Operador",
    23: "Variável",
    24: "Estrutura",
    25: "Evento",
    26: "Operador",
  }
  const n = typeof kind === "number" && Number.isFinite(kind) ? Math.floor(kind) : NaN
  return labels[n] ?? "Símbolo"
}

/** Um símbolo cru do `find.symbols` do SDK v1, na forma que o núcleo consome. */
export interface RawSymbol {
  name: string
  kind: number
  location: { uri: string; range: { start: { line: number }; end: { line: number; character: number } } }
  container?: string
}

/**
 * Converte a resposta de `find.symbols` (SDK v1 `Symbol[]`) em itens do
 * menu `@` (T58): nome, tipo em pt-PT e `ficheiro:linha` (ou container +
 * ficheiro quando há). Entrada malformada ou duplicada cai; o resultado
 * limita-se a `limit` (por omissão `MENTION_CATEGORY_LIMIT`).
 */
export function toSymbolMentionItems(raw: unknown, limit: number = MENTION_CATEGORY_LIMIT): UiMentionItem[] {
  if (!Array.isArray(raw)) return []
  const cap = Math.max(0, Math.floor(limit))
  const seen = new Set<string>()
  const out: UiMentionItem[] = []
  for (const entry of raw) {
    if (out.length >= cap) break
    const rec = entry && typeof entry === "object" ? (entry as Record<string, unknown>) : undefined
    const name = typeof rec?.name === "string" ? rec.name.trim() : ""
    const loc = rec?.location && typeof rec.location === "object" ? (rec.location as Record<string, unknown>) : undefined
    const uri = typeof loc?.uri === "string" ? loc.uri.trim() : ""
    const range = loc?.range && typeof loc.range === "object" ? (loc.range as Record<string, unknown>) : undefined
    const start = range?.start && typeof range.start === "object" ? (range.start as Record<string, unknown>) : undefined
    const line0 = typeof start?.line === "number" && Number.isFinite(start.line) ? Math.max(0, Math.floor(start.line)) : 0
    if (!name || !uri) continue
    const kind = typeof rec?.kind === "number" ? rec.kind : 0
    const kindLabel = symbolKindLabel(kind)
    const container = typeof rec?.container === "string" && rec.container.trim() !== "" ? rec.container.trim() : undefined
    const key = `${uri}:${line0}:${name}`
    if (seen.has(key)) continue
    seen.add(key)
    const file = uri.replace(/\\/g, "/").replace(/^file:\/\//, "")
    const line = line0 + 1
    out.push({
      kind: "symbol",
      label: name,
      detail: container ? `${kindLabel} em ${container} · ${file}` : `${kindLabel} · ${file}:${line}`,
      value: file,
      symbol: name,
      line,
      symbolKind: kindLabel,
    })
  }
  return out
}

/**
 * Converte a resposta de `find.files` com `dirs: "true"` (T58) em itens do
 * menu `@`: ficheiros e pastas, marcados com `UiMentionItem.kind`. Uma
 * pasta detecta-se pelo separador final que o servidor lhe põe.
 */
export function toFileFolderMentionItems(raw: unknown): UiMentionItem[] {
  const paths = toMentionResults(raw, MENTION_MAX_RESULTS)
  return paths.map((p) => {
    const isDir = folderPathKind(p) === "folder"
    return isDir
      ? { kind: "folder" as const, label: p, detail: "Pasta", value: p }
      : { kind: "file" as const, label: p, value: p }
  })
}

function folderPathKind(p: string): "folder" | "file" {
  // O servidor marca as pastas com o separador no fim (sonda 1.19.6);
  // sem ele é ficheiro, mesmo sem extensão (Makefile, LICENSE).
  return p.endsWith("/") ? "folder" : "file"
}

/** Junta as categorias do menu `@` (T58) por esta ordem: imediatos, ficheiros/pastas, símbolos. */
export function mergeMentionItems(
  immediate: readonly UiMentionItem[],
  filesFolders: readonly UiMentionItem[],
  symbols: readonly UiMentionItem[],
): UiMentionItem[] {
  const out: UiMentionItem[] = []
  const seen = new Set<string>()
  for (const item of [...immediate, ...filesFolders, ...symbols]) {
    // Vários símbolos do mesmo ficheiro partilham o `value` (o caminho).
    const key =
      item.kind === "symbol"
        ? `symbol:${item.value}:${item.symbol}:${item.line}`
        : `${item.kind}:${item.value ?? item.label}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push(item)
  }
  return out
}

/** Projecção `files` de compatibilidade dos itens (T58). */
export function mentionItemsToFiles(items: readonly UiMentionItem[]): string[] {
  return items.filter((i) => i.kind === "file" && typeof i.value === "string").map((i) => i.value as string)
}

/** Ícone de categoria do chip (T58), em texto simples para o webview desenhar. */
export function chipCategoryIcon(kind: ContextChip["kind"]): string {
  switch (kind) {
    case "folder":
      return "🗂"
    case "symbol":
      return "ƒ"
    case "terminal":
      return ">_"
    case "problems":
      return "⚠"
    case "url":
      return "🔗"
    case "browser":
      return "🌐"
    case "image":
      return "🖼"
    case "selection":
      return "✂"
    default:
      return "📄"
  }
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
