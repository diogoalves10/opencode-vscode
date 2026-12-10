import assert from "node:assert/strict"
import { test } from "node:test"
import { parseUnifiedPatch, reverseApply, type FileChange } from "../../src/core/diff.ts"
import {
  countPatchLines,
  diffDisplayRows,
  fileChangeFromUiFileDiff,
  fileDiffFromFileChange,
  INLINE_DIFF_PATCH_MAX,
  isEditTool,
  relativeDisplayPath,
  toolFileDiff,
  truncatePatch,
  unifiedPatchFromBeforeAfter,
} from "../../src/core/inlineDiff.ts"

// Payloads reais da sonda T37 no servidor 1.19.6 (`test/e2e/inline-diff-probe.mjs`,
// registo em `harness/runs/T37.md`): a tool `edit` traz `diff` + `filediff`
// no `state.metadata` (patch com preâmbulo `Index:`/`===`, sem
// before/after/status); a tool `write` de ficheiro novo traz só
// `filepath`/`exists:false` e o conteúdo completo no input.
const ABS = "C:\\Users\\x\\Temp\\opencode-vscode-e2e\\inline-diff-x\\existente.txt"
const EDIT_PATCH = [
  `Index: ${ABS}`,
  "===================================================================",
  `--- ${ABS}`,
  `+++ ${ABS}`,
  "@@ -1,7 +1,7 @@",
  " linha-um",
  " linha-dois",
  "-linha-tres",
  "+linha-TRES-editada",
  " linha-quatro",
  " linha-cinco",
  " linha-seis",
  " linha-sete",
  "",
].join("\n")
const EDIT_METADATA = {
  diagnostics: {},
  diff: EDIT_PATCH,
  filediff: { file: ABS, patch: EDIT_PATCH, additions: 1, deletions: 1 },
  truncated: false,
}
const EDIT_INPUT = { filePath: ABS, oldString: "linha-tres", newString: "linha-TRES-editada" }

// Patch de ficheiro novo tal como vem nos `summary.diffs` (`session.diff`):
// cabeçalhos com tab final e marca de fim sem newline.
const NEW_FILE_PATCH = [
  "Index: novo.txt",
  "===================================================================",
  "--- novo.txt\t",
  "+++ novo.txt\t",
  "@@ -0,0 +1,1 @@",
  "+ficheiro novo da sonda",
  "\\ No newline at end of file",
  "",
].join("\n")

function change(extra: Partial<FileChange> = {}): FileChange {
  return {
    file: "novo.txt",
    before: "",
    after: "",
    patches: [NEW_FILE_PATCH],
    status: "added",
    additions: 1,
    deletions: 0,
    ...extra,
  }
}

// ---------- toolFileDiff (metadata do servidor real) ----------

test("toolFileDiff: edit com o metadata real da sonda (filediff + diff)", () => {
  assert.deepEqual(toolFileDiff("edit", EDIT_METADATA, EDIT_INPUT), {
    file: ABS,
    patch: EDIT_PATCH,
    additions: 1,
    deletions: 1,
    isNew: false,
  })
})

test("toolFileDiff: só a string `diff` (sem filediff) conta as linhas do patch", () => {
  const patch = ["--- a.txt", "+++ a.txt", "@@ -1,2 +1,2 @@", " um", "-dois", "+DOIS", ""].join("\n")
  const diff = toolFileDiff("edit", { diff: patch }, { filePath: "C:/proj/src/a.txt" })
  assert.deepEqual(diff, { file: "C:/proj/src/a.txt", patch, additions: 1, deletions: 1, isNew: false })
})

test("toolFileDiff: filediff só com before/after sintetiza um patch aplicável ao contrário", () => {
  const diff = toolFileDiff(
    "multiedit",
    { filediff: { file: "src/c.txt", before: "a\nb\nc\n", after: "a\nB\nc\nd\n" } },
    {},
  )
  assert.ok(diff)
  assert.equal(diff.isNew, false)
  assert.equal(diff.additions, 2)
  assert.equal(diff.deletions, 1)
  assert.ok(parseUnifiedPatch(diff.patch))
  assert.equal(reverseApply("a\nB\nc\nd\n", diff.patch), "a\nb\nc\n")
})

test("toolFileDiff: isNew por status added e por cabeçalho /dev/null", () => {
  const added = toolFileDiff("apply_patch", {
    filediff: { file: "novo.txt", patch: NEW_FILE_PATCH.replace("--- novo.txt\t", "--- novo.txt"), status: "added" },
  }, {})
  assert.equal(added?.isNew, true)
  const devnull = toolFileDiff("write", {
    filediff: { file: "novo.txt", patch: "--- /dev/null\n+++ novo.txt\n@@ -0,0 +1,1 @@\n+x\n" },
  }, {})
  assert.equal(devnull?.isNew, true)
  assert.deepEqual([devnull?.additions, devnull?.deletions], [1, 0])
})

