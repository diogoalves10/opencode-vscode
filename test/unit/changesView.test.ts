import assert from "node:assert/strict"
import { test } from "node:test"
import {
  REVIEWED_KEY,
  REVIEWED_MAX_SESSIONS,
  buildDiffCommentsPrompt,
  capReviewedSessions,
  changeHash,
  cleanReviewedStore,
  isReviewed,
  isTestFile,
  planChangesView,
  reviewedFileKey,
  setReviewed,
  withoutSession,
  type ReviewedStore,
  shiftLineRange,
} from "../../src/core/changesView.ts"
import type { FileChange } from "../../src/core/diff.ts"

function change(file: string, extra: Partial<FileChange> = {}): FileChange {
  return {
    file,
    before: "",
    after: "",
    patches: [],
    additions: 1,
    deletions: 0,
    ...extra,
  }
}

// ---------- isTestFile ----------

test("isTestFile: *.test.* and *.spec.* in any case", () => {
  assert.equal(isTestFile("src/foo.test.ts"), true)
  assert.equal(isTestFile("src/foo.spec.tsx"), true)
  assert.equal(isTestFile("SRC/FOO.TEST.TS"), true)
  assert.equal(isTestFile("a/b/c.test.js"), true)
})

test("isTestFile: test/tests/__tests__ segments with either separator", () => {
  assert.equal(isTestFile("test/foo.ts"), true)
  assert.equal(isTestFile("src/tests/foo.ts"), true)
  assert.equal(isTestFile("src/__tests__/foo.ts"), true)
  assert.equal(isTestFile("src\\tests\\foo.ts"), true)
  assert.equal(isTestFile("TEST/foo.ts"), true)
  assert.equal(isTestFile("src/Tests/foo.ts"), true)
})

test("isTestFile: substrings are not tests (latest, contest, attest)", () => {
  assert.equal(isTestFile("latest/foo.ts"), false)
  assert.equal(isTestFile("contest.ts"), false)
  assert.equal(isTestFile("attest/x.ts"), false)
  assert.equal(isTestFile("src/contest/foo.ts"), false)
  assert.equal(isTestFile("src/latest.ts"), false)
  assert.equal(isTestFile("src/testing/foo.ts"), false)
})

test("isTestFile: tolerates junk input without throwing", () => {
  assert.equal(isTestFile(""), false)
  assert.equal(isTestFile("   "), false)
  assert.equal(isTestFile(undefined as unknown as string), false)
  assert.equal(isTestFile(42 as unknown as string), false)
  assert.equal(isTestFile(null as unknown as string), false)
})

test("isTestFile: a file literally named test is not a segment", () => {
  // Only directory segments count; the basename test/foo is a path segment.
  assert.equal(isTestFile("test"), false)
  assert.equal(isTestFile("src/test"), false)
})

// ---------- planChangesView ----------

test("planChangesView: resolvable files with a before become entries", () => {
  const plan = planChangesView([
    { change: change("a.ts"), before: "old", resolvable: true },
    { change: change("b.ts", { status: "added" }), before: "", resolvable: true },
    { change: change("c.ts", { status: "deleted" }), before: "gone", resolvable: true },
  ])
  assert.equal(plan.entries.length, 3)
  assert.deepEqual(
    plan.entries.map((e) => [e.file, e.isNew, e.isDeleted]),
    [
      ["a.ts", false, false],
      ["b.ts", true, false],
      ["c.ts", false, true],
    ],
  )
  assert.equal(plan.skipped.length, 0)
})

test("planChangesView: undefined before is skipped, never an entry", () => {
  const plan = planChangesView([
    { change: change("a.ts"), before: undefined, resolvable: true },
    { change: change("b.ts"), before: "x", resolvable: true },
  ])
  assert.equal(plan.entries.length, 1)
  assert.equal(plan.skipped.length, 1)
  assert.equal(plan.skipped[0].change.file, "a.ts")
})

test("planChangesView: unresolvable URI is left out silently, not counted as skipped", () => {
  const plan = planChangesView([{ change: change("../outside.ts"), before: "x", resolvable: false }])
  assert.equal(plan.entries.length, 0)
  assert.equal(plan.skipped.length, 0)
})

test("planChangesView: junk rows are ignored without throwing", () => {
  const plan = planChangesView([undefined as never, { change: change(""), before: "x", resolvable: true }, { change: change("a.ts"), before: "x", resolvable: true }])
  assert.equal(plan.entries.length, 1)
})

// ---------- changeHash / reviewed store ----------

test("changeHash: stable for the same change, changes when the agent re-edits", () => {
  const a = change("a.ts", { patches: ["@@ -1 +1 @@\n-x\n+y\n"], additions: 1 })
  const same = change("a.ts", { patches: ["@@ -1 +1 @@\n-x\n+y\n"], additions: 1 })
  const edited = change("a.ts", { patches: ["@@ -1 +1 @@\n-x\n+z\n"], additions: 1 })
  assert.equal(changeHash(a), changeHash(same))
  assert.notEqual(changeHash(a), changeHash(edited))
  assert.match(changeHash(a), /^[0-9a-f]{8}$/)
})

