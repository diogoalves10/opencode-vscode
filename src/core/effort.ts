/**
 * Lógica pura do esforço (variante de raciocínio) do modelo (T41, sem
 * imports de `vscode`, testável em Node): lista de variantes de
 * `config.providers`, validação, ciclo, restauro ao mudar de modelo,
 * limpeza do mapa guardado por modelo e rótulo da pílula.
 *
 * Factos do servidor real 1.19.6 (ver `docs/PLAN.md`, T41):
 * `config.providers` traz, por modelo, `variants: { [nome]: {...} }`;
 * modelos sem essa chave não têm escolha de esforço. A ordem das chaves
 * do servidor não é a escala de esforço (o OpenCode antepõe os seus
 * `low, medium, high` por omissão — ex.: `low, medium, high, minimal,
 * xhigh, max`), por isso a lista limpa ordena os nomes conhecidos pela
 * escala `none, minimal, low, medium, high, xhigh, max` e mantém os
 * desconhecidos, por ordem do servidor, depois deles; o `Padrão` (ausente)
 * fica sempre primeiro, a cargo de quem apresenta a lista. Esta ordem é
 * a única em todo o lado: lista limpa, ciclo, `/effort` e menu da pílula
 * (o webview duplica a ordenação ao ler as variantes do modelo). O
 * `POST /session/{id}/message` aceita `variant` de topo — o tipo do SDK
 * v1 não o declara, e é a bridge quem o passa com um cast estreito; aqui
 * só se decide que string (se alguma) vai.
 *
 * Como nas restantes regras do núcleo, as entradas são tolerantes: formas
 * inesperadas contam como ausentes e nada lança. O webview
 * (`media/chat.js`, JS puro sem imports) duplica o rótulo da pílula e a
 * leitura da lista, como faz com as outras regras do núcleo.
 */

/** Nome limpo de uma variante: texto aparado numa linha; vazio conta como ausente. */
function cleanName(v: unknown): string | undefined {
  if (typeof v !== "string") return undefined
  const cleaned = v.trim().replace(/\s+/g, " ")
  return cleaned !== "" ? cleaned : undefined
}

function asRecord(v: unknown): Record<string, unknown> | undefined {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined
}

/** Minúsculas sem diacríticos, para comparar nomes ignorando caixa/acentos. */
function fold(s: string): string {
  return s.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase()
}

/** Escala conhecida do esforço (T41, revisão visual): ordem de apresentação. */
const KNOWN_VARIANT_ORDER = ["none", "minimal", "low", "medium", "high", "xhigh", "max"]

/** Posição de um nome na escala conhecida (caixa ignorada); desconhecidos vão depois, todos empatados. */
function variantRank(name: string): number {
  const idx = KNOWN_VARIANT_ORDER.indexOf(fold(name))
  return idx >= 0 ? idx : KNOWN_VARIANT_ORDER.length
}

/**
 * Ordena nomes já limpos pela escala conhecida; os desconhecidos ficam
 * depois deles, mantendo a ordem relativa com que vieram (a do servidor).
 * Comparação estável pelo índice original para não depender do motor.
 */
export function orderVariants(names: readonly string[]): string[] {
  return names
    .map((name, index) => ({ name, index }))
    .sort((a, b) => variantRank(a.name) - variantRank(b.name) || a.index - b.index)
    .map((entry) => entry.name)
}

/**
 * Lista de nomes de variantes já limpa e ordenada pela escala conhecida
 * (`orderVariants`): aceita o registo de `config.providers`
 * (`{low: {...}, high: {...}}` — valem as chaves) e, por tolerância, uma
 * lista de nomes. Nomes vazios e repetidos (caixa ignorada) ficam de
 * fora, mantendo a primeira grafia — a do servidor. Qualquer outra forma
 * vale por lista vazia (sem esforço). Todos os consumidores (modelo,
 * ciclo, `/effort`) passam por aqui, por isso partilham a mesma ordem.
 */
export function cleanVariants(variants: unknown): string[] {
  const names: string[] = []
  const seen = new Set<string>()
  const push = (raw: unknown) => {
    const name = cleanName(raw)
    if (!name) return
    const key = fold(name)
    if (seen.has(key)) return
    seen.add(key)
    names.push(name)
  }
  const rec = asRecord(variants)
  if (rec) {
    for (const key of Object.keys(rec)) push(key)
  } else if (Array.isArray(variants)) {
    for (const item of variants) push(item)
  }
  return orderVariants(names)
}

/**
 * Variantes de um modelo cru de `config.providers`: as chaves do seu
 * `variants`, ordenadas pela escala conhecida (`cleanVariants`). Sem
 * `variants` (ou com forma inesperada), lista vazia — o modelo não tem
 * escolha de esforço e a pílula esconde-se.
 */
export function modelVariants(model: unknown): string[] {
  const rec = asRecord(model)
  return rec ? cleanVariants(rec.variants) : []
}

/**
 * A variante correspondente a `candidate` na lista oferecida (aparada,
 * caixa e diacríticos ignorados, devolvida com a grafia do servidor), ou
 * `undefined` se não for nenhuma delas — candidato vazio, ausente ou
 * desconhecido. É a validação usada ao escolher, ao restaurar a guardada
 * e ao enviar: só uma variante oferecida pelo modelo activo vai no prompt.
 */
