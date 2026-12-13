import assert from "node:assert/strict"
import { test } from "node:test"
import {
  addPendingDeleteIDs,
  cleanPendingDeleteIDs,
  deletablePendingIDs,
  excludeIds,
  isSessionGoneError,
  removePendingDeleteIDs,
  shouldDeleteQuickSession,
} from "../../src/core/quickChat.ts"

// ---------- cleanPendingDeleteIDs ----------

test("cleanPendingDeleteIDs: só ids válidos, sem duplicados", () => {
  assert.deepEqual(cleanPendingDeleteIDs(["s1", " s2 ", "s1", "", 42, null]), ["s1", "s2"])
  assert.deepEqual(cleanPendingDeleteIDs(undefined), [])
  assert.deepEqual(cleanPendingDeleteIDs("s1"), [])
  assert.deepEqual(cleanPendingDeleteIDs([]), [])
})

// ---------- add/remove ----------

test("addPendingDeleteIDs: junta sem duplicar e mantém a ordem", () => {
  assert.deepEqual(addPendingDeleteIDs(["s1"], ["s2", "s1", "s3"]), ["s1", "s2", "s3"])
  assert.deepEqual(addPendingDeleteIDs([], []), [])
})

test("removePendingDeleteIDs: tira os indicados", () => {
  const pending = ["s1", "s2", "s3"]
  assert.deepEqual(removePendingDeleteIDs(pending, ["s2"]), ["s1", "s3"])
  assert.deepEqual(removePendingDeleteIDs(pending, []), pending)
})

// ---------- deletablePendingIDs ----------

test("deletablePendingIDs: nunca apaga um id aberto noutra conversa", () => {
  const pending = ["s1", "s2", "s3"]
  const owners = new Map([["s2", "sidebar"]])
  assert.deepEqual(deletablePendingIDs(pending, owners), ["s1", "s3"])
  assert.deepEqual(deletablePendingIDs(pending, () => "panel-1"), [])
  assert.deepEqual(deletablePendingIDs(pending, new Map()), pending)
})

// ---------- shouldDeleteQuickSession ----------

test("shouldDeleteQuickSession: só a sessão criada pela quick chat, e nunca após Manter", () => {
  const created = new Set(["s1", "s2"])
  assert.equal(shouldDeleteQuickSession({ createdByQuickChat: created, sessionID: "s1", kept: false }), true)
  assert.equal(shouldDeleteQuickSession({ createdByQuickChat: created, sessionID: "s9", kept: false }), false)
  assert.equal(shouldDeleteQuickSession({ createdByQuickChat: created, sessionID: "s1", kept: true }), false)
  assert.equal(shouldDeleteQuickSession({ createdByQuickChat: created, sessionID: undefined, kept: false }), false)
  assert.equal(shouldDeleteQuickSession({ createdByQuickChat: created, sessionID: "  ", kept: false }), false)
})

// ---------- excludeIds (prune: efémeras fora da lista antes do cálculo) ----------

test("excludeIds: tira as efémeras da lista; sem efémeras devolve cópia igual", () => {
  const sessions = [{ id: "s1" }, { id: "s2" }, { id: "e1" }, { id: "e2" }]
  assert.deepEqual(excludeIds(sessions, ["e1", "e2"]), [{ id: "s1" }, { id: "s2" }])
  assert.deepEqual(excludeIds(sessions, []), sessions)
  assert.deepEqual(excludeIds(sessions, new Set(["s1"])), [{ id: "s2" }, { id: "e1" }, { id: "e2" }])
})

// ---------- isSessionGoneError (404) ----------

test("isSessionGoneError: 404/Not Found contam; outros erros não", () => {
  assert.equal(isSessionGoneError(new Error("404 Not Found")), true)
  assert.equal(isSessionGoneError(new Error("Session not found: ses_1")), true)
  assert.equal(isSessionGoneError("HTTP 404"), true)
  assert.equal(isSessionGoneError(new Error("sessão não encontrada")), true)
  assert.equal(isSessionGoneError(new Error("Connection refused")), false)
  assert.equal(isSessionGoneError(new Error("500 Internal Server Error")), false)
  assert.equal(isSessionGoneError(undefined), false)
  assert.equal(isSessionGoneError({}), false)
})
