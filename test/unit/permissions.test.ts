import assert from "node:assert/strict"
import { test } from "node:test"
import { PendingPermissions } from "../../src/core/permissions.ts"
import type { PermissionRequest } from "../../src/protocol.ts"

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
