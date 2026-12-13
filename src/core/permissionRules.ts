/**
 * Pure CRUD over the `permission` key of a project `opencode.json` (T65):
 * list, add, edit and delete rules on a config object that has already
 * been parsed. The host side (read/write/restart) is `src/projectConfig.ts`
 * via `updateProjectConfig`; this module only transforms objects.
 *
 * Order semantics (facts read from the OpenCode 1.19.6 code):
 * - `evaluate(permission, pattern)`: the whole `permission` value is
 *   flattened (`rules.flat()`), then `findLast(r => match(permission,
 *   r.permission) && match(pattern, r.pattern))`, default `"ask"`.
 *   So the LAST match in file order wins, and a string value counts as
 *   the pattern `"*"`. The TOOL KEY IS A WILDCARD PATTERN TOO
 *   (`"web*"`, `"mymcp_*"` match tool names by pattern).
 * - `match(text, pattern)`: `"\\"` becomes `"/"` in both; `"*"` = any
 *   run, `"?"` = one character; a pattern ending in `" *"` also matches
 *   without that end (`"git *"` matches `"git"`); case is ignored; the
 *   whole text must match.
 * The editor therefore appends genuinely new rules at the very end of
 * the map, and any deny a move would weaken becomes a named conflict
 * (see `weakenedDenies`).
 *
 * All operations walk the SAME ordered entry list (`walkEntries`): a
 * flattened row knows the key path it came from (tool key + pattern key),
 * so edit/delete locate it by identity, never by a bare row index that
 * unknown-shape entries could shift. Values of an unknown shape (number,
 * array, nested object) carry no rows and are preserved in place. Maps
 * are built with `Object.create(null)` and dangerous keys
 * (`__proto__`, `constructor`, `prototype`) are refused, so a key from
 * `JSON.parse` cannot pollute prototypes: `map["__proto__"] = value`
 * would otherwise replace the map's prototype instead of storing data.
 *
 * Code, comments and tests in English; anything shown to the user is
 * pt-PT via the pt-PT labels here.
 */

/** Actions a permission rule can take. */
export type PermissionAction = "allow" | "ask" | "deny"

/** One flattened rule: a tool, a pattern and an action. */
export interface PermissionRuleRow {
  tool: string
  pattern: string
  action: PermissionAction | string
}

/**
 * Expected identity of a row for a stale-proof edit/delete: the tool,
 * pattern and action the user saw in the dialog. If the file changed
 * in between (the row is no longer at the same index with the same
 * values), the operation refuses instead of touching the wrong rule.
 */
export interface ExpectedPermissionRule {
  tool: string
  pattern: string
  action: string
}

/** Result of adding/editing/deleting a rule against a fresh config. */
export type PermissionRuleEdit =
  | { kind: "ok"; config: Record<string, unknown> }
  /**
   * Denies the change affects (still present and weakened, or replaced
   * by a non-deny rule — `replaced`); needs modal confirmation naming
   * ALL of them before anything is written.
   */
  | { kind: "conflict"; config: Record<string, unknown>; denies: WeakenedDeny[] }
  | { kind: "error"; message: string }

/** One rule to add for the "always in this project" flow (D1). */
export interface PermissionRuleToAdd {
  tool: string
  pattern: string
  action: string
}

/** Outcome of applying several patterns at once (D1). */
export type PermissionRulesApply =
  | { kind: "ok"; config: Record<string, unknown>; denies: WeakenedDeny[] }
  | { kind: "unchanged"; config: Record<string, unknown>; denies: WeakenedDeny[] }
  | { kind: "error"; message: string }

const DANGEROUS_KEYS: ReadonlySet<string> = new Set(["__proto__", "constructor", "prototype"])
const ACTIONS: ReadonlySet<string> = new Set(["allow", "ask", "deny"])

const ERR_SHAPE =
  'A chave "permission" do opencode.json tem um formato que não sei editar. Edita-a à mão.'
const ERR_CHANGED =
  "Essa regra já não existe (o ficheiro pode ter mudado). Abre outra vez o editor de permissões."

function isRecord(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v)
}

function cleanTool(tool: unknown): string {
  return typeof tool === "string" ? tool.trim() : ""
}

function cleanPattern(pattern: unknown): string {
  return typeof pattern === "string" ? pattern.trim() : ""
}

