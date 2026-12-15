/**
 * Pure grouping for the model picker (T73): alias models of a proxy first
 * (by purpose), then every other model by capability (`modelRating.ts`),
 * then the unrated ones by provider. No vscode import: the rows returned
 * here are plain data; `src/modelPicker.ts` turns them into a QuickPick.
 *
 * An alias of a provider P is a model whose short id is listed in P's alias
 * data (from the proxy `/model-proxy/aliases` endpoint). When P has no
 * alias data, the fallback applies: the short id is one of
 * planner/executor/fast/trivial (and `auto` when P also offers one of those
 * four). The fallback applies only to a provider that is NOT `opencode-go`,
 * and only when P offers at least two of the four names, so a single model
 * called "fast" on some other provider is not called an alias.
 */
import type { ModelOption } from "../protocol"
import { aliasDetail, breakCodicon, type ModelAliasEntry, type ProviderAliases } from "./modelAliases.ts"
import { shortModelName } from "./composerBar.ts"
import { CAPABILITY_GROUPS, capabilityIndex } from "./modelRating.ts"

/** Alias data per provider id (only providers that answered). */
export type AliasesByProvider = Record<string, ProviderAliases | undefined> | Map<string, ProviderAliases | undefined>

/** Provider display names (`{id, name}` from `config.providers`). */
export interface PickerProviderInfo {
  id: string
  name?: string
}

export type ModelPickerRow =
  | { kind: "separator"; label: string }
  | {
      kind: "model"
      modelID: string
      label: string
      description: string
      detail?: string
      active: boolean
    }

const TIER_NAMES = ["planner", "executor", "fast", "trivial"] as const
const ALIAS_ORDER = ["planner", "executor", "fast", "trivial", "auto"] as const

function aliasesOf(aliases: AliasesByProvider | undefined, providerID: string): ProviderAliases | undefined {
  if (!aliases) return undefined
  if (aliases instanceof Map) return aliases.get(providerID)
  return aliases[providerID]
}

function providerNameOf(providers: readonly PickerProviderInfo[] | undefined, providerID: string): string {
  const found = providers?.find((p) => p && p.id === providerID)
  const name = found?.name?.trim()
  return name && name !== "" ? name : providerID
}

function providerOf(modelID: string): string {
  const slash = modelID.indexOf("/")
  return slash > 0 ? modelID.slice(0, slash) : modelID
}

function cleanLabel(label: string): string {
  const text = typeof label === "string" && label.trim() !== "" ? label.trim() : ""
  return breakCodicon(text)
}

/**
 * Whether the short id is an alias of its provider: listed in the
 * provider's alias data, or (fallback) one of the tier names of a
 * non-`opencode-go` provider offering at least two of the four names.
 * `allShortIDs` is the set of short ids offered by that provider.
 */
export function isAliasShortID(
  shortID: string,
  providerID: string,
  aliases: ProviderAliases | undefined,
  allShortIDs: ReadonlySet<string>,
): boolean {
  if (aliases) return aliases.entries.some((e) => e.name === shortID)
  if (providerID === "opencode-go") return false
  const tierCount = TIER_NAMES.filter((n) => allShortIDs.has(n)).length
  if (tierCount < 2) return false
  if ((TIER_NAMES as readonly string[]).includes(shortID)) return true
  return shortID === "auto" && tierCount >= 1
}

/** The alias entry of a model, when it is a known alias (endpoint data only). */
export function aliasEntryOf(
  modelID: string,
  aliases: AliasesByProvider | undefined,
): ModelAliasEntry | undefined {
  const providerID = providerOf(modelID)
  const short = shortModelName(modelID)
  const data = aliasesOf(aliases, providerID)
  if (!data || !short) return undefined
  return data.entries.find((e) => e.name === short)
}

/**
 * Description of one picker row: `agora: <real> · <modelID>` for a known
 * alias (when there is a real model), else the modelID, with the capability
 * index when there is one; the active model ends with ` · atual`.
 */
export function modelDescription(
  modelID: string,
  entry: ModelAliasEntry | undefined,
  active: boolean,
  index?: number,
): string {
  const base = entry && entry.model ? `agora: ${entry.model} · ${modelID}` : modelID
  const head = index === undefined ? base : `${base} · índice ${index}`
  return active ? `${head} · atual` : head
}