test("toolFileDiff: write de ficheiro novo (exists:false) sintetiza o patch do conteúdo", () => {
  const abs = "C:\\proj\\novo.txt"
  const diff = toolFileDiff(
    "write",
    { diagnostics: {}, filepath: abs, exists: false, truncated: false },
    { filePath: abs, content: "ficheiro novo da sonda" },
  )
  assert.ok(diff)
  assert.equal(diff.file, abs)
  assert.equal(diff.isNew, true)
  assert.deepEqual([diff.additions, diff.deletions], [1, 0])
  assert.ok(diff.patch.startsWith("--- /dev/null\n"))
  assert.ok(diff.patch.includes("\\ No newline at end of file"))
  assert.ok(parseUnifiedPatch(diff.patch))
  assert.equal(reverseApply("ficheiro novo da sonda", diff.patch), "")
})

test("toolFileDiff: write com várias linhas e newline final não leva a marca", () => {
  const diff = toolFileDiff("write", { exists: false }, { filePath: "n.txt", content: "l1\nl2\n" })
  assert.ok(diff)
  assert.deepEqual([diff.additions, diff.deletions], [2, 0])
  assert.ok(!diff.patch.includes("No newline"))
  assert.ok(diff.patch.includes("@@ -0,0 +1,2 @@"))
})

test("toolFileDiff: write sobre ficheiro existente (exists:true) não inventa diff", () => {
  assert.equal(
    toolFileDiff("write", { exists: true, filepath: "a.txt" }, { filePath: "a.txt", content: "novo texto" }),
    undefined,
  )
})

test("toolFileDiff: tools alheias e lixo devolvem undefined sem lançar", () => {
  assert.equal(toolFileDiff("read", EDIT_METADATA, EDIT_INPUT), undefined)
  assert.equal(toolFileDiff("edit", null, null), undefined)
  assert.equal(toolFileDiff("edit", undefined, undefined), undefined)
  assert.equal(toolFileDiff("edit", { filediff: { patch: 42 } }, {}), undefined)
  assert.equal(toolFileDiff("edit", { diff: "" }, { filePath: "a.txt" }), undefined)
  assert.equal(toolFileDiff(null, EDIT_METADATA, EDIT_INPUT), undefined)
  assert.equal(toolFileDiff("edit", "texto", []), undefined)
})

test("toolFileDiff: patch grande é truncado a ~20k chars em quebra de linha", () => {
  const big = ["--- a.txt", "+++ a.txt", "@@ -1,3000 +1,3000 @@", ...Array.from({ length: 3000 }, (_, i) => `+linha ${i}`), ""].join("\n")
  const diff = toolFileDiff("edit", { filediff: { file: "a.txt", patch: big, additions: 3000, deletions: 0 } }, {})
  assert.ok(diff)
  assert.ok(diff.patch.length <= INLINE_DIFF_PATCH_MAX)
  assert.ok(diff.patch.endsWith("\n"))
  assert.equal(diff.additions, 3000)
})

test("isEditTool: reconhece as tools de edição e rejeita o resto", () => {
  for (const t of ["edit", "write", "patch", "apply_patch", "applypatch", "multiedit", "Edit", "apply-patch"]) {
    assert.equal(isEditTool(t), true, t)
  }
  for (const t of ["read", "bash", "grep", "", null, undefined, 42]) {
    assert.equal(isEditTool(t), false, String(t))
  }
})

// ---------- contagem e truncagem ----------

test("countPatchLines: conta só dentro dos hunks, cabeçalhos fora", () => {
  assert.deepEqual(countPatchLines(EDIT_PATCH), { additions: 1, deletions: 1 })
  assert.deepEqual(countPatchLines("+++\n---\ntexto\n"), { additions: 0, deletions: 0 })
  assert.deepEqual(countPatchLines(""), { additions: 0, deletions: 0 })
  assert.deepEqual(countPatchLines(undefined), { additions: 0, deletions: 0 })
  const multi = [
    "--- a", "+++ a", "@@ -1,1 +1,2 @@", " x", "+y",
    "--- /dev/null", "+++ b", "@@ -0,0 +1,2 @@", "+l1", "+l2",
  ].join("\n")
  assert.deepEqual(countPatchLines(multi), { additions: 3, deletions: 0 })
})

test("truncatePatch: abaixo do tecto fica igual; acima corta na quebra de linha", () => {
  assert.equal(truncatePatch("curto\n"), "curto\n")
  const big = "abc\n".repeat(10_000)
  const cut = truncatePatch(big)
  assert.ok(cut.length <= INLINE_DIFF_PATCH_MAX)
  assert.ok(cut.endsWith("\n"))
})

