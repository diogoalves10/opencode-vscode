import assert from "node:assert/strict"
import { test } from "node:test"
import type { FileChange } from "../../src/core/diff.ts"
import {
  inlineDiffFile,
  prepareInlineChat,
} from "../../src/core/inlineChat.ts"

function change(file: string): FileChange {
  return { file, before: "", after: "", patches: [], additions: 1, deletions: 0 }
}

// ---------- prepareInlineChat ----------

test("prepareInlineChat: apara a instrução e fixa o agente build", () => {
  assert.deepEqual(prepareInlineChat("  corrige isto  ", false), {
    text: "corrige isto",
    agent: "build",
    contextKind: "file",
  })
})

test("prepareInlineChat: com selecção, o contexto é a selecção", () => {
  assert.deepEqual(prepareInlineChat("explica", true), {
    text: "explica",
    agent: "build",
    contextKind: "selection",
  })
})

test("prepareInlineChat: vazia, só espaços ou não-texto não enviam nada", () => {
  assert.equal(prepareInlineChat("", false), undefined)
  assert.equal(prepareInlineChat("   \n\t ", true), undefined)
  assert.equal(prepareInlineChat(undefined, false), undefined)
  assert.equal(prepareInlineChat(null, false), undefined)
  assert.equal(prepareInlineChat(42, false), undefined)
})

// ---------- inlineDiffFile ----------

test("inlineDiffFile: casamento exacto pelo caminho relativo", () => {
  const files = [change("src/b.ts"), change("src/a.ts")]
  assert.equal(inlineDiffFile(files, ["src/a.ts"]), "src/a.ts")
})

test("inlineDiffFile: espaços à volta e o ./ inicial não importam", () => {
  const files = [change("src/a.ts")]
  assert.equal(inlineDiffFile(files, [" ./src/a.ts "]), "src/a.ts")
})

test("inlineDiffFile: barras do Windows e caixa não importam", () => {
  const files = [change("SRC\\A.TS")]
  assert.equal(inlineDiffFile(files, ["src/a.ts"]), "SRC\\A.TS")
})

test("inlineDiffFile: servidor absoluto casa com candidato relativo e vice-versa", () => {
  assert.equal(
    inlineDiffFile([change("C:\\proj\\src\\a.ts")], ["src/a.ts"]),
    "C:\\proj\\src\\a.ts",
  )
  assert.equal(
    inlineDiffFile([change("src/a.ts")], ["C:\\proj\\src\\a.ts"]),
    "src/a.ts",
  )
})

test("inlineDiffFile: sufixo relativo contra relativo com prefixo diferente não casa", () => {
  assert.equal(inlineDiffFile([change("outro/src/a.ts")], ["src/a.ts"]), undefined)
  // Um ficheiro na raiz não é o homónimo numa subpasta.
  assert.equal(inlineDiffFile([change("src/a.ts")], ["a.ts"]), undefined)
})

test("inlineDiffFile: sufixo ambíguo não abre nada; exacto ganha ao sufixo", () => {
  const files = [change("C:\\uma\\src\\a.ts"), change("C:\\outra\\src\\a.ts")]
  // Os dois absolutos terminam no candidato relativo: nenhum é o único.
  assert.equal(inlineDiffFile(files, ["src/a.ts"]), undefined)
  assert.equal(inlineDiffFile([...files, change("src/a.ts")], ["src/a.ts"]), "src/a.ts")
})

test("inlineDiffFile: sem alteração no alvo, sem candidatos ou sem lista, devolve undefined", () => {
  assert.equal(inlineDiffFile([change("src/b.ts")], ["src/a.ts"]), undefined)
  assert.equal(inlineDiffFile([change("src/a.ts")], []), undefined)
  assert.equal(inlineDiffFile([change("src/a.ts")], ["", "  "]), undefined)
  assert.equal(inlineDiffFile([], ["src/a.ts"]), undefined)
})
