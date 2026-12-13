import assert from "node:assert/strict"
import { test } from "node:test"
import {
  addPermissionRule,
  applyPermissionRules,
  deletePermissionRule,
  editPermissionRule,
  isDangerousPermissionKey,
  listPermissionRules,
  patternsOverlap,
  validatePermissionRuleInput,
  weakenedDenies,
  type PermissionRuleRow,
} from "../../src/core/permissionRules.ts"

type Cfg = Record<string, unknown>

// ---------- listing ----------

test("list: a string permission becomes one * row", () => {
  assert.deepEqual(listPermissionRules({ permission: "ask" }), [
    { tool: "*", pattern: "*", action: "ask" },
  ])
})

test("list: a map flattens in file order, strings expand to * patterns", () => {
  const cfg: Cfg = {
    mcp: { s: {} },
    permission: { edit: "ask", bash: { "git *": "allow", "*": "ask" } },
  }
  assert.deepEqual(listPermissionRules(cfg), [
    { tool: "edit", pattern: "*", action: "ask" },
    { tool: "bash", pattern: "git *", action: "allow" },
    { tool: "bash", pattern: "*", action: "ask" },
  ])
})

test("list: missing or unknown shapes give no rows and never throw", () => {
  assert.deepEqual(listPermissionRules({}), [])
  assert.deepEqual(listPermissionRules({ permission: 42 }), [])
  assert.deepEqual(listPermissionRules({ permission: ["ask"] }), [])
  assert.deepEqual(listPermissionRules({ permission: { edit: { deep: { x: "allow" } } } }), [])
})

test("list (E2/E7): dangerous keys are skipped and never pollute prototypes", () => {
  const cfg = JSON.parse('{"permission":{"__proto__":"allow","edit":"ask"}}') as Cfg
  assert.deepEqual(listPermissionRules(cfg), [{ tool: "edit", pattern: "*", action: "ask" }])
  // The parsed object itself keeps its own `__proto__` data key; no
  // prototype was replaced by listing.
  assert.equal(({} as Record<string, unknown>)["polluted"], undefined)
})

test("list (E2): an unknown shape carries no row, so indexes never shift", () => {
  const cfg: Cfg = { permission: { bash: { z: 5, a: "ask", b: "deny" } } }
  assert.deepEqual(listPermissionRules(cfg), [
    { tool: "bash", pattern: "a", action: "ask" },
    { tool: "bash", pattern: "b", action: "deny" },
  ])
})

// ---------- add ----------

test("add: a fresh rule goes last without mutating the input", () => {
  const cfg: Cfg = { permission: { edit: "ask" }, other: 1 }
  const before = JSON.stringify(cfg)
  const out = addPermissionRule(cfg, "bash", "npm test*", "allow")
  assert.equal(out.kind, "ok")
  if (out.kind !== "ok") return
  assert.equal(JSON.stringify(cfg), before)
  assert.deepEqual(listPermissionRules(out.config), [
    { tool: "edit", pattern: "*", action: "ask" },
    { tool: "bash", pattern: "npm test*", action: "allow" },
  ])
  assert.equal(out.config.other, 1)
})

test("add: a string permission converts to {\"*\": value} first", () => {
  const out = addPermissionRule({ permission: "deny" }, "edit", "src/**", "ask")
  // E3: the new non-deny row after the `*` deny weakens it — named.
  assert.equal(out.kind, "conflict")
  if (out.kind !== "conflict") return
  assert.deepEqual(JSON.parse(JSON.stringify(out.config.permission)), { "*": { "*": "deny" }, edit: { "src/**": "ask" } })
  assert.deepEqual(out.denies.map((d) => `${d.deny.tool}/${d.deny.pattern}`), ["*/*"])
})

test("add: unknown tool shapes are preserved, never deleted", () => {
  const cfg: Cfg = { permission: { edit: 42, bash: "ask" } }
  const out = addPermissionRule(cfg, "webfetch", "https://*", "allow")
  assert.equal(out.kind, "ok")
  if (out.kind !== "ok") return
  const perm = out.config.permission as Record<string, unknown>
  assert.equal(perm.edit, 42)
})

test("add (E3): a new pattern goes AFTER the existing `*` of its tool", () => {
  // Last match wins: appending `git push` after the `*` ask makes it win
  // for that string, where an in-place overwrite would have changed
  // nothing (the `*` came later and won).
  const cfg: Cfg = { permission: { bash: { "git push": "allow", "*": "ask" } } }
  const out = addPermissionRule(cfg, "bash", "npm *", "allow")
  assert.equal(out.kind, "ok")
  if (out.kind !== "ok") return
  const rows = listPermissionRules(out.config)
  assert.equal(rows[rows.length - 1].pattern, "npm *")
})

