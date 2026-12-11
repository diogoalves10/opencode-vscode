import assert from "node:assert/strict"
import { test } from "node:test"
import {
  FIND_INVALID_REGEX_HINT,
  currentPromptIndexAtOrAbove,
  findMatches,
  formatFindCounter,
  nextMatchIndex,
  previousMatchIndex,
  stepCodeBlockIndex,
  stepPromptIndex,
} from "../../src/core/find.ts"

// ---------- literal matching ----------

test("findMatches: literal, case-insensitive by default, ranges per text", () => {
  const r = findMatches(["Olá mundo, OLÁ de novo", "sem nada", "olá!"], "olá")
  assert.deepEqual(r.matches, [
    { index: 0, start: 0, end: 3 },
    { index: 0, start: 11, end: 14 },
    { index: 2, start: 0, end: 3 },
  ])
  assert.equal(r.hint, undefined)
})

test("findMatches: case-sensitive keeps only exact case", () => {
  const r = findMatches(["Olá olá OLÁ"], "olá", { caseSensitive: true })
  assert.deepEqual(r.matches, [{ index: 0, start: 4, end: 7 }])
})

test("findMatches: accents are matched literally (no folding)", () => {
  // "ola" does not match "olá": the query is literal, accents included.
  assert.deepEqual(findMatches(["olá ola"], "ola").matches, [{ index: 0, start: 4, end: 7 }])
  assert.deepEqual(findMatches(["olá"], "ola").matches, [])
})

test("findMatches: adjacent occurrences do not overlap", () => {
  assert.deepEqual(findMatches(["aaaa"], "aa").matches, [
    { index: 0, start: 0, end: 2 },
    { index: 0, start: 2, end: 4 },
  ])
})

test("findMatches: empty or whitespace query has no matches", () => {
  assert.deepEqual(findMatches(["abc"], "").matches, [])
  assert.deepEqual(findMatches(["a b"], "   ").matches, [])
  assert.deepEqual(findMatches(["abc"], 42 as unknown as string).matches, [])
})

test("findMatches: non-string texts are skipped, order preserved", () => {
  const r = findMatches(["x", null, 7, undefined, "x"], "x")
  assert.deepEqual(r.matches, [
    { index: 0, start: 0, end: 1 },
    { index: 4, start: 0, end: 1 },
  ])
})

// ---------- whole word ----------

test("findMatches: whole word rejects matches inside words", () => {
  const r = findMatches(["gato gatos o gato. gato_,"], "gato", { wholeWord: true })
  assert.deepEqual(r.matches, [
    { index: 0, start: 0, end: 4 },
    { index: 0, start: 13, end: 17 },
  ])
})

test("findMatches: whole word at text edges and with accents", () => {
  assert.deepEqual(findMatches(["ação"], "ação", { wholeWord: true }).matches, [
    { index: 0, start: 0, end: 4 },
  ])
  // "ç" is a word char: "ação" inside "cação" is not whole-word.
  assert.deepEqual(findMatches(["cação"], "ação", { wholeWord: true }).matches, [])
  assert.deepEqual(findMatches(["cação"], "ação").matches, [{ index: 0, start: 1, end: 5 }])
})

// ---------- regex ----------

test("findMatches: regex with groups and flags", () => {
  const r = findMatches(["a1 b22 c333"], "\\d+", { regex: true })
  assert.deepEqual(r.matches, [
    { index: 0, start: 1, end: 2 },
    { index: 0, start: 4, end: 6 },
    { index: 0, start: 8, end: 11 },
  ])
})

test("findMatches: regex case sensitivity follows the toggle", () => {
  assert.equal(findMatches(["OlÁ"], "olá", { regex: true }).matches.length, 1)
  assert.equal(findMatches(["OlÁ"], "olá", { regex: true, caseSensitive: true }).matches.length, 0)
})

test("findMatches: regex special chars are literal in literal mode", () => {
  assert.deepEqual(findMatches(["a.b axb"], "a.b").matches, [{ index: 0, start: 0, end: 3 }])
  assert.deepEqual(findMatches(["a.b"], "a.b", { regex: true }).matches, [
    { index: 0, start: 0, end: 3 },
  ])
})