function cleanAction(action: unknown): PermissionAction | string {
  const a = typeof action === "string" ? action.trim().toLowerCase() : ""
  return ACTIONS.has(a) ? (a as PermissionAction) : (typeof action === "string" ? action.trim() : "")
}

/** `true` for keys that must never be written (`__proto__`, `constructor`, `prototype`). */
export function isDangerousPermissionKey(key: unknown): boolean {
  return typeof key === "string" && DANGEROUS_KEYS.has(key.trim().toLowerCase())
}

/** A null-prototype map: `map["__proto__"] = v` can no longer set a prototype. */
function newMap(): Record<string, unknown> {
  return Object.create(null) as Record<string, unknown>
}

function deepCopyConfig(config: Record<string, unknown>): Record<string, unknown> {
  // JSON round-trip (with null-prototype rebuilds below it keeps safe
  // keys): the config always comes from JSON, and this keeps the
  // caller's object untouched while preserving key order.
  try {
    return JSON.parse(JSON.stringify(config)) as Record<string, unknown>
  } catch {
    return { ...config }
  }
}

// ---------- the one shared ordered walk ----------

/**
 * Normalised view of the `permission` value, built by the single walk
 * every operation shares:
 * - a string becomes `{ "*": { "*": value } }` (tool key `*`, pattern `*`);
 * - a string tool value becomes `{ "*": value }`;
 * - a pattern map is copied pattern by pattern (values kept, uncleaned);
 * - anything else is kept AS-IS — it carries no rows, so the row index
 *   can never be shifted by it.
 * `rows[i]` is the flattened i-th EDITABLE row, with its key path into
 * this map. Dangerous keys are EXCLUDED from the map AND from the rows:
 * a `__proto__` key from `JSON.parse` must never enter a map we write.
 */
interface PermissionWalk {
  /** Normalised pattern map (null-prototype), ready to mutate and write back. */
  map: Record<string, unknown>
  /** One row per editable entry, in map order, with the key path into `map`. */
  rows: PermissionRuleRow[]
}

function walkPermission(config: Record<string, unknown>): PermissionWalk | undefined {
  const permission = config.permission
  if (permission === undefined) return { map: newMap(), rows: [] }
  if (typeof permission === "string") {
    const action = cleanAction(permission)
    if (action === "") return { map: newMap(), rows: [] }
    const map = newMap()
    map["*"] = { "*": action }
    return { map, rows: [{ tool: "*", pattern: "*", action }] }
  }
  if (!isRecord(permission)) return undefined
  const map = newMap()
  const rows: PermissionRuleRow[] = []
  for (const tool of Object.getOwnPropertyNames(permission)) {
    if (isDangerousPermissionKey(tool)) continue
    const value = permission[tool]
    if (typeof value === "string") {
      const action = cleanAction(value)
      if (action !== "") {
        const inner = newMap()
        inner["*"] = action
        map[tool] = inner
        rows.push({ tool, pattern: "*", action })
      } else {
        map[tool] = value
      }
      continue
    }
    if (isRecord(value)) {
      const inner = newMap()
      for (const pattern of Object.getOwnPropertyNames(value)) {
        if (isDangerousPermissionKey(pattern)) continue
        inner[pattern] = value[pattern]
        const action = cleanAction(value[pattern])
        if (action !== "") rows.push({ tool, pattern, action })
      }
      map[tool] = inner
      continue
    }
    // Unknown shape: preserved as-is, no row.
    map[tool] = value
  }
  return { map, rows }
}

/**
 * Flattens the `permission` value of a config into rows, in file order:
 * a string becomes one `*` row; a map yields one row per pattern (a
 * string value is one `*` row for that tool). Unknown shapes yield no
 * rows for that entry and are preserved untouched by edits.
 */
export function listPermissionRules(config: Record<string, unknown>): PermissionRuleRow[] {
  if (!isRecord(config)) return []
  const walk = walkPermission(config)
  return walk ? walk.rows : []
}

// ---------- wildcard intersection (review E point 4) ----------

/**
 * `true` when two wildcard patterns (`*` = any run, `?` = any one
 * character) can both match one common string. Decided by a
 * product-automaton intersection over pattern positions: the two
 * patterns advance together, `*` may consume a character or be skipped,
 * `?` consumes any character other than the other side's literal, and a
 * literal pair must be equal (case-insensitively). The state space is
 * the product of the two pattern lengths, so it is always finite and
 * fast; it answers `patternsOverlap("*push*", "git *") === true` (the
 * string "git push" matches both) where one-way matching cannot.
 */
