import assert from "node:assert/strict"
import { test } from "node:test"
import {
  buildCodeOnlyConfirmMessage,
  buildEditResendParts,
  canEditUserMessage,
  checkpointChangeVerb,
  checkpointMenuModel,
  collectCodeChangesFromMessage,
  editedTextToSend,
  editPrefillText,
  hasCodeChangesFromMessage,
  isCheckpointVariant,
  PendingUserMessageIDs,
  perMessageFileChanges,
  reusableFileParts,
  filesChangedBeforeMessage,
} from "../../src/core/checkpoints.ts"
import type { FileChange } from "../../src/core/diff.ts"

// ---------- associar (FIFO) ----------

test("PendingUserMessageIDs: o id real associa-se ao provisório mais antigo, por ordem (T17)", () => {
  const pending = new PendingUserMessageIDs()
  pending.setSession("s1")
  assert.equal(pending.add("temp-1", "s1"), true)
  assert.equal(pending.add("temp-2", "s1"), true)
  assert.deepEqual(pending.pending(), ["temp-1", "temp-2"])

  assert.deepEqual(pending.associate("s1", "msg_primeiro"), { tempID: "temp-1", messageID: "msg_primeiro" })
  assert.deepEqual(pending.associate("s1", "msg_segundo"), { tempID: "temp-2", messageID: "msg_segundo" })
  assert.deepEqual(pending.pending(), [])
  // Provisório -> real fica guardado para as duas bolhas.
  assert.equal(pending.realIDFor("temp-1"), "msg_primeiro")
  assert.equal(pending.realIDFor("temp-2"), "msg_segundo")
  assert.equal(pending.realIDFor("temp-desconhecido"), undefined)
})

test("PendingUserMessageIDs: sem sessão conhecida, o primeiro envio fixa a sessão", () => {
  const pending = new PendingUserMessageIDs()
  assert.equal(pending.currentSessionID, undefined)
  assert.equal(pending.add("temp-1", "s9"), true)
  assert.equal(pending.currentSessionID, "s9")
  assert.deepEqual(pending.associate("s9", "msg_um"), { tempID: "temp-1", messageID: "msg_um" })
})

test("PendingUserMessageIDs: pending() devolve uma cópia (mexer nela não mexe na fila)", () => {
  const pending = new PendingUserMessageIDs()
  pending.setSession("s1")
  pending.add("temp-1", "s1")
  pending.pending().pop()
  assert.deepEqual(pending.pending(), ["temp-1"])
})

// ---------- ignorar sem pendente ----------

test("PendingUserMessageIDs: id real sem provisório pendente é ignorado (slash/comando do projeto)", () => {
  const pending = new PendingUserMessageIDs()
  pending.setSession("s1")
  // Nenhum `send` nesta sessão: a mensagem do utilizador que um slash
  // command ou comando do projeto gera no servidor não consome nada.
  assert.equal(pending.associate("s1", "msg_do_comando"), undefined)
  assert.equal(pending.realIDFor("msg_do_comando"), undefined)
  // E um envio a seguir associa-se normalmente ao seu próprio id real.
  pending.add("temp-1", "s1")
  assert.deepEqual(pending.associate("s1", "msg_um"), { tempID: "temp-1", messageID: "msg_um" })
})

test("PendingUserMessageIDs: id real repetido não consome o provisório seguinte", () => {
  const pending = new PendingUserMessageIDs()
  pending.setSession("s1")
  pending.add("temp-1", "s1")
  pending.add("temp-2", "s1")
  assert.deepEqual(pending.associate("s1", "msg_um"), { tempID: "temp-1", messageID: "msg_um" })
  // A bridge só emite a primeira vez por messageID, mas se um repetido
  // chegar aqui, não pode roubar a associação do temp-2.
  assert.equal(pending.associate("s1", "msg_um"), undefined)
  assert.deepEqual(pending.pending(), ["temp-2"])
  assert.deepEqual(pending.associate("s1", "msg_dois"), { tempID: "temp-2", messageID: "msg_dois" })
})