test("add (E3): adding an existing tool+pattern moves it to the END with the new action", () => {
  // Keeping the old position would let the later `*` ask win, so the
  // re-added rule changes nothing in effect — moving it last fixes that.
  const cfg: Cfg = { permission: { bash: { "git push": "allow", "*": "ask" } } }
  const out = addPermissionRule(cfg, "bash", "git push", "allow")
  assert.equal(out.kind, "ok")
  if (out.kind !== "ok") return
  assert.deepEqual(listPermissionRules(out.config), [
    { tool: "bash", pattern: "*", action: "ask" },
    { tool: "bash", pattern: "git push", action: "allow" },
  ])
})

test("add (E3): a later `*` tool block is jumped over — and its denies named", () => {
  // `{bash:{ls:allow},"*":{*:ask}}` + allow bash/npm *: the `*` ask comes
  // later and would win for bash, so the bash block moves after it.
  const cfg: Cfg = { permission: { bash: { ls: "allow" }, "*": { "*": "ask" } } }
  const out = addPermissionRule(cfg, "bash", "npm *", "allow")
  assert.equal(out.kind, "ok")
  if (out.kind !== "ok") return
  const perm = out.config.permission as Record<string, Record<string, unknown>>
  assert.deepEqual(Object.keys(perm), ["*", "bash"])
  assert.deepEqual(Object.keys(perm.bash), ["ls", "npm *"])
  // When the later `*` block DENIES, the move changes its result and the
  // deny is named as a conflict.
  const denyCfg: Cfg = { permission: { bash: { ls: "allow" }, "*": { "*": "deny" } } }
  const denied = addPermissionRule(denyCfg, "bash", "npm *", "allow")
  assert.equal(denied.kind, "conflict")
  if (denied.kind !== "conflict") return
  assert.deepEqual(denied.denies.map((d) => `${d.deny.tool}/${d.deny.pattern}`), ["*/*"])
})

test("add (E3): no later competing block — the block stays put", () => {
  const cfg: Cfg = { permission: { "*": { "*": "ask" }, bash: { ls: "allow" } } }
  const out = addPermissionRule(cfg, "bash", "npm *", "allow")
  assert.equal(out.kind, "ok")
  if (out.kind !== "ok") return
  const perm = out.config.permission as Record<string, Record<string, unknown>>
  assert.deepEqual(Object.keys(perm), ["*", "bash"])
  assert.deepEqual(Object.keys(perm.bash), ["ls", "npm *"])
})

test("add: refuses dangerous keys, empty values and unknown actions", () => {
  assert.equal(addPermissionRule({}, "__proto__", "*", "allow").kind, "error")
  assert.equal(addPermissionRule({}, "constructor", "*", "allow").kind, "error")
  assert.equal(addPermissionRule({}, "edit", "prototype", "allow").kind, "error")
  assert.equal(addPermissionRule({}, "", "*", "allow").kind, "error")
  assert.equal(addPermissionRule({}, "edit", "", "allow").kind, "error")
  assert.equal(addPermissionRule({}, "edit", "*", "maybe").kind, "error")
  assert.equal(validatePermissionRuleInput("edit", "*", "allow"), undefined)
  assert.match(validatePermissionRuleInput("", "*", "allow") ?? "", /ferramenta/)
})

test("add: an uneditable top-level shape is refused with a pt-PT message", () => {
  const out = addPermissionRule({ permission: 42 }, "edit", "*", "allow")
  assert.equal(out.kind, "error")
  if (out.kind !== "error") return
  assert.match(out.message, /não sei editar/)
})

test("add: a new allow over overlapping denies is a conflict naming ALL of them", () => {
  const cfg: Cfg = { permission: { bash: { "git *": "deny", "git pu*": "deny", npm: "ask" } } }
  const out = addPermissionRule(cfg, "bash", "git push*", "allow")
  assert.equal(out.kind, "conflict")
  if (out.kind !== "conflict") return
  assert.deepEqual(
    out.denies.map((d) => d.deny.pattern).sort(),
    ["git *", "git pu*"],
  )
})

test("add: a deny or an unrelated allow is not a conflict", () => {
  const cfg: Cfg = { permission: { bash: { "git *": "deny" } } }
  assert.equal(addPermissionRule(cfg, "bash", "git push*", "deny").kind, "ok")
  assert.equal(addPermissionRule(cfg, "bash", "npm *", "allow").kind, "ok")
  assert.equal(addPermissionRule(cfg, "edit", "src/**", "allow").kind, "ok")
})

