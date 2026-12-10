import assert from "node:assert/strict"
import { test } from "node:test"
import { InheritedGrants, SessionAncestry, wildcardMatch } from "../../src/core/subagentPermissions.ts"

test("SessionAncestry: antepassados e descendência", () => {
  const a = new SessionAncestry()
  a.link("neto", "filho")
  a.link("filho", "raiz")
  assert.deepEqual(a.ancestors("neto"), ["filho", "raiz"])
  assert.equal(a.isDescendantOf("neto", "raiz"), true)
  assert.equal(a.isDescendantOf("filho", "raiz"), true)
  assert.equal(a.isDescendantOf("raiz", "raiz"), false)
  assert.equal(a.isDescendantOf("raiz", "neto"), false)
  assert.equal(a.isDescendantOf("outro", "raiz"), false)
  assert.equal(a.isDescendantOf("neto", undefined), false)
})

test("SessionAncestry: ciclos e auto-ligações não prendem", () => {
  const a = new SessionAncestry()
  a.link("x", "x")
  assert.deepEqual(a.ancestors("x"), [])
  a.link("a", "b")
  a.link("b", "a")
  assert.deepEqual(a.ancestors("a"), ["b"])
  assert.equal(a.isDescendantOf("a", "c"), false)
})

test("wildcardMatch: * e ?, barras e caixa do Windows", () => {
  assert.equal(wildcardMatch("C:/dev/skills/*", "C:\\dev\\skills\\a\\SKILL.md"), true)
  assert.equal(wildcardMatch("c:\\DEV\\skills\\*", "C:/dev/skills/b/*"), true)
  assert.equal(wildcardMatch("C:/dev/skills/*", "C:/dev/outra/a"), false)
  assert.equal(wildcardMatch("git status*", "git status --short"), true)
  assert.equal(wildcardMatch("ls ?", "ls a"), true)
  assert.equal(wildcardMatch("a.b", "aXb"), false)
  assert.equal(wildcardMatch("(x)+[y]", "(x)+[y]"), true)
})

test("InheritedGrants: um 'sempre' no pai cobre pedidos equivalentes dos subagentes", () => {
  const g = new InheritedGrants()
  g.grant("raiz", "external_directory", ["C:\\dev\\claude-skills\\*"])
  assert.equal(g.matches("raiz", "external_directory", ["C:\\dev\\claude-skills\\skills\\a\\*"]), true)
  assert.equal(g.matches("raiz", "EXTERNAL_DIRECTORY", ["c:/dev/claude-skills/b/*"]), true)
  // Outra pasta, outro tipo, outra conversa: pergunta.
  assert.equal(g.matches("raiz", "external_directory", ["C:\\outra\\*"]), false)
  assert.equal(g.matches("raiz", "bash", ["C:\\dev\\claude-skills\\*"]), false)
  assert.equal(g.matches("outra", "external_directory", ["C:\\dev\\claude-skills\\x"]), false)
  assert.equal(g.matches(undefined, "external_directory", ["C:\\dev\\claude-skills\\x"]), false)
})

test("InheritedGrants: todos os padrões do pedido têm de caber", () => {
  const g = new InheritedGrants()
  g.grant("r", "bash", ["npm test*"])
  assert.equal(g.matches("r", "bash", ["npm test", "npm test -- --watch"]), true)
  assert.equal(g.matches("r", "bash", ["npm test", "rm -rf /"]), false)
})

test("InheritedGrants: 'sempre' sem padrões cobre o tipo; pedido sem padrões só cabe nesse", () => {
  const g = new InheritedGrants()
  g.grant("r", "webfetch", [])
  assert.equal(g.matches("r", "webfetch", ["https://a"]), true)
  assert.equal(g.matches("r", "webfetch"), true)
  const h = new InheritedGrants()
  h.grant("r", "edit", ["src/*"])
  assert.equal(h.matches("r", "edit"), false)
  h.clear("r")
  assert.equal(h.matches("r", "edit", ["src/a.ts"]), false)
})

// ---------- encaminhamento e pendentes de subagentes ----------
import { routeEvent } from "../../src/core/conversations.ts"
import { PendingPermissions, validatePermissionReply } from "../../src/core/permissions.ts"

test("routeEvent: resolução de um pedido de subagente vai a quem o tem pendente", () => {
  const controllers = [
    { id: "sidebar", sessionID: "raiz", busy: true, pendingPermissionIDs: ["per_filho"] },
    { id: "tab", sessionID: "outra", busy: true, pendingPermissionIDs: [] },
  ]
  assert.deepEqual(
    routeEvent({ kind: "permissionResolved", sessionID: "filha", permissionID: "per_filho" }, controllers),
    ["sidebar"],
  )
  // Outros eventos de uma sessão sem dono continuam a não ir a ninguém.
  assert.deepEqual(routeEvent({ kind: "status", sessionID: "filha" }, controllers), [])
})

test("PendingPermissions: guarda pedidos de subagentes e devolve-os pela conversa", () => {
  const p = new PendingPermissions()
  p.setSession("raiz")
  p.add({ id: "a", sessionID: "filha", type: "read", title: "x" })
  assert.equal(p.get("a"), undefined)
  p.add({ id: "b", sessionID: "filha", type: "read", title: "x", subagent: "batch A" }, true)
  assert.equal(p.get("b")?.subagent, "batch A")
  assert.deepEqual(p.forSession("raiz").map((r) => r.id), ["b"])
  p.resolve("b")
  assert.equal(p.get("b"), undefined)
})

test("validatePermissionReply: aceita a sessão de um subagente da conversa ativa", () => {
  const base = { activeSessionID: "raiz", hasBridge: true, sessionID: "filha", permissionID: "p" }
  assert.ok(validatePermissionReply(base))
  assert.equal(validatePermissionReply({ ...base, fromSubagent: true }), undefined)
})
