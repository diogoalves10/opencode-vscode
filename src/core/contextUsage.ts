/**
 * Lógica pura de contexto e custo (sem imports de `vscode`, testável em
 * Node): tokens da última resposta (`input + cache`), limite de contexto do
 * modelo (`config.providers` do SDK v1: `limit.context`), percentagem com
 * aviso a partir de 80% e custo acumulado da sessão (soma dos `cost` dos
 * `step-finish`).
 *
 * Só importa tipos do protocolo: um import de valor sem extensão não
 * resolveria quando o Node corre os testes `.ts` como ESM (ver sessions.ts).
 */
import type { ContextUsage, UiPart } from "../protocol"

/** Percentagem (inteira, arredondada) a partir da qual se avisa para compactar. */
export const CONTEXT_WARNING_PERCENT = 80

type StepFinishPart = Extract<UiPart, { type: "step-finish" }>

function asRecord(v: unknown): Record<string, unknown> | undefined {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined
}

/** Texto não-vazio de um registo; outros tipos contam como ausente. */
function textField(rec: Record<string, unknown>, key: string): string | undefined {
  const v = rec[key]
  return typeof v === "string" && v !== "" ? v : undefined
}

/** Contagem limpa: número finito > 0, arredondado às unidades; o resto vale 0. */
function countField(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.floor(v) : 0
}

/** Custo limpo: número finito > 0; o resto vale 0. */
function costField(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0
}

/** Limite limpo: número finito > 0, arredondado às unidades; o resto é ausente. */
function limitField(v: unknown): number | undefined {
  if (typeof v !== "number" || !Number.isFinite(v) || v <= 0) return undefined
  const n = Math.floor(v)
  return n > 0 ? n : undefined
}

/**
 * Tokens que ocupam a janela de contexto na última resposta: `input` mais a
 * cache (`cacheRead + cacheWrite`), como pede o plano (T15). `output` e
 * `reasoning` ficam fora — são tokens gerados, não contexto recebido.
 * Aceita a forma da UI (`cacheRead`/`cacheWrite`, de `toUiPart`) e a forma
 * do SDK (`cache: {read, write}`), sempre com valores inválidos a valer 0.
 */
export function contextTokensUsed(tokens: unknown): number {
  const rec = asRecord(tokens)
  if (!rec) return 0
  const cache = asRecord(rec.cache)
  const cacheRead = rec.cacheRead !== undefined ? countField(rec.cacheRead) : countField(cache?.read)
  const cacheWrite = rec.cacheWrite !== undefined ? countField(rec.cacheWrite) : countField(cache?.write)
  return countField(rec.input) + cacheRead + cacheWrite
}

/**
 * Limites de contexto de `config.providers` (`GET /config/providers` do SDK
 * v1): `{providers: [{id, models: {"<modelo>": {limit: {context}}}}]}`.
 * Devolve `"providerID/modelo" -> limite`. Aceita também a lista de
 * providers solta e `models` como lista; ignora providers/modelos sem id ou
 * sem limite positivo. Quando a chave do registo e o `model.id` divergem,
 * regista os dois nomes para o mesmo limite (quem procura pode usar qualquer
 * um deles). Entrada irreconhecível vale por `{}`.
 */
export function toContextLimits(raw: unknown): Record<string, number> {
  const out: Record<string, number> = {}
  const rawProviders = Array.isArray(raw) ? raw : asRecord(raw)?.providers
  if (!Array.isArray(rawProviders)) return out
  for (const rawProvider of rawProviders) {
    const provider = asRecord(rawProvider)
    if (!provider) continue
    const providerID = textField(provider, "id")
    if (!providerID) continue
    const models = provider.models
    const entries: Array<[string, unknown]> = []
    const modelsRec = asRecord(models)
    if (modelsRec) {
      for (const key of Object.keys(modelsRec)) entries.push([key, modelsRec[key]])
    } else if (Array.isArray(models)) {
      for (const m of models) {
        const mrec = asRecord(m)
        const id = mrec ? textField(mrec, "id") : undefined
        if (id) entries.push([id, m])
      }
    }
    for (const [modelKey, rawModel] of entries) {
      const model = asRecord(rawModel)
      if (!model) continue
      const limit = asRecord(model.limit)
      const context = limit ? limitField(limit.context) : undefined
      if (context === undefined) continue
      const names = new Set<string>([modelKey])
      const modelID = textField(model, "id")
      if (modelID) names.add(modelID)
      const modelProviderID = textField(model, "providerID")
      for (const name of names) {
        out[`${providerID}/${name}`] = context
        if (modelProviderID && modelProviderID !== providerID) out[`${modelProviderID}/${name}`] = context
      }
    }
  }
  return out
}