// ---------- geração de patch ----------

test("unifiedPatchFromBeforeAfter: sem alterações ou sem caminho devolve undefined", () => {
  assert.equal(unifiedPatchFromBeforeAfter("a.txt", "x\n", "x\n"), undefined)
  assert.equal(unifiedPatchFromBeforeAfter("", "x\n", "y\n"), undefined)
})

test("unifiedPatchFromBeforeAfter: marca de fim sem newline bate nos dois lados", () => {
  const patch = unifiedPatchFromBeforeAfter("a.txt", "a", "b")
  assert.ok(patch)
  assert.ok(parseUnifiedPatch(patch))
  assert.equal(reverseApply("b", patch), "a")
  assert.equal((patch.match(/No newline/g) ?? []).length, 2)
})

test("unifiedPatchFromBeforeAfter: ficheiro grande demais devolve undefined", () => {
  const before = Array.from({ length: 700 }, (_, i) => `l${i}`).join("\n") + "\n"
  const after = before.replace("l0", "mudou")
  assert.equal(unifiedPatchFromBeforeAfter("a.txt", before, after), undefined)
})

// ---------- apresentação ----------

test("diffDisplayRows: patch real da sonda com números de linha e contexto final recolhido", () => {
  const rows = diffDisplayRows(EDIT_PATCH)
  assert.deepEqual(
    rows.map((r) => [r.kind, r.oldNo, r.newNo, r.text]),
    [
      ["context", 1, 1, "linha-um"],
      ["context", 2, 2, "linha-dois"],
      ["delete", 3, undefined, "linha-tres"],
      ["add", undefined, 3, "linha-TRES-editada"],
      ["context", 4, 4, "linha-quatro"],
      ["context", 5, 5, "linha-cinco"],
      ["context", 6, 6, "linha-seis"],
      ["gap", undefined, undefined, ""],
    ],
  )
  assert.equal(rows[rows.length - 1].gapCount, 1)
})

test("diffDisplayRows: contexto longo entre alterações recolhe-se com gap no meio", () => {
  const mid = Array.from({ length: 14 }, (_, i) => ` m${i + 1}`)
  const patch = ["--- a.txt", "+++ a.txt", "@@ -1,18 +1,18 @@", " c1", "-x", "+y", ...mid, "-z", "+w", " fim", ""].join("\n")
  const rows = diffDisplayRows(patch)
  const texts = rows.map((r) => r.text)
  assert.ok(!texts.includes("m4") && !texts.includes("m11"))
  assert.ok(texts.includes("m3") && texts.includes("m12"))
  const gap = rows.find((r) => r.kind === "gap")
  assert.equal(gap?.gapCount, 8)
  assert.equal(rows.length, 13)
  const delZ = rows.find((r) => r.kind === "delete" && r.text === "z")
  assert.equal(delZ?.oldNo, 17)
})

test("diffDisplayRows: contexto inicial longo mantém as últimas 3 linhas", () => {
  const head = Array.from({ length: 10 }, (_, i) => ` c${i + 1}`)
  const patch = ["--- a.txt", "+++ a.txt", "@@ -1,12 +1,12 @@", ...head, "-a", "+b", " fim", ""].join("\n")
  const rows = diffDisplayRows(patch)
  assert.equal(rows[0].kind, "gap")
  assert.equal(rows[0].gapCount, 7)
  assert.deepEqual(rows.slice(1, 4).map((r) => r.text), ["c8", "c9", "c10"])
})

test("diffDisplayRows: ficheiro novo só tem linhas +, com o número novo", () => {
  const rows = diffDisplayRows(NEW_FILE_PATCH)
  assert.deepEqual(rows, [{ kind: "add", text: "ficheiro novo da sonda", newNo: 1 }])
})

test("diffDisplayRows: truncagem e lixo não lançam; sem hunks devolve vazio", () => {
  const cut = EDIT_PATCH.slice(0, 300)
  const rows = diffDisplayRows(cut)
  assert.ok(rows.length > 0)
  assert.deepEqual(diffDisplayRows("ola mundo, isto não é um patch"), [])
  assert.deepEqual(diffDisplayRows(null), [])
  assert.deepEqual(diffDisplayRows(42), [])
  assert.deepEqual(diffDisplayRows(""), [])
})

// ---------- reserva do working set ----------

test("fileDiffFromFileChange: alteração added do session.diff vira UiFileDiff novo", () => {
  assert.deepEqual(fileDiffFromFileChange(change()), {
    file: "novo.txt",
    patch: NEW_FILE_PATCH,
    additions: 1,
    deletions: 0,
    isNew: true,
  })
})

