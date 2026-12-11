import assert from "node:assert/strict"
import { test } from "node:test"
import {
  buildEditResendParts,
  canEditUserMessage,
  editedTextToSend,
  editPrefillText,
  PendingUserMessageIDs,
  reusableFileParts,
} from "../../src/core/checkpoints.ts"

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
