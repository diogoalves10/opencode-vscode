import assert from "node:assert/strict"
import { test } from "node:test"
import {
  editorHunksForChange,
  fileChangeWithoutEditorHunk,
  mergeEditorFileChanges,
  nextEditorChangeLine,
  patchWithoutHunk,
  reverseApplyEditorHunk,
  singleHunkPatchText,
} from "../../src/core/editorChanges.ts"
import {
  WorkingSet,
  mergeFileChanges,
  parseUnifiedPatch,
  restoreBefore,
  toFileChange,
  type FileChange,
} from "../../src/core/diff.ts"
import { fileChangeFromUiFileDiff, toolFileDiff } from "../../src/core/inlineDiff.ts"

// Patch do servidor real (forma do T20/T37): "um/dois/três" -> "um/DOIS/três/quatro".
const EDIT_PATCH = [
  "--- a/f.txt",
  "+++ b/f.txt",
  "@@ -1,3 +1,4 @@",
  " um",
  "-dois",
  "+DOIS",
  " três",
  "+quatro",
  "",
].join("\n")
const EDIT_AFTER = "um\nDOIS\ntrês\nquatro\n"

const TWO_HUNK_PATCH = [
  "--- f.txt",
  "+++ f.txt",
  "@@ -1,3 +1,3 @@",
  " l1",
  "-l2",
  "+L2",
  " l3",
  "@@ -8,3 +8,3 @@",
  " l8",
  "-l9",
  "+L9",
  " l10",
  "",
].join("\n")
const TWO_BEFORE = "l1\nl2\nl3\nl4\nl5\nl6\nl7\nl8\nl9\nl10\n"
const TWO_AFTER = "l1\nL2\nl3\nl4\nl5\nl6\nl7\nl8\nL9\nl10\n"

function patchChange(patch: string, extra: Partial<FileChange> = {}): FileChange {
  return {
    file: "f.txt",
    before: "",
    after: "",
    patches: [patch],
    additions: 1,
    deletions: 1,
    ...extra,
  }
}

test("editorHunksForChange: mapeia linhas adicionadas/alteradas e a âncora das removidas", () => {
  const hunks = editorHunksForChange(patchChange(EDIT_PATCH), EDIT_AFTER)
  assert.equal(hunks.length, 1)
  assert.equal(hunks[0].patchIndex, 0)
  assert.equal(hunks[0].hunkIndex, 0)
  assert.match(hunks[0].id, /^0:0:[0-9a-f]{8}$/)
  assert.deepEqual(hunks[0].addedLines, [1, 3])
  assert.deepEqual(hunks[0].addedRanges, [
    { startLine: 1, endLine: 2 },
    { startLine: 3, endLine: 4 },
  ])
  assert.deepEqual(hunks[0].removedTexts, ["dois"])
  assert.equal(hunks[0].removedAnchorLine, 1)
  assert.equal(hunks[0].firstLine, 1)
})

test("editorHunksForChange: ids estáveis e excludeIds tira o bloco resolvido", () => {
  const change = patchChange(TWO_HUNK_PATCH)
  const first = editorHunksForChange(change, TWO_AFTER)
  const second = editorHunksForChange(change, TWO_AFTER)
  assert.deepEqual(
    first.map((h) => h.id),
    second.map((h) => h.id),
  )
  assert.deepEqual(
    first.map((h) => h.addedLines),
    [[1], [8]],
  )
  const excluded = editorHunksForChange(change, TWO_AFTER, {
    excludeIds: new Set([first[0].id]),
  })
  assert.equal(excluded.length, 1)
  assert.equal(excluded[0].id, first[1].id)
})

test("editorHunksForChange: hunk que já não bate no ficheiro desaparece", () => {
  // O utilizador editou a linha que o agente tinha mudado.
  assert.deepEqual(editorHunksForChange(patchChange(EDIT_PATCH), "um\nOUTRA\ntrês\nquatro\n"), [])
  // E o contexto também tem de bater.
  assert.deepEqual(editorHunksForChange(patchChange(EDIT_PATCH), "um\nDOIS\nmudou\nquatro\n"), [])
})