function normalisePattern(s: string): string {
  // Mirrors the server's `match` (see header): "\\" becomes "/" in both
  // texts, and the comparison is case-insensitive.
  return s.trim().toLowerCase().replace(/\\/g, "/")
}

export function patternsOverlap(a: string, b: string): boolean {
  const pa = normalisePattern(a)
  const pb = normalisePattern(b)
  if (pa === "" || pb === "") return false
  // A pattern ending in " *" also matches WITHOUT that end (server
  // `match` rule): the intersection must also test each pattern with
  // its trailing " *" stripped, which handles ("git *", "git") and
  // ("src\\*", "src/a") alike.
  const stripTail = (p: string): string => (p.endsWith(" *") ? p.slice(0, -2) : p)
  const variants = (p: string): string[] => (p.endsWith(" *") ? [p, stripTail(p)] : [p])
  for (const va of variants(pa)) {
    for (const vb of variants(pb)) {
      if (intersectPair(va, vb)) return true
    }
  }
  return false
}

function intersectPair(pa: string, pb: string): boolean {
  const n = pa.length
  const m = pb.length
  const seen = new Uint8Array((n + 1) * (m + 1))
  const stack: Array<[number, number]> = [[0, 0]]
  while (stack.length > 0) {
    const [i, j] = stack.pop() as [number, number]
    const idx = i * (m + 1) + j
    if (seen[idx]) continue
    seen[idx] = 1
    if (i === n && j === m) return true
    const ca = i < n ? pa[i] : undefined
    const cb = j < m ? pb[j] : undefined
    // `*` skipped (matches the empty run) on either side.
    if (ca === "*") stack.push([i + 1, j])
    if (cb === "*") stack.push([i, j + 1])
    // Both sides consume one character of a common string.
    if (ca !== undefined && cb !== undefined) {
      if (ca === "*") stack.push([i, j + 1]) // `*` consumes and stays
      else if (cb === "*") stack.push([i + 1, j]) // `*` consumes and stays
      else if (ca === "?" && cb === "?") {
        stack.push([i + 1, j + 1])
      } else if (ca === "?") {
        stack.push([i + 1, j + 1]) // `?` takes the other side's literal
      } else if (cb === "?") {
        stack.push([i + 1, j + 1])
      } else if (ca === cb) {
        stack.push([i + 1, j + 1])
      }
      // `*` consuming a character the other side's `?`/literal produces
      // while staying open is covered by the two lines above plus the
      // skip transitions: the common string is built character by
      // character, so any string matched by both has such a path.
      if (ca === "*" && cb !== "*") stack.push([i, j + 1])
      if (cb === "*" && ca !== "*") stack.push([i + 1, j])
    }
  }
  return false
}

// (patternsOverlap continues above via intersectPair)

/**
 * A deny a change affects, plus HOW: `weakened` — still present in the
 * new rows, but a later overlapping non-deny row now shadows it;
 * `replaced` — the deny row itself is gone because the same
 * tool+pattern key was overwritten with a non-deny action (D2: that
 * replacement removes the deny, so it must be named too; for an edit
 * the edited row is the one place where this is the user's own change,
 * hence `exclude`). `deny` is the row as it stood in `oldRows`.
 */
export interface WeakenedDeny {
  deny: PermissionRuleRow
  kind: "weakened" | "replaced"
}

function rowKey(r: PermissionRuleRow): string {
  return `${r.tool}\0${r.pattern}\0${String(r.action).trim().toLowerCase()}`
}

function normAction(a: unknown): string {
  return typeof a === "string" ? a.trim().toLowerCase() : ""
}