test("PendingUserMessageIDs: ids vazios são ignorados, sem consumir a fila", () => {
  const pending = new PendingUserMessageIDs()
  pending.setSession("s1")
  assert.equal(pending.add("", "s1"), false)
  assert.equal(pending.add("temp-1", ""), false)
  assert.equal(pending.add("temp-1", "s1"), true)
  assert.equal(pending.associate("s1", ""), undefined)
  assert.equal(pending.associate("", "msg_um"), undefined)
  assert.deepEqual(pending.pending(), ["temp-1"])
})

test("PendingUserMessageIDs: provisório duplicado não entra duas vezes na fila", () => {
  const pending = new PendingUserMessageIDs()
  pending.setSession("s1")
  assert.equal(pending.add("temp-1", "s1"), true)
  assert.equal(pending.add("temp-1", "s1"), false)
  pending.associate("s1", "msg_um")
  assert.equal(pending.add("temp-1", "s1"), false)
  assert.deepEqual(pending.pending(), [])
})

// ---------- outra sessão ----------

test("PendingUserMessageIDs: envio e id real de outra sessão são ignorados sem consumir", () => {
  const pending = new PendingUserMessageIDs()
  pending.setSession("s1")
  assert.equal(pending.add("temp-1", "s2"), false)
  pending.add("temp-1", "s1")
  // Mensagem do utilizador de outra sessão (ex.: uma filha/subagente): não
  // pode roubar a associação da bolha desta sessão.
  assert.equal(pending.associate("s2", "msg_de_outra"), undefined)
  assert.deepEqual(pending.pending(), ["temp-1"])
  assert.deepEqual(pending.associate("s1", "msg_um"), { tempID: "temp-1", messageID: "msg_um" })
})

test("PendingUserMessageIDs: trocar de sessão limpa a fila e as associações", () => {
  const pending = new PendingUserMessageIDs()
  pending.setSession("s1")
  pending.add("temp-1", "s1")
  pending.add("temp-2", "s1")
  pending.associate("s1", "msg_um")

  pending.setSession("s2")
  assert.equal(pending.currentSessionID, "s2")
  assert.deepEqual(pending.pending(), [])
  assert.equal(pending.realIDFor("temp-1"), undefined)
  // Um id real atrasado da sessão anterior já não associa a nada.
  assert.equal(pending.associate("s1", "msg_dois"), undefined)

  pending.add("temp-3", "s2")
  assert.deepEqual(pending.associate("s2", "msg_dois"), { tempID: "temp-3", messageID: "msg_dois" })
})

test("PendingUserMessageIDs: repetir a mesma sessão mantém a fila; undefined limpa", () => {
  const pending = new PendingUserMessageIDs()
  pending.setSession("s1")
  pending.add("temp-1", "s1")
  pending.setSession("s1")
  assert.deepEqual(pending.pending(), ["temp-1"])

  pending.setSession(undefined)
  assert.equal(pending.currentSessionID, undefined)
  assert.deepEqual(pending.pending(), [])
  // Sem sessão fixada, o próximo envio fixa a nova sessão activa.
  pending.add("temp-2", "s3")
  assert.deepEqual(pending.associate("s3", "msg_um"), { tempID: "temp-2", messageID: "msg_um" })
})

// ---------- envio falhado (discard) ----------

test("PendingUserMessageIDs: discard tira um envio falhado sem tocar nos outros", () => {
  const pending = new PendingUserMessageIDs()
  pending.setSession("s1")
  pending.add("temp-1", "s1")
  pending.add("temp-2", "s1")
  assert.equal(pending.discard("temp-1"), true)
  assert.deepEqual(pending.pending(), ["temp-2"])
  // O id real da mensagem seguinte associa-se ao provisório dela, não ao falhado.
  assert.deepEqual(pending.associate("s1", "msg_um"), { tempID: "temp-2", messageID: "msg_um" })
})

