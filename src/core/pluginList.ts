/**
 * Pure row model for the `/plugins` panel (T72, run 2): one row per entry of
 * the project `opencode.json` `plugin` array. String entries show as-is (npm
 * name or file path); `[name, options]` tuples (the SDK v1 plugin shape) are
 * shown and preserved unchanged — they can be removed but never edited here.
 * Any other shape is shown as "(entrada não reconhecida)" and preserved.
 * No `vscode` import; host text stays pt-PT.
 */
import { pluginEntriesOf, pluginEntryKey } from "./plugins.ts"

/** One display row of the `/plugins` panel. */
export interface PluginListRow {
  /** Index in the `plugin` array (for the expected-entry removal). */
  index: number
  /** Label shown in the QuickPick. */
  label: string
  /** `true` for a string entry (npm name or file path). */
  isString: boolean
  /** `true` for a `[name, options]` tuple entry (shown, preserved). */
  isTuple: boolean
  /** Stable key of the exact entry (stale-proof removal). */
  key: string
}

/** Display form of one `plugin` entry; escapes line breaks so a hostile
 *  config value cannot fake panel lines. */
export function pluginEntryLabel(entry: unknown): string {
  if (typeof entry === "string") {
    return entry.replace(/\r/g, "\\r").replace(/\n/g, "\\n").replace(/\t/g, "\\t")
  }
  if (Array.isArray(entry) && typeof entry[0] === "string") return pluginEntryLabel(entry[0])
  return "(entrada não reconhecida)"
}

/** Rows for every entry of a config's `plugin` array (order preserved). */
export function pluginListRows(config: unknown): PluginListRow[] {
  return pluginEntriesOf(config).map((entry, index) => ({
    index,
    label: pluginEntryLabel(entry),
    isString: typeof entry === "string",
    isTuple: Array.isArray(entry),
    key: pluginEntryKey(entry),
  }))
}
