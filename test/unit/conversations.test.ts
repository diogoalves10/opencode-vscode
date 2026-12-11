import assert from "node:assert/strict"
import { describe, test } from "node:test"
import {
  ConversationRegistry,
  eventSessionID,
  panelTitle,
  parsePanelState,
  routeEvent,
  type ConversationSnapshot,
} from "../../src/core/conversations.ts"

describe("ConversationRegistry", () => {
  test("claim dá a sessão a um controlador e ownerOf encontra-a", () => {
    const r = new ConversationRegistry()
    assert.equal(r.register("sidebar"), true)
    assert.equal(r.claim("sidebar", "ses_a"), true)
    assert.equal(r.ownerOf("ses_a"), "sidebar")
    assert.equal(r.controllerForSession("ses_a"), "sidebar")
    assert.equal(r.sessionOf("sidebar"), "ses_a")
  })

  test("dupla propriedade é recusada sem mudar nada", () => {
    const r = new ConversationRegistry()
    r.register("sidebar")
    r.register("panel-1")
    assert.equal(r.claim("sidebar", "ses_a"), true)
    assert.equal(r.claim("panel-1", "ses_a"), false)
    assert.equal(r.ownerOf("ses_a"), "sidebar")
    assert.equal(r.sessionOf("panel-1"), undefined)
  })

  test("reclamar outra sessão liberta a anterior; reclamar a mesma é no-op", () => {
    const r = new ConversationRegistry()
    r.register("sidebar")
    r.claim("sidebar", "ses_a")
    assert.equal(r.claim("sidebar", "ses_a"), true)
    assert.equal(r.claim("sidebar", "ses_b"), true)
    assert.equal(r.ownerOf("ses_a"), undefined)
    assert.equal(r.ownerOf("ses_b"), "sidebar")
  })

  test("transferir move a sidebar para um separador sem dupla posse", () => {
    const r = new ConversationRegistry()
    r.register("sidebar")
    r.register("panel-1")
    r.claim("sidebar", "ses_a")
    r.claim("panel-1", "ses_b")
    const from = r.transfer("ses_a", "panel-1")
    assert.equal(from, "sidebar")
    assert.equal(r.ownerOf("ses_a"), "panel-1")
    assert.equal(r.sessionOf("sidebar"), undefined)
    assert.equal(r.ownerOf("ses_b"), undefined)
    // E a sidebar pode logo reclamar uma sessão nova sua.
    assert.equal(r.claim("sidebar", "ses_c"), true)
    assert.equal(r.ownerOf("ses_a"), "panel-1")
    assert.equal(r.ownerOf("ses_c"), "sidebar")
  })

  test("transferir para controlador desconhecido não muda a propriedade", () => {
    const r = new ConversationRegistry()
    r.register("sidebar")
    r.claim("sidebar", "ses_a")
    assert.equal(r.transfer("ses_a", "fantasma"), undefined)
    assert.equal(r.ownerOf("ses_a"), "sidebar")
  })

  test("unregister liberta a sessão para outro controlador a reclamar", () => {
    const r = new ConversationRegistry()
    r.register("sidebar")
    r.register("panel-1")
    r.claim("panel-1", "ses_a")
    assert.equal(r.unregister("panel-1"), "ses_a")
    assert.equal(r.ownerOf("ses_a"), undefined)
    assert.equal(r.has("panel-1"), false)
    assert.equal(r.claim("sidebar", "ses_a"), true)
  })

  test("ids vazios ou não registados nunca ganham sessão", () => {
    const r = new ConversationRegistry()
    assert.equal(r.register(""), false)
    assert.equal(r.register("sidebar"), true)
    assert.equal(r.register("sidebar"), false)
    assert.equal(r.claim("sidebar", ""), false)
    assert.equal(r.claim("fantasma", "ses_a"), false)
    assert.equal(r.ownerOf(""), undefined)
    assert.equal(r.size, 1)
  })
})