test("PendingUserMessageIDs: discard de id desconhecido ou já associado não faz nada", () => {
  const pending = new PendingUserMessageIDs()
  pending.setSession("s1")
  pending.add("temp-1", "s1")
  assert.equal(pending.discard("inexistente"), false)
  pending.associate("s1", "msg_um")
  assert.equal(pending.discard("temp-1"), false)
  assert.equal(pending.realIDFor("temp-1"), "msg_um")
  assert.deepEqual(pending.pending(), [])
})

test("PendingUserMessageIDs: clear esvazia a fila e as associações, mantendo a sessão", () => {
  const pending = new PendingUserMessageIDs()
  pending.setSession("s1")
  pending.add("temp-1", "s1")
  pending.associate("s1", "msg_um")
  pending.add("temp-2", "s1")
  pending.clear()
  assert.equal(pending.currentSessionID, "s1")
  assert.deepEqual(pending.pending(), [])
  assert.equal(pending.realIDFor("temp-1"), undefined)
  pending.add("temp-3", "s1")
  assert.deepEqual(pending.associate("s1", "msg_dois"), { tempID: "temp-3", messageID: "msg_dois" })
})

// ---------- editar um pedido anterior (T54) ----------

test("canEditUserMessage: mensagem normal com a conversa livre pode ser editada", () => {
  assert.equal(canEditUserMessage({ text: "cria o ficheiro", busy: false, hasPendingTempID: false }), true)
  assert.equal(canEditUserMessage({ text: "  com espaços  ", busy: false, hasPendingTempID: false }), true)
})

test("canEditUserMessage: ocupada, sem texto, slash ou pendente por associar recusam", () => {
  assert.equal(canEditUserMessage({ text: "olá", busy: true, hasPendingTempID: false }), false)
  assert.equal(canEditUserMessage({ text: "", busy: false, hasPendingTempID: false }), false)
  assert.equal(canEditUserMessage({ text: "   ", busy: false, hasPendingTempID: false }), false)
  assert.equal(canEditUserMessage({ text: undefined, busy: false, hasPendingTempID: false }), false)
  assert.equal(canEditUserMessage({ text: "/compact", busy: false, hasPendingTempID: false }), false)
  assert.equal(canEditUserMessage({ text: "/new sessão", busy: false, hasPendingTempID: false }), false)
  assert.equal(canEditUserMessage({ text: "olá", busy: false, hasPendingTempID: true }), false)
})

test("editPrefillText/editedTextToSend: pré-preenche o original e apara só as pontas", () => {
  assert.equal(editPrefillText("texto\ncom quebras"), "texto\ncom quebras")
  assert.equal(editPrefillText(undefined), "")
  assert.equal(editedTextToSend("  novo texto  "), "novo texto")
  assert.equal(editedTextToSend("linha1\n\nlinha2"), "linha1\n\nlinha2")
  assert.equal(editedTextToSend("   "), undefined)
  assert.equal(editedTextToSend(undefined), undefined)
})

test("reusableFileParts: só file-parts com mime/url reutilizáveis sobrevivem", () => {
  const raw = {
    parts: [
      { type: "text", text: "olá" },
      {
        id: "prt_1",
        sessionID: "ses_1",
        messageID: "msg_1",
        type: "file",
        mime: "image/png",
        filename: "captura.png",
        url: "data:image/png;base64,AAA",
      },
      { type: "file", mime: "text/plain", url: "file:///c:/tmp/a.txt" },
      { type: "file", mime: "", url: "data:image/png;base64,AAA" },
      { type: "file", mime: "image/png", url: "javascript:alert(1)" },
      { type: "file", mime: "image/png", url: "" },
      { type: "file", url: "data:image/png;base64,AAA" },
    ],
  }
  assert.deepEqual(reusableFileParts(raw), [
    { type: "file", mime: "image/png", filename: "captura.png", url: "data:image/png;base64,AAA" },
    { type: "file", mime: "text/plain", url: "file:///c:/tmp/a.txt" },
  ])
})

