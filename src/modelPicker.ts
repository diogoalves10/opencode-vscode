/**
 * VS Code model picker (T73): a QuickPick over the pure rows of
 * `core/modelPicker.ts`, shown at once with the data already known; the
 * alias refresh runs in the background and, when it changes the rows, the
 * items are replaced keeping the typed text and the highlighted item.
 * Cancelling changes nothing. Nothing here blocks a send: the refresh is
 * started without awaiting it.
 */
import * as vscode from "vscode"
import { buildModelPicker, type AliasesByProvider, type ModelPickerRow } from "./core/modelPicker"
import type { ModelOption } from "./protocol"

/** Chosen modelID, or undefined when the picker was hidden. */
export type ModelPickerResult = string | undefined

interface PickerItem extends vscode.QuickPickItem {
  modelID?: string
}

function toItems(rows: readonly ModelPickerRow[]): PickerItem[] {
  const items: PickerItem[] = []
  for (const row of rows) {
    if (row.kind === "separator") {
      items.push({ label: row.label, kind: vscode.QuickPickItemKind.Separator })
    } else {
      items.push({
        label: row.label,
        description: row.description,
        ...(row.detail ? { detail: row.detail } : {}),
        modelID: row.modelID,
      })
    }
  }
  return items
}

function sameRows(a: readonly ModelPickerRow[], b: readonly ModelPickerRow[]): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    const x = a[i]
    const y = b[i]
    if (x.kind !== y.kind) return false
    if (x.kind === "separator" && y.kind === "separator") {
      if (x.label !== y.label) return false
    } else if (x.kind === "model" && y.kind === "model") {
      if (x.modelID !== y.modelID || x.label !== y.label || x.description !== y.description || x.detail !== y.detail) {
        return false
      }
    }
  }
  return true
}

/**
 * Show the model picker and resolve with the chosen modelID (or undefined
 * on hide). `refresh` is started immediately (without awaiting it) and its
 * result replaces the items when it changes them. `getAliases` reads the
 * known alias data of the current connection.
 */
export async function showModelPicker(input: {
  models: readonly ModelOption[]
  providers?: { id: string; name: string }[]
  aliases: AliasesByProvider
  activeModelID?: string
  refresh: () => Promise<AliasesByProvider>
  onRows?: (rows: ModelPickerRow[]) => void
  /** Test hook: the picker is open; reads and sets the text of the real QuickPick. */
  onOpen?: (control: { value: () => string; setValue: (text: string) => void }) => void
  /** Test hook: the picker hid. */
  onHide?: () => void
}): Promise<ModelPickerResult> {
  let aliases = input.aliases
  let rows = buildModelPicker({
    models: input.models,
    providers: input.providers,
    aliases,
    activeModelID: input.activeModelID,
  })
  input.onRows?.(rows)
  const picker = vscode.window.createQuickPick<PickerItem>()
  picker.title = "Modelo"
  picker.placeholder = "Escolhe um modelo"
  picker.matchOnDescription = true
  picker.matchOnDetail = true
  picker.keepScrollPosition = true
  picker.items = toItems(rows)
  const activeID = input.activeModelID?.trim()
  if (activeID) {
    const activeItem = picker.items.find((i) => i.modelID === activeID)
    if (activeItem) picker.activeItems = [activeItem]
  }
  let hidden = false
  let accepted: string | undefined
  const done = new Promise<string | undefined>((resolve) => {
    picker.onDidAccept(() => {
      const selected = picker.selectedItems[0]
      accepted = selected?.modelID
      resolve(accepted)
    })
    picker.onDidHide(() => {
      hidden = true
      input.onHide?.()
      resolve(accepted)
    })
  })
  picker.show()
  input.onOpen?.({
    value: () => picker.value,
    setValue: (text) => {
      picker.value = text
    },
  })
  // Background refresh: replaces the items when they change, preserving the
  // typed text and the highlighted model (QuickPick resets activeItems when
  // items change). Ignored after hide; equal rows never flicker.
  void (async () => {
    let fresh: AliasesByProvider
    try {
      fresh = await input.refresh()
    } catch {
      return
    }
    if (hidden) return
    const nextRows = buildModelPicker({
      models: input.models,
      providers: input.providers,
      aliases: fresh,
      activeModelID: input.activeModelID,
    })
    if (sameRows(rows, nextRows)) return
    aliases = fresh
    rows = nextRows
    const highlighted = picker.activeItems[0]?.modelID
    picker.items = toItems(rows)
    input.onRows?.(rows)
    if (highlighted) {
      const item = picker.items.find((i) => i.modelID === highlighted)
      if (item) picker.activeItems = [item]
    }
  })()
  const modelID = await done
  picker.dispose()
  return modelID
}
