import assert from "node:assert/strict"
import { test } from "node:test"
import {
  agentAfterModeChange,
  autoReply,
  isPermissionMode,
  nextPermissionMode,
  PERMISSION_MODES,
  permissionModeLabel,
  PendingPermissions,
  validatePermissionReply,
} from "../../src/core/permissions.ts"
import type { PermissionMode, PermissionRequest } from "../../src/protocol.ts"

function req(id: string, sessionID = "s1", title = `Pedido ${id}`): PermissionRequest {
  return { id, sessionID, type: "edit", title }
}

// ---------- acrescentar ----------

test("PendingPermissions: acrescentar guarda o pedido para a sua sessão", () => {
  const pending = new PendingPermissions()
  pending.setSession("s1")
  const r = req("perm1")
  pending.add(r)
  assert.deepEqual(pending.forSession("s1"), [r])
})

test("PendingPermissions: acrescentar vários mantém a ordem de chegada", () => {
  const pending = new PendingPermissions()
  pending.setSession("s1")
  const [a, b, c] = [req("p1"), req("p2"), req("p3")]
  pending.add(a)
  pending.add(b)
  pending.add(c)
  assert.deepEqual(pending.forSession("s1"), [a, b, c])
})

test("PendingPermissions: acrescentar com o mesmo id substitui, não duplica", () => {
  const pending = new PendingPermissions()
  pending.setSession("s1")
  pending.add(req("p1", "s1", "antes"))
  pending.add(req("p2"))
  pending.add(req("p1", "s1", "depois"))
  const list = pending.forSession("s1")
  assert.equal(list.length, 2)
  assert.equal(list[0].title, "depois")
})

test("PendingPermissions: acrescentar pedido de outra sessão é ignorado", () => {
  const pending = new PendingPermissions()
  pending.setSession("s1")
  pending.add(req("p1", "s2"))
  assert.deepEqual(pending.forSession("s1"), [])
  assert.deepEqual(pending.forSession("s2"), [])
})

test("PendingPermissions: sem sessão conhecida, o primeiro pedido fixa a sessão", () => {
  const pending = new PendingPermissions()
  pending.add(req("p1", "s9"))
  pending.add(req("p2", "outra"))
  assert.deepEqual(
    pending.forSession("s9").map((r) => r.id),
    ["p1"],
  )
})

// ---------- resolver ----------

test("PendingPermissions: resolver tira só o pedido indicado", () => {
  const pending = new PendingPermissions()
  pending.setSession("s1")
  pending.add(req("p1"))
  pending.add(req("p2"))
  pending.resolve("p1")
  assert.deepEqual(
    pending.forSession("s1").map((r) => r.id),
    ["p2"],
  )
  pending.resolve("p2")
  assert.deepEqual(pending.forSession("s1"), [])
})

test("PendingPermissions: resolver id desconhecido ou já resolvido não faz nada", () => {
  const pending = new PendingPermissions()
  pending.setSession("s1")
  pending.add(req("p1"))
  pending.resolve("inexistente")
  pending.resolve("p1")
  pending.resolve("p1")
  assert.deepEqual(pending.forSession("s1"), [])
})

// ---------- trocar de sessão ----------

test("PendingPermissions: trocar de sessão descarta as pendentes da anterior", () => {
  const pending = new PendingPermissions()
  pending.setSession("s1")
  pending.add(req("p1", "s1"))
  pending.setSession("s2")
  assert.deepEqual(pending.forSession("s1"), [])
  assert.deepEqual(pending.forSession("s2"), [])
  pending.add(req("p2", "s2"))
  assert.deepEqual(
    pending.forSession("s2").map((r) => r.id),
    ["p2"],
  )
})

test("PendingPermissions: repetir a mesma sessão mantém as pendentes", () => {
  const pending = new PendingPermissions()
  pending.setSession("s1")
  pending.add(req("p1"))
  pending.setSession("s1")
  assert.deepEqual(
    pending.forSession("s1").map((r) => r.id),
    ["p1"],
  )
})

test("PendingPermissions: trocar para nenhuma sessão limpa e o próximo pedido fixa a nova", () => {
  const pending = new PendingPermissions()
  pending.setSession("s1")
  pending.add(req("p1", "s1"))
  pending.setSession(undefined)
  assert.deepEqual(pending.forSession("s1"), [])
  pending.add(req("p2", "s3"))
  assert.deepEqual(
    pending.forSession("s3").map((r) => r.id),
    ["p2"],
  )
})

// ---------- repor ----------

test("PendingPermissions: repor devolve as pendentes dessa sessão, por ordem", () => {
  const pending = new PendingPermissions()
  pending.setSession("s1")
  assert.deepEqual(pending.forSession("s1"), [])
  pending.add(req("p2"))
  pending.add(req("p1"))
  assert.deepEqual(
    pending.forSession("s1").map((r) => r.id),
    ["p2", "p1"],
  )
  assert.deepEqual(pending.forSession("s2"), [])
})

test("PendingPermissions: repor devolve uma cópia (mexer na lista não mexe no mapa)", () => {
  const pending = new PendingPermissions()
  pending.setSession("s1")
  pending.add(req("p1"))
  pending.add(req("p2"))
  const list = pending.forSession("s1")
  list.pop()
  list.push(req("px"))
  assert.deepEqual(
    pending.forSession("s1").map((r) => r.id),
    ["p1", "p2"],
  )
})

// ---------- validatePermissionReply (T33) ----------