test("fileDiffFromFileChange: vários patches do mesmo ficheiro apresentam-se em sequência", () => {
  const p1 = ["--- a.txt", "+++ a.txt", "@@ -1,1 +1,1 @@", "-um", "+UM", ""].join("\n")
  const p2 = ["--- a.txt", "+++ a.txt", "@@ -2,1 +2,2 @@", " dois", "+extra", ""].join("\n")
  const diff = fileDiffFromFileChange(change({ file: "a.txt", patches: [p1, p2], status: "modified", additions: 2, deletions: 1 }))
  assert.ok(diff)
  assert.equal(diff.isNew, false)
  const rows = diffDisplayRows(diff.patch)
  assert.deepEqual(
    rows.map((r) => r.text),
    ["um", "UM", "dois", "extra"],
  )
})

test("fileDiffFromFileChange: forma legada before/after sintetiza; vazia devolve undefined", () => {
  const legacy = fileDiffFromFileChange(
    change({ file: "a.txt", patches: [], status: undefined, before: "a\n", after: "b\n", additions: 1, deletions: 1 }),
  )
  assert.ok(legacy)
  assert.ok(parseUnifiedPatch(legacy.patch))
  assert.equal(fileDiffFromFileChange(change({ patches: [], before: "", after: "", status: undefined })), undefined)
})

// ---------- FileChange do metadata (T38, revisão: sem session.diff) ----------

test("fileChangeFromUiFileDiff: o UiFileDiff do metadata do edit vira FileChange de patch", () => {
  const diff = toolFileDiff("edit", EDIT_METADATA, EDIT_INPUT)
  assert.ok(diff)
  const change = fileChangeFromUiFileDiff(diff)
  assert.ok(change)
  assert.equal(change.file, ABS)
  assert.deepEqual(change.patches, [EDIT_PATCH])
  assert.equal(change.before, "")
  assert.equal(change.after, "")
  assert.equal(change.status, undefined)
  assert.deepEqual([change.additions, change.deletions], [1, 1])
  // E desfaz exactamente: o antes reconstruído do patch do metadata.
  assert.equal(
    reverseApply(
      "linha-um\nlinha-dois\nlinha-TRES-editada\nlinha-quatro\nlinha-cinco\nlinha-seis\nlinha-sete\n",
      change.patches[0],
    ),
    "linha-um\nlinha-dois\nlinha-tres\nlinha-quatro\nlinha-cinco\nlinha-seis\nlinha-sete\n",
  )
});

test("fileChangeFromUiFileDiff: ficheiro novo fica com status added; lixo devolve undefined", () => {
  const novo = fileChangeFromUiFileDiff({
    file: "novo.txt",
    patch: "--- /dev/null\n+++ novo.txt\n@@ -0,0 +1,1 @@\n+ola\n",
    additions: 1,
    deletions: 0,
    isNew: true,
  })
  assert.ok(novo)
  assert.equal(novo.status, "added")
  // Contagens ausentes contam-se do patch.
  const semContas = fileChangeFromUiFileDiff({
    file: "a.txt",
    patch: "--- a.txt\n+++ a.txt\n@@ -1,1 +1,2 @@\n x\n+y\n",
    additions: Number.NaN,
    deletions: -1,
    isNew: false,
  })
  assert.ok(semContas)
  assert.deepEqual([semContas.additions, semContas.deletions], [1, 0])
  assert.equal(fileChangeFromUiFileDiff(undefined), undefined)
  assert.equal(fileChangeFromUiFileDiff(null), undefined)
  assert.equal(fileChangeFromUiFileDiff({ file: "", patch: EDIT_PATCH, additions: 1, deletions: 1, isNew: false }), undefined)
  assert.equal(fileChangeFromUiFileDiff({ file: "a.txt", patch: "", additions: 0, deletions: 0, isNew: false }), undefined)
  assert.equal(fileChangeFromUiFileDiff({ file: "a.txt", patch: "isto não é um patch", additions: 0, deletions: 0, isNew: false }), undefined)
});

// ---------- caminho de apresentação ----------

test("relativeDisplayPath: dentro de uma pasta devolve o resto relativo; fora normaliza", () => {
  assert.equal(relativeDisplayPath("C:\\proj\\src\\a.ts", ["C:\\proj"], true), "src/a.ts")
  assert.equal(relativeDisplayPath("c:/PROJ/src/a.ts", ["C:\\proj\\"], true), "src/a.ts")
  assert.equal(relativeDisplayPath("D:\\outro\\a.ts", ["C:\\proj"], true), "D:/outro/a.ts")
  assert.equal(relativeDisplayPath("src/a.ts", ["C:\\proj"], false), "src/a.ts")
  assert.equal(relativeDisplayPath("C:\\Proj\\src\\a.ts", ["C:\\proj"], false), "C:/Proj/src/a.ts")
})