/** Limite de `"provider/modelo"` nos limites conhecidos; exacto, sem inventar. */
export function contextLimitFor(
  limits: Readonly<Record<string, number>> | undefined,
  modelID: string | undefined,
): number | undefined {
  if (!limits || !modelID) return undefined
  const key = modelID.trim()
  if (!key) return undefined
  return limitField(limits[key])
}

/** Inteiro agrupado de três em três com espaços, como se escreve em pt-PT. */
export function formatTokenCount(value: unknown): string {
  const n = countField(value)
  return String(n).replace(/\B(?=(\d{3})+(?!\d))/g, " ")
}

/** Custo como nos `step-finish` da UI: `$` com quatro casas. */
export function formatCost(value: unknown): string {
  return "$" + costField(value).toFixed(4)
}

/**
 * Uso completo para o cabeçalho a partir dos tokens da última resposta, do
 * limite do modelo (quando conhecido) e do custo acumulado da sessão.
 * `percent` é a percentagem inteira arredondada — é ela que decide o aviso
 * (`>= CONTEXT_WARNING_PERCENT`), para o número mostrado e o aviso nunca se
 * contradizerem. Sem tokens nem custo, o `label` é vazio (nada a mostrar).
 */
export function buildContextUsage(tokensUsed: unknown, limit: unknown, totalCost: unknown): ContextUsage {
  const used = countField(tokensUsed)
  const lim = limitField(limit)
  const cost = costField(totalCost)
  const usage: ContextUsage = { tokensUsed: used, totalCost: cost, warning: false, label: "" }
  if (lim !== undefined) {
    usage.limit = lim
    usage.percent = Math.round((used / lim) * 100)
    usage.warning = usage.percent >= CONTEXT_WARNING_PERCENT
  }
  if (used > 0 || cost > 0) {
    const costText = `Custo ${formatCost(cost)}`
    usage.label =
      lim !== undefined
        ? `Contexto ${usage.percent}% · ${formatTokenCount(used)} / ${formatTokenCount(lim)} tokens · ${costText}`
        : `${formatTokenCount(used)} tokens · ${costText}`
  }
  return usage
}

/**
 * Acumula o uso da sessão activa a partir das parts `step-finish`: o custo é
 * a soma de todas (uma entrada por `id` — a mesma part reenviada substitui a
 * anterior, não duplica) e os tokens são os da última recebida. Pensado para
 * ser alimentado tanto pelos eventos ao vivo como pelo histórico reposto ao
 * recriar a vista ou trocar de sessão; `reset` recomeça do zero.
 */
export class SessionUsage {
  private readonly byPartID = new Map<string, { tokensUsed: number; cost: number }>()
  private lastPartID: string | undefined
  private anonymous = 0

  reset(): void {
    this.byPartID.clear()
    this.lastPartID = undefined
    this.anonymous = 0
  }

  /** Regista uma part; só as `step-finish` contam, o resto é ignorado. */
  addPart(part: unknown): void {
    const rec = asRecord(part)
    if (!rec || rec.type !== "step-finish") return
    const step = part as StepFinishPart
    const id = textField(rec, "id") ?? `step-${++this.anonymous}`
    this.byPartID.set(id, { tokensUsed: contextTokensUsed(step.tokens), cost: costField(step.cost) })
    this.lastPartID = id
  }

  /** Uso actual: custo acumulado e tokens da última resposta, contra `limit` se dado. */
  snapshot(limit?: number): ContextUsage {
    let totalCost = 0
    for (const entry of this.byPartID.values()) totalCost += entry.cost
    // Seis casas bastam para dinheiro e escondem o erro de vírgula flutuante da soma.
    totalCost = Math.round(totalCost * 1e6) / 1e6
    const last = this.lastPartID !== undefined ? this.byPartID.get(this.lastPartID) : undefined
    return buildContextUsage(last?.tokensUsed ?? 0, limit, totalCost)
  }
}