test("validatePermissionReply: ligação e sessão activa batem — pode responder", () => {
  assert.equal(
    validatePermissionReply({ activeSessionID: "s1", hasBridge: true, sessionID: "s1", permissionID: "p1" }),
    undefined,
  )
})

test("validatePermissionReply: sem bridge falha com mensagem (o cartão deve reactivar)", () => {
  const msg = validatePermissionReply({
    activeSessionID: "s1",
    hasBridge: false,
    sessionID: "s1",
    permissionID: "p1",
  })
  assert.match(msg ?? "", /Não há ligação ao servidor/)
})

test("validatePermissionReply: sessão diferente da activa (ou nenhuma) falha", () => {
  assert.match(
    validatePermissionReply({ activeSessionID: "s2", hasBridge: true, sessionID: "s1", permissionID: "p1" }) ?? "",
    /outra sessão/,
  )
  assert.match(
    validatePermissionReply({ activeSessionID: undefined, hasBridge: true, sessionID: "s1", permissionID: "p1" }) ??
      "",
    /outra sessão/,
  )
})

test("validatePermissionReply: ids vazios ou não-texto são inválidos", () => {
  for (const bad of [
    { sessionID: "", permissionID: "p1" },
    { sessionID: "s1", permissionID: "" },
    { sessionID: "  ", permissionID: "p1" },
    { sessionID: undefined, permissionID: "p1" },
    { sessionID: "s1", permissionID: 42 },
  ]) {
    assert.match(
      validatePermissionReply({ activeSessionID: "s1", hasBridge: true, ...bad }) ?? "",
      /inválido/,
    )
  }
})

// ---------- autoReply (T14) ----------

test("autoReply: acceptEdits aprova edit com always", () => {
  assert.equal(autoReply("acceptEdits", "edit"), "always")
})

test("autoReply: bash nunca é aprovado automaticamente, nem em acceptEdits", () => {
  for (const mode of PERMISSION_MODES) assert.equal(autoReply(mode, "bash"), undefined)
})

test("autoReply: ask e plan perguntam sempre (edit incluído)", () => {
  assert.equal(autoReply("ask", "edit"), undefined)
  assert.equal(autoReply("plan", "edit"), undefined)
})

test("autoReply: acceptEdits só aprova edit (outros tipos perguntam)", () => {
  for (const type of ["webfetch", "external_directory", "doom_loop", "permission", ""]) {
    assert.equal(autoReply("acceptEdits", type), undefined)
  }
})

test("autoReply: o tipo é comparado sem caixa nem espaços", () => {
  assert.equal(autoReply("acceptEdits", "EDIT"), "always")
  assert.equal(autoReply("acceptEdits", " Edit "), "always")
  assert.equal(autoReply("acceptEdits", "EditFile"), undefined)
})

test("autoReply: modo desconhecido em runtime pergunta sempre", () => {
  assert.equal(autoReply("sempre" as PermissionMode, "edit"), undefined)
  assert.equal(autoReply(undefined as unknown as PermissionMode, "edit"), undefined)
})

// ---------- ciclo e rótulos (T14) ----------

test("nextPermissionMode: cicla ask -> acceptEdits -> auto -> plan -> ask (Shift+Tab)", () => {
  assert.equal(nextPermissionMode("ask"), "acceptEdits")
  assert.equal(nextPermissionMode("acceptEdits"), "auto")
  assert.equal(nextPermissionMode("auto"), "plan")
  assert.equal(nextPermissionMode("plan"), "ask")
})

test("nextPermissionMode: valor desconhecido cai em ask (o modo de hoje)", () => {
  assert.equal(nextPermissionMode(undefined), "ask")
  assert.equal(nextPermissionMode(""), "ask")
  assert.equal(nextPermissionMode("sempre"), "ask")
})

test("isPermissionMode: só os quatro modos do contrato", () => {
  assert.equal(isPermissionMode("ask"), true)
  assert.equal(isPermissionMode("acceptEdits"), true)
  assert.equal(isPermissionMode("auto"), true)
  assert.equal(isPermissionMode("plan"), true)
  assert.equal(isPermissionMode("Ask"), false)
  assert.equal(isPermissionMode("always"), false)
  assert.equal(isPermissionMode(undefined), false)
})

test("permissionModeLabel: rótulos em português do seletor", () => {
  assert.equal(permissionModeLabel("ask"), "Perguntar")
  assert.equal(permissionModeLabel("acceptEdits"), "Aceitar edições")
  assert.equal(permissionModeLabel("auto"), "Automático")
  assert.equal(permissionModeLabel("plan"), "Plan")
})

// ---------- agente depois da troca de modo (T14) ----------

test("agentAfterModeChange: entrar em plan põe o agente plan", () => {
  assert.equal(agentAfterModeChange("ask", "plan", "build"), "plan")
  assert.equal(agentAfterModeChange("plan", "plan", "build"), "plan")
})

test("agentAfterModeChange: sair de plan volta ao agente build", () => {
  assert.equal(agentAfterModeChange("plan", "ask", "plan"), "build")
  assert.equal(agentAfterModeChange("plan", "acceptEdits", "plan"), "build")
  assert.equal(agentAfterModeChange("plan", "auto", "plan"), "build")
})

test("agentAfterModeChange: entre ask e acceptEdits o agente mantém-se", () => {
  assert.equal(agentAfterModeChange("ask", "acceptEdits", "build"), "build")
  assert.equal(agentAfterModeChange("ask", "acceptEdits", "plan"), "plan")
  assert.equal(agentAfterModeChange("acceptEdits", "ask", "build"), "build")
})