/** Grouping of the model list into picker rows (see the file header). */
export function buildModelPicker(input: {
  models: readonly ModelOption[]
  providers?: readonly PickerProviderInfo[]
  aliases?: AliasesByProvider
  activeModelID?: string
}): ModelPickerRow[] {
  const models = (input.models ?? []).filter((m) => m && typeof m.modelID === "string" && m.modelID.trim() !== "")
  const activeModelID = typeof input.activeModelID === "string" ? input.activeModelID.trim() : ""
  const rows: ModelPickerRow[] = []
  if (models.length === 0) return rows

  // Provider ids in first-appearance order, with their models in list order.
  const providerIDs: string[] = []
  const byProvider = new Map<string, ModelOption[]>()
  for (const m of models) {
    const pid = providerOf(m.modelID)
    if (!byProvider.has(pid)) {
      byProvider.set(pid, [])
      providerIDs.push(pid)
    }
    byProvider.get(pid)!.push(m)
  }
  const shortIDsOf = (pid: string): Set<string> =>
    new Set((byProvider.get(pid) ?? []).map((m) => shortModelName(m.modelID)))

  const pushModel = (m: ModelOption, entry: ModelAliasEntry | undefined, detail: string | undefined, index: number | undefined): void => {
    const active = m.modelID === activeModelID
    const label = `${active ? "$(check) " : ""}${breakCodicon(cleanLabel(m.label) || m.modelID)}`
    rows.push({
      kind: "model",
      modelID: m.modelID,
      label,
      description: breakCodicon(modelDescription(m.modelID, entry, active, index)),
      ...(detail ? { detail: breakCodicon(detail) } : {}),
      active,
    })
  }

  const emitGroup = (label: string, items: Array<{ m: ModelOption; entry: ModelAliasEntry | undefined; detail?: string; index?: number }>): void => {
    if (items.length === 0) return
    rows.push({ kind: "separator", label: breakCodicon(label) })
    for (const item of items) pushModel(item.m, item.entry, item.detail, item.index)
  }

  // Group order: every proxy — a provider with at least one model in its
  // alias group — first, in list order (`<name> · por finalidade`); then the
  // capability groups; then `Sem avaliação · <name>` per provider.
  interface ProviderGroup {
    pid: string
    name: string
    aliasModels: ModelOption[]
    rest: ModelOption[]
    entryOf: (m: ModelOption) => ModelAliasEntry | undefined
  }
  const groups: ProviderGroup[] = []
  for (const pid of providerIDs) {
    const list = byProvider.get(pid) ?? []
    const name = providerNameOf(input.providers, pid)
    const data = aliasesOf(input.aliases, pid)
    const shorts = shortIDsOf(pid)
    const aliasModels: ModelOption[] = []
    const rest: ModelOption[] = []
    for (const m of list) {
      const short = shortModelName(m.modelID)
      if (short && isAliasShortID(short, pid, data, shorts)) aliasModels.push(m)
      else rest.push(m)
    }
    const entryOf = (m: ModelOption): ModelAliasEntry | undefined => {
      const short = shortModelName(m.modelID)
      return data?.entries.find((e) => e.name === short)
    }
    groups.push({ pid, name, aliasModels, rest, entryOf })
  }

  const emitProxy = (g: ProviderGroup): void => {
    // Alias group: planner, executor, fast, trivial, auto, then the others
    // in endpoint order (model order when there is no endpoint data).
    const orderedAliases: ModelOption[] = []
    const seen = new Set<string>()
    const take = (m: ModelOption | undefined): void => {
      if (!m || seen.has(m.modelID)) return
      seen.add(m.modelID)
      orderedAliases.push(m)
    }
    for (const name2 of ALIAS_ORDER) take(g.aliasModels.find((m) => shortModelName(m.modelID) === name2))
    const data = aliasesOf(input.aliases, g.pid)
    if (data) {
      for (const entry of data.entries) take(g.aliasModels.find((m) => shortModelName(m.modelID) === entry.name))
    } else {
      for (const m of g.aliasModels) take(m)
    }
    emitGroup(
      `${g.name} · por finalidade`,
      orderedAliases.map((m) => {
        const entry = g.entryOf(m)
        return { m, entry, detail: entry ? aliasDetail(entry) || undefined : undefined }
      }),
    )
  }

  for (const g of groups) if (g.aliasModels.length > 0) emitProxy(g)

  // Every other model, whatever its provider (the row shows it): rated ones
  // by capability, strongest first (ties keep list order); the rest by provider.
  const rated = groups
    .flatMap((g) => g.rest)
    .map((m) => ({ m, entry: undefined, index: capabilityIndex(shortModelName(m.modelID)) }))
    .filter((r): r is typeof r & { index: number } => r.index !== undefined)
    .sort((a, b) => b.index - a.index)
  let max = Infinity
  for (const group of CAPABILITY_GROUPS) {
    emitGroup(group.label, rated.filter((r) => r.index >= group.min && r.index < max))
    max = group.min
  }
  for (const g of groups) {
    const unrated = g.rest.filter((m) => capabilityIndex(shortModelName(m.modelID)) === undefined)
    emitGroup(`Sem avaliação · ${g.name}`, unrated.map((m) => ({ m, entry: undefined })))
  }
  return rows
}

