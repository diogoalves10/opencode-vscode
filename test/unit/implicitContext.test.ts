import assert from "node:assert/strict"
import { test } from "node:test"
import {
  hasExplicitChip,
  ImplicitContextTracker,
  implicitContextSuggestion,
} from "../../src/core/implicitContext.ts"
import type { ContextChip } from "../../src/protocol.ts"

function chip(label: string, kind: ContextChip["kind"]): ContextChip {
  return { id: "c-" + label + "-" + kind, label, kind }
}

// ---------- sugestão a partir do candidato ----------

test("implicitContextSuggestion: com o editor no ficheiro, sugere o ficheiro activo (T21)", () => {
  assert.deepEqual(implicitContextSuggestion({ fileLabel: "src/a.ts" }, true), {
    label: "src/a.ts",
    kind: "file",
  })
})

test("implicitContextSuggestion: a selecção activa substitui o ficheiro", () => {
  assert.deepEqual(
    implicitContextSuggestion({ fileLabel: "src/a.ts", selectionLabel: "src/a.ts#L10-20" }, true),
    { label: "src/a.ts#L10-20", kind: "selection" },
  )
  assert.deepEqual(
    implicitContextSuggestion({ fileLabel: "src/a.ts", selectionLabel: "src/a.ts#L7" }, true),
    { label: "src/a.ts#L7", kind: "selection" },
  )
})

test("implicitContextSuggestion: selecção vazia ou só espaços volta ao ficheiro", () => {
  assert.deepEqual(implicitContextSuggestion({ fileLabel: "src/a.ts", selectionLabel: "" }, true), {
    label: "src/a.ts",
    kind: "file",
  })
  assert.deepEqual(
    implicitContextSuggestion({ fileLabel: "src/a.ts", selectionLabel: "   " }, true),
    { label: "src/a.ts", kind: "file" },
  )
})

test("implicitContextSuggestion: desligado (opencodeChat.implicitContext=false) nunca sugere", () => {
  assert.equal(implicitContextSuggestion({ fileLabel: "src/a.ts" }, false), null)
  assert.equal(
    implicitContextSuggestion({ fileLabel: "src/a.ts", selectionLabel: "src/a.ts#L1-2" }, false),
    null,
  )
})

test("implicitContextSuggestion: sem candidato ou sem ficheiro não há sugestão", () => {
  assert.equal(implicitContextSuggestion(null, true), null)
  assert.equal(implicitContextSuggestion(undefined, true), null)
  assert.equal(implicitContextSuggestion({ fileLabel: "" }, true), null)
  assert.equal(implicitContextSuggestion({ fileLabel: "   " }, true), null)
  // Uma selecção sem ficheiro também não chega: o rótulo da selecção traz o ficheiro.
  assert.equal(implicitContextSuggestion({ fileLabel: "", selectionLabel: "#L1" }, true), null)
})

test("implicitContextSuggestion: apara espaços e normaliza barras do Windows", () => {
  assert.deepEqual(implicitContextSuggestion({ fileLabel: "  src\\a.ts " }, true), {
    label: "src/a.ts",
    kind: "file",
  })
  assert.deepEqual(
    implicitContextSuggestion({ fileLabel: "src\\a.ts", selectionLabel: " src\\a.ts#L3-4\t" }, true),
    { label: "src/a.ts#L3-4", kind: "selection" },
  )
})

// ---------- chip explícito igual suprime a sugestão ----------

test("hasExplicitChip: só o chip explícito exactamente igual suprime a sugestão", () => {
  const file = { label: "src/a.ts", kind: "file" } as const
  const selection = { label: "src/a.ts#L10-20", kind: "selection" } as const
  assert.equal(hasExplicitChip(file, [chip("src/a.ts", "file")]), true)
  assert.equal(hasExplicitChip(selection, [chip("src/a.ts#L10-20", "selection")]), true)
  // Ficheiro inteiro anexado não tapa a selecção feita nele, nem vice-versa.
  assert.equal(hasExplicitChip(selection, [chip("src/a.ts", "file")]), false)
  assert.equal(hasExplicitChip(file, [chip("src/a.ts#L10-20", "selection")]), false)
  // Outra gama de linhas é outro contexto.
  assert.equal(hasExplicitChip(selection, [chip("src/a.ts#L1-9", "selection")]), false)
  assert.equal(hasExplicitChip(null, [chip("src/a.ts", "file")]), false)
  assert.equal(hasExplicitChip(file, []), false)
})

// ---------- tracker: mudanças ---------------------------------------------

