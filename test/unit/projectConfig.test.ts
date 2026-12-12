import assert from "node:assert/strict"
import { test } from "node:test"
import {
  PROJECT_CONFIG_INVALID_MESSAGE,
  PROJECT_CONFIG_JSONC_ONLY_MESSAGE,
  PROJECT_CONFIG_OUTSIDE_MESSAGE,
  updateProjectConfigText,
} from "../../src/core/projectConfig.ts"

const addMcp = (config: Record<string, unknown>) => ({
  ...config,
  mcp: { s1: { type: "local", command: ["node"] } },
})

test("updateProjectConfigText: missing file writes a fresh config with final break", () => {
  const r = updateProjectConfigText({ text: undefined, insideWorkspace: true }, addMcp)
  assert.equal(r.kind, "write")
  if (r.kind !== "write") return
  assert.ok(r.content.endsWith("\n"))
  assert.deepEqual(JSON.parse(r.content), { mcp: { s1: { type: "local", command: ["node"] } } })
})

test("updateProjectConfigText: keeps other keys and the indent", () => {
  const text = '{\n    "theme": "dark",\n    "mcp": {}\n}\n'
  const r = updateProjectConfigText({ text, insideWorkspace: true }, addMcp)
  assert.equal(r.kind, "write")
  if (r.kind !== "write") return
  assert.match(r.content, /\n {4}"theme"/)
  assert.deepEqual(JSON.parse(r.content), { theme: "dark", mcp: { s1: { type: "local", command: ["node"] } } })
})

test("updateProjectConfigText: CRLF and BOM survive", () => {
  const text = "\uFEFF{\r\n  \"a\": 1\r\n}\r\n"
  const r = updateProjectConfigText({ text, insideWorkspace: true }, (c) => ({ ...c, b: 2 }))
  assert.equal(r.kind, "write")
  if (r.kind !== "write") return
  assert.ok(r.content.startsWith("\uFEFF"))
  assert.ok(r.content.includes("\r\n"))
  assert.ok(!r.content.replace(/\r\n/g, "").includes("\n"))
})

test("updateProjectConfigText: no final line break stays without one", () => {
  const r = updateProjectConfigText({ text: '{"a":1}', insideWorkspace: true }, (c) => ({ ...c, b: 2 }))
  assert.equal(r.kind, "write")
  if (r.kind !== "write") return
  assert.ok(!r.content.endsWith("\n"))
})

test("updateProjectConfigText: invalid JSON is refused with the present message", () => {
  const r = updateProjectConfigText({ text: "{ not json", insideWorkspace: true }, addMcp)
  assert.deepEqual(r, { kind: "error", message: PROJECT_CONFIG_INVALID_MESSAGE })
})

test("updateProjectConfigText: comments make the JSON invalid here", () => {
  const r = updateProjectConfigText({ text: '{"a":1} // nota', insideWorkspace: true }, addMcp)
  assert.equal(r.kind, "error")
})

test("updateProjectConfigText: lone opencode.jsonc is explained and refused", () => {
  const r = updateProjectConfigText({ text: undefined, hasJsonc: true, insideWorkspace: true }, addMcp)
  assert.deepEqual(r, { kind: "error", message: PROJECT_CONFIG_JSONC_ONLY_MESSAGE })
})

test("updateProjectConfigText: outside the workspace is refused first", () => {
  const r = updateProjectConfigText(
    { text: "{ not json", hasJsonc: true, insideWorkspace: false },
    addMcp,
  )
  assert.deepEqual(r, { kind: "error", message: PROJECT_CONFIG_OUTSIDE_MESSAGE })
})

test("updateProjectConfigText: a change returning undefined writes nothing", () => {
  const r = updateProjectConfigText({ text: '{"a":1}', insideWorkspace: true }, () => undefined)
  assert.deepEqual(r, { kind: "noop" })
})

test("updateProjectConfigText: empty existing file counts as empty config", () => {
  const r = updateProjectConfigText({ text: "", insideWorkspace: true }, addMcp)
  assert.equal(r.kind, "write")
})