test("reusableFileParts: mensagem sem parts ou forma inesperada vale por vazia", () => {
  assert.deepEqual(reusableFileParts(undefined), [])
  assert.deepEqual(reusableFileParts(null), [])
  assert.deepEqual(reusableFileParts({}), [])
  assert.deepEqual(reusableFileParts({ parts: "não" }), [])
  assert.deepEqual(reusableFileParts("string"), [])
})

test("buildEditResendParts: imagens reutilizadas à frente, texto editado no fim", () => {
  const raw = {
    parts: [
      { type: "text", text: "original" },
      { type: "file", mime: "image/jpeg", filename: "foto.jpg", url: "data:image/jpeg;base64,BBB" },
    ],
  }
  assert.deepEqual(buildEditResendParts("texto editado", raw), [
    { type: "file", mime: "image/jpeg", filename: "foto.jpg", url: "data:image/jpeg;base64,BBB" },
    { type: "text", text: "texto editado" },
  ])
  // Sem imagens reutilizáveis (T51 não fundido / mensagem só de texto):
  // só o texto editado, como num envio normal.
  assert.deepEqual(buildEditResendParts("só texto", { parts: [{ type: "text", text: "x" }] }), [
    { type: "text", text: "só texto" },
  ])
  assert.deepEqual(buildEditResendParts("só texto", undefined), [{ type: "text", text: "só texto" }])
})

// ---------- checkpoint variants (T64) ----------

function fc(file: string, extra: Partial<FileChange> = {}): FileChange {
  // before non-empty by default: an empty before with non-empty after and no
  // deletions reads as "created" (see isCreatedFileChange), which is not the
  // plain modified fixture these verbs are tested with.
  return { file, before: "antes\n", after: "depois\n", patches: [], additions: 1, deletions: 1, ...extra }
}

const PATCH_A = "--- a/a.txt\n+++ b/a.txt\n@@ -1,1 +1,1 @@\n-old\n+new\n"
const PATCH_B = "--- a/a.txt\n+++ b/a.txt\n@@ -1,1 +1,1 @@\n-new\n+newer\n"
const PATCH_C = "--- /dev/null\n+++ b/novo.txt\n@@ -0,0 +1,1 @@\n+olá\n"

function rawWithDiffs(): unknown[] {
  return [
    { info: { id: "msg_1", role: "user", summary: { diffs: [{ file: "a.txt", patch: PATCH_A, additions: 1, deletions: 1, status: "modified" }] } }, parts: [] },
    { info: { id: "msg_2", role: "assistant" }, parts: [] },
    { info: { id: "msg_3", role: "user", summary: { diffs: [{ file: "a.txt", patch: PATCH_B, additions: 1, deletions: 1, status: "modified" }, { file: "novo.txt", patch: PATCH_C, additions: 1, deletions: 0, status: "added" }] } }, parts: [] },
    { info: { id: "msg_4", role: "assistant", summary: { diffs: [{ file: "b.txt", patch: PATCH_A, additions: 1, deletions: 0 }] } }, parts: [] },
  ]
}

test("isCheckpointVariant: aceita as quatro variantes e recusa o resto", () => {
  assert.equal(isCheckpointVariant("codeAndConversation"), true)
  assert.equal(isCheckpointVariant("conversationOnly"), true)
  assert.equal(isCheckpointVariant("codeOnly"), true)
  assert.equal(isCheckpointVariant("summarizeFromHere"), true)
  assert.equal(isCheckpointVariant("revert"), false)
  assert.equal(isCheckpointVariant(""), false)
  assert.equal(isCheckpointVariant(undefined), false)
  assert.equal(isCheckpointVariant(null), false)
  assert.equal(isCheckpointVariant(42), false)
})

