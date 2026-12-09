import assert from "node:assert/strict"
import { test } from "node:test"
import { isInsideFolders, parseFileRef } from "../../src/core/paths.ts"

// ---------- parseFileRef ----------

test("parseFileRef: caminho simples, com e sem @", () => {
  assert.deepEqual(parseFileRef("src/a.ts"), { path: "src/a.ts" })
  assert.deepEqual(parseFileRef("@src/a.ts"), { path: "src/a.ts" })
})

test("parseFileRef: #L10 dá só startLine", () => {
  assert.deepEqual(parseFileRef("@src/a.ts#L10"), { path: "src/a.ts", startLine: 10 })
  assert.deepEqual(parseFileRef("src/a.ts#L1"), { path: "src/a.ts", startLine: 1 })
})

test("parseFileRef: #L10-20 dá startLine e endLine", () => {
  assert.deepEqual(parseFileRef("@src/a.ts#L10-20"), { path: "src/a.ts", startLine: 10, endLine: 20 })
})

test("parseFileRef: espaços à volta são removidos", () => {
  assert.deepEqual(parseFileRef("  @src/a.ts#L3  "), { path: "src/a.ts", startLine: 3 })
})

test("parseFileRef: vazio e só @", () => {
  assert.deepEqual(parseFileRef(""), { path: "" })
  assert.deepEqual(parseFileRef("@"), { path: "" })
})

test("parseFileRef: #L sem números remove o sufixo sem linhas (comportamento anterior)", () => {
  assert.deepEqual(parseFileRef("src/a.ts#Lfoo"), { path: "src/a.ts" })
  assert.deepEqual(parseFileRef("src/a.ts#L10-"), { path: "src/a.ts", startLine: 10 })
})

test("parseFileRef: caminho Windows com linhas", () => {
  assert.deepEqual(parseFileRef("@C:\\proj\\a.ts#L7"), { path: "C:\\proj\\a.ts", startLine: 7 })
})

test("parseFileRef: :42 dá só startLine", () => {
  assert.deepEqual(parseFileRef("src/a.ts:42"), { path: "src/a.ts", startLine: 42 })
  assert.deepEqual(parseFileRef("@src/a.ts:42"), { path: "src/a.ts", startLine: 42 })
  assert.deepEqual(parseFileRef("a.ts:1"), { path: "a.ts", startLine: 1 })
})

test("parseFileRef: :10-20 dá startLine e endLine", () => {
  assert.deepEqual(parseFileRef("src/a.ts:10-20"), { path: "src/a.ts", startLine: 10, endLine: 20 })
})

test("parseFileRef: :42:5 ignora a coluna", () => {
  assert.deepEqual(parseFileRef("src/a.ts:42:5"), { path: "src/a.ts", startLine: 42 })
})

test("parseFileRef: o : da drive Windows não é a linha", () => {
  assert.deepEqual(parseFileRef("C:\\proj\\a.ts"), { path: "C:\\proj\\a.ts" })
  assert.deepEqual(parseFileRef("C:\\proj\\a.ts:7"), { path: "C:\\proj\\a.ts", startLine: 7 })
  assert.deepEqual(parseFileRef("C:\\proj\\a.ts:7-9"), { path: "C:\\proj\\a.ts", startLine: 7, endLine: 9 })
})

// ---------- isInsideFolders ----------

test("isInsideFolders (posix): dentro da pasta", () => {
  assert.equal(isInsideFolders("/home/u/proj/src/a.ts", ["/home/u/proj"], "linux"), true)
  assert.equal(isInsideFolders("/home/u/proj", ["/home/u/proj"], "linux"), true)
})

test("isInsideFolders (posix): fora do workspace", () => {
  assert.equal(isInsideFolders("/home/u/other/a.ts", ["/home/u/proj"], "linux"), false)
  assert.equal(isInsideFolders("/etc/passwd", ["/home/u/proj"], "linux"), false)
})

test("isInsideFolders (posix): .. a escapar da pasta", () => {
  assert.equal(isInsideFolders("/home/u/proj/../secret.ts", ["/home/u/proj"], "linux"), false)
  assert.equal(isInsideFolders("/home/u/proj/src/../../secret.ts", ["/home/u/proj"], "linux"), false)
})

test("isInsideFolders (posix): segunda pasta também conta; lista vazia é fora", () => {
  assert.equal(isInsideFolders("/work/b/a.ts", ["/work/a", "/work/b"], "linux"), true)
  assert.equal(isInsideFolders("/work/b/a.ts", [], "linux"), false)
})

test("isInsideFolders (posix): comparação é case-sensitive", () => {
  assert.equal(isInsideFolders("/Home/U/Proj/a.ts", ["/home/u/proj"], "linux"), false)
})

test("isInsideFolders (win32): dentro, com maiúsculas diferentes", () => {
  assert.equal(isInsideFolders("C:\\Users\\u\\Proj\\src\\a.ts", ["C:\\Users\\u\\proj"], "win32"), true)
  assert.equal(isInsideFolders("c:\\users\\u\\proj\\a.ts", ["C:\\Users\\U\\Proj"], "win32"), true)
})

test("isInsideFolders (win32): fora, outro disco e ..", () => {
  assert.equal(isInsideFolders("D:\\other\\a.ts", ["C:\\proj"], "win32"), false)
  assert.equal(isInsideFolders("C:\\proj\\..\\secret.ts", ["C:\\proj"], "win32"), false)
  assert.equal(isInsideFolders("C:\\other\\a.ts", ["C:\\proj"], "win32"), false)
})

test("isInsideFolders (posix): pasta ..foo está dentro; .. e ../… estão fora", () => {
  assert.equal(isInsideFolders("/home/u/proj/..foo/a.ts", ["/home/u/proj"], "linux"), true)
  assert.equal(isInsideFolders("/home/u/proj/..foo", ["/home/u/proj"], "linux"), true)
  assert.equal(isInsideFolders("/home/u/proj/...foo/a.ts", ["/home/u/proj"], "linux"), true)
  assert.equal(isInsideFolders("/home/u/secret.ts", ["/home/u/proj"], "linux"), false)
  assert.equal(isInsideFolders("/home/u", ["/home/u/proj"], "linux"), false)
})

test("isInsideFolders (win32): pasta ..foo está dentro; ..\\… está fora", () => {
  assert.equal(isInsideFolders("C:\\proj\\..foo\\a.ts", ["C:\\proj"], "win32"), true)
  assert.equal(isInsideFolders("C:\\secret.ts", ["C:\\proj"], "win32"), false)
  assert.equal(isInsideFolders("C:\\", ["C:\\proj"], "win32"), false)
})

