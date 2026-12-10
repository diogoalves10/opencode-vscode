import assert from "node:assert/strict"
import { test } from "node:test"
import {
  fileChangeKey,
  findFileChange,
  isCreatedFileChange,
  mergeFileChanges,
  parseUnifiedPatch,
  restoreBefore,
  reverseApply,
  WorkingSet,
  toFileChange,
  toFileChanges,
  toUiFileChange,
  toUiFileChanges,
  undoActionFor,
  type FileChange,
} from "../../src/core/diff.ts"

// Formas do SDK v1: `FileDiff` de `session.diff` (evento e endpoint) é
// {file, before, after, additions, deletions} com before/after a serem os
// conteúdos completos do ficheiro nos tipos declarados; o binário real
// emite {file, patch, additions, deletions, status} — as duas são testadas.
function sdkDiff(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    file: "src/a.ts",
    before: "antes\n",
    after: "depois\nmais uma\n",
    additions: 2,
    deletions: 1,
    ...extra,
  }
}

function change(extra: Partial<FileChange> = {}): FileChange {
  return {
    file: "src/a.ts",
    before: "antes\n",
    after: "depois\nmais uma\n",
    patches: [],
    additions: 2,
    deletions: 1,
    ...extra,
  }
}

// Patch unificado (forma real do binário): EDIT_BEFORE -> EDIT_AFTER.
const EDIT_BEFORE = "um\ndois\ntrês\n"
const EDIT_AFTER = "um\nDOIS\ntrês\nquatro\n"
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

const CREATE_PATCH = [
  "--- /dev/null",
  "+++ b/novo.txt",
  "@@ -0,0 +1,2 @@",
  "+linha-nova",
  "+outra",
  "",
].join("\n")
const CREATE_AFTER = "linha-nova\noutra\n"

// ---------- toFileChange / toFileChanges ----------

test("toFileChange: converte um FileDiff do SDK mantendo conteúdo e contagens", () => {
  assert.deepEqual(toFileChange(sdkDiff()), change())
})

test("toFileChange: ficheiro criado tem before vazio; apagado tem after vazio", () => {
  assert.equal(toFileChange(sdkDiff({ before: "", deletions: 0 }))?.before, "")
  assert.equal(toFileChange(sdkDiff({ after: "", additions: 0 }))?.after, "")
})

test("toFileChange: sem caminho válido devolve undefined", () => {
  assert.equal(toFileChange(sdkDiff({ file: "" })), undefined)
  assert.equal(toFileChange(sdkDiff({ file: "   " })), undefined)
  assert.equal(toFileChange(sdkDiff({ file: 42 })), undefined)
  assert.equal(toFileChange(null), undefined)
  assert.equal(toFileChange("texto solto"), undefined)
  assert.equal(toFileChange([{ file: "src/a.ts" }]), undefined)
})

test("toFileChange: before/after não textuais e contagens inválidas contam como vazios/zero", () => {
  const c = toFileChange(sdkDiff({ before: 42, after: null, additions: -1, deletions: "3" }))
  assert.ok(c)
  assert.equal(c.before, "")
  assert.equal(c.after, "")
  assert.equal(c.additions, 0)
  assert.equal(c.deletions, 0)
  // Contagens fraccionárias são inteiradas, como Math.floor.
  assert.equal(toFileChange(sdkDiff({ additions: 2.9 }))?.additions, 2)
})

test("toFileChange: a forma só com estatísticas (sem before/after) continua a converter", () => {
  const c = toFileChange({ file: "src/a.ts", additions: 3, deletions: 2 })
  assert.deepEqual(c, { file: "src/a.ts", before: "", after: "", patches: [], additions: 3, deletions: 2 })
})