/**
 * Every `deny` row of `oldRows` whose effect the change weakens or
 * removes (E3 general mechanism, replacing the old ad-hoc overlap
 * lists, plus the D2 "replaced" case):
 * - `weakened`: D is still present in `newRows`, and `newRows` has a
 *   row N with an action other than `deny`, AFTER D in `newRows`, whose
 *   tool and pattern both overlap D's (the tool key is a wildcard
 *   pattern too), and the same N (tool, pattern, action) was NOT
 *   already after D in `oldRows`. Both overlaps use `patternsOverlap`.
 * - `replaced` (D2): D is no longer in `newRows` AT ALL. That is the
 *   add/apply case where the new rule overwrites the deny's own key
 *   (e.g. `{bash:{"git push *":deny}}` + allow `bash/"git push *"`):
 *   the deny is gone, so reporting only "still in newRows" denied it
 *   its name. `exclude` is the ONLY exemption — the row the user is
 *   editing directly (edit) — after which the absent row is the user's
 *   own change. Add and `applyPermissionRules` pass NO `exclude`, so
 *   there is no exempt row there. Delete never calls this function:
 *   deleting a deny is the user's explicit action, not a silent loss.
 *
 * A deny the user edits directly, passed as `exclude`, is skipped
 * entirely; the row as it stood in `oldRows` is naturally unmatched
 * after an edit.
 */
export function weakenedDenies(
  oldRows: readonly PermissionRuleRow[],
  newRows: readonly PermissionRuleRow[],
  exclude?: PermissionRuleRow,
): WeakenedDeny[] {
  const out: WeakenedDeny[] = []
  for (let di = 0; di < oldRows.length; di++) {
    const d = oldRows[di]
    if (normAction(d.action) !== "deny") continue
    if (exclude !== undefined && rowKey(d) === rowKey(exclude)) continue
    // Every occurrence of D in newRows (a deny may legitimately appear
    // several times in the flattened list, e.g. a moved block).
    const positions: number[] = []
    for (let i = 0; i < newRows.length; i++) {
      if (rowKey(newRows[i]) === rowKey(d)) positions.push(i)
    }
    if (positions.length === 0) {
      // Replaced (D2): the deny row itself no longer exists. Unless it
      // is the excluded edited row (handled above), the change removed
      // it — name it, so the modal can say the rule is replaced.
      if (!out.some((r) => rowKey(r.deny) === rowKey(d))) out.push({ deny: d, kind: "replaced" })
      continue
    }
    // An occurrence is weakened when a non-deny row N sits AFTER it in
    // newRows, overlapping in both tool and pattern, and the same N
    // (by identity triple) was NOT already after THIS occurrence's
    // namesake D in oldRows. Comparing occurrence-to-occurrence (not
    // merely "some D") keeps a block move — which changes which
    // occurrence of D a later row follows — from hiding a weakening.
    let weakened = false
    for (const pos of positions) {
      for (let ni = pos + 1; ni < newRows.length; ni++) {
        const n = newRows[ni]
        if (normAction(n.action) === "deny") continue
        if (!patternsOverlap(n.tool, d.tool)) continue
        if (!patternsOverlap(n.pattern, d.pattern)) continue
        const wasAfter = oldRows.some(
          (r, oi) => oi > di && rowKey(r) === rowKey(n),
        )
        if (!wasAfter) {
          weakened = true
          break
        }
      }
      if (weakened) break
    }
    if (weakened && !out.some((r) => rowKey(r.deny) === rowKey(d))) out.push({ deny: d, kind: "weakened" })
  }
  return out
}

// ---------- validation ----------

/**
 * Validates a tool/pattern/action triple for add/edit. Refuses empty
 * values, unknown actions and dangerous keys. The pt-PT message is shown
 * to the user by the caller.
 */
export function validatePermissionRuleInput(
  tool: string,
  pattern: string,
  action: string,
): string | undefined {
  if (cleanTool(tool) === "") return "Indica a ferramenta (ex.: edit, bash ou *)."
  if (isDangerousPermissionKey(tool)) return "Essa ferramenta não pode ser usada como regra."
  if (cleanPattern(pattern) === "") return "Indica um padrão (ex.: * ou src/**)."
  if (isDangerousPermissionKey(pattern)) return "Esse padrão não pode ser usado como regra."
  const a = cleanAction(action)
  if (!ACTIONS.has(String(a).toLowerCase())) return "A ação tem de ser allow, ask ou deny."
  return undefined
}

function sameRow(a: PermissionRuleRow, b: ExpectedPermissionRule): boolean {
  return (
    a.tool === b.tool &&
    a.pattern === b.pattern &&
    String(a.action).trim().toLowerCase() === String(b.action).trim().toLowerCase()
  )
}

/** Row at `index` must still be exactly the expected one (review E point 6). */
function expectedRowAt(
  rows: PermissionRuleRow[],
  index: number,
  expected: ExpectedPermissionRule | undefined,
): PermissionRuleRow | undefined {
  if (!Number.isInteger(index) || index < 0 || index >= rows.length) return undefined
  const row = rows[index]
  if (expected !== undefined && !sameRow(row, expected)) return undefined
  return row
}