describe("routeEvent", () => {
  const controllers: ConversationSnapshot[] = [
    { id: "sidebar", sessionID: "ses_a", busy: true, pendingPermissionIDs: ["perm_1"] },
    { id: "panel-1", sessionID: "ses_b", busy: false },
    { id: "panel-2", sessionID: "ses_c", busy: true },
  ]

  test("evento com sessão só vai ao dono dela", () => {
    assert.deepEqual(routeEvent({ kind: "part", sessionID: "ses_b" }, controllers), ["panel-1"])
    assert.deepEqual(routeEvent({ kind: "status", sessionID: "ses_a", }, controllers), ["sidebar"])
    assert.deepEqual(routeEvent({ kind: "part", sessionID: "ses_z" }, controllers), [])
  })

  test("permissão nova usa a sessão dentro do pedido", () => {
    const ev = { kind: "permission", request: { sessionID: "ses_c" } }
    assert.equal(eventSessionID(ev), "ses_c")
    assert.deepEqual(routeEvent(ev, controllers), ["panel-2"])
  })

  test("pergunta nova usa a sessão dentro do pedido", () => {
    const ev = { kind: "question", request: { sessionID: "ses_b" } }
    assert.equal(eventSessionID(ev), "ses_b")
    assert.deepEqual(routeEvent(ev, controllers), ["panel-1"])
  })

  test("questionResolved de um subagente vai a quem tem a pergunta aberta", () => {
    const withQuestion: ConversationSnapshot[] = [
      ...controllers.slice(0, 2),
      { id: "panel-2", sessionID: "ses_c", busy: true, pendingQuestionIDs: ["que_1"] },
    ]
    assert.deepEqual(
      routeEvent({ kind: "questionResolved", sessionID: "ses_child", questionID: "que_1" }, withQuestion),
      ["panel-2"],
    )
    // Do dono da sessão: vai ao dono, como qualquer evento com sessão.
    assert.deepEqual(
      routeEvent({ kind: "questionResolved", sessionID: "ses_a", questionID: "que_9" }, withQuestion),
      ["sidebar"],
    )
    // Sem ninguém com ela aberta: ninguém recebe (nem os ocupados).
    assert.deepEqual(
      routeEvent({ kind: "questionResolved", sessionID: "ses_child", questionID: "que_9" }, withQuestion),
      [],
    )
  })

  test("permissionResolved sem sessão vai a quem tem o pedido pendente", () => {
    assert.deepEqual(
      routeEvent({ kind: "permissionResolved", permissionID: "perm_1" }, controllers),
      ["sidebar"],
    )
  })

  test("sem sessão nem pedido, vale a regra antiga: só quem está ocupado", () => {
    assert.deepEqual(routeEvent({ kind: "error" }, controllers), ["sidebar", "panel-2"])
    assert.deepEqual(
      routeEvent({ kind: "permissionResolved", permissionID: "perm_x" }, controllers),
      ["sidebar", "panel-2"],
    )
  })
})

describe("parsePanelState / panelTitle", () => {
  test("aceita o estado do webview e limpa o resto", () => {
    assert.deepEqual(
      parsePanelState({ sessionID: " ses_a ", model: "gateway/x", agent: "plan", lixo: 1 }),
      { sessionID: "ses_a", model: "gateway/x", agent: "plan" },
    )
    assert.deepEqual(parsePanelState(null), {})
    assert.deepEqual(parsePanelState("ses_a"), {})
    assert.deepEqual(parsePanelState({ sessionID: 42, model: "" }), {})
  })

  test("título do separador nunca expõe o id cru", () => {
    assert.equal(panelTitle("Corrigir o login", "ses_a"), "OpenCode: Corrigir o login")
    assert.equal(panelTitle(undefined, "ses_a"), "OpenCode: sessão")
    assert.equal(panelTitle("  "), "OpenCode: nova conversa")
    assert.equal(panelTitle(undefined), "OpenCode: nova conversa")
  })
})