test("toFileChange: a forma patch do binário traz patches e status, com before/after vazios", () => {
  const c = toFileChange({ file: "f.txt", patch: EDIT_PATCH, additions: 2, deletions: 1, status: "modified" })
  assert.deepEqual(c, {
    file: "f.txt",
    before: "",
    after: "",
    patches: [EDIT_PATCH],
    status: "modified",
    additions: 2,
    deletions: 1,
  })
  // Patch que não é texto não conta; status vazio não entra.
  const semPatch = toFileChange({ file: "f.txt", patch: 42, status: "  " })
  assert.deepEqual(semPatch?.patches, [])
  assert.equal(semPatch?.status, undefined)
})

test("toFileChanges: mantém a ordem do servidor e descarta itens inválidos sem rebentar", () => {
  const out = toFileChanges([
    null,
    "lixo",
    sdkDiff({ file: "" }),
    sdkDiff({ file: "src/b.ts" }),
    sdkDiff({ file: "src/a.ts" }),
  ])
  assert.deepEqual(
    out.map((c) => c.file),
    ["src/b.ts", "src/a.ts"],
  )
})

test("toFileChanges: não-lista vale por lista vazia", () => {
  assert.deepEqual(toFileChanges(undefined), [])
  assert.deepEqual(toFileChanges(null), [])
  assert.deepEqual(toFileChanges({ file: "src/a.ts" }), [])
  assert.deepEqual(toFileChanges("lista?"), [])
  assert.deepEqual(toFileChanges([]), [])
})

test("toFileChanges: caminhos repetidos ficam com a última ocorrência, na posição dela", () => {
  const out = toFileChanges([
    sdkDiff({ file: "src/a.ts", after: "primeira\n" }),
    sdkDiff({ file: "src/b.ts" }),
    // Mesmo ficheiro com barras do Windows e ./ inicial: é o mesmo caminho.
    sdkDiff({ file: "./src\\a.ts", after: "final\n" }),
  ])
  assert.deepEqual(
    out.map((c) => [c.file, c.after]),
    [
      ["src/b.ts", "depois\nmais uma\n"],
      ["./src\\a.ts", "final\n"],
    ],
  )
})

test("fileChangeKey: normaliza espaços, barras e ./ inicial", () => {
  assert.equal(fileChangeKey("  src/a.ts "), "src/a.ts")
  assert.equal(fileChangeKey("src\\a.ts"), "src/a.ts")
  assert.equal(fileChangeKey("././src/a.ts"), "src/a.ts")
  assert.equal(fileChangeKey("C:\\proj\\a.ts"), "C:/proj/a.ts")
})

test("toUiFileChange(s): o webview recebe só caminho e contagens, sem before/after", () => {
  assert.deepEqual(toUiFileChange(change()), { file: "src/a.ts", additions: 2, deletions: 1 })
  assert.deepEqual(toUiFileChanges([change(), change({ file: "b.txt" })]), [
    { file: "src/a.ts", additions: 2, deletions: 1 },
    { file: "b.txt", additions: 2, deletions: 1 },
  ])
  assert.deepEqual(toUiFileChanges([]), [])
  // Sem conflito, a chave nem aparece; com conflito, viaja para o webview.
  assert.equal("undoDisabled" in toUiFileChange(change()), false)
  assert.deepEqual(toUiFileChange(change(), true), {
    file: "src/a.ts",
    additions: 2,
    deletions: 1,
    undoDisabled: true,
  })
})

test("toUiFileChange (T37): ficheiro criado leva isNew; editado não leva a chave", () => {
  const criado = change({ before: "", after: "x\n", additions: 1, deletions: 0 })
  assert.deepEqual(toUiFileChange(criado), { file: "src/a.ts", additions: 1, deletions: 0, isNew: true })
  assert.equal("isNew" in toUiFileChange(change()), false)
})

// ---------- findFileChange (T37) ----------