test("REVIEWED_KEY is the workspaceState key", () => {
  assert.equal(REVIEWED_KEY, "opencodeChat.reviewedFiles")
  assert.equal(REVIEWED_MAX_SESSIONS, 50)
})

test("cleanReviewedStore: malformed stored values never throw and drop out", () => {
  assert.deepEqual(cleanReviewedStore(undefined), {})
  assert.deepEqual(cleanReviewedStore(null), {})
  assert.deepEqual(cleanReviewedStore("junk"), {})
  assert.deepEqual(cleanReviewedStore(42), {})
  assert.deepEqual(cleanReviewedStore([]), {})
  assert.deepEqual(cleanReviewedStore({ s1: "nope" }), {})
  assert.deepEqual(cleanReviewedStore({ s1: { "a.ts": { hash: "" } } }), {})
  assert.deepEqual(cleanReviewedStore({ s1: { "a.ts": { hash: "abc", updatedAt: "x" } } }), {
    s1: { "a.ts": { hash: "abc", updatedAt: 0 } },
  })
})

test("setReviewed/isReviewed: round trip through the hash", () => {
  const c = change("src/a.ts", { patches: ["p1"] })
  let store: ReviewedStore = {}
  const set = setReviewed(store, "s1", c, true, { now: 100 })
  assert.equal(set.changed, true)
  store = set.store
  assert.equal(isReviewed(store, "s1", c), true)
  assert.equal(isReviewed(store, "s1", change("src/a.ts", { patches: ["p2"] })), false)
  assert.equal(isReviewed(store, "other", c), false)
  const unset = setReviewed(store, "s1", c, false)
  assert.equal(unset.changed, true)
  assert.equal(isReviewed(unset.store, "s1", c), false)
  // Unsetting again changes nothing.
  assert.equal(setReviewed(unset.store, "s1", c, false).changed, false)
})

test("setReviewed: does not mutate the input store", () => {
  const original: ReviewedStore = { s1: { "a.ts": { hash: "x", updatedAt: 1 } } }
  const snapshot = JSON.stringify(original)
  setReviewed(original, "s1", change("b.ts"), true, { now: 2 })
  assert.equal(JSON.stringify(original), snapshot)
})

test("reviewed keys compare case-insensitively on win32 only", () => {
  const c = change("SRC/A.ts", { patches: ["p"] })
  const lower = change("src/a.ts", { patches: ["p"] })
  const { store } = setReviewed({}, "s1", lower, true, { platform: "win32", now: 1 })
  assert.equal(isReviewed(store, "s1", c, "win32"), true)
  assert.equal(isReviewed(store, "s1", c, "linux"), false)
  assert.equal(reviewedFileKey("SRC\\A.ts", "win32"), "src/a.ts")
  assert.equal(reviewedFileKey("SRC\\A.ts", "linux"), "SRC/A.ts")
})

test("capReviewedSessions: keeps the 50 newest sessions", () => {
  let store: ReviewedStore = {}
  for (let i = 0; i < 55; i++) {
    store = setReviewed(store, `s${i}`, change(`f${i}.ts`), true, { now: 1000 + i }).store
  }
  assert.equal(Object.keys(store).length, 50)
  assert.equal("s0" in store, false)
  assert.equal("s54" in store, true)
  // Cap is also enforced on clean.
  const many: ReviewedStore = {}
  for (let i = 0; i < 60; i++) many[`s${i}`] = { "a.ts": { hash: "h", updatedAt: i } }
  assert.equal(Object.keys(cleanReviewedStore(many)).length, 50)
  assert.equal(Object.keys(capReviewedSessions(many, 3)).length, 3)
})

test("withoutSession: a deleted session loses its marks", () => {
  let store = setReviewed({}, "s1", change("a.ts"), true, { now: 1 }).store
  store = setReviewed(store, "s2", change("b.ts"), true, { now: 2 }).store
  const next = withoutSession(store, "s1")
  assert.equal("s1" in next, false)
  assert.equal("s2" in next, true)
  assert.equal("s1" in store, true)
})

test("a mark survives a store round trip (set -> clean(JSON) -> still reviewed)", () => {
  const c = change("src/a.ts", { patches: ["p1"] })
  const { store } = setReviewed({}, "s1", c, true, { now: 42 })
  // As persisted in workspaceState and read back fresh.
  const roundTripped = cleanReviewedStore(JSON.parse(JSON.stringify(store)))
  assert.equal(isReviewed(roundTripped, "s1", c), true)
  assert.equal(isReviewed(roundTripped, "s1", change("src/a.ts", { patches: ["p2"] })), false)
})

