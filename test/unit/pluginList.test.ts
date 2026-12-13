import assert from "node:assert/strict"
import { test } from "node:test"
import { pluginEntryLabel, pluginListRows } from "../../src/core/pluginList.ts"
import { pluginEntriesOf, withPluginEntryAdded, withPluginEntryRemoved } from "../../src/core/plugins.ts"

test("pluginListRows: strings shown as-is, tuples marked, other shapes named", () => {
  const config = { plugin: ["opencode-plugin-x", ["@scope/pkg", { a: 1 }], 42, null] }
  const rows = pluginListRows(config)
  assert.deepEqual(rows.map((r) => r.label), ["opencode-plugin-x", "[name, options]", "(entrada não reconhecida)", "(entrada não reconhecida)"])
  assert.deepEqual(rows.map((r) => r.isString), [true, false, false, false])
  assert.deepEqual(rows.map((r) => r.isTuple), [false, true, false, false])
  assert.deepEqual(rows.map((r) => r.index), [0, 1, 2, 3])
})

test("pluginListRows: line breaks and tabs in a string entry are escaped, not faked", () => {
  assert.equal(pluginEntryLabel("a\nb\rc\td"), "a\\nb\\rc\\td")
  const rows = pluginListRows({ plugin: ["evil\n$(add) Adicionar…"] })
  assert.equal(rows[0].label, "evil\\n$(add) Adicionar…")
})

test("pluginListRows: missing or non-list plugin yields no rows", () => {
  assert.deepEqual(pluginListRows({}), [])
  assert.deepEqual(pluginListRows({ plugin: "x" }), [])
  assert.deepEqual(pluginListRows(undefined), [])
  assert.deepEqual(pluginListRows(null), [])
})

test("pluginListRows: removal of a tuple index preserves the other entries unchanged", () => {
  const config = { plugin: ["a", ["b", { opt: true }], "c"] }
  const rows = pluginListRows(config)
  const removed = withPluginEntryRemoved(config, rows[1].index, { key: rows[1].key })
  assert.equal(removed.kind, "ok")
  if (removed.kind === "ok") {
    assert.deepEqual(pluginEntriesOf(removed.config), ["a", "c"])
  }
})

test("pluginListRows: adding a string preserves tuples unchanged; duplicate string is a no-op", () => {
  const config = { plugin: [["b", { opt: true }]] }
  const added = withPluginEntryAdded(config, "novo-pkg")
  assert.equal(added.kind, "ok")
  if (added.kind === "ok") {
    assert.deepEqual(pluginEntriesOf(added.config), [["b", { opt: true }], "novo-pkg"])
  }
  const again = withPluginEntryAdded(added.kind === "ok" ? added.config : {}, "novo-pkg")
  assert.equal(again.kind, "ok")
  if (again.kind === "ok") assert.deepEqual(pluginEntriesOf(again.config), [["b", { opt: true }], "novo-pkg"])
})