function errorEdit(message: string): PermissionRuleEdit {
  return { kind: "error", message }
}

/**
 * Adds a rule so that it is really the LAST matching rule (review E
 * point 3), in the server's file order where the last match wins:
 * - a fresh tool key goes at the end of the map;
 * - a fresh pattern of an existing tool goes at the end of its pattern
 *   map — AFTER every other pattern, including a `*`;
 * - an EXISTING tool+pattern key moves to the end of its pattern map
 *   with the new action (keeping its old position would leave a later
 *   `*` winning, so the add would silently change nothing);
 * - when ANY later tool key overlaps the new tool (wildcards included,
 *   e.g. `web*` after `webfetch`), the tool block MOVES after it
 *   (appended at the end of the map), so the new rule really is the
 *   last that matches. Moving a block can weaken other denies; every
 *   weakened deny is named (see `weakenedDenies`). Returns the new
 *   config (the input is not mutated); when the change weakens any
 *   deny still present, the result is `"conflict"` for EVERY action of
 *   the new rule, and the caller must confirm modally naming ALL of
 *   them before writing.
 */
export function addPermissionRule(
  config: Record<string, unknown>,
  tool: string,
  pattern: string,
  action: string,
): PermissionRuleEdit {
  const error = validatePermissionRuleInput(tool, pattern, action)
  if (error) return errorEdit(error)
  if (!isRecord(config)) return errorEdit("A configuração do projeto não é um objeto.")
  const t = cleanTool(tool)
  const p = cleanPattern(pattern)
  const a = cleanAction(action) as PermissionAction
  const walk = walkPermission(deepCopyConfig(config))
  if (walk === undefined) return errorEdit(ERR_SHAPE)
  const rows = walk.rows
  // Tool blocks that come AFTER this tool and could still win over the
  // new rule: ANY later tool key overlapping the new tool (wildcards
  // included — the tool key is itself a wildcard pattern). If one
  // exists the whole block moves after it, to the very end.
  const toolKeys = Object.keys(walk.map)
  const lateBlock = toolKeys.some((key, i) => {
    const at = toolKeys.indexOf(t)
    if (at === -1 || i <= at) return false
    return isRecord(walk.map[key]) && patternsOverlap(key, t)
  })
  const moved = newMap()
  if (lateBlock && isRecord(walk.map[t])) {
    // Rebuild: every other tool in its original order, this tool LAST.
    for (const key of toolKeys) {
      if (key === t) continue
      moved[key] = walk.map[key]
    }
    moved[t] = walk.map[t]
  } else {
    for (const key of toolKeys) moved[key] = walk.map[key]
  }
  // Append inside the (possibly moved) block: deleting first moves an
  // existing key to the end of the pattern map.
  if (!isRecord(moved[t])) {
    const inner = newMap()
    inner[p] = a
    moved[t] = inner
  } else {
    const inner = moved[t] as Record<string, unknown>
    if (Object.hasOwn(inner, p)) delete inner[p]
    inner[p] = a
  }
  const next = deepCopyConfig(config)
  next.permission = moved
  const newRows = listPermissionRules(next)
  const denies = weakenedDenies(rows, newRows)
  if (denies.length > 0) return { kind: "conflict", config: next, denies }
  return { kind: "ok", config: next }
}

/**
 * Rebuilds `map` with the pattern at (oldTool, oldPattern) replaced by
 * (newTool, newPattern, action) (E3): the old row is removed; when the
 * tool changes and the TARGET tool block already exists, the new
 * pattern is appended to that block and the block KEEPS ITS PLACE in
 * the file (only the edited pattern moves — no other row reorders, so
 * no other deny can be silently weakened by the move; any weakening is
 * caught generally by `weakenedDenies`). Only when the target tool
 * does not exist does a new block take the place of the old row. When
 * the tool is unchanged the new pattern takes the old pattern's slot
 * inside its block. Returns `undefined` when the target tool+pattern
 * already exists elsewhere (review E point 1): the caller refuses
 * with a pt-PT error instead of silently losing a rule.
 */