test("findFileChange: exacto, case-insensitive e sufixo único nos dois sentidos", () => {
  const list = [change({ file: "src/a.ts" }), change({ file: "C:/proj/src/b.ts" })]
  assert.equal(findFileChange(list, "src/a.ts")?.file, "src/a.ts")
  assert.equal(findFileChange(list, "SRC/A.TS")?.file, "src/a.ts")
  assert.equal(findFileChange(list, "src/b.ts")?.file, "C:/proj/src/b.ts")
  assert.equal(findFileChange(list, "C:\\proj\\src\\b.ts")?.file, "C:/proj/src/b.ts")
  assert.equal(findFileChange(list, "outro/x.ts"), undefined)
})

test("findFileChange: sufixo ambíguo ou sem fronteira de pasta não casa", () => {
  const list = [change({ file: "a/src/x.ts" }), change({ file: "b/src/x.ts" })]
  assert.equal(findFileChange(list, "src/x.ts"), undefined)
  assert.equal(findFileChange([change({ file: "dir/a.ts" })], "a.ts")?.file, "dir/a.ts")
  assert.equal(findFileChange([change({ file: "dir/xa.ts" })], "a.ts"), undefined)
})

test("WorkingSet.find (T37): resolve absoluto<->relativo e não adivinha ambíguos", () => {
  const ws = new WorkingSet()
  ws.setSession("s1")
  ws.replace("s1", [change({ file: "C:/proj/src/a.ts" }), change({ file: "src/b.ts" })])
  assert.equal(ws.find("src/a.ts")?.file, "C:/proj/src/a.ts")
  assert.equal(ws.find("C:\\proj\\src\\b.ts")?.file, "src/b.ts")
  assert.equal(ws.find("zzz.ts"), undefined)
})

// ---------- undoActionFor ----------

test("undoActionFor: ficheiro editado repõe o conteúdo de antes no disco", () => {
  assert.equal(undoActionFor(change()), "write-before")
})

test("undoActionFor: ficheiro criado pela sessão apaga-se ao desfazer", () => {
  assert.equal(undoActionFor(change({ before: "", deletions: 0 })), "delete-file")
})

test("undoActionFor: ficheiro apagado pela sessão repõe-se escrevendo o antes", () => {
  assert.equal(undoActionFor(change({ after: "", additions: 0 })), "write-before")
})

test("undoActionFor: before vazio com deleções não é criação — escreve-se o antes (vazio)", () => {
  assert.equal(undoActionFor(change({ before: "", deletions: 1 })), "write-before")
})

test("undoActionFor/isCreatedFileChange: forma patch decide pelo status e pelo /dev/null, não pelo before vazio", () => {
  // Ficheiro criado na sessão: patch de /dev/null + status added -> apagar.
  const criado = toFileChange({ file: "novo.txt", patch: CREATE_PATCH, additions: 2, deletions: 0, status: "added" })
  assert.ok(criado)
  assert.equal(isCreatedFileChange(criado), true)
  assert.equal(undoActionFor(criado), "delete-file")
  // Ficheiro editado na forma patch: before vem "" por desconhecido, mas não é criação.
  const editado = toFileChange({ file: "f.txt", patch: EDIT_PATCH, additions: 2, deletions: 1, status: "modified" })
  assert.ok(editado)
  assert.equal(editado.before, "")
  assert.equal(isCreatedFileChange(editado), false)
  assert.equal(undoActionFor(editado), "write-before")
  // Sem status, o cabeçalho /dev/null continua a marcar a criação.
  const semStatus = toFileChange({ file: "novo.txt", patch: CREATE_PATCH, additions: 2, deletions: 0 })
  assert.ok(semStatus)
  assert.equal(isCreatedFileChange(semStatus), true)
})

// ---------- parseUnifiedPatch / reverseApply / restoreBefore ----------

