import assert from "node:assert/strict"
import { test } from "node:test"
import type { FileChange } from "../../src/core/diff.ts"
import {
  InlineRequestTracker,
  anchorChange,
  anchorMatchesFile,
  changeHasContent,
  nearestChangedLine,
  type InlineAnchor,
} from "../../src/core/inlineRequest.ts"

function anchor(partial: Partial<InlineAnchor> = {}): InlineAnchor {
  return {
    fsPath: "C:\\proj\\src\\a.ts",
    line: 10,
    character: 3,
    candidates: ["src/a.ts", "C:\\proj\\src\\a.ts"],
    ...partial,
  }
}

function change(file: string, additions = 1, deletions = 0): FileChange {
  return { file, before: "", after: "x", patches: [], additions, deletions }
}

// ---------- anchorMatchesFile / anchorChange ----------

test("anchorMatchesFile: casamento exacto relativo e absoluto", () => {
  const a = anchor()
  assert.equal(anchorMatchesFile(a, "src/a.ts"), true)
  assert.equal(anchorMatchesFile(a, "C:\\proj\\src\\a.ts"), true)
  assert.equal(anchorMatchesFile(a, "SRC\\A.TS"), true)
})

test("anchorMatchesFile: sufixo absoluto contra relativo casa", () => {
  assert.equal(anchorMatchesFile(anchor(), "C:\\outra\\src\\a.ts"), true)
})

test("anchorMatchesFile: ficheiro diferente não casa", () => {
  const a = anchor()
  assert.equal(anchorMatchesFile(a, "src/b.ts"), false)
  // Relativo contra relativo com prefixo diferente são ficheiros diferentes
  // (a mesma regra do `inlineDiffFile`).
  assert.equal(anchorMatchesFile(anchor({ candidates: ["src/a.ts"] }), "outro/src/a.ts"), false)
  // Com um candidato absoluto, o sufixo casa.
  assert.equal(anchorMatchesFile(a, "C:\\outra\\src\\a.ts"), true)
  assert.equal(anchorMatchesFile(a, ""), false)
})

test("anchorChange: exacto ganha; sufixo ambíguo não conta", () => {
  const a = anchor()
  assert.equal(anchorChange([change("src/b.ts"), change("src/a.ts")], a)?.file, "src/a.ts")
  const ambiguous = anchor({ candidates: ["src/a.ts"] })
  assert.equal(
    anchorChange([change("C:\\uma\\src\\a.ts"), change("C:\\outra\\src\\a.ts")], ambiguous),
    undefined,
  )
  assert.equal(anchorChange([], a), undefined)
  assert.equal(anchorChange([change("src/b.ts")], a), undefined)
})

test("changeHasContent: contagens e patches", () => {
  assert.equal(changeHasContent(change("a", 1, 0)), true)
  assert.equal(changeHasContent(change("a", 0, 2)), true)
  assert.equal(changeHasContent(change("a", 0, 0)), false)
  assert.equal(changeHasContent(undefined), false)
  assert.equal(
    changeHasContent({ file: "a", before: "", after: "", patches: ["@@ -1 +1 @@\n+x\n"], additions: 0, deletions: 0 }),
    true,
  )
})

// ---------- InlineRequestTracker ----------

test("InlineRequestTracker: começa só na entrega e resolve pela ordem", () => {
  const t = new InlineRequestTracker()
  const first = t.start("s1", anchor())
  const second = t.start("s1", anchor({ candidates: ["src/b.ts"], fsPath: "C:\\proj\\src\\b.ts" }))
  assert.ok(first)
  assert.ok(second)
  assert.equal(t.size, 2)
  assert.deepEqual(t.ids(), [first, second])
  assert.equal(t.oldest("s1")?.id, first)
  assert.equal(t.oldest("s2"), undefined)
})

test("InlineRequestTracker: sem sessão, sem candidatos ou acima do limite não regista", () => {
  const t = new InlineRequestTracker()
  assert.equal(t.start("", anchor()), undefined)
  assert.equal(t.start("s1", anchor({ candidates: [] })), undefined)
  assert.equal(t.start("s1", anchor({ candidates: ["  "] })), undefined)
  assert.equal(t.start("s1", anchor({ fsPath: "" })), undefined)
  for (let i = 0; i < 8; i++) assert.ok(t.start("s1", anchor()))
  assert.equal(t.start("s1", anchor()), undefined)
})

test("InlineRequestTracker: cancel, clear e dropOldest", () => {
  const t = new InlineRequestTracker()
  const a = t.start("s1", anchor())
  const b = t.start("s1", anchor())
  assert.ok(a)
  assert.ok(b)
  assert.equal(t.cancel(a), true)
  assert.equal(t.cancel(a), false)
  assert.equal(t.size, 1)
  assert.equal(t.dropOldest("s1")?.id, b)
  assert.equal(t.dropOldest("s1"), undefined)
  assert.equal(t.size, 0)
  assert.ok(t.start("s1", anchor()))
  t.clear()
  assert.equal(t.size, 0)
})