test("editorHunksForChange: encontra o hunk deslocado por linhas novas antes dele", () => {
  const hunks = editorHunksForChange(patchChange(EDIT_PATCH), `extra\nextra2\n${EDIT_AFTER}`)
  assert.equal(hunks.length, 1)
  assert.deepEqual(hunks[0].addedLines, [3, 5])
  assert.equal(hunks[0].removedAnchorLine, 3)
  assert.equal(hunks[0].firstLine, 3)
})

test("editorHunksForChange: ficheiro criado tem todas as linhas como adicionadas", () => {
  const patch = ["--- /dev/null", "+++ b/novo.txt", "@@ -0,0 +1,2 @@", "+linha-nova", "+outra", ""].join("\n")
  const hunks = editorHunksForChange(patchChange(patch, { file: "novo.txt", status: "added" }), "linha-nova\noutra\n")
  assert.equal(hunks.length, 1)
  assert.deepEqual(hunks[0].addedLines, [0, 1])
  assert.deepEqual(hunks[0].addedRanges, [{ startLine: 0, endLine: 2 }])
  assert.deepEqual(hunks[0].removedTexts, [])
  assert.equal(hunks[0].removedAnchorLine, undefined)
})

test("editorHunksForChange: remoção pura ancora na linha seguinte", () => {
  const patch = ["--- f.txt", "+++ f.txt", "@@ -1,3 +1,2 @@", " a", "-b", " c", ""].join("\n")
  const hunks = editorHunksForChange(patchChange(patch), "a\nc\n")
  assert.equal(hunks.length, 1)
  assert.deepEqual(hunks[0].addedLines, [])
  assert.deepEqual(hunks[0].removedTexts, ["b"])
  assert.equal(hunks[0].removedAnchorLine, 1)
  assert.equal(hunks[0].firstLine, 1)
})

test("editorHunksForChange: forma com before/after sintetiza o patch", () => {
  const change: FileChange = {
    file: "f.txt",
    before: "a\nb\n",
    after: "a\nB\n",
    patches: [],
    additions: 1,
    deletions: 1,
  }
  const hunks = editorHunksForChange(change, "a\nB\n")
  assert.equal(hunks.length, 1)
  assert.deepEqual(hunks[0].addedLines, [1])
  assert.deepEqual(hunks[0].removedTexts, ["b"])
  // Sem texto actual igual ao `after`, não há bloco.
  assert.deepEqual(editorHunksForChange(change, "a\noutra\n"), [])
})

test("editorHunksForChange: patches sequenciais sobre a mesma linha ficam só com o último", () => {
  const p1 = ["--- f.txt", "+++ f.txt", "@@ -1,3 +1,3 @@", " um", "-dois", "+DOIS", " três", ""].join("\n")
  const p2 = ["--- f.txt", "+++ f.txt", "@@ -1,3 +1,3 @@", " um", "-DOIS", "+FINAL", " três", ""].join("\n")
  const change = patchChange(p1, { patches: [p1, p2] })
  const hunks = editorHunksForChange(change, "um\nFINAL\ntrês\n")
  assert.equal(hunks.length, 1)
  assert.equal(hunks[0].patchIndex, 1)
  assert.deepEqual(hunks[0].addedLines, [1])
})

test("reverseApplyEditorHunk: desfaz só o bloco e recusa quando já não bate", () => {
  const change = patchChange(TWO_HUNK_PATCH)
  const hunks = editorHunksForChange(change, TWO_AFTER)
  // Desfazer o segundo bloco repõe só o l9; o L2 fica.
  assert.equal(
    reverseApplyEditorHunk(TWO_AFTER, change, hunks[1].id),
    "l1\nL2\nl3\nl4\nl5\nl6\nl7\nl8\nl9\nl10\n",
  )
  // Desfazer o primeiro bloco repõe só o l2; o L9 fica.
  assert.equal(
    reverseApplyEditorHunk(TWO_AFTER, change, hunks[0].id),
    "l1\nl2\nl3\nl4\nl5\nl6\nl7\nl8\nL9\nl10\n",
  )
  // Ficheiro editado depois: o bloco já não bate e nada se desfaz.
  assert.equal(reverseApplyEditorHunk(TWO_AFTER.replace("L9", "nove"), change, hunks[1].id), undefined)
  // Ids inválidos ou adulterados não desfazem nada.
  assert.equal(reverseApplyEditorHunk(TWO_AFTER, change, "lixo"), undefined)
  assert.equal(reverseApplyEditorHunk(TWO_AFTER, change, "0:0:deadbeef"), undefined)
  assert.equal(reverseApplyEditorHunk(TWO_AFTER, change, "9:9:deadbeef"), undefined)
})