test("parseUnifiedPatch: lê cabeçalhos, hunks e os tipos de linha", () => {
  const parsed = parseUnifiedPatch(EDIT_PATCH)
  assert.ok(parsed)
  assert.equal(parsed.oldFile, "a/f.txt")
  assert.equal(parsed.newFile, "b/f.txt")
  assert.equal(parsed.hunks.length, 1)
  const hunk = parsed.hunks[0]
  assert.deepEqual([hunk.oldStart, hunk.oldLines, hunk.newStart, hunk.newLines], [1, 3, 1, 4])
  assert.deepEqual(
    hunk.lines.map((l) => l.kind),
    ["context", "delete", "add", "context", "add"],
  )
  assert.deepEqual(
    hunk.lines.map((l) => l.text),
    ["um", "dois", "DOIS", "três", "quatro"],
  )
  // Contagens omitidas no @@ valem 1; criação marca /dev/null do lado antigo.
  const simples = parseUnifiedPatch("--- a/x\n+++ b/x\n@@ -1 +1 @@\n-x\n+y\n")
  assert.ok(simples)
  assert.deepEqual([simples.hunks[0].oldLines, simples.hunks[0].newLines], [1, 1])
  assert.equal(parseUnifiedPatch(CREATE_PATCH)?.oldFile, "/dev/null")
})

test("parseUnifiedPatch: texto que não é patch bem formado devolve undefined", () => {
  assert.equal(parseUnifiedPatch(""), undefined)
  assert.equal(parseUnifiedPatch("sem hunks\nsó texto\n"), undefined)
  // Contagens do hunk não batem com as linhas.
  assert.equal(parseUnifiedPatch("--- a/x\n+++ b/x\n@@ -1,2 +1,1 @@\n só\n"), undefined)
  // Linha sem prefixo conhecido dentro do hunk.
  assert.equal(parseUnifiedPatch("--- a/x\n+++ b/x\n@@ -1,1 +1,1 @@\n?estranho\n"), undefined)
  // Marca de fim de ficheiro sem linha anterior.
  assert.equal(parseUnifiedPatch("--- a/x\n+++ b/x\n@@ -1,1 +1,1 @@\n\\ No newline at end of file\n x\n"), undefined)
})

test("reverseApply: edição simples devolve exactamente o conteúdo de antes", () => {
  assert.equal(reverseApply(EDIT_AFTER, EDIT_PATCH), EDIT_BEFORE)
  // Aceita também um patch já analisado.
  const parsed = parseUnifiedPatch(EDIT_PATCH)
  assert.ok(parsed)
  assert.equal(reverseApply(EDIT_AFTER, parsed), EDIT_BEFORE)
})

test("reverseApply: vários hunks no mesmo ficheiro", () => {
  const before = Array.from({ length: 10 }, (_, i) => `l${i + 1}`).join("\n") + "\n"
  const after = before.replace("l2\n", "L2\n").replace("l9\n", "L9\n")
  const patch = [
    "--- a/multi.txt",
    "+++ b/multi.txt",
    "@@ -1,4 +1,4 @@",
    " l1",
    "-l2",
    "+L2",
    " l3",
    " l4",
    "@@ -7,4 +7,4 @@",
    " l7",
    " l8",
    "-l9",
    "+L9",
    " l10",
    "",
  ].join("\n")
  assert.equal(reverseApply(after, patch), before)
})

test("reverseApply: tolera deslocamento (linhas novas antes do hunk, como o git apply)", () => {
  const deslocado = "extra no topo\n" + EDIT_AFTER
  assert.equal(reverseApply(deslocado, EDIT_PATCH), "extra no topo\n" + EDIT_BEFORE)
})

test("reverseApply: conflito devolve undefined (linha + ou contexto diferente)", () => {
  // O utilizador (ou outra ferramenta) mexeu numa linha que o agente escreveu.
  assert.equal(reverseApply(EDIT_AFTER.replace("DOIS\n", "OUTRO\n"), EDIT_PATCH), undefined)
  // E num contexto do hunk.
  assert.equal(reverseApply(EDIT_AFTER.replace("três\n", "TRES\n"), EDIT_PATCH), undefined)
  // Patch mal formado também não se aplica.
  assert.equal(reverseApply(EDIT_AFTER, "isto não é um patch"), undefined)
})