function rebuildEdited(
  map: Record<string, unknown>,
  source: PermissionRuleRow,
  t: string,
  p: string,
  a: PermissionAction,
): Record<string, unknown> | undefined {
  const sourceTool = source.tool
  const sourcePattern = source.pattern
  // Target collision: the new tool+pattern exists and is not the source.
  if (!(t === sourceTool && p === sourcePattern)) {
    if (isRecord(map[t]) && Object.hasOwn(map[t] as Record<string, unknown>, p)) {
      return undefined
    }
  }
  if (t === sourceTool) {
    const sourceMap = map[sourceTool] as Record<string, unknown>
    const inner = newMap()
    let replaced = false
    for (const pat of Object.keys(sourceMap)) {
      if (pat === sourcePattern) {
        inner[p] = a
        replaced = true
      } else {
        inner[pat] = sourceMap[pat]
      }
    }
    const rebuilt = newMap()
    for (const toolKey of Object.keys(map)) {
      rebuilt[toolKey] = toolKey === sourceTool ? inner : map[toolKey]
    }
    if (!replaced) {
      // Source pattern vanished (should not happen from a consistent
      // walk) — never drop the edit.
      inner[p] = a
    }
    return rebuilt
  }
  // Tool change: remove the old row, append the pattern to the target
  // block — which keeps its place — or, when the target tool does not
  // exist, put the new block where the old row was.
  const targetExists = Object.hasOwn(map, t) && isRecord(map[t])
  const sourceIndex = Object.keys(map).indexOf(sourceTool)
  const rebuilt = newMap()
  let inserted = false
  for (const toolKey of Object.keys(map)) {
    const toolValue = map[toolKey]
    if (toolKey === sourceTool) {
      const remaining = newMap()
      for (const pat of Object.keys(toolValue as Record<string, unknown>)) {
        if (pat === sourcePattern) continue
        remaining[pat] = (toolValue as Record<string, unknown>)[pat]
      }
      if (Object.keys(remaining).length > 0) rebuilt[toolKey] = remaining
      if (!targetExists) {
        const inner = newMap()
        inner[p] = a
        rebuilt[t] = inner
        inserted = true
      }
      continue
    }
    if (toolKey === t && targetExists) {
      const inner = newMap()
      for (const pat of Object.keys(toolValue as Record<string, unknown>)) {
        inner[pat] = (toolValue as Record<string, unknown>)[pat]
      }
      inner[p] = a
      rebuilt[toolKey] = inner
      inserted = true
      continue
    }
    rebuilt[toolKey] = toolValue
  }
  if (!inserted) {
    // Target is not a record (unknown shape) or never appeared: keep
    // the edit by putting it where the old row was (before entries
    // that followed the source). Rebuild with the new block at the
    // source slot.
    const withNew = newMap()
    const keys = Object.keys(rebuilt)
    const inner = newMap()
    inner[p] = a
    let placed = false
    for (let i = 0; i < keys.length; i++) {
      if (!placed && i >= sourceIndex) {
        withNew[t] = inner
        placed = true
      }
      withNew[keys[i]] = rebuilt[keys[i]]
    }
    if (!placed) withNew[t] = inner
    return withNew
  }
  return rebuilt
}

/**
 * Edits the rule at `index` (position kept): tool/pattern/action are
 * replaced. `expected` (review E point 6) is the row the user saw;
 * when it is given and the row at `index` is no longer that row, the
 * edit refuses with a pt-PT error. When the target tool+pattern
 * already exists, the edit refuses too (review E point 1) — no rule is
 * ever lost. (The legacy two-argument call `editPermissionRule(cfg, i,
 * tool, pattern, action)` keeps working without an expected row.)
 */
export function editPermissionRule(
  config: Record<string, unknown>,
  index: number,
  tool: string,
  pattern: string,
  action: string,
  expected?: ExpectedPermissionRule,
): PermissionRuleEdit {
  const error = validatePermissionRuleInput(tool, pattern, action)
  if (error) return errorEdit(error)
  if (!isRecord(config)) return errorEdit("A configuração do projeto não é um objeto.")
  const walk = walkPermission(deepCopyConfig(config))
  if (walk === undefined) return errorEdit(ERR_SHAPE)
  const source = expectedRowAt(walk.rows, index, expected)
  if (source === undefined) return errorEdit(ERR_CHANGED)
  const t = cleanTool(tool)
  const p = cleanPattern(pattern)
  const a = cleanAction(action) as PermissionAction
  const rebuilt = rebuildEdited(walk.map, source, t, p, a)
  if (rebuilt === undefined) {
    return errorEdit(
      `Já existe uma regra ${t} → ${p}. Não foi guardado nada: edita ou apaga essa regra primeiro.`,
    )
  }
  const next = deepCopyConfig(config)
  next.permission = rebuilt
  const newRows = listPermissionRules(next)
  // For EVERY action of the edited rule: a deny still present that the
  // change weakens is a conflict. The row being edited itself is
  // excluded (a deny the user edits directly is not a conflict).
  const denies = weakenedDenies(walk.rows, newRows, source)
  if (denies.length > 0) return { kind: "conflict", config: next, denies }
  return { kind: "ok", config: next }
}