export function normalizeVariant(variants: readonly string[], candidate: unknown): string | undefined {
  const name = cleanName(candidate)
  if (!name) return undefined
  const wanted = fold(name)
  return cleanVariants(variants).find((v) => fold(v) === wanted)
}

/** Verdadeiro só quando `candidate` é uma das variantes oferecidas. */
export function isValidVariant(variants: readonly string[], candidate: unknown): boolean {
  return normalizeVariant(variants, candidate) !== undefined
}

/**
 * Mapa guardado por modelo (`workspaceState`, nunca uma definição de
 * segurança): `"provider/modelo"` -> nome da variante escolhida. Limpeza
 * tolerante do valor lido: só objectos com chaves e valores de texto
 * não-vazios sobrevivem (aparados); o resto cai para mapa vazio. A
 * validade contra as variantes actuais do modelo não se decide aqui — é
 * `resolveVariantForModel` quem a confirma ao usar.
 */
export function cleanEffortByModel(raw: unknown): Record<string, string> {
  const out: Record<string, string> = {}
  const rec = asRecord(raw)
  if (!rec) return out
  for (const [key, value] of Object.entries(rec)) {
    const modelID = cleanName(key)
    const variant = cleanName(value)
    if (modelID && variant) out[modelID] = variant
  }
  return out
}

/**
 * Variante a usar num modelo: a guardada para esse `modelID` quando ainda
 * é oferecida por ele, senão `undefined` (o "Padrão": nenhuma variante no
 * prompt). É o restauro ao mudar de modelo (T41).
 */
export function resolveVariantForModel(
  savedByModel: Record<string, string> | null | undefined,
  modelID: string,
  variants: readonly string[],
): string | undefined {
  const saved = savedByModel && typeof modelID === "string" ? cleanName(savedByModel[modelID]) : undefined
  return normalizeVariant(variants, saved)
}

/**
 * Próxima paragem do ciclo do esforço (`opencodeChat.cycleEffort`):
 * `Padrão` (ausente) -> primeira variante -> … -> última -> `Padrão`.
 * Uma variante actual que já não é oferecida conta como `Padrão`, por
 * isso o ciclo seguinte é a primeira. Sem variantes, `undefined`.
 */
export function cycleVariant(variants: readonly string[], current: unknown): string | undefined {
  const offered = cleanVariants(variants)
  if (offered.length === 0) return undefined
  const now = normalizeVariant(offered, current)
  if (now === undefined) return offered[0]
  const idx = offered.indexOf(now)
  return idx === offered.length - 1 ? undefined : offered[idx + 1]
}

/** Rótulo da pílula do esforço (depois do prefixo `Esforço:`): `high` com variante escolhida, `Padrão` sem ela. */
export function effortPillLabel(variant: unknown): string {
  const name = cleanName(variant)
  return name || "Padrão"
}

/**
 * Variante guardada numa `info` de mensagem crua do servidor (histórico),
 * quando ele a regista: `variant` primeiro, `reasoningEffort` depois —
 * tolerante, porque o tipo do SDK v1 não declara nenhum dos dois (a sonda
 * `--effort` do e2e regista o que o servidor real traz). Ausente ou de
 * outro tipo conta como desconhecida.
 */
export function variantFromMessageInfo(info: unknown): string | undefined {
  const rec = asRecord(info)
  if (!rec) return undefined
  return cleanName(rec.variant) ?? cleanName(rec.reasoningEffort) ?? cleanName(rec.effort)
}

/** Resultado de analisar os argumentos de `/effort` (`parseEffortArg`). */
export type EffortArgParse =
  | { kind: "show" }
  | { kind: "clear" }
  | { kind: "set"; variant: string }
  | { kind: "invalid"; message: string }

/** Texto que limpa o esforço (`/effort default`): sem diacríticos, `padrao`. */
function isClearArg(arg: string): boolean {
  const folded = fold(arg)
  return folded === "default" || folded === "padrao"
}

/**
 * Argumentos de `/effort` (comando local, T41): vazio mostra as opções;
 * `default`/`padrão` limpa a escolha; um nome oferecido pelo modelo
 * escolhe-o; qualquer outra coisa é inválida, com a lista de opções na
 * mensagem (pt-PT). Um nome oferecido chamado "default" ganharia à
 * limpeza — a ordem é: primeiro as variantes do modelo, depois o alias.
 */
export function parseEffortArg(args: string, variants: readonly string[]): EffortArgParse {
  const offered = cleanVariants(variants)
  const arg = typeof args === "string" ? args.trim() : ""
  if (!arg) return { kind: "show" }
  const chosen = normalizeVariant(offered, arg)
  if (chosen !== undefined) return { kind: "set", variant: chosen }
  if (isClearArg(arg)) return { kind: "clear" }
  if (offered.length === 0) {
    return { kind: "invalid", message: "Este modelo não tem variantes de esforço." }
  }
  return {
    kind: "invalid",
    message: `Esforço desconhecido: ${arg}. Opções: Padrão, ${offered.join(", ")}.`,
  }
}