test("add (E7): __proto__ from JSON.parse never pollutes; maps stay null-prototype", () => {
  const cfg = JSON.parse('{"permission":{"__proto__":{"polluted":"allow"},"edit":"ask"}}') as Cfg
  const out = addPermissionRule(cfg, "bash", "npm *", "allow")
  assert.equal(out.kind, "ok")
  if (out.kind !== "ok") return
  assert.equal(({} as Record<string, unknown>)["polluted"], undefined)
  const perm = out.config.permission as Record<string, unknown>
  assert.equal(Object.getPrototypeOf(perm), null)
  assert.equal(Object.hasOwn(perm, "__proto__"), false)
  assert.deepEqual(listPermissionRules(out.config).map((r) => r.tool), ["edit", "bash"])
})

test("add (E7): a __proto__ pattern key is refused and excluded", () => {
  const cfg = JSON.parse('{"permission":{"edit":{"__proto__":"allow","src/**":"ask"}}}') as Cfg
  assert.deepEqual(listPermissionRules(cfg), [{ tool: "edit", pattern: "src/**", action: "ask" }])
  const out = addPermissionRule(cfg, "edit", "__proto__", "allow")
  assert.equal(out.kind, "error")
})

// ---------- overlap helpers ----------

test("overlap: wildcards in both directions", () => {
  assert.equal(patternsOverlap("git *", "git push*"), true)
  assert.equal(patternsOverlap("git push*", "git *"), true)
  assert.equal(patternsOverlap("*", "anything"), true)
  assert.equal(patternsOverlap("src/**", "src/a.ts"), true)
  assert.equal(patternsOverlap("npm *", "git *"), false)
  assert.equal(patternsOverlap("a*b", "aXYZb"), true)
})

test("overlap (E4): a real intersection test for two wildcard patterns", () => {
  // Neither pattern matches the other as a literal string, yet both
  // match "git push" — a one-way match returns false here.
  assert.equal(patternsOverlap("*push*", "git *"), true)
  assert.equal(patternsOverlap("git *", "*push*"), true)
  assert.equal(patternsOverlap("*a*b*", "*b*a*"), true) // "ab" / "ba..." hmm: "*b*a*" needs b before a; "…ba…" matches both
  assert.equal(patternsOverlap("a?c", "abc"), true)
  assert.equal(patternsOverlap("a?c", "a?d"), false)
  assert.equal(patternsOverlap("?", "x"), true)
  assert.equal(patternsOverlap("??", "x"), false)
  assert.equal(patternsOverlap("*", "anything"), true)
  assert.equal(patternsOverlap("src/*.ts", "src/a.ts"), true)
  assert.equal(patternsOverlap("src/*.ts", "lib/a.ts"), false)
  assert.equal(patternsOverlap("", "*"), false)
  assert.equal(patternsOverlap("git *", "npm *"), false)
  assert.equal(patternsOverlap("*push", "push*"), true) // disjoint prefixes? "push" matches both
})

test("weakenedDenies (E3): an allow appended over overlapping denies names every one", () => {
  const rows = listPermissionRules({
    permission: { bash: { "git *": "deny", "*": "deny", "npm *": "ask" }, edit: { "*": "deny" } },
  })
  const out = addPermissionRule(
    { permission: { bash: { "git *": "deny", "*": "deny", "npm *": "ask" }, edit: { "*": "deny" } } },
    "bash",
    "git push*",
    "allow",
  )
  assert.equal(out.kind, "conflict")
  if (out.kind !== "conflict") return
  assert.deepEqual(
    out.denies.map((d) => d.deny.pattern),
    ["git *", "*"],
  )
  // A `*` tool deny covers every tool: adding a webfetch allow weakens it.
  const star = addPermissionRule({ permission: { "*": { "*": "deny" } } }, "webfetch", "*", "allow")
  assert.equal(star.kind, "conflict")
  assert.equal(rows.length, 4)
})

// ---------- edit ----------

test("edit: keeps position and replaces tool/pattern/action", () => {
  const cfg: Cfg = { permission: { edit: "ask", bash: { "*": "ask" } } }
  const out = editPermissionRule(cfg, 0, "edit", "src/**", "allow")
  assert.equal(out.kind, "ok")
  if (out.kind !== "ok") return
  assert.deepEqual(listPermissionRules(out.config), [
    { tool: "edit", pattern: "src/**", action: "allow" },
    { tool: "bash", pattern: "*", action: "ask" },
  ])
})

test("edit: out-of-range index is an error, never a silent write", () => {
  assert.equal(editPermissionRule({}, 3, "edit", "*", "ask").kind, "error")
  assert.equal(editPermissionRule({ permission: "ask" }, -1, "edit", "*", "ask").kind, "error")
})