/**
 * Deletes the rule at `index` from a fresh config (key path taken from
 * the shared walk, so unknown-shape entries cannot shift the target).
 * With `expected` (review E point 6) the edit refuses when the row at
 * `index` is no longer the expected one. When the last pattern of a
 * tool goes, the tool key goes too; a `permission` map left empty is
 * removed entirely. Unknown shapes are preserved.
 */
export function deletePermissionRule(
  config: Record<string, unknown>,
  index: number,
  expected?: ExpectedPermissionRule,
): PermissionRuleEdit {
  if (!isRecord(config)) return errorEdit("A configuração do projeto não é um objeto.")
  const walk = walkPermission(deepCopyConfig(config))
  if (walk === undefined) return errorEdit(ERR_SHAPE)
  const target = expectedRowAt(walk.rows, index, expected)
  if (target === undefined) return errorEdit(ERR_CHANGED)
  const map = walk.map
  const toolMap = isRecord(map[target.tool]) ? (map[target.tool] as Record<string, unknown>) : undefined
  if (toolMap) {
    delete toolMap[target.pattern]
    if (Object.keys(toolMap).length === 0) delete map[target.tool]
    else map[target.tool] = toolMap
  }
  const next = deepCopyConfig(config)
  if (Object.keys(map).length === 0) delete next.permission
  else next.permission = map
  return { kind: "ok", config: next }
}

/** `true` when two row lists are identical (same rows, same order). */
function sameRows(a: readonly PermissionRuleRow[], b: readonly PermissionRuleRow[]): boolean {
  return a.length === b.length && a.every((r, i) => rowKey(r) === rowKey(b[i]))
}

/**
 * Applies several rules one after another with `addPermissionRule` on
 * the fresh config — the "always in this project" flow (D1) — and
 * collects EVERY deny the whole sequence weakens, each named once.
 * One known conflict must never let every other through silently:
 * the caller names all of them in the modal before writing, and calls
 * this again inside the write to refuse any unnamed weakening.
 *
 * `unchanged` means every rule already existed AND was already the
 * last match — nothing to write, but a success (`ok`-like), never a
 * refusal. `denies` are the weakened denies of the ORIGINAL config
 * (unchanged rules never weaken anything by themselves, so they are
 * absent there too).
 */
export function applyPermissionRules(
  config: Record<string, unknown>,
  rulesToAdd: readonly PermissionRuleToAdd[],
): PermissionRulesApply {
  if (!isRecord(config)) return { kind: "error", message: "A configuração do projeto não é um objeto." }
  const originalRows = listPermissionRules(config)
  let next: Record<string, unknown> = deepCopyConfig(config)
  for (const rule of rulesToAdd) {
    const added = addPermissionRule(next, rule.tool, rule.pattern, rule.action)
    if (added.kind === "error") return added
    next = added.config
  }
  const denies = weakenedDenies(originalRows, listPermissionRules(next))
  // "Unchanged" = every rule already existed AND was already the last
  // match: the flattened rows are IDENTICAL, order included. Any
  // re-added rule that had to MOVE is therefore a real change (`ok`)
  // — and its weakening, if any, is in `denies` for the modal.
  if (rulesToAdd.length > 0 && sameRows(originalRows, listPermissionRules(next))) {
    return { kind: "unchanged", config: next, denies }
  }
  return { kind: "ok", config: next, denies }
}

/** pt-PT label of an action for the editor rows. */
export function permissionActionLabel(action: unknown): string {
  const a = typeof action === "string" ? action.trim().toLowerCase() : ""
  if (a === "allow") return "permitir"
  if (a === "ask") return "perguntar"
  if (a === "deny") return "negar"
  return typeof action === "string" && action.trim() !== "" ? action.trim() : "?"
}
