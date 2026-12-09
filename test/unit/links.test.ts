import assert from "node:assert/strict"
import { test } from "node:test"
import { FILE_EXTENSIONS, isFileReference, safeExternalUrl } from "../../src/core/links.ts"

test("isFileReference: nomes soltos sem linha nem crases não são ficheiros", () => {
  assert.equal(isFileReference("Node.js"), false)
  assert.equal(isFileReference("opencode.ai"), false)
  assert.equal(isFileReference("e.g.ts"), false)
  assert.equal(isFileReference("v1.2.js"), false)
  assert.equal(isFileReference("package.json"), false)
  assert.equal(isFileReference("README.md"), false)
  assert.equal(isFileReference(".env"), false)
})

test("isFileReference: nome solto com extensão da lista e sufixo de linha é ficheiro", () => {
  assert.equal(isFileReference("README.md:3"), true)
  assert.equal(isFileReference("README.md#L3"), true)
  assert.equal(isFileReference("a.ts:42"), true)
  assert.equal(isFileReference("a.c:10"), true)
  assert.equal(isFileReference("main.go:3"), true)
  assert.equal(isFileReference("notes.md:10-20"), true)
  assert.equal(isFileReference("a.ts:42:5"), true)
  assert.equal(isFileReference(".env:12"), true)
  // Extensão fora da lista não é salva pelo sufixo.
  assert.equal(isFileReference("file.xyz:10"), false)
  assert.equal(isFileReference("opencode.ai:443"), false)
})

test("isFileReference: nome solto em crases só conta com extensão da lista", () => {
  assert.equal(isFileReference("package.json", { inBackticks: true }), true)
  assert.equal(isFileReference("`package.json`"), true)
  assert.equal(isFileReference("`a.c`"), true)
  assert.equal(isFileReference("`.env`"), true)
  assert.equal(isFileReference("Node.js", { inBackticks: true }), true)
  assert.equal(isFileReference("file.xyz", { inBackticks: true }), false)
})

test("isFileReference: com separador de pasta continua como antes", () => {
  assert.equal(isFileReference("src/a.ts"), true)
  assert.equal(isFileReference("src/a.ts:42"), true)
  assert.equal(isFileReference("@src/a.ts#L10-20"), true)
  assert.equal(isFileReference("src/a.xyz"), true)
  assert.equal(isFileReference("C:\\proj\\a.ts"), true)
  assert.equal(isFileReference("C:\\proj\\a.ts:7"), true)
  assert.equal(isFileReference("/abs/a.ts:3"), true)
  assert.equal(isFileReference("src/Makefile"), false)
  assert.equal(isFileReference("src/"), false)
})

test("isFileReference: URLs e texto sem referência não são ficheiros", () => {
  assert.equal(isFileReference("https://example.com/a.ts"), false)
  assert.equal(isFileReference(""), false)
  assert.equal(isFileReference("README"), false)
})

test("FILE_EXTENSIONS: constante única com as extensões de código/config", () => {
  for (const ext of ["ts", "tsx", "js", "json", "md", "c", "h", "env", "lock"]) {
    assert.ok((FILE_EXTENSIONS as readonly string[]).includes(ext), ext)
  }
  for (const ext of ["ai", "com", "xyz"]) {
    assert.ok(!(FILE_EXTENSIONS as readonly string[]).includes(ext), ext)
  }
})

test("safeExternalUrl: aceita http e https", () => {
  assert.equal(safeExternalUrl("https://example.com/a?b=1#c"), "https://example.com/a?b=1#c")
  assert.equal(safeExternalUrl("http://example.com:8080/x"), "http://example.com:8080/x")
  assert.equal(safeExternalUrl("  https://example.com/x  "), "https://example.com/x")
})

test("safeExternalUrl: rejeita esquemas que não http/https", () => {
  assert.equal(safeExternalUrl("file:///etc/passwd"), undefined)
  assert.equal(safeExternalUrl("javascript:alert(1)"), undefined)
  assert.equal(safeExternalUrl("data:text/html,ola"), undefined)
  assert.equal(safeExternalUrl("vscode://file/etc/passwd"), undefined)
})

test("safeExternalUrl: rejeita relativos, sem hostname e texto solto", () => {
  assert.equal(safeExternalUrl("/local/a.ts"), undefined)
  assert.equal(safeExternalUrl("//example.com/x"), undefined)
  assert.equal(safeExternalUrl("example.com/x"), undefined)
  assert.equal(safeExternalUrl(""), undefined)
  assert.equal(safeExternalUrl("https://"), undefined)
})