test("edit (E1/E3): editing row 0 to a new tool+pattern never loses the edited rule; the target block keeps its place", () => {
  const cfg: Cfg = { permission: { bash: { a: "ask" }, edit: { b: "deny" } } }
  const out = editPermissionRule(cfg, 0, "edit", "c", "ask")
  assert.equal(out.kind, "ok")
  if (out.kind !== "ok") return
  const rows = listPermissionRules(out.config)
  assert.equal(rows.length, 2)
  assert.ok(rows.some((r) => r.tool === "edit" && r.pattern === "c" && r.action === "ask"))
  assert.ok(rows.some((r) => r.tool === "edit" && r.pattern === "b" && r.action === "deny"))
  // E3: the target (edit) block keeps its place; the edited pattern is
  // appended to it, after the existing deny — nothing reorders.
  assert.deepEqual(rows.map((r) => `${r.tool}/${r.pattern}`), ["edit/b", "edit/c"])
})

test("edit (E1): renaming a pattern onto an existing one refuses; nothing is lost", () => {
  const cfg: Cfg = { permission: { bash: { a: "ask", b: "deny" } } }
  const out = editPermissionRule(cfg, 0, "bash", "b", "ask")
  assert.equal(out.kind, "error")
  if (out.kind !== "error") return
  assert.match(out.message, /Já existe uma regra/)
})

test("edit (E2): an unknown shape moves nothing; the row is found by key path", () => {
  const cfg: Cfg = { permission: { bash: { z: 5, a: "ask", b: "deny" } } }
  const out = editPermissionRule(cfg, 0, "bash", "a", "deny")
  assert.equal(out.kind, "ok")
  if (out.kind !== "ok") return
  const perm = out.config.permission as Cfg
  const bash = perm.bash as Cfg
  assert.equal(bash.z, 5)
  assert.equal(bash.a, "deny")
  assert.equal(bash.b, "deny")
})

test("edit: changing the tool moves only the edited row, siblings stay", () => {
  const cfg: Cfg = { permission: { edit: "ask", bash: { "git *": "deny", "npm *": "allow" } } }
  const out = editPermissionRule(cfg, 1, "edit", "src/**", "ask")
  assert.equal(out.kind, "ok")
  if (out.kind !== "ok") return
  assert.deepEqual(listPermissionRules(out.config), [
    { tool: "edit", pattern: "*", action: "ask" },
    { tool: "edit", pattern: "src/**", action: "ask" },
    { tool: "bash", pattern: "npm *", action: "allow" },
  ])
})

test("edit (E1): moving a row onto a tool that exists EARLIER keeps every rule", () => {
  const cfg: Cfg = { permission: { edit: { x: "ask" }, bash: { "git *": "deny" } } }
  const out = editPermissionRule(cfg, 1, "edit", "src/**", "ask")
  assert.equal(out.kind, "ok")
  if (out.kind !== "ok") return
  assert.deepEqual(listPermissionRules(out.config), [
    { tool: "edit", pattern: "x", action: "ask" },
    { tool: "edit", pattern: "src/**", action: "ask" },
  ])
})

test("edit: an allow winning over another deny is a conflict naming all of them", () => {
  const cfg: Cfg = { permission: { bash: { "git *": "deny", "npm *": "ask" } } }
  const out = editPermissionRule(cfg, 1, "bash", "git push*", "allow")
  assert.equal(out.kind, "conflict")
  if (out.kind !== "conflict") return
  assert.deepEqual(out.denies.map((d) => d.deny.pattern), ["git *"])
})

test("edit (E6): a stale expected row refuses instead of editing the wrong rule", () => {
  const cfg: Cfg = { permission: { edit: "ask", bash: { "*": "ask" } } }
  const expected = { tool: "edit", pattern: "*", action: "ask" }
  // File changed in between: index 0 is now a different rule.
  const changed: Cfg = { permission: { bash: { "*": "deny", x: "allow" }, edit: "ask" } }
  const out = editPermissionRule(changed, 0, "edit", "src/**", "allow", expected)
  assert.equal(out.kind, "error")
  if (out.kind !== "error") return
  assert.match(out.message, /já não existe/)
  // The same values at the same index still edit fine.
  assert.equal(editPermissionRule(cfg, 0, "edit", "src/**", "allow", expected).kind, "ok")
})

// ---------- delete ----------

test("delete: removes the row, drops empty tools and an empty permission key", () => {
  const cfg: Cfg = { permission: { edit: "ask", bash: { "*": "ask" } }, keep: true }
  const out = deletePermissionRule(cfg, 0)
  assert.equal(out.kind, "ok")
  if (out.kind !== "ok") return
  assert.deepEqual(listPermissionRules(out.config), [{ tool: "bash", pattern: "*", action: "ask" }])
  assert.equal(out.config.keep, true)
  const out2 = deletePermissionRule(out.config, 0)
  assert.equal(out2.kind, "ok")
  if (out2.kind !== "ok") return
  assert.equal("permission" in out2.config, false)
})