test("singleHunkPatchText/patchWithoutHunk: partem o patch por hunk", () => {
  const single = singleHunkPatchText(TWO_HUNK_PATCH, 1)
  assert.ok(single)
  const parsed = parseUnifiedPatch(single)
  assert.equal(parsed?.hunks.length, 1)
  assert.deepEqual(parsed?.hunks[0].lines.map((l) => l.kind), ["context", "delete", "add", "context"])
  // O patch de um hunk desfaz esse hunk (via reverseApply do core de diff).
  assert.equal(
    reverseApplyEditorHunk(TWO_AFTER, patchChange(TWO_HUNK_PATCH), editorHunksForChange(patchChange(TWO_HUNK_PATCH), TWO_AFTER)[1].id),
    TWO_AFTER.replace("L9", "l9"),
  )
  const rest = patchWithoutHunk(TWO_HUNK_PATCH, 0)
  assert.ok(rest)
  assert.equal(parseUnifiedPatch(rest)?.hunks.length, 1)
  assert.equal(patchWithoutHunk(TWO_HUNK_PATCH, 5), undefined)
  assert.equal(patchWithoutHunk(EDIT_PATCH, 0), undefined)
  assert.equal(singleHunkPatchText("não é patch", 0), undefined)
})

test("fileChangeWithoutEditorHunk: a alteração passa a só os blocos que restam", () => {
  const change = patchChange(TWO_HUNK_PATCH, { additions: 2, deletions: 2 })
  const hunks = editorHunksForChange(change, TWO_AFTER)
  const next = fileChangeWithoutEditorHunk(change, hunks[0].id)
  assert.ok(next)
  assert.equal(next.additions, 1)
  assert.equal(next.deletions, 1)
  assert.equal(next.patches.length, 1)
  // O "antes" do resto reconstrói-se: l9 volta, L2 (já desfeito) fica.
  assert.equal(restoreBefore(next, TWO_AFTER), TWO_AFTER.replace("L9", "l9"))
  // E os blocos que restam são os do segundo hunk, com texto igual.
  const remaining = editorHunksForChange(next, TWO_AFTER)
  assert.deepEqual(remaining.map((h) => h.addedLines), [[8]])
  // Tirar o último bloco tira a alteração toda.
  assert.equal(fileChangeWithoutEditorHunk(next, remaining[0].id), undefined)
  assert.equal(fileChangeWithoutEditorHunk(patchChange(EDIT_PATCH), "0:0:deadbeef"), undefined)
})

test("nextEditorChangeLine: seguinte/anterior com volta aos extremos", () => {
  const hunks = editorHunksForChange(patchChange(TWO_HUNK_PATCH), TWO_AFTER)
  assert.equal(nextEditorChangeLine(hunks, 0, 1), 1)
  assert.equal(nextEditorChangeLine(hunks, 1, 1), 8)
  assert.equal(nextEditorChangeLine(hunks, 8, 1), 1)
  assert.equal(nextEditorChangeLine(hunks, 9, -1), 8)
  assert.equal(nextEditorChangeLine(hunks, 1, -1), 8)
  assert.equal(nextEditorChangeLine([], 3, 1), undefined)
  // Dois blocos na mesma linha contam uma vez.
  const sameLine = [hunks[0], { ...hunks[0], id: "outro" }]
  assert.equal(nextEditorChangeLine(sameLine, 1, 1), 1)
})

test("editorHunksForChange: entradas inválidas dão lista vazia", () => {
  assert.deepEqual(editorHunksForChange(patchChange("lixo"), EDIT_AFTER), [])
  assert.deepEqual(editorHunksForChange(patchChange(EDIT_PATCH), ""), [])
  const semPatch = toFileChange({ file: "f.txt", additions: 3, deletions: 2 })
  assert.ok(semPatch)
  assert.deepEqual(editorHunksForChange(semPatch, EDIT_AFTER), [])
})

// ---------- só do metadata, sem session.diff (T38, revisão) ----------

