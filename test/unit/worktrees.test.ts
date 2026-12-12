import assert from "node:assert/strict"
import { test } from "node:test"
import {
  WorktreeServers,
  hasUncommittedChanges,
  mergeArgs,
  removeMode,
  suggestFreePort,
  validateBranchName,
  worktreeAddArgs,
  worktreeFolderName,
  worktreePanelTitle,
  worktreePath,
  worktreeRemoveArgs,
} from "../../src/core/worktrees.ts"

test("validateBranchName accepts ordinary names and trims", () => {
  assert.deepEqual(validateBranchName("feat/x"), { ok: true, reason: "", branch: "feat/x" })
  assert.equal(validateBranchName("  fix-login  ").branch, "fix-login")
  assert.equal(validateBranchName("release/1.2.3").ok, true)
})

test("validateBranchName rejects what git check-ref-format rejects", () => {
  const bad: Array<[string, string]> = [
    ["", "Escreve um nome para o ramo."],
    ["   ", "Escreve um nome para o ramo."],
    ["com espaco", "não pode ter espaços"],
    ["a..b", 'não pode conter ".."'],
    ["-opcao", 'não pode começar por "-"'],
    ["/a", 'não pode começar nem acabar'],
    ["a/", 'não pode começar nem acabar'],
    ["a@{1}", 'não pode conter "@{"'],
    ["a.", 'não pode acabar com "."'],
    ["a.lock", 'não pode acabar com ".lock"'],
    ["a//b", 'não pode conter "//"'],
    [".oculta", 'começar por "."'],
    ["a/.b", 'começar por "."'],
    ["a:b", "caracteres que o git não aceita"],
    ["a?b", "caracteres que o git não aceita"],
    ["a[b", "caracteres que o git não aceita"],
    ["a\\b", "caracteres que o git não aceita"],
  ]
  for (const [name, needle] of bad) {
    const r = validateBranchName(name)
    assert.equal(r.ok, false, name)
    assert.match(r.reason, new RegExp(needle.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")), name)
  }
})

test("validateBranchName rejects an existing branch (exact match)", () => {
  const r = validateBranchName("main", ["dev", "main"])
  assert.equal(r.ok, false)
  assert.match(r.reason, /já existe/)
  assert.equal(validateBranchName("Main", ["main"]).ok, true)
})

test("worktreeFolderName dashes slashes and hostile chars", () => {
  assert.equal(worktreeFolderName("feat/x"), "feat-x")
  assert.equal(worktreeFolderName("a/b/c"), "a-b-c")
  assert.equal(worktreeFolderName("a:b*c"), "a-b-c")
  assert.equal(worktreeFolderName(".."), "worktree")
})

test("worktreePath builds ../<repo>-wt/<branch> (win32 and posix)", () => {
  assert.equal(
    worktreePath("C:\\dev\\demo", "feat/x", "win32"),
    "C:\\dev\\demo-wt\\feat-x",
  )
  assert.equal(worktreePath("/home/u/demo", "fix", "linux"), "/home/u/demo-wt/fix")
  // Slashes in the branch become "-" in the folder name, branch untouched.
  assert.match(worktreePath("C:\\dev\\demo", "feat/x", "win32"), /feat-x$/)
})

test("worktreePanelTitle prefixes the branch", () => {
  assert.equal(worktreePanelTitle("feat/x", "Corrigir login"), "[feat/x] Corrigir login")
  assert.equal(worktreePanelTitle("feat/x"), "[feat/x]")
  assert.equal(worktreePanelTitle("feat/x", "  "), "[feat/x]")
})

test("suggestFreePort skips in-use and reserved ports", () => {
  assert.equal(suggestFreePort(new Set([41024, 41025]), new Set([41026])), 41027)
  assert.equal(suggestFreePort(new Set(), new Set(), { start: 9999, end: 10001 }), 9999)
  assert.equal(suggestFreePort(new Set([100]), new Set(), { start: 100, end: 101 }), undefined)
})

test("WorktreeServers ref-counts per root and stops at zero", () => {
  const servers = new WorktreeServers()
  assert.equal(servers.acquire("C:\\dev\\demo-wt\\a", "win32"), 1)
  assert.equal(servers.acquire("C:\\dev\\demo-wt\\a", "win32"), 2)
  assert.equal(servers.release("C:\\dev\\demo-wt\\a", "win32"), false)
  assert.equal(servers.count("C:\\dev\\demo-wt\\a", "win32"), 1)
  assert.equal(servers.release("C:\\dev\\demo-wt\\a", "win32"), true)
  assert.equal(servers.count("C:\\dev\\demo-wt\\a", "win32"), 0)
  // Case-insensitive key on win32; unknown root release is a no-op stop.
  servers.acquire("C:\\dev\\demo-wt\\a", "win32")
  assert.equal(servers.release("c:\\DEV\\demo-wt\\A", "win32"), true)
  assert.equal(servers.release("C:\\never-seen", "win32"), true)
  // Different roots are independent.
  servers.acquire("C:\\dev\\demo-wt\\a", "win32")
  servers.acquire("C:\\dev\\demo-wt\\b", "win32")
  assert.deepEqual(servers.roots().sort(), ["c:\\dev\\demo-wt\\a", "c:\\dev\\demo-wt\\b"])
})

test("removeMode and hasUncommittedChanges drive the close prompt", () => {
  assert.equal(removeMode(false), "remove")
  assert.equal(removeMode(true), "remove-force-after-warning")
  assert.equal(hasUncommittedChanges(""), false)
  assert.equal(hasUncommittedChanges("\n\n"), false)
  assert.equal(hasUncommittedChanges(" M src/a.ts\n"), true)
  assert.equal(hasUncommittedChanges("?? novo.txt\r\n"), true)
})

test("git argument builders are array forms (no shell strings)", () => {
  assert.deepEqual(worktreeAddArgs("C:\\wt\\feat-x", "feat/x"), [
    "worktree",
    "add",
    "C:\\wt\\feat-x",
    "-b",
    "feat/x",
  ])
  assert.deepEqual(worktreeRemoveArgs("C:\\wt\\a", false), ["worktree", "remove", "C:\\wt\\a"])
  assert.deepEqual(worktreeRemoveArgs("C:\\wt\\a", true), [
    "worktree",
    "remove",
    "--force",
    "C:\\wt\\a",
  ])
  assert.deepEqual(mergeArgs("feat/x"), ["merge", "feat/x"])
})