test("a mark of session A is untouched when session B changes", () => {
  const a = change("a.ts", { patches: ["pa"] })
  const b = change("b.ts", { patches: ["pb"] })
  let store = setReviewed({}, "sessA", a, true, { now: 1 }).store
  store = setReviewed(store, "sessB", b, true, { now: 2 }).store
  // Session B re-edits and unmarks: A's mark must not move.
  store = setReviewed(store, "sessB", change("b.ts", { patches: ["pb2"] }), true, { now: 3 }).store
  assert.equal(isReviewed(store, "sessA", a), true)
  store = setReviewed(store, "sessB", b, false).store
  assert.equal(isReviewed(store, "sessA", a), true)
  assert.equal(isReviewed(store, "sessB", b), false)
  // Deleting session B drops only B.
  assert.deepEqual(Object.keys(withoutSession(store, "sessB")), ["sessA"])
})

test("marking again after a content change stores the new hash", () => {
  const v1 = change("a.ts", { patches: ["p1"] })
  const v2 = change("a.ts", { patches: ["p2"] })
  let store = setReviewed({}, "s1", v1, true, { now: 1 }).store
  assert.equal(isReviewed(store, "s1", v2), false)
  store = setReviewed(store, "s1", v2, true, { now: 2 }).store
  assert.equal(isReviewed(store, "s1", v2), true)
  assert.equal(isReviewed(store, "s1", v1), false)
})

// ---------- buildDiffCommentsPrompt ----------

test("buildDiffCommentsPrompt: header, ordering, single and range lines", () => {
  const prompt = buildDiffCommentsPrompt([
    { file: "src/b.ts", startLine: 3, text: "segundo ficheiro" },
    { file: "src/a.ts", startLine: 10, endLine: 14, text: "intervalo" },
    { file: "src/a.ts", startLine: 2, text: "cedo" },
  ])
  assert.equal(
    prompt,
    [
      "Comentários às alterações:",
      "src/a.ts:2 — cedo",
      "src/a.ts:10-14 — intervalo",
      "src/b.ts:3 — segundo ficheiro",
    ].join("\n"),
  )
})

test("buildDiffCommentsPrompt: line breaks become two-space continuations", () => {
  const prompt = buildDiffCommentsPrompt([{ file: "a.ts", startLine: 5, text: "linha um\nlinha dois\r\nlinha três" }])
  assert.equal(prompt, "Comentários às alterações:\na.ts:5 — linha um\n  linha dois\n  linha três")
})

test("buildDiffCommentsPrompt: backslashes become slashes, bad items drop out", () => {
  const prompt = buildDiffCommentsPrompt([
    { file: "src\\a.ts", startLine: 1, text: "ok" },
    { file: "", startLine: 1, text: "sem ficheiro" },
    { file: "src/b.ts", startLine: 0, text: "linha inválida" },
    { file: "src/c.ts", startLine: 2, text: "   " },
    null as never,
  ])
  assert.equal(prompt, "Comentários às alterações:\nsrc/a.ts:1 — ok")
  assert.equal(buildDiffCommentsPrompt([]), "")
  assert.equal(buildDiffCommentsPrompt([{ file: "a.ts", startLine: 1, text: "" }]), "")
})

test("buildDiffCommentsPrompt: endLine equal to startLine stays a single line", () => {
  const prompt = buildDiffCommentsPrompt([{ file: "a.ts", startLine: 7, endLine: 7, text: "x" }])
  assert.equal(prompt, "Comentários às alterações:\na.ts:7 — x")
})

test("shiftLineRange follows the text of the comment", () => {
  const edit = (startLine: number, endLine: number, endCharacter: number, text: string) => ({ startLine, endLine, endCharacter, text })
  const one = { start: 4, end: 4 }
  // Two lines inserted at the top, and a line added after the previous one.
  assert.deepEqual(shiftLineRange(one, [edit(0, 0, 0, "// a\n// b\n")]), { start: 6, end: 6 })
  assert.deepEqual(shiftLineRange(one, [edit(3, 3, 12, "\nnew")]), { start: 5, end: 5 })
  // Insert at the very start of the line: the commented text moves down.
  assert.deepEqual(shiftLineRange(one, [edit(4, 4, 0, "new\n")]), { start: 5, end: 5 })
  // Whole lines deleted above; edits inside the line, at its end and below.
  assert.deepEqual(shiftLineRange(one, [edit(1, 3, 0, "")]), { start: 2, end: 2 })
  assert.deepEqual(shiftLineRange(one, [edit(4, 4, 5, "x")]), one)
  assert.deepEqual(shiftLineRange(one, [edit(4, 4, 20, "\nnext")]), one)
  assert.deepEqual(shiftLineRange(one, [edit(9, 12, 0, "")]), one)
  // The commented lines are deleted or change size: never an empty range.
  assert.deepEqual(shiftLineRange({ start: 4, end: 8 }, [edit(2, 10, 0, "")]), { start: 2, end: 2 })
  assert.deepEqual(shiftLineRange({ start: 4, end: 8 }, [edit(5, 5, 3, "\na")]), { start: 4, end: 9 })
  // Several edits in one event, in any order.
  assert.deepEqual(shiftLineRange(one, [edit(0, 0, 0, "a\n"), edit(2, 3, 0, "")]), { start: 4, end: 4 })
})
