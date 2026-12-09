import assert from "node:assert/strict"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { test } from "node:test"
import {
  hasDirtyDocument,
  isFileNotFoundError,
  isInsideFolders,
  parseFileRef,
  resolveRealPath,
  type RealPathResolver,
} from "../../src/core/paths.ts"

// ---------- isFileNotFoundError (T33) ----------

test("isFileNotFoundError: só FileNotFound/ENOENT contam como inexistente", () => {
  assert.equal(isFileNotFoundError(Object.assign(new Error("x"), { code: "FileNotFound" })), true)
  assert.equal(isFileNotFoundError(Object.assign(new Error("x"), { code: "ENOENT" })), true)
  assert.equal(isFileNotFoundError({ code: "FileNotFound" }), true)
  // Outros erros (permissões, indisponível, sem code) NÃO são inexistente:
  // é a distinção que o fileSnapshot passa a fazer.
  assert.equal(isFileNotFoundError(Object.assign(new Error("x"), { code: "NoPermissions" })), false)
  assert.equal(isFileNotFoundError(Object.assign(new Error("x"), { code: "Unavailable" })), false)
  assert.equal(isFileNotFoundError(new Error("FileNotFound: /p/a.ts")), false)
  assert.equal(isFileNotFoundError(undefined), false)
  assert.equal(isFileNotFoundError(null), false)
  assert.equal(isFileNotFoundError("FileNotFound"), false)
  assert.equal(isFileNotFoundError({ code: 42 }), false)
})

// ---------- hasDirtyDocument (T33) ----------

function doc(fsPath: string, isDirty: boolean, scheme = "file") {
  return { uri: { scheme, fsPath }, isDirty }
}

test("hasDirtyDocument: documento sujo do próprio ficheiro conta", () => {
  assert.equal(hasDirtyDocument([doc("/proj/src/a.ts", true)], "/proj/src/a.ts", "linux"), true)
  assert.equal(hasDirtyDocument([doc("/proj/src/a.ts", false)], "/proj/src/a.ts", "linux"), false)
  assert.equal(hasDirtyDocument([], "/proj/src/a.ts", "linux"), false)
  assert.equal(hasDirtyDocument([doc("/proj/src/b.ts", true)], "/proj/src/a.ts", "linux"), false)
})

test("hasDirtyDocument: só esquema file conta (untitled não é o ficheiro em disco)", () => {
  assert.equal(hasDirtyDocument([doc("/proj/src/a.ts", true, "untitled")], "/proj/src/a.ts", "linux"), false)
  assert.equal(
    hasDirtyDocument([doc("/proj/src/a.ts", true, "untitled"), doc("/proj/src/a.ts", true)], "/proj/src/a.ts", "linux"),
    true,
  )
})

test("hasDirtyDocument (win32): sem caixa e com barras trocadas; (posix) com caixa", () => {
  assert.equal(hasDirtyDocument([doc("C:\\Proj\\Src\\A.ts", true)], "c:/proj/src/a.ts", "win32"), true)
  assert.equal(hasDirtyDocument([doc("/Proj/Src/A.ts", true)], "/proj/src/a.ts", "linux"), false)
})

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

// ---------- caminho real (T32): resolvedor injetado ----------

/** Resolvedor de mapa: só resolve os caminhos das chaves, como um disco falso. */
function mapResolver(map: Record<string, string>): RealPathResolver {
  return (candidate) => map[candidate]
}

test("resolveRealPath: sem resolvedor é só a normalização lexical", () => {
  assert.equal(resolveRealPath("/home/u/proj/../secret.ts", "linux"), "/home/u/secret.ts")
  assert.equal(resolveRealPath("/home/u/proj/src/a.ts", "linux"), "/home/u/proj/src/a.ts")
})

test("resolveRealPath: segue o ancestral existente mais próximo (ficheiro novo)", () => {
  const resolver = mapResolver({ "/proj/link": "/fora", "/proj": "/proj" })
  assert.equal(resolveRealPath("/proj/link/novo/profundo.ts", "linux", resolver), "/fora/novo/profundo.ts")
  assert.equal(resolveRealPath("/proj/link", "linux", resolver), "/fora")
  assert.equal(resolveRealPath("/proj/src/a.ts", "linux", resolver), "/proj/src/a.ts")
})