test("checkpointMenuModel: ordem, rótulos e descrições fixos (T64)", () => {
  const model = checkpointMenuModel({ busy: false, hasCodeChanges: true, hasServerID: true })
  assert.deepEqual(
    model.map((i) => i.variant),
    ["codeAndConversation", "conversationOnly", "codeOnly", "summarizeFromHere"],
  )
  assert.deepEqual(
    model.map((i) => i.label),
    ["Código e conversa", "Só a conversa", "Só o código", "Resumir a partir daqui"],
  )
  assert.ok(model.every((i) => i.enabled && i.disabledReason === undefined))
})

test("checkpointMenuModel: busy desliga tudo com o motivo de ocupado", () => {
  const model = checkpointMenuModel({ busy: true, hasCodeChanges: true, hasServerID: true })
  assert.ok(model.every((i) => !i.enabled && i.disabledReason === "Espera que o agente termine ou para-o primeiro."))
})

test("checkpointMenuModel: sem id do servidor desliga tudo; sem código desliga só 'Só o código'", () => {
  const noID = checkpointMenuModel({ busy: false, hasCodeChanges: true, hasServerID: false })
  assert.ok(noID.every((i) => !i.enabled && (i.disabledReason ?? "").includes("id do servidor")))

  const noCode = checkpointMenuModel({ busy: false, hasCodeChanges: false, hasServerID: true })
  const byVariant = new Map(noCode.map((i) => [i.variant, i]))
  assert.equal(byVariant.get("codeAndConversation")?.enabled, true)
  assert.equal(byVariant.get("conversationOnly")?.enabled, true)
  assert.equal(byVariant.get("summarizeFromHere")?.enabled, true)
  assert.equal(byVariant.get("codeOnly")?.enabled, false)
  assert.ok((byVariant.get("codeOnly")?.disabledReason ?? "").includes("alteração"))
})

test("perMessageFileChanges: lê summary.diffs por mensagem, na ordem da sessão", () => {
  const per = perMessageFileChanges(rawWithDiffs())
  assert.deepEqual(per.map((m) => m.id), ["msg_1", "msg_2", "msg_3", "msg_4"])
  assert.deepEqual(per.map((m) => m.role), ["user", "assistant", "user", "assistant"])
  assert.equal(per[0].changes[0].file, "a.txt")
  assert.deepEqual(per[0].changes[0].patches, [PATCH_A])
  assert.equal(per[2].changes.length, 2)
  assert.equal(per[3].changes[0].file, "b.txt")
  // Mensagem só de texto: sem alterações, sem rebentar.
  assert.deepEqual(per[1].changes, [])
})

test("perMessageFileChanges: formas inesperadas valem por vazio", () => {
  assert.deepEqual(perMessageFileChanges(undefined), [])
  assert.deepEqual(perMessageFileChanges(null), [])
  assert.deepEqual(perMessageFileChanges("não"), [])
  assert.deepEqual(perMessageFileChanges({}), [])
  const per = perMessageFileChanges([
    null,
    "texto",
    { info: { id: "msg_1", role: "user", summary: { diffs: "não-lista" } } },
    { info: { id: "msg_2", role: "user", summary: { diffs: [{}, { file: "" }, { file: "ok.txt", additions: -3, deletions: "x" }] } } },
  ])
  assert.equal(per.length, 4)
  assert.deepEqual(per[2].changes, [])
  assert.equal(per[3].changes.length, 1)
  assert.equal(per[3].changes[0].file, "ok.txt")
  assert.equal(per[3].changes[0].additions, 0)
  assert.equal(per[3].changes[0].deletions, 0)
})