test("InlineRequestTracker: snapshot só resolve o mais antigo que já viu idle", () => {
  const t = new InlineRequestTracker()
  const a = t.start("s1", anchor())
  const b = t.start("s1", anchor({ candidates: ["src/b.ts"], fsPath: "C:\\proj\\src\\b.ts" }))
  assert.ok(a)
  assert.ok(b)
  // Fotografia a meio da volta (sem idle): não resolve nada.
  assert.equal(t.takeOnSnapshot("s1"), undefined)
  assert.equal(t.size, 2)
  // Idle marca só o mais antigo; a fotografia resolve só esse.
  assert.equal(t.onIdle("s1")?.id, a)
  assert.equal(t.takeOnSnapshot("s1")?.id, a)
  assert.equal(t.size, 1)
  assert.equal(t.takeOnSnapshot("s1"), undefined)
  assert.equal(t.onIdle("s1")?.id, b)
  assert.equal(t.takeOnSnapshot("s1")?.id, b)
  assert.equal(t.size, 0)
})

test("InlineRequestTracker: noteMetadataEdit regista ficheiros e a primeira edição do alvo", () => {
  const t = new InlineRequestTracker()
  const a = t.start("s1", anchor())
  assert.ok(a)
  // Edição noutro ficheiro: regista, mas não é a primeira do alvo.
  assert.equal(t.noteMetadataEdit("s1", "src/outro.ts"), undefined)
  assert.deepEqual(t.get(a)?.metadataFiles, ["src/outro.ts"])
  assert.equal(t.get(a)?.firstEditSeen, false)
  // Primeira edição do alvo: devolve o pedido e marca uma só vez.
  assert.equal(t.noteMetadataEdit("s1", "src/a.ts")?.id, a)
  assert.equal(t.get(a)?.firstEditSeen, true)
  assert.equal(t.noteMetadataEdit("s1", "src/a.ts"), undefined)
  assert.deepEqual(t.get(a)?.metadataFiles, ["src/outro.ts", "src/a.ts"])
})

test("InlineRequestTracker: duas voltas em sequência não se misturam (baseline)", () => {
  const t = new InlineRequestTracker()
  const a = t.start("s1", anchor())
  const b = t.start("s1", anchor({ candidates: ["src/b.ts"] }))
  assert.ok(a)
  assert.ok(b)
  const ra = t.get(a)
  const rb = t.get(b)
  assert.ok(ra)
  assert.ok(rb)
  assert.ok(t.snapshotTargetChange(ra, [change("src/a.ts")]))
  assert.equal(t.snapshotTargetChange(rb, [change("src/a.ts")]), undefined)
  assert.ok(t.snapshotTargetChange(rb, [change("src/b.ts")]))
  t.dropOldest("s1")
  assert.equal(t.get(a), undefined)
  assert.equal(t.get(b)?.anchor.candidates[0], "src/b.ts")
})

function patched(file: string, patch: string): FileChange {
  return { file, before: "", after: "", patches: [patch], additions: 1, deletions: 0 }
}

test("baseline: ficheiro mudado numa volta anterior não conta como mudado por este pedido", () => {
  const t = new InlineRequestTracker()
  const before = patched("src/a.ts", "@@ -1 +1 @@\n-old\n+new\n")
  const id = t.start("s1", anchor(), [before])
  assert.ok(id)
  const req = t.get(id)
  assert.ok(req)
  // Mesmos patches da base de entrega: não é mudança DESTE pedido.
  assert.equal(t.snapshotTargetChange(req, [patched("src/a.ts", "@@ -1 +1 @@\n-old\n+new\n")]), undefined)
  assert.equal(t.snapshotChangedAny(req, [patched("src/a.ts", "@@ -1 +1 @@\n-old\n+new\n")]), false)
  // Patches diferentes da base: é mudança deste pedido.
  const after = patched("src/a.ts", "@@ -1 +1 @@\n-old\n+newer\n")
  assert.ok(t.snapshotTargetChange(req, [after]))
  assert.equal(t.snapshotChangedAny(req, [after]), true)
  // Fotografia cumulativa: só o patch que a base não tinha conta para o reveal.
  const old = "@@ -1 +1 @@\n-old\n+new\n"
  const fresh = "@@ -90 +90 @@\n-x\n+y\n"
  const both = { ...after, patches: [old, fresh] }
  assert.deepEqual(t.snapshotTargetChange(req, [both])?.patches, [fresh])
  // Ficheiro novo (sem base) com conteúdo também conta.
  assert.equal(t.snapshotChangedAny(req, [patched("src/novo.ts", "@@ -0 +1 @@\n+x\n")]), true)
})

test("noteCursorMoved: só outra linha do mesmo ficheiro conta como movimento", () => {
  const t = new InlineRequestTracker()
  const id = t.start("s1", anchor())
  assert.ok(id)
  t.noteCursorMoved("C:\\proj\\src\\a.ts", 10)
  t.noteCursorMoved("C:\\proj\\src\\b.ts", 4)
  assert.equal(t.get(id)?.cursorMoved, false)
  t.noteCursorMoved("c:/proj/src/a.ts", 11)
  assert.equal(t.get(id)?.cursorMoved, true)
})

// ---------- nearestChangedLine ----------

test("nearestChangedLine: a mais perto do cursor; empate para a linha anterior", () => {
  assert.equal(nearestChangedLine([20, 5, 12], 10), 12)
  assert.equal(nearestChangedLine([8, 12], 10), 8)
  assert.equal(nearestChangedLine([10], 10), 10)
  assert.equal(nearestChangedLine([], 10), undefined)
  assert.equal(nearestChangedLine([3, 30], 0), 3)
})