test("resolveRealPath (win32): junction resolvida com separadores do Windows", () => {
  const resolver = mapResolver({ "C:\\proj\\link": "D:\\fora" })
  assert.equal(resolveRealPath("C:\\proj\\link\\novo.ts", "win32", resolver), "D:\\fora\\novo.ts")
})

test("resolveRealPath: nenhum ancestral resolve cai na forma lexical", () => {
  assert.equal(resolveRealPath("/nada/aqui.ts", "linux", () => undefined), "/nada/aqui.ts")
})

test("isInsideFolders com resolvedor: symlink para fora falha, mesmo com ficheiro novo", () => {
  const resolver = mapResolver({ "/proj/link": "/fora", "/proj": "/proj" })
  // Lexicalmente está dentro; pelo caminho real está fora.
  assert.equal(isInsideFolders("/proj/link/segredo.ts", ["/proj"], "linux"), true)
  assert.equal(isInsideFolders("/proj/link/segredo.ts", ["/proj"], "linux", resolver), false)
  assert.equal(isInsideFolders("/proj/link/novo.ts", ["/proj"], "linux", resolver), false)
  assert.equal(isInsideFolders("/proj/src/a.ts", ["/proj"], "linux", resolver), true)
})

test("isInsideFolders com resolvedor: pasta do workspace ligada por junction é reconhecida", () => {
  const resolver = mapResolver({ "/link-proj": "/real/proj", "/real/proj": "/real/proj" })
  assert.equal(isInsideFolders("/real/proj/a.ts", ["/link-proj"], "linux"), false)
  assert.equal(isInsideFolders("/real/proj/a.ts", ["/link-proj"], "linux", resolver), true)
  assert.equal(isInsideFolders("/link-proj/a.ts", ["/link-proj"], "linux", resolver), true)
})

// ---------- caminho real (T32): symlink/junction verdadeiro em os.tmpdir() ----------

test("isInsideFolders com fs real: link dentro do workspace a apontar para fora é recusado", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "opencode-paths-t32-"))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const ws = path.join(root, "ws")
  const outside = path.join(root, "outside")
  const sub = path.join(ws, "sub")
  fs.mkdirSync(sub, { recursive: true })
  fs.mkdirSync(outside, { recursive: true })
  fs.writeFileSync(path.join(sub, "dentro.ts"), "dentro")
  fs.writeFileSync(path.join(outside, "segredo.ts"), "segredo")
  // No Windows um junction de pasta dispensa privilégios de symlink; no POSIX usa-se symlink de pasta.
  const linkType = process.platform === "win32" ? "junction" : "dir"
  fs.symlinkSync(outside, path.join(ws, "link-out"), linkType)
  fs.symlinkSync(sub, path.join(ws, "link-in"), linkType)

  const resolver: RealPathResolver = (candidate) => {
    try {
      return fs.realpathSync(candidate)
    } catch {
      return undefined
    }
  }

  // Ficheiro existente através do link para fora: fora pelo caminho real (dentro pelo lexical).
  assert.equal(isInsideFolders(path.join(ws, "link-out", "segredo.ts"), [ws], process.platform), true)
  assert.equal(isInsideFolders(path.join(ws, "link-out", "segredo.ts"), [ws], process.platform, resolver), false)
  // Ficheiro novo sob o link para fora: manda o ancestral (o link), também fora.
  assert.equal(isInsideFolders(path.join(ws, "link-out", "novo.ts"), [ws], process.platform, resolver), false)
  // Link para dentro do próprio workspace: dentro nas duas leituras.
  assert.equal(isInsideFolders(path.join(ws, "link-in", "dentro.ts"), [ws], process.platform, resolver), true)
  // Ficheiro directo, dentro e fora.
  assert.equal(isInsideFolders(path.join(ws, "sub", "dentro.ts"), [ws], process.platform, resolver), true)
  assert.equal(isInsideFolders(path.join(outside, "segredo.ts"), [ws], process.platform, resolver), false)
  // A pasta do workspace chegar por um junction/link: o alvo real é reconhecido.
  const wsLink = path.join(root, "ws-link")
  fs.symlinkSync(ws, wsLink, linkType)
  assert.equal(isInsideFolders(path.join(ws, "sub", "dentro.ts"), [wsLink], process.platform, resolver), true)
})