test("reverseApply: ficheiro criado devolve \"\" e ficheiro apagado repõe as linhas", () => {
  assert.equal(reverseApply(CREATE_AFTER, CREATE_PATCH), "")
  const deletePatch = [
    "--- a/velho.txt",
    "+++ /dev/null",
    "@@ -1,2 +0,0 @@",
    "-adeus",
    "-mundo",
    "",
  ].join("\n")
  assert.equal(reverseApply("", deletePatch), "adeus\nmundo\n")
  // Criado mas já alterado depois: as linhas + já não batem -> undefined.
  assert.equal(reverseApply("linha-nova\noutra alterada\n", CREATE_PATCH), undefined)
})

test("reverseApply: CRLF e LF equivalem ao comparar; a saída usa o estilo do texto actual", () => {
  const afterCrlf = EDIT_AFTER.replace(/\n/g, "\r\n")
  const beforeCrlf = EDIT_BEFORE.replace(/\n/g, "\r\n")
  // Texto CRLF com patch LF.
  assert.equal(reverseApply(afterCrlf, EDIT_PATCH), beforeCrlf)
  // Texto LF com patch CRLF.
  assert.equal(reverseApply(EDIT_AFTER, EDIT_PATCH.replace(/\n/g, "\r\n")), EDIT_BEFORE)
})

test("reverseApply: \\ No newline at end of file é verificado e reproduzido", () => {
  const patch = [
    "--- a/f.txt",
    "+++ b/f.txt",
    "@@ -1,2 +1,2 @@",
    " a",
    "-b",
    "\\ No newline at end of file",
    "+B",
    "\\ No newline at end of file",
    "",
  ].join("\n")
  assert.equal(reverseApply("a\nB", patch), "a\nb")
  // Com newline a mais no fim já não é o mesmo texto: conflito.
  assert.equal(reverseApply("a\nB\n", patch), undefined)
})

test("restoreBefore: forma patch reconstrói o antes contra o texto actual; conflito e ausência dão undefined", () => {
  const editado = toFileChange({ file: "f.txt", patch: EDIT_PATCH, additions: 2, deletions: 1, status: "modified" })
  assert.ok(editado)
  assert.equal(restoreBefore(editado, EDIT_AFTER), EDIT_BEFORE)
  assert.equal(restoreBefore(editado, EDIT_AFTER.replace("DOIS\n", "OUTRO\n")), undefined)
  // Sem texto actual e sem ter sido apagado pela sessão não há antes.
  assert.equal(restoreBefore(editado, undefined), undefined)
  // Apagado pela sessão: reconstrói a partir de "".
  const deletePatch = [
    "--- a/velho.txt",
    "+++ /dev/null",
    "@@ -1,2 +0,0 @@",
    "-adeus",
    "-mundo",
    "",
  ].join("\n")
  const apagado = toFileChange({ file: "velho.txt", patch: deletePatch, additions: 0, deletions: 2, status: "deleted" })
  assert.ok(apagado)
  assert.equal(restoreBefore(apagado, undefined), "adeus\nmundo\n")
  // Forma com before/after: devolve o before tal qual.
  assert.equal(restoreBefore(change(), "outra coisa\n"), "antes\n")
})

test("restoreBefore: vários patches por ordem inversa (edições em mensagens diferentes)", () => {
  const p1 = [
    "--- a/f.txt",
    "+++ b/f.txt",
    "@@ -1,3 +1,3 @@",
    " a",
    "-b",
    "+B",
    " c",
    "",
  ].join("\n")
  const p2 = [
    "--- a/f.txt",
    "+++ b/f.txt",
    "@@ -1,3 +1,4 @@",
    " a",
    " B",
    " c",
    "+d",
    "",
  ].join("\n")
  const c = change({ file: "f.txt", before: "", after: "", patches: [p1, p2], status: "modified" })
  assert.equal(restoreBefore(c, "a\nB\nc\nd\n"), "a\nb\nc\n")
  assert.equal(restoreBefore(c, "a\nB\nc\nX\n"), undefined)
})