test("collectCodeChangesFromMessage: junta a mensagem-alvo e as seguintes, por ficheiro e por ordem", () => {
  const per = perMessageFileChanges(rawWithDiffs())
  const from3 = collectCodeChangesFromMessage(per, "msg_3")
  assert.ok(from3)
  // a.txt (patch B) e novo.txt da msg_3, mais b.txt da msg_4.
  assert.deepEqual(from3.map((c) => c.file), ["a.txt", "novo.txt", "b.txt"])
  assert.deepEqual(from3[0].patches, [PATCH_B])

  const from1 = collectCodeChangesFromMessage(per, "msg_1")
  assert.ok(from1)
  // a.txt aparece duas vezes (msg_1 e msg_3): um só grupo, patches por ordem.
  assert.deepEqual(from1.map((c) => c.file), ["a.txt", "novo.txt", "b.txt"])
  assert.deepEqual(from1[0].patches, [PATCH_A, PATCH_B])
})

test("collectCodeChangesFromMessage: alvo desconhecido, de assistente ou sem código", () => {
  const per = perMessageFileChanges(rawWithDiffs())
  assert.equal(collectCodeChangesFromMessage(per, "msg_inexistente"), undefined)
  assert.equal(collectCodeChangesFromMessage(per, "msg_2"), undefined) // assistente, não utilizador
  assert.equal(collectCodeChangesFromMessage(per, ""), undefined)
  assert.equal(collectCodeChangesFromMessage(per, "   "), undefined)

  const semCodigo = perMessageFileChanges([
    { info: { id: "msg_1", role: "user" }, parts: [] },
  ])
  assert.deepEqual(collectCodeChangesFromMessage(semCodigo, "msg_1"), [])
  assert.equal(hasCodeChangesFromMessage(semCodigo, "msg_1"), false)
  assert.equal(hasCodeChangesFromMessage(per, "msg_1"), true)
  assert.equal(hasCodeChangesFromMessage(per, "msg_inexistente"), false)
})

test("checkpointChangeVerb: criado/modificado/apagado pelo status e pelo patch", () => {
  assert.equal(checkpointChangeVerb(fc("novo.txt", { status: "added" })), "criado")
  assert.equal(checkpointChangeVerb(fc("novo.txt", { patches: [PATCH_C] })), "criado")
  assert.equal(checkpointChangeVerb(fc("a.txt", { status: "modified" })), "modificado")
  assert.equal(checkpointChangeVerb(fc("velho.txt", { status: "deleted" })), "apagado")
  assert.equal(checkpointChangeVerb(fc("a.txt")), "modificado")
})

test("buildCodeOnlyConfirmMessage: lista ficheiros com verbo e avisa dos editados à mão", () => {
  const msg = buildCodeOnlyConfirmMessage([
    fc("a.txt", { status: "modified" }),
    fc("novo.txt", { status: "added" }),
    fc("velho.txt", { status: "deleted" }),
  ])
  assert.ok(msg.includes("3 ficheiro(s)"))
  assert.ok(msg.includes("• a.txt (modificado)"))
  assert.ok(msg.includes("• novo.txt (criado)"))
  assert.ok(msg.includes("• velho.txt (apagado)"))
  assert.ok(msg.includes("alterados à mão"))
  assert.ok(msg.includes("A conversa fica como está"))
})

test("filesChangedBeforeMessage: only files touched before the target user message", () => {
  const ch = (file: string) => ({ file, before: "", after: "", patches: [], additions: 1, deletions: 0 })
  const per = [
    { id: "msg_1", role: "user", changes: [ch("a.ts")] },
    { id: "msg_2", role: "assistant", changes: [] },
    { id: "msg_3", role: "user", changes: [ch("b.ts"), ch("a.ts")] },
  ]
  assert.deepEqual([...filesChangedBeforeMessage(per, "msg_3")], ["a.ts"])
  assert.equal(filesChangedBeforeMessage(per, "msg_1").size, 0)
  assert.equal(filesChangedBeforeMessage(per, "msg_x").size, 0)
  // An assistant id is not a checkpoint.
  assert.equal(filesChangedBeforeMessage(per, "msg_2").size, 0)
})