test("ImplicitContextTracker: primeira sugestão muda, repeti-la não (cursor no mesmo ficheiro)", () => {
  const tracker = new ImplicitContextTracker()
  assert.equal(tracker.suggestion, null)

  const first = tracker.update({ fileLabel: "src/a.ts" }, true)
  assert.deepEqual(first, { suggestion: { label: "src/a.ts", kind: "file" }, changed: true })

  // Mover o cursor sem selecção nem trocar de ficheiro: candidato igual, sem aviso novo.
  const again = tracker.update({ fileLabel: "src/a.ts" }, true)
  assert.deepEqual(again, { suggestion: { label: "src/a.ts", kind: "file" }, changed: false })
  assert.deepEqual(tracker.suggestion, { label: "src/a.ts", kind: "file" })
})

test("ImplicitContextTracker: seleccionar substitui o ficheiro e limpar a selecção repõe-no", () => {
  const tracker = new ImplicitContextTracker()
  tracker.update({ fileLabel: "src/a.ts" }, true)

  const selected = tracker.update({ fileLabel: "src/a.ts", selectionLabel: "src/a.ts#L2-5" }, true)
  assert.deepEqual(selected, {
    suggestion: { label: "src/a.ts#L2-5", kind: "selection" },
    changed: true,
  })

  // Estender a selecção muda as linhas: sugestão nova.
  const extended = tracker.update({ fileLabel: "src/a.ts", selectionLabel: "src/a.ts#L2-9" }, true)
  assert.deepEqual(extended, {
    suggestion: { label: "src/a.ts#L2-9", kind: "selection" },
    changed: true,
  })

  const cleared = tracker.update({ fileLabel: "src/a.ts" }, true)
  assert.deepEqual(cleared, { suggestion: { label: "src/a.ts", kind: "file" }, changed: true })
})

test("ImplicitContextTracker: trocar de ficheiro e fechar o editor (candidato null)", () => {
  const tracker = new ImplicitContextTracker()
  tracker.update({ fileLabel: "src/a.ts" }, true)

  const other = tracker.update({ fileLabel: "src/b.ts" }, true)
  assert.deepEqual(other, { suggestion: { label: "src/b.ts", kind: "file" }, changed: true })

  const closed = tracker.update(null, true)
  assert.deepEqual(closed, { suggestion: null, changed: true })
  assert.equal(tracker.suggestion, null)

  // Continuar sem editor não volta a avisar.
  assert.deepEqual(tracker.update(null, true), { suggestion: null, changed: false })
})

test("ImplicitContextTracker: ligar/desligar a definição pelo meio limpa e repõe a sugestão", () => {
  const tracker = new ImplicitContextTracker()
  tracker.update({ fileLabel: "src/a.ts" }, true)

  const off = tracker.update({ fileLabel: "src/a.ts" }, false)
  assert.deepEqual(off, { suggestion: null, changed: true })
  assert.deepEqual(tracker.update({ fileLabel: "src/a.ts" }, false), {
    suggestion: null,
    changed: false,
  })

  const on = tracker.update({ fileLabel: "src/a.ts" }, true)
  assert.deepEqual(on, { suggestion: { label: "src/a.ts", kind: "file" }, changed: true })
})

test("ImplicitContextTracker: chip explícito igual suprime; removê-lo volta a sugerir", () => {
  const tracker = new ImplicitContextTracker()
  tracker.update({ fileLabel: "src/a.ts" }, true, [])

  // Activar a sugestão = o chip entra nos explícitos: a sugestão desaparece.
  const activated = tracker.update({ fileLabel: "src/a.ts" }, true, [chip("src/a.ts", "file")])
  assert.deepEqual(activated, { suggestion: null, changed: true })

  // Remover o chip explícito (ou enviá-lo numa mensagem) volta a sugerir o ficheiro activo.
  const removed = tracker.update({ fileLabel: "src/a.ts" }, true, [])
  assert.deepEqual(removed, { suggestion: { label: "src/a.ts", kind: "file" }, changed: true })
})

test("ImplicitContextTracker: a sugestão devolvida é cópia — mexer nela não mexe no estado", () => {
  const tracker = new ImplicitContextTracker()
  const result = tracker.update({ fileLabel: "src/a.ts" }, true)
  assert.ok(result.suggestion)
  result.suggestion.label = "mudado.ts"
  const shown = tracker.suggestion
  assert.ok(shown)
  shown.label = "outro.ts"

  assert.deepEqual(tracker.suggestion, { label: "src/a.ts", kind: "file" })
  // E a comparação seguinte continua a dar «sem mudança».
  assert.equal(tracker.update({ fileLabel: "src/a.ts" }, true).changed, false)
})