test("mergeFileChanges: junta turnos do mesmo ficheiro (patches por ordem, contagens somadas, added fica)", () => {
  const criado = toFileChange({ file: "novo.txt", patch: CREATE_PATCH, additions: 2, deletions: 0, status: "added" })
  const editPatch = [
    "--- a/novo.txt",
    "+++ b/novo.txt",
    "@@ -1,2 +1,3 @@",
    " linha-nova",
    " outra",
    "+terceira",
    "",
  ].join("\n")
  const editadoDepois = toFileChange({ file: "novo.txt", patch: editPatch, additions: 1, deletions: 0, status: "modified" })
  const outro = toFileChange({ file: "f.txt", patch: EDIT_PATCH, additions: 2, deletions: 1, status: "modified" })
  assert.ok(criado && editadoDepois && outro)
  const merged = mergeFileChanges([criado, outro, editadoDepois])
  assert.deepEqual(
    merged.map((c) => c.file),
    ["novo.txt", "f.txt"],
  )
  const novo = merged[0]
  assert.deepEqual(novo.patches, [CREATE_PATCH, editPatch])
  assert.equal(novo.additions, 3)
  assert.equal(novo.status, "added")
  assert.equal(isCreatedFileChange(novo), true)
  assert.equal(restoreBefore(novo, CREATE_AFTER + "terceira\n"), "")
  // Forma legada: primeiro before, último after.
  const legado = mergeFileChanges([change({ after: "v1\n" }), change({ after: "v2\n", additions: 5 })])
  assert.equal(legado.length, 1)
  assert.deepEqual([legado[0].before, legado[0].after, legado[0].additions], ["antes\n", "v2\n", 7])
})

// ---------- WorkingSet ----------

test("WorkingSet: replace guarda a fotografia e lista para o webview sem conteúdos", () => {
  const ws = new WorkingSet()
  const ui = ws.replace("ses_1", [change(), change({ file: "novo.txt", before: "", deletions: 0 })])
  assert.deepEqual(ui, [
    { file: "src/a.ts", additions: 2, deletions: 1 },
    // before vazio sem deleções: ficheiro criado nesta sessão (T37: isNew).
    { file: "novo.txt", additions: 2, deletions: 0, isNew: true },
  ])
  assert.deepEqual(ws.list(), ui)
  assert.equal(ws.get("src/a.ts")?.before, "antes\n")
  assert.ok(ws.isVisible("src/a.ts"))
})

test("WorkingSet: fotografia de outra sessão é ignorada", () => {
  const ws = new WorkingSet()
  ws.replace("ses_1", [change()])
  const ui = ws.replace("ses_2", [change({ file: "outro.txt" })])
  assert.deepEqual(ui, [{ file: "src/a.ts", additions: 2, deletions: 1 }])
  assert.equal(ws.get("outro.txt"), undefined)
})

test("WorkingSet: trocar de sessão descarta lista e mantidos; repetir a sessão não mexe", () => {
  const ws = new WorkingSet()
  ws.replace("ses_1", [change()])
  ws.keep("src/a.ts")
  ws.setSession("ses_1") // mesma: mantém
  assert.deepEqual(ws.list(), [])
  assert.ok(ws.get("src/a.ts")) // mantido continua acessível ao documento virtual
  ws.setSession("ses_2")
  assert.deepEqual(ws.list(), [])
  assert.equal(ws.get("src/a.ts"), undefined)
  // Na sessão nova, o mesmo ficheiro volta a aparecer normalmente.
  assert.deepEqual(ws.replace("ses_2", [change()]), [{ file: "src/a.ts", additions: 2, deletions: 1 }])
})