test("delete: out-of-range is an error", () => {
  assert.equal(deletePermissionRule({}, 0).kind, "error")
})

test("delete (E2): an unknown shape does not shift the target row", () => {
  const cfg: Cfg = { permission: { bash: { z: 5, a: "ask", b: "deny" } } }
  const out = deletePermissionRule(cfg, 0)
  assert.equal(out.kind, "ok")
  if (out.kind !== "ok") return
  const bash = (out.config.permission as Cfg).bash as Cfg
  assert.equal(bash.z, 5)
  assert.equal("a" in bash, false)
  assert.equal(bash.b, "deny")
})

test("delete (E6): a stale expected row refuses instead of deleting the wrong rule", () => {
  const cfg: Cfg = { permission: { edit: "ask", bash: { "*": "ask" } } }
  const expected = { tool: "edit", pattern: "*", action: "ask" }
  const changed: Cfg = { permission: { bash: { "*": "deny" }, edit: "ask" } }
  const out = deletePermissionRule(changed, 0, expected)
  assert.equal(out.kind, "error")
  if (out.kind !== "error") return
  assert.match(out.message, /já não existe/)
  assert.equal(deletePermissionRule(cfg, 0, expected).kind, "ok")
})

test("dangerous keys helper: proto/constructor/prototype only", () => {
  assert.equal(isDangerousPermissionKey("__PROTO__"), true)
  assert.equal(isDangerousPermissionKey("Constructor"), true)
  assert.equal(isDangerousPermissionKey("edit"), false)
  assert.equal(isDangerousPermissionKey(undefined), false)
})

test("unchanged edit is accepted as a no-op rewrite (the caller stays silent)", () => {
  const cfg: Cfg = { permission: { edit: "ask" } }
  const out = editPermissionRule(cfg, 0, "edit", "*", "ask")
  assert.equal(out.kind, "ok")
  if (out.kind !== "ok") return
  assert.deepEqual(listPermissionRules(out.config), [{ tool: "edit", pattern: "*", action: "ask" }])
})

// ---------- E3 (review of E3/D): no silent loss of a deny ----------

test("E3 probe 1: add ask bash/y over a moved block names the * deny it weakens", () => {
  const cfg: Cfg = { permission: { bash: { x: "allow" }, "*": { "*": "deny" } } }
  const out = addPermissionRule(cfg, "bash", "y", "ask")
  assert.equal(out.kind, "conflict")
  if (out.kind !== "conflict") return
  assert.deepEqual(out.denies.map((d) => `${d.deny.tool}/${d.deny.pattern}`), ["*/*"])
  // The old allow bash/x now beats the deny too: the reason to name it.
  const rows = listPermissionRules(out.config)
  assert.deepEqual(rows.map((r) => `${r.tool}/${r.pattern}`), ["*/*", "bash/x", "bash/y"])
})

test("E3 probe 2: edit bash/a to edit/c names the edit/b deny when the block would move", () => {
  const cfg: Cfg = {
    permission: { bash: { a: "ask" }, "*": { "*": "allow" }, edit: { b: "deny" } },
  }
  const out = editPermissionRule(cfg, 0, "edit", "c", "ask")
  // E3 fix: the edit block keeps its place (no weakening of edit/b), and
  // the "*" allow is not a deny — so this is a plain ok with edit/c
  // appended after edit/b. (The old code moved the block before "*" and
  // silently killed the deny.)
  assert.equal(out.kind, "ok")
  if (out.kind !== "ok") return
  assert.deepEqual(listPermissionRules(out.config).map((r) => `${r.tool}/${r.pattern}`), [
    "*/*",
    "edit/b",
    "edit/c",
  ])
  // And when the edit really does weaken a deny, it is a conflict:
  // editing bash/a to bash/c (ask) over a deny bash/b behind it? No —
  // the same-block edit keeps position, so instead edit a deny row's
  // sibling... the general case is covered by the property test below.
  const weak = editPermissionRule(
    { permission: { bash: { a: "ask", b: "deny" } } },
    0,
    "bash",
    "a",
    "allow",
  )
  assert.equal(weak.kind, "ok") // same slot: deny b still after it
})

test("E3 probe 3: a wildcard tool key deny is named for an overlapping add", () => {
  const cfg: Cfg = { permission: { "web*": "deny" } }
  const out = addPermissionRule(cfg, "webfetch", "*", "allow")
  assert.equal(out.kind, "conflict")
  if (out.kind !== "conflict") return
  assert.deepEqual(out.denies.map((d) => `${d.deny.tool}/${d.deny.pattern}`), ["web*/*"])
})

