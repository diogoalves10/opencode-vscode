/**
 * Lógica pura de parsing de modelos (sem imports de `vscode`, testável em Node).
 * Só importa tipos do protocolo: um import de valor sem extensão não
 * resolveria quando o Node corre os testes `.ts` como ESM (ver sessions.ts).
 */
import type { ModelOption } from "../protocol"

/**
 * Divide `"provider/modelo"` (ex.: `"gateway/executor"`) em provider e modelo.
 * Sem `"/"` (ou com `"/"` na primeira posição), usa `fallbackProviderID` como
 * provider e a string completa como modelo — o mesmo comportamento que estava
 * em `ChatViewProvider.send`.
 */
export function parseModelID(
  modelID: string,
  fallbackProviderID: string,
): { providerID: string; modelID: string } {
  const slash = modelID.indexOf("/")
  return slash > 0
    ? { providerID: modelID.slice(0, slash), modelID: modelID.slice(slash + 1) }
    : { providerID: fallbackProviderID, modelID }
}

function asRecord(v: unknown): Record<string, unknown> | undefined {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined
}

/** Texto não-vazio já aparado de um registo; outros tipos contam como ausente. */
function textField(rec: Record<string, unknown>, key: string): string | undefined {
  const v = rec[key]
  if (typeof v !== "string") return undefined
  const trimmed = v.trim()
  return trimmed !== "" ? trimmed : undefined
}

/**
 * Variante/esforço declarada nas `options` de um modelo/provider de
 * `config.providers` (T35): a primeira chave de texto não-vazio entre
 * `reasoningEffort`, `effort` e `variant`, já aparada e sem normalizar a
 * caixa (a maiúscula inicial é da pílula, `formatModelVariant` em
 * `core/composerBar.ts`). O SDK v1 declara `options` como registo livre,
 * por isso qualquer outra forma conta como ausente.
 */
export function modelVariantFromOptions(options: unknown): string | undefined {
  const rec = asRecord(options)
  if (!rec) return undefined
  return textField(rec, "reasoningEffort") ?? textField(rec, "effort") ?? textField(rec, "variant")
}

/**
 * Modelos de `config.providers` (`GET /config/providers` do SDK v1, a mesma
 * leitura que alimenta os limites de contexto do T15 em `core/contextUsage.ts`):
 * `{providers: [{id, models: {"<modelo>": {id, name, ...}}}]}` convertidos
 * para opções do seletor (`"providerID/modelo"` + rótulo). Aceita também a
 * lista de providers solta e `models` como lista, como `toContextLimits`.
 *
 * O id canónico é o `model.id` quando existe (a chave do registo é reserva):
 * é o nome que o servidor espera no prompt. Um modelo entra na lista mesmo
 * sem `limit.context` válido — sem limite continua a ser escolhível, só não
 * tem percentagem no cabeçalho. Rótulo: o `name` do modelo com o provider
 * (`"MiniMax M4 · opencode-go"`), ou o id curto com o provider quando o nome
 * falta. Ordem dos providers/modelos tal como vêm, sem duplicados; entradas
 * sem provider/modelo reconhecível são ignoradas.
 */
export function toModelOptions(raw: unknown): ModelOption[] {
  const out: ModelOption[] = []
  const seen = new Set<string>()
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
      const shortID = textField(model, "id") ?? (modelKey.trim() !== "" ? modelKey.trim() : undefined)
      if (!shortID) continue
      const modelID = `${providerID}/${shortID}`
      if (seen.has(modelID)) continue
      seen.add(modelID)
      // Variante/esforço (T35): das `options` do modelo, com recurso às do
      // provider quando o modelo não define nenhuma. Só entra na opção
      // quando existe — sem chave, os rótulos ficam como estavam.
      const variant = modelVariantFromOptions(model.options) ?? modelVariantFromOptions(provider.options)
      out.push({
        label: `${textField(model, "name") ?? shortID} · ${providerID}`,
        modelID,
        ...(variant ? { variant } : {}),
      })
    }
  }
  return out
}

/** Entradas configuradas limpas: id não-vazio aparado, sem duplicados, rótulo em reserva = id. */
function cleanConfigured(configured: readonly ModelOption[] | undefined): ModelOption[] {
  const out: ModelOption[] = []
  const seen = new Set<string>()
  for (const entry of configured ?? []) {
    const rec = asRecord(entry)
    const modelID = rec ? textField(rec, "modelID") : undefined
    if (!modelID || seen.has(modelID)) continue
    seen.add(modelID)
    const label = rec ? textField(rec, "label") : undefined
    const variant = rec ? textField(rec, "variant") : undefined
    out.push({ label: label ?? modelID, modelID, ...(variant ? { variant } : {}) })
  }
  return out
}

/**
 * Lista do seletor (T26): os modelos são os de `config.providers`
 * (`discovered`); `opencodeChat.models` só filtra e ordena — e só quando o
 * utilizador o definiu (`userConfigured`: o valor vem das definições dele, não
 * do default do `package.json`, que continua a servir de reserva antes da
 * ligação e quando a leitura falha).
 *
 * - Utilizador definiu a lista: ficam só os configurados que existirem nos
 *   providers, pela ordem da configuração e com o rótulo da configuração; os
 *   restantes voltam em `missing` (quem chama regista-os no canal de saída).
 *   Se nenhum existir, a lista cai para todos os descobertos — um seletor
 *   vazio partiria o envio (o primeiro modelo é o predefinido, como hoje).
 * - Sem definição do utilizador (ou lista vazia): todos os descobertos, pela
 *   ordem dos providers.
 * - Sem descobertos (leitura ainda não feita ou falhada): os configurados
 *   limpos, como antes do T26; `missing` traz então todos, por não haver
 *   providers contra os quais os confirmar — quem chama avisa a leitura
 *   vazia à parte e não regista os `missing` desta reserva.
 */
export function resolveModelOptions(
  discovered: readonly ModelOption[],
  configured: readonly ModelOption[] | undefined,
  userConfigured: boolean,
): { models: ModelOption[]; missing: ModelOption[] } {
  const clean = cleanConfigured(configured)
  const discoveredClean = cleanConfigured(discovered)
  if (discoveredClean.length === 0) return { models: clean, missing: clean }
  if (!userConfigured || clean.length === 0) return { models: discoveredClean, missing: [] }
  const byID = new Map(discoveredClean.map((m) => [m.modelID, m]))
  const models: ModelOption[] = []
  const missing: ModelOption[] = []
  for (const entry of clean) {
    const found = byID.get(entry.modelID)
    if (found) {
      // A variante vem dos providers descobertos (a configuração do
      // utilizador não a declara); a da própria entrada só serve de reserva.
      const variant = found.variant ?? entry.variant
      models.push({ label: entry.label, modelID: entry.modelID, ...(variant ? { variant } : {}) })
    }
    else missing.push(entry)
  }
  return { models: models.length > 0 ? models : discoveredClean, missing }
}