test("WorkingSet: Manter tira da lista; a mesma alteração repetida continua fora", () => {
  const ws = new WorkingSet()
  ws.replace("ses_1", [change(), change({ file: "b.txt" })])
  assert.deepEqual(ws.keep("src/a.ts"), [{ file: "b.txt", additions: 2, deletions: 1 }])
  assert.ok(!ws.isVisible("src/a.ts"))
  // O servidor volta a anunciar a mesma fotografia: continua mantido.
  assert.deepEqual(ws.replace("ses_1", [change(), change({ file: "b.txt" })]), [
    { file: "b.txt", additions: 2, deletions: 1 },
  ])
  // Manter outra vez (já fora da lista) ou um ficheiro desconhecido: nada muda.
  assert.equal(ws.keep("src/a.ts"), undefined)
  assert.equal(ws.keep("inexistente.txt"), undefined)
})

test("WorkingSet: ficheiro mantido volta se o agente o editar de novo", () => {
  const ws = new WorkingSet()
  ws.replace("ses_1", [change()])
  ws.keep("src/a.ts")
  const edited = change({ after: "depois\nmais uma\noutra\n", additions: 3 })
  assert.deepEqual(ws.replace("ses_1", [edited]), [{ file: "src/a.ts", additions: 3, deletions: 1 }])
  assert.ok(ws.isVisible("src/a.ts"))
})

test("WorkingSet: na forma patch, um patch novo do mesmo ficheiro volta à lista mesmo com before/after iguais", () => {
  const ws = new WorkingSet()
  const p1 = change({ file: "f.txt", before: "", after: "", patches: [EDIT_PATCH], status: "modified" })
  const p2 = change({ file: "f.txt", before: "", after: "", patches: [EDIT_PATCH, CREATE_PATCH], status: "modified" })
  ws.replace("ses_1", [p1])
  ws.keep("f.txt")
  assert.deepEqual(ws.replace("ses_1", [p1]), [])
  // O CREATE_PATCH (/dev/null) faz do ficheiro um criado nesta sessão: isNew (T37).
  assert.deepEqual(ws.replace("ses_1", [p2]), [{ file: "f.txt", additions: 2, deletions: 1, isNew: true }])
})

test("WorkingSet: mantido cujo ficheiro sai da fotografia é esquecido", () => {
  const ws = new WorkingSet()
  ws.replace("ses_1", [change()])
  ws.keep("src/a.ts")
  ws.replace("ses_1", [])
  assert.deepEqual(ws.replace("ses_1", [change()]), [{ file: "src/a.ts", additions: 2, deletions: 1 }])
})

test("WorkingSet: Desfazer (forget) tira da lista; desconhecido devolve undefined", () => {
  const ws = new WorkingSet()
  ws.replace("ses_1", [change(), change({ file: "b.txt" })])
  assert.deepEqual(ws.forget("src/a.ts"), [{ file: "b.txt", additions: 2, deletions: 1 }])
  assert.equal(ws.get("src/a.ts"), undefined)
  assert.equal(ws.forget("src/a.ts"), undefined)
  assert.equal(ws.forget("inexistente.txt"), undefined)
})

test("WorkingSet: get casa por barras do Windows e sem distinguir caixa", () => {
  const ws = new WorkingSet()
  ws.replace("ses_1", [change({ file: "C:\\Proj\\Src\\A.ts" })])
  assert.equal(ws.get("c:/proj/src/a.ts")?.file, "C:\\Proj\\Src\\A.ts")
  assert.ok(ws.isVisible("C:/Proj/Src/A.ts"))
})

test("WorkingSet: replace sem sessão conhecida adopta a da fotografia", () => {
  const ws = new WorkingSet()
  ws.replace("ses_9", [change()])
  assert.deepEqual(ws.list(), [{ file: "src/a.ts", additions: 2, deletions: 1 }])
})