test("metadata apenas: sem working set, o UiFileDiff do edit produz blocos, desfaz e sai ao manter o resto", () => {
  // Forma real da sonda T37: o metadata do edit traz filediff com
  // preâmbulo Index:/=== e caminho absoluto; o working set vem vazio
  // (workspace sem git: session.diff vazio, sem snapshots).
  const abs = "C:\\proj\\README.md"
  const patch = [
    `Index: ${abs}`,
    "===================================================================",
    `--- ${abs}`,
    `+++ ${abs}`,
    "@@ -1,3 +1,3 @@",
    " titulo",
    "-Fixture do teste e2e (T06)",
    "+Fixture do teste e2e (T38)",
    " fim",
    "",
  ].join("\n")
  const diff = toolFileDiff(
    "edit",
    { filediff: { file: abs, patch, additions: 1, deletions: 1 } },
    { filePath: abs, oldString: "Fixture do teste e2e (T06)", newString: "Fixture do teste e2e (T38)" },
  )
  assert.ok(diff)
  const metaChange = fileChangeFromUiFileDiff(diff)
  assert.ok(metaChange)

  // Working set vazio: a alteração do metadata é quem manda no editor.
  const editorChanges = mergeEditorFileChanges([], [metaChange])
  assert.deepEqual(editorChanges.map((c) => c.file), [abs])
  const after = "titulo\nFixture do teste e2e (T38)\nfim\n"
  const hunks = editorHunksForChange(editorChanges[0], after)
  assert.equal(hunks.length, 1)
  assert.deepEqual(hunks[0].addedLines, [1])
  assert.deepEqual(hunks[0].removedTexts, ["Fixture do teste e2e (T06)"])
  assert.equal(hunks[0].firstLine, 1)
  // Desfazer por bloco com o patch do metadata: repõe só essa linha —
  // e recusa sem escrever quando o ficheiro já mudou depois do agente.
  assert.equal(reverseApplyEditorHunk(after, metaChange, hunks[0].id), "titulo\nFixture do teste e2e (T06)\nfim\n")
  assert.equal(reverseApplyEditorHunk(after.replace("T38", "T99"), metaChange, hunks[0].id), undefined)
  // Era o único bloco: a entrada sai do editor ao desfazer/manter tudo.
  assert.equal(fileChangeWithoutEditorHunk(metaChange, hunks[0].id), undefined)
  // E sem o texto do edit no ficheiro, não há decoração nenhuma.
  assert.deepEqual(editorHunksForChange(editorChanges[0], "titulo\nFixture do teste e2e (T06)\nfim\n"), [])
})

test("metadata apenas: dois hunks do metadata, desfazer um deixa o resto aplicável", () => {
  const metaChange = fileChangeFromUiFileDiff({
    file: "f.txt",
    patch: TWO_HUNK_PATCH,
    additions: 2,
    deletions: 2,
    isNew: false,
  })
  assert.ok(metaChange)
  const hunks = editorHunksForChange(metaChange, TWO_AFTER)
  assert.deepEqual(hunks.map((h) => h.addedLines), [[1], [8]])
  assert.equal(reverseApplyEditorHunk(TWO_AFTER, metaChange, hunks[1].id), TWO_AFTER.replace("L9", "l9"))
  const next = fileChangeWithoutEditorHunk(metaChange, hunks[1].id)
  assert.ok(next)
  // Resta o primeiro bloco: o "antes" dele repõe só o l2 (o L9 já desfeito fica).
  assert.equal(restoreBefore(next, TWO_AFTER), TWO_AFTER.replace("L2", "l2"))
  assert.deepEqual(editorHunksForChange(next, TWO_AFTER).map((h) => h.addedLines), [[1]])
})

test("metadata apenas: ficheiro criado pela tool write (síntese exists:false) decora e desfaz a vazio", () => {
  const diff = toolFileDiff(
    "write",
    { diagnostics: {}, filepath: "C:\\proj\\novo.txt", exists: false, truncated: false },
    { filePath: "C:\\proj\\novo.txt", content: "linha-nova\noutra\n" },
  )
  assert.ok(diff)
  const metaChange = fileChangeFromUiFileDiff(diff)
  assert.ok(metaChange)
  assert.equal(metaChange.status, "added")
  const hunks = editorHunksForChange(metaChange, "linha-nova\noutra\n")
  assert.equal(hunks.length, 1)
  assert.deepEqual(hunks[0].addedLines, [0, 1])
  assert.equal(reverseApplyEditorHunk("linha-nova\noutra\n", metaChange, hunks[0].id), "")
})

