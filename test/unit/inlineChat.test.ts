import assert from "node:assert/strict"
import { test } from "node:test"
import type { FileChange } from "../../src/core/diff.ts"
import {
  InlineDiffWaiter,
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

// ---------- InlineDiffWaiter ----------

test("InlineDiffWaiter: a fotografia só resolve depois do idle", () => {
  const waiter = new InlineDiffWaiter()
  waiter.start("s1", ["src/a.ts"])
  // Fotografia a meio da volta: não resolve nem descarta.
  assert.equal(waiter.takeOnDiff("s1", [change("src/a.ts")]), undefined)
  assert.equal(waiter.size, 1)

  assert.equal(waiter.onIdle("s1"), true)
  assert.deepEqual(waiter.takeOnDiff("s1", [change("src/a.ts")]), { file: "src/a.ts" })
  assert.equal(waiter.size, 0)
  // Resolvida uma vez, não resolve outra vez (nada de abrir numa volta seguinte).
  assert.equal(waiter.takeOnDiff("s1", [change("src/a.ts")]), undefined)
})

test("InlineDiffWaiter: volta sem alteração no ficheiro resolve-se sem abrir nada", () => {
  const waiter = new InlineDiffWaiter()
  waiter.start("s1", ["src/a.ts"])
  waiter.onIdle("s1")
  assert.deepEqual(waiter.takeOnDiff("s1", [change("src/b.ts")]), { file: undefined })
  assert.equal(waiter.size, 0)
})

test("InlineDiffWaiter: duas voltas em fila resolvem-se pela ordem de entrega", () => {
  const waiter = new InlineDiffWaiter()
  waiter.start("s1", ["src/a.ts"])
  waiter.start("s1", ["src/b.ts"])

  // A primeira volta acaba; a fotografia dela resolve só a primeira espera.
  waiter.onIdle("s1")
  assert.deepEqual(waiter.takeOnDiff("s1", [change("src/a.ts"), change("src/b.ts")]), {
    file: "src/a.ts",
  })
  assert.equal(waiter.size, 1)

  // A fotografia seguinte, com a mesma lista, ainda não é a da segunda volta.
  assert.equal(waiter.takeOnDiff("s1", [change("src/b.ts")]), undefined)

  waiter.onIdle("s1")
  assert.deepEqual(waiter.takeOnDiff("s1", [change("src/b.ts")]), { file: "src/b.ts" })
  assert.equal(waiter.size, 0)
})

test("InlineDiffWaiter: idle e fotografias de outra sessão não mexem na espera", () => {
  const waiter = new InlineDiffWaiter()
  waiter.start("s1", ["src/a.ts"])
  assert.equal(waiter.onIdle("s2"), false)
  assert.equal(waiter.takeOnDiff("s2", [change("src/a.ts")]), undefined)
  assert.equal(waiter.size, 1)
  waiter.onIdle("s1")
  assert.deepEqual(waiter.takeOnDiff("s1", [change("src/a.ts")]), { file: "src/a.ts" })
})

test("InlineDiffWaiter: cancel(id) tira só essa espera; clear() tira todas", () => {
  const waiter = new InlineDiffWaiter()
  const first = waiter.start("s1", ["src/a.ts"])
  waiter.start("s1", ["src/b.ts"])
  assert.ok(first)
  assert.equal(waiter.cancel(first), true)
  assert.equal(waiter.cancel(first), false)
  assert.equal(waiter.size, 1)

  waiter.clear()
  assert.equal(waiter.size, 0)
  assert.equal(waiter.onIdle("s1"), false)
})

test("InlineDiffWaiter: dropOldest descarta a volta cancelada por erro, sem a resolver", () => {
  const waiter = new InlineDiffWaiter()
  waiter.start("s1", ["src/a.ts"])
  waiter.start("s1", ["src/b.ts"])
  assert.equal(waiter.dropOldest("s1"), true)
  assert.equal(waiter.size, 1)
  // O idle que vinha a seguir ao erro já não marca nada da volta caída.
  waiter.onIdle("s1")
  assert.deepEqual(waiter.takeOnDiff("s1", [change("src/b.ts")]), { file: "src/b.ts" })
  assert.equal(waiter.dropOldest("s1"), false)
})

test("InlineDiffWaiter: sem sessão ou sem candidato válido não regista espera", () => {
  const waiter = new InlineDiffWaiter()
  assert.equal(waiter.start("", ["src/a.ts"]), undefined)
  assert.equal(waiter.start("s1", []), undefined)
  assert.equal(waiter.start("s1", ["", "  "]), undefined)
  assert.equal(waiter.size, 0)
})