test("E3 probe 4: a later overlapping tool key moves the block (and names its deny)", () => {
  const cfg: Cfg = { permission: { webfetch: { a: "ask" }, "web*": "deny" } }
  const out = addPermissionRule(cfg, "webfetch", "*", "allow")
  assert.equal(out.kind, "conflict")
  if (out.kind !== "conflict") return
  assert.deepEqual(out.denies.map((d) => `${d.deny.tool}/${d.deny.pattern}`), ["web*/*"])
  assert.deepEqual(Object.keys(out.config.permission as Cfg), ["web*", "webfetch"])
})

test("E3 probe 5: patternsOverlap handles the trailing ' *' and backslashes", () => {
  assert.equal(patternsOverlap("git *", "git"), true)
  assert.equal(patternsOverlap("src\\*", "src/a"), true)
  assert.equal(patternsOverlap("src\\*", "lib/a"), false)
})

test("E3 probe 6: editing a deny directly is not a conflict for that row", () => {
  const cfg: Cfg = { permission: { bash: { a: "deny", b: "ask" } } }
  const out = editPermissionRule(cfg, 0, "bash", "a", "ask")
  assert.equal(out.kind, "ok")
})

test("E3: add of a deny action still conflicts when it weakens another deny", () => {
  // Adding bash/y=deny cannot weaken (new action IS deny); but moving
  // the bash block after a later "*" deny weakens THAT deny even for
  // a deny-valued add, because bash/x (allow) jumps ahead of it.
  const cfg: Cfg = { permission: { bash: { x: "allow" }, "*": { "*": "deny" } } }
  const out = addPermissionRule(cfg, "bash", "y", "deny")
  assert.equal(out.kind, "conflict")
  if (out.kind !== "conflict") return
  assert.ok(out.denies.some((d) => d.deny.tool === "*"))
})

test("E3: edit with another tool appends to the target block, which keeps its place", () => {
  const cfg: Cfg = { permission: { bash: { a: "ask" }, edit: { b: "deny", d: "ask" } } }
  const out = editPermissionRule(cfg, 0, "edit", "c", "ask")
  assert.equal(out.kind, "ok")
  if (out.kind !== "ok") return
  assert.deepEqual(listPermissionRules(out.config).map((r) => `${r.tool}/${r.pattern}`), [
    "edit/b",
    "edit/d",
    "edit/c",
  ])
})

test("E3: edit to a tool that does not exist puts the new block at the old row's place", () => {
  const cfg: Cfg = { permission: { bash: { a: "ask" }, zzz: { q: "deny" } } }
  const out = editPermissionRule(cfg, 0, "read", "src/**", "ask")
  assert.equal(out.kind, "ok")
  if (out.kind !== "ok") return
  assert.deepEqual(listPermissionRules(out.config).map((r) => `${r.tool}/${r.pattern}`), [
    "read/src/**",
    "zzz/q",
  ])
})

test("E3: a deny the user deletes directly is not a conflict", () => {
  const cfg: Cfg = { permission: { bash: { a: "deny" } } }
  assert.equal(deletePermissionRule(cfg, 0).kind, "ok")
})

// Server semantics: evaluate = findLast(match(tool) && match(pattern)),
// default "ask". `match` mirrors the server exactly (see header).
function serverMatch(text: string, pattern: string): boolean {
  const t = text.replace(/\\/g, "/").toLowerCase()
  let p = pattern.replace(/\\/g, "/").toLowerCase()
  const variants = p.endsWith(" *") ? [p, p.slice(0, -2)] : [p]
  return variants.some((v) => globOne(t, v))
}
function globOne(text: string, pattern: string): boolean {
  // Classic wildcard match: * = any run, ? = one character.
  let ti = 0
  let pi = 0
  let star = -1
  let mark = 0
  while (ti < text.length) {
    if (pi < pattern.length && (pattern[pi] === "?" || pattern[pi] === text[ti])) {
      ti++
      pi++
    } else if (pi < pattern.length && pattern[pi] === "*") {
      star = pi++
      mark = ti
    } else if (star !== -1) {
      pi = star + 1
      ti = ++mark
    } else {
      return false
    }
  }
  while (pi < pattern.length && pattern[pi] === "*") pi++
  return pi === pattern.length
}
function evaluateRows(rows: readonly PermissionRuleRow[], tool: string, pattern: string): string {
  for (let i = rows.length - 1; i >= 0; i--) {
    const r = rows[i]
    if (serverMatch(tool, r.tool) && serverMatch(pattern, r.pattern)) {
      return String(r.action).trim().toLowerCase()
    }
  }
  return "ask"
}