test("mergeEditorFileChanges: working set ganha ao metadata do mesmo ficheiro; outros entram", () => {
  const working = patchChange(EDIT_PATCH, { file: "README.md" })
  const metaMesmoFicheiro = fileChangeFromUiFileDiff({
    file: "C:\\proj\\README.md",
    patch: ["--- x", "+++ x", "@@ -1,1 +1,1 @@", "-a", "+b", ""].join("\n"),
    additions: 1,
    deletions: 1,
    isNew: false,
  })
  const metaOutro = fileChangeFromUiFileDiff({
    file: "outro.txt",
    patch: ["--- outro.txt", "+++ outro.txt", "@@ -1,1 +1,1 @@", "-a", "+b", ""].join("\n"),
    additions: 1,
    deletions: 1,
    isNew: false,
  })
  assert.ok(metaMesmoFicheiro && metaOutro)
  const merged = mergeEditorFileChanges([working], [metaMesmoFicheiro, metaOutro])
  // A entrada do working set (relativa) fica; o duplicado absoluto cai;
  // o ficheiro que só o metadata conhece entra a seguir.
  assert.deepEqual(merged.map((c) => c.file), ["README.md", "outro.txt"])
  assert.equal(merged[0], working)
  // Duplicados dentro do metadata ficam com a primeira ocorrência.
  const duplicado = { ...metaOutro, file: "./outro.txt" }
  assert.deepEqual(mergeEditorFileChanges([], [metaOutro, duplicado]).map((c) => c.file), ["outro.txt"])
})

test("metadata apenas: duas parts do mesmo ficheiro juntam-se por mergeFileChanges antes de pintar", () => {
  // Como o anfitrião faz: um FileChange do metadata por part, juntos por
  // mergeFileChanges (patches sequenciais) quando não há working set.
  const p1 = ["--- f.txt", "+++ f.txt", "@@ -1,2 +1,2 @@", " um", "-dois", "+DOIS", ""].join("\n")
  const p2 = ["--- f.txt", "+++ f.txt", "@@ -1,3 +1,4 @@", " um", " DOIS", " três", "+quatro", ""].join("\n")
  const changes = mergeFileChanges([
    fileChangeFromUiFileDiff({ file: "f.txt", patch: p1, additions: 1, deletions: 1, isNew: false })!,
    fileChangeFromUiFileDiff({ file: "f.txt", patch: p2, additions: 1, deletions: 0, isNew: false })!,
  ])
  assert.equal(changes.length, 1)
  assert.deepEqual([changes[0].additions, changes[0].deletions], [2, 1])
  const hunks = editorHunksForChange(changes[0], "um\nDOIS\ntrês\nquatro\n")
  assert.deepEqual(hunks.map((h) => h.addedLines), [[1], [3]])
  // O "antes" do ficheiro inteiro reconstrói-se dos dois patches (ordem inversa).
  assert.equal(restoreBefore(changes[0], "um\nDOIS\ntrês\nquatro\n"), "um\ndois\ntrês\n")
})

test("WorkingSet.update: substitui a alteração e remove-a quando não resta nada", () => {
  const set = new WorkingSet()
  const change = patchChange(TWO_HUNK_PATCH, { additions: 2, deletions: 2 })
  set.replace("s1", [change])
  const next = fileChangeWithoutEditorHunk(change, editorHunksForChange(change, TWO_AFTER)[0].id)
  assert.ok(next)
  assert.equal(set.update("f.txt", next), true)
  assert.deepEqual(set.visible().map((c) => c.additions), [1])
  assert.equal(set.update("f.txt", undefined), true)
  assert.deepEqual(set.visible(), [])
  assert.equal(set.update("f.txt", next), false)
  // Um ficheiro mantido continua mantido depois de um update parcial.
  set.replace("s1", [change])
  set.keep("f.txt")
  assert.equal(set.update("f.txt", next), true)
  assert.deepEqual(set.visible(), [])
})