test("findMatches: invalid regex gives the pt-PT hint, never throws", () => {
  const r = findMatches(["abc"], "(", { regex: true })
  assert.deepEqual(r.matches, [])
  assert.equal(r.hint, FIND_INVALID_REGEX_HINT)
  assert.equal(r.hint, "Expressão regular inválida.")
  assert.doesNotThrow(() => findMatches(["abc"], "[a-", { regex: true }))
})

test("findMatches: zero-width regex matches are skipped and the scan ends", () => {
  const r = findMatches(["ab"], "x*", { regex: true })
  assert.deepEqual(r.matches, [])
  const r2 = findMatches(["aXbX"], "X*", { regex: true })
  assert.ok(r2.matches.every((m) => m.end > m.start))
})

test("findMatches: regex with whole word filters partial matches", () => {
  const r = findMatches(["cat cats cat"], "cat", { regex: true, wholeWord: true })
  assert.deepEqual(r.matches, [
    { index: 0, start: 0, end: 3 },
    { index: 0, start: 9, end: 12 },
  ])
})

// ---------- next/previous with wrap ----------

test("next/previousMatchIndex: wrap-around from none, middle and ends", () => {
  assert.equal(nextMatchIndex(-1, 3), 0)
  assert.equal(nextMatchIndex(0, 3), 1)
  assert.equal(nextMatchIndex(2, 3), 0)
  assert.equal(nextMatchIndex(0, 1), 0)
  assert.equal(previousMatchIndex(-1, 3), 2)
  assert.equal(previousMatchIndex(0, 3), 2)
  assert.equal(previousMatchIndex(2, 3), 1)
  assert.equal(previousMatchIndex(1, 1), 0)
})

test("next/previousMatchIndex: no matches stays at -1", () => {
  assert.equal(nextMatchIndex(-1, 0), -1)
  assert.equal(nextMatchIndex(0, 0), -1)
  assert.equal(previousMatchIndex(-1, 0), -1)
  assert.equal(nextMatchIndex(-1, Number.NaN), -1)
})

// ---------- counter ----------

test("formatFindCounter: '3 de 12' and degenerate cases", () => {
  assert.equal(formatFindCounter(2, 12), "3 de 12")
  assert.equal(formatFindCounter(0, 1), "1 de 1")
  assert.equal(formatFindCounter(-1, 5), "1 de 5")
  assert.equal(formatFindCounter(0, 0), "0 de 0")
  assert.equal(formatFindCounter(-1, 0), "0 de 0")
  assert.equal(formatFindCounter(99, 4), "4 de 4")
})

// ---------- prompt / code-block navigation ----------

test("stepPromptIndex: next/previous wrap, none starts at the edges", () => {
  assert.equal(stepPromptIndex(-1, 4, 1), 0)
  assert.equal(stepPromptIndex(0, 4, 1), 1)
  assert.equal(stepPromptIndex(3, 4, 1), 0)
  assert.equal(stepPromptIndex(-1, 4, -1), 3)
  assert.equal(stepPromptIndex(0, 4, -1), 3)
  assert.equal(stepPromptIndex(3, 4, -1), 2)
  assert.equal(stepPromptIndex(0, 1, 1), 0)
  assert.equal(stepPromptIndex(0, 1, -1), 0)
  assert.equal(stepPromptIndex(-1, 0, 1), -1)
  assert.equal(stepPromptIndex(-1, 0, -1), -1)
})

test("stepCodeBlockIndex: same stepping as prompts", () => {
  assert.equal(stepCodeBlockIndex(-1, 3, 1), 0)
  assert.equal(stepCodeBlockIndex(2, 3, 1), 0)
  assert.equal(stepCodeBlockIndex(0, 3, -1), 2)
})

test("currentPromptIndexAtOrAbove: last anchor at or above the reference", () => {
  const anchors = [10, 30, 55, 90]
  assert.equal(currentPromptIndexAtOrAbove(anchors, 0), -1)
  assert.equal(currentPromptIndexAtOrAbove(anchors, 10), 0)
  assert.equal(currentPromptIndexAtOrAbove(anchors, 29), 0)
  assert.equal(currentPromptIndexAtOrAbove(anchors, 30), 1)
  assert.equal(currentPromptIndexAtOrAbove(anchors, 1000), 3)
  assert.equal(currentPromptIndexAtOrAbove([], 5), -1)
})