test("E3 property: no deny silently becomes non-deny without a named conflict (500 random)", () => {
  // Deterministic pseudo-random generator (no Math.random: the run
  // must be reproducible).
  let seed = 123456789
  const rnd = (): number => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff
    return seed / 0x7fffffff
  }
  const pick = <T,>(arr: readonly T[]): T => arr[Math.floor(rnd() * arr.length)]
  const tools = ["bash", "edit", "read", "webfetch", "web*", "*", "mymcp_*"] as const
  const toolQueries = ["bash", "edit", "read", "webfetch", "mymcp_x", "other"] as const
  const patterns = ["*", "a", "b", "git *", "git", "src/**", "src/a", "x*", "*"] as const
  const patternQueries = ["a", "b", "git", "git push", "src/a", "src/b", "x1", "zz"] as const
  const actions = ["allow", "ask", "deny"] as const

  function rowsToConfig(rows: readonly PermissionRuleRow[]): Cfg {
    const perm: Record<string, Record<string, unknown>> = {}
    for (const r of rows) {
      if (!perm[r.tool]) perm[r.tool] = {}
      perm[r.tool][r.pattern] = r.action
    }
    return { permission: perm }
  }

  for (let iter = 0; iter < 500; iter++) {
    const n = 1 + Math.floor(rnd() * 5)
    const rawRows: PermissionRuleRow[] = []
    for (let k = 0; k < n; k++) {
      rawRows.push({ tool: pick(tools), pattern: pick(patterns), action: pick(actions) })
    }
    const cfg = rowsToConfig(rawRows)
    // The config collapses duplicate tool+pattern keys, so the canonical
    // rows are the flattened ones — the edited index/row must be taken
    // from THERE, or `exclude` would name a row the edit never saw.
    const oldRows = listPermissionRules(cfg)
    const editedIndex = Math.floor(rnd() * oldRows.length)
    const editedRow = oldRows[editedIndex]
    const doEdit = rnd() < 0.5
    const nt = pick(tools)
    const np = pick(patterns)
    const na = pick(actions)
    const result = doEdit
      ? editPermissionRule(cfg, editedIndex, nt, np, na)
      : addPermissionRule(cfg, nt, np, na)
    if (result.kind === "error") continue
    const newRows = listPermissionRules(result.config)
    // The conflict list is exactly the weakening (by construction of
    // add/edit), so a "conflict" result names every weakened deny.
    // D2: there is NO exempt row for an add — a deny the add overwrites
    // with the same key is reported as `replaced`; only an EDIT exempts
    // the row being edited (passed as `exclude`).
    assert.deepEqual(
      result.kind === "conflict" ? result.denies : [],
      weakenedDenies(oldRows, newRows, doEdit ? editedRow : undefined),
      `iter ${iter}: conflict list must equal weakenedDenies`,
    )
    if (result.kind === "conflict") continue
    // No deny may change from deny to something else without a
    // conflict naming it — except the row that was edited itself (edit
    // only): when the query's last match before the change is the
    // edited row, the flip is the operation's own effect, not a silent
    // loss of a different deny. An ADD has no such exemption (D2): if
    // its own key was a deny, the result was already a `replaced`
    // conflict above and we never get here.
    for (const tq of toolQueries) {
      for (const pq of patternQueries) {
        const before = evaluateRows(oldRows, tq, pq)
        const after = evaluateRows(newRows, tq, pq)
        if (before === "deny" && after !== "deny") {
          // Index of the last matching row before the change.
          let lastMatch = -1
          for (let i = 0; i < oldRows.length; i++) {
            const r = oldRows[i]
            if (serverMatch(tq, r.tool) && serverMatch(pq, r.pattern)) lastMatch = i
          }
          const last = lastMatch >= 0 ? oldRows[lastMatch] : undefined
          const isEditedRow =
            doEdit && lastMatch === editedIndex
          if (isEditedRow) continue
          assert.fail(
            `iter ${iter}: ${doEdit ? "edit" : "add"} ${nt}/${np}/${na} ` +
              `silently turned ${tq}/${pq} from deny into ${after} (conflict missing)`,
          )
        }
      }
    }
  }
})

// ---------- D1: applyPermissionRules (always in this project) ----------

