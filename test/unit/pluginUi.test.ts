import assert from "node:assert/strict"
import { test } from "node:test"
import {
  conflictSummary,
  escapedLine,
  importDetailLines,
  importNoticeText,
  needsRunDocument,
  refusedMcpEntries,
  runLines,
  runModalDetail,
  summarySentence,
  truncateRunLine,
} from "../../src/core/pluginUi.ts"

test("pluginUi escapedLine: line breaks in hostile names cannot fake display lines", () => {
  assert.equal(escapedLine("a\nb\rc"), "a\\nb\\rc")
})

test("pluginUi runLines: every run with its env vars, escaped", () => {
  const lines = runLines([
    { kind: "mcp-local", name: "srv\nx", command: "node x.js", envVars: ["TOKEN"] },
    { kind: "hook", name: "h", command: "echo ok", envVars: [] },
  ])
  assert.match(lines[0], /mcp-local: srv\\nx — node x\.js \(env: TOKEN\)/)
  assert.match(lines[1], /hook: h — echo ok$/)
})

test("pluginUi runModalDetail: more than 15 lines ends with … e mais N", () => {
  const lines = Array.from({ length: 20 }, (_v, i) => `linha ${i}`)
  const detail = runModalDetail(lines)
  assert.equal(detail.omittedLines, 5)
  assert.ok(detail.detail.endsWith("… e mais 5 linha(s)"))
  assert.equal(detail.detail.split("\n").length, 16)
})

test("pluginUi runModalDetail: a very long line is shortened with a clear mark", () => {
  const long = "x".repeat(300)
  const detail = runModalDetail([long])
  assert.equal(detail.truncatedLine, true)
  assert.ok(detail.detail.includes("… [linha cortada: 300 caracteres]"))
  assert.ok(detail.detail.length < 300)
  assert.equal(needsRunDocument([long]), true)
  assert.equal(truncateRunLine("curta"), "curta")
})

test("pluginUi needsRunDocument: short lists fit the modal", () => {
  assert.equal(needsRunDocument(["a", "b"]), false)
  assert.equal(needsRunDocument(Array.from({ length: 16 }, () => "x")), true)
})

test("pluginUi conflictSummary: sections, 10 shown, … e mais N, escaped labels", () => {
  const files = Array.from({ length: 12 }, (_v, i) => ({ label: `f${i}\nmal` }))
  const text = conflictSummary(files, ["srv1"], [])
  assert.match(text, /Ficheiros que já existem \(12\):/)
  assert.match(text, /- f0\\nmal/)
  assert.ok(text.includes("- … e mais 2"))
  assert.match(text, /Servidores MCP com o mesmo nome \(1\):\n- srv1/)
  assert.equal(conflictSummary([], [], []), "")
})

test("pluginUi summarySentence: one short sentence with all counts", () => {
  const s = summarySentence({
    filesWritten: 3,
    filesSkipped: 1,
    filesFailed: 0,
    refused: 2,
    mcpWritten: ["a"],
    mcpSkipped: ["b"],
    hooksWritten: true,
  })
  assert.equal(
    s,
    "Importação concluída: 3 ficheiro(s) escrito(s), 1 ignorado(s), 0 com falha, 2 recusado(s); MCP: 1 escrito(s), 1 ignorado(s); hooks escritos.",
  )
})

test("pluginUi importNoticeText: hooks approval and plugin-folder notes only when they apply", () => {
  assert.equal(
    importNoticeText("S.", { hooksWritten: true, usesPluginRoot: true }),
    "S. Nota: aprova os hooks em /hooks antes de correrem (o código de saída 2 não bloqueia); a pasta do plugin tem de ficar onde está.",
  )
  assert.equal(importNoticeText("S.", { hooksWritten: false, usesPluginRoot: false }), "S.")
})

test("pluginUi importDetailLines: refused entries carry their true reason, escaped", () => {
  const lines = importDetailLines({
    written: ["a.txt"],
    skipped: [{ target: "b.txt", reason: "já existe" }],
    failed: [],
    refused: [{ source: "s1", rel: "s1", reason: "Servidor MCP «s1» recusado: usa ${VAR:-x}." }],
    warnings: ["aviso\nx"],
    mcpWritten: ["m1"],
    mcpSkipped: [],
    hooksWritten: false,
    hooksError: "falha",
  })
  assert.ok(lines.some((l) => l.startsWith("Recusado: s1: Servidor MCP «s1» recusado:")))
  assert.ok(lines.some((l) => l === "Aviso: aviso\\nx"))
  assert.ok(lines.some((l) => l.startsWith("Hooks não escritos: falha")))
})

test("pluginUi refusedMcpEntries: only unconverted servers, with their own warnings", () => {
  const out = refusedMcpEntries(
    [{ name: "ok" }, { name: "bad" }],
    new Set(["ok"]),
    new Map([["bad", ["Servidor MCP «bad» recusado: URL inválido."]]]),
  )
  assert.deepEqual(out, [
    { source: "bad", rel: "bad", reason: "Servidor MCP «bad» recusado: URL inválido." },
  ])
})