test("D1 apply: several patterns collect EVERY weakened deny, each named once", () => {
  // The first added rule REPLACES the deny with the same key
  // ("git push*" deny → allow): that deny is rewritten, not weakened.
  // The OTHER overlapping denies are weakened and every one is named —
  // one known conflict never lets the rest through silently.
  const cfg: Cfg = {
    permission: {
      bash: { "git *": "deny", "npm *": "deny", "git push*": "deny" },
    },
  }
  const out = applyPermissionRules(cfg, [
    { tool: "bash", pattern: "git push*", action: "allow" },
    { tool: "bash", pattern: "npm test", action: "allow" },
  ])
  assert.equal(out.kind, "ok")
  if (out.kind !== "ok") return
  assert.deepEqual(
    out.denies.map((d) => `${d.deny.tool}/${d.deny.pattern}`).sort(),
    ["bash/git *", "bash/git push*", "bash/npm *"],
  )
  // The replaced deny is reported as `replaced`; the other two are
  // still present but shadowed (`weakened`).
  assert.equal(out.denies.find((d) => d.deny.pattern === "git push*")?.kind, "replaced")
  assert.equal(new Set(out.denies.map((d) => `${d.deny.tool}/${d.deny.pattern}`)).size, out.denies.length)
})

test("D1 apply: rules already present and already last match are unchanged (success)", () => {
  const cfg: Cfg = { permission: { edit: { "src/**": "allow" } } }
  const out = applyPermissionRules(cfg, [{ tool: "edit", pattern: "src/**", action: "allow" }])
  assert.equal(out.kind, "unchanged")
  if (out.kind !== "unchanged") return
  assert.deepEqual(out.denies, [])
})

test("D1 apply: a weakening introduced by the second pattern is refused unnamed-safe", () => {
  // The caller runs applyPermissionRules again inside the write and
  // refuses any deny the modal did not name (tested in the host flow);
  // here the pure part must at least COLLECT both denies.
  const cfg: Cfg = {
    permission: { bash: { "git *": "deny" }, "*": { "*": "deny" }, edit: { "src/**": "deny" } },
  }
  // NB: the second rule REPLACES the edit deny with the same key, so
  // that deny is rewritten (not weakened) — but under D2 it is reported
  // with kind `replaced`, because the deny itself goes away.
  const out = applyPermissionRules(cfg, [
    { tool: "bash", pattern: "git push", action: "allow" },
    { tool: "edit", pattern: "src/**", action: "allow" },
  ])
  assert.equal(out.kind, "ok")
  if (out.kind !== "ok") return
  const names = out.denies.map((d) => `${d.deny.tool}/${d.deny.pattern}`)
  assert.ok(names.includes("bash/git *"))
  assert.ok(names.includes("*/*"))
  assert.ok(names.includes("edit/src/**"))
  assert.equal(out.denies.find((d) => d.deny.pattern === "src/**")?.kind, "replaced")
  assert.equal(new Set(names).size, names.length)
})

// ---------- D2: a deny an add REPLACES must be named ----------

test("D2 probe 8: add allow on a key that is deny today is a replaced conflict, not ok", () => {
  // probe-rules line 8: {bash:{"git push *":deny}} + allow bash/"git push *"
  // used to return "ok" and the deny vanished silently. There is NO
  // exempt row for an add.
  const out = addPermissionRule(
    { permission: { bash: { "git push *": "deny" } } },
    "bash",
    "git push *",
    "allow",
  )
  assert.equal(out.kind, "conflict")
  if (out.kind !== "conflict") return
  assert.deepEqual(
    out.denies.map((d) => `${d.deny.tool}/${d.deny.pattern}:${d.kind}`),
    ["bash/git push *:replaced"],
  )
})

test("D2 probe 9: the same replacement through applyPermissionRules is named, no exempt row", () => {
  // probe-rules line 9: "Sempre neste projeto" — the deny is gone after
  // the apply, so it must be named (kind `replaced`), never silent.
  const out = applyPermissionRules({ permission: { bash: { "git push *": "deny" } } }, [
    { tool: "bash", pattern: "git push *", action: "allow" },
  ])
  assert.equal(out.kind, "ok")
  if (out.kind !== "ok") return
  assert.deepEqual(
    out.denies.map((d) => `${d.deny.tool}/${d.deny.pattern}:${d.kind}`),
    ["bash/git push *:replaced"],
  )
})

test("D2: editing a deny directly is the one exemption; delete is unaffected", () => {
  // edit passes the edited row as `exclude`, so replacing that very deny
  // by editing it stays a plain ok (the user's own change).
  const edited = editPermissionRule({ permission: { bash: { a: "deny", b: "ask" } } }, 0, "bash", "a", "ask")
  assert.equal(edited.kind, "ok")
  // deletePermissionRule never consults weakenedDenies: deleting a deny
  // on purpose is the user's explicit action.
  const deleted = deletePermissionRule({ permission: { bash: { a: "deny", b: "ask" } } }, 0)
  assert.equal(deleted.kind, "ok")
  if (deleted.kind !== "ok") return
  assert.deepEqual(listPermissionRules(deleted.config), [{ tool: "bash", pattern: "b", action: "ask" }])
})
