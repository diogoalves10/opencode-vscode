import assert from "node:assert/strict"
import { test } from "node:test"
import {
  appendMemoryBullet,
  capRuleBody,
  chipContextPaths,
  cleanRuleFileName,
  expandBraces,
  hasInstruction,
  instructionCoversRule,
  instructionsOf,
  matchGlob,
  mentionedPaths,
  mergeInstructionIntoConfig,
  parseQuickMemory,
  parseRuleFile,
  parseRuleFrontmatter,
  partContextPaths,
  ruleContentHash,
  ruleFileNameError,
  ruleFileTemplate,
  rulePartText,
  RuleSendTracker,
  selectRulesForPrompt,
  serverInstructionsCoverRule,
  withRuleParts,
  type ParsedRule,
} from "../../src/core/rules.ts"

// ---------- frontmatter ----------

test("parseRuleFrontmatter: scalar paths", () => {
  const parsed = parseRuleFrontmatter("---\npaths: src/**/*.ts\n---\nCorpo\n")
  assert.deepEqual(parsed.globs, ["src/**/*.ts"])
  assert.equal(parsed.body, "Corpo\n")
  assert.equal(parsed.hasFrontmatter, true)
})

test("parseRuleFrontmatter: applyTo with comma list keeps braces intact", () => {
  const parsed = parseRuleFrontmatter("---\napplyTo: **/*.ts, **/*.{ts,tsx}\n---\nCorpo")
  assert.deepEqual(parsed.globs, ["**/*.ts", "**/*.{ts,tsx}"])
})

test("parseRuleFrontmatter: inline [a, b] list", () => {
  const parsed = parseRuleFrontmatter("---\npaths: [src/**/*.ts, \"docs/**/*.md\"]\n---\nCorpo")
  assert.deepEqual(parsed.globs, ["src/**/*.ts", "docs/**/*.md"])
})

test("parseRuleFrontmatter: block list with quotes and paths+applyTo together", () => {
  const text = "---\npaths:\n  - \"src/**/*.ts\"\n  - 'docs/**'\napplyTo: '**'\n---\nCorpo"
  const parsed = parseRuleFrontmatter(text)
  assert.deepEqual(parsed.globs, ["src/**/*.ts", "docs/**", "**"])
})

test("parseRuleFrontmatter: CRLF and BOM", () => {
  const parsed = parseRuleFrontmatter("\uFEFF---\r\npaths: a.ts\r\n---\r\nCorpo\r\nlinha")
  assert.deepEqual(parsed.globs, ["a.ts"])
  assert.equal(parsed.body, "Corpo\nlinha")
})

test("parseRuleFrontmatter: missing closing --- means no frontmatter", () => {
  const text = "---\npaths: a.ts\nCorpo sem fecho"
  const parsed = parseRuleFrontmatter(text)
  assert.deepEqual(parsed.globs, [])
  assert.equal(parsed.hasFrontmatter, false)
  assert.equal(parsed.body, text)
})

test("parseRuleFrontmatter: no frontmatter and unrelated keys", () => {
  assert.deepEqual(parseRuleFrontmatter("Corpo\n---\noutra").globs, [])
  const parsed = parseRuleFrontmatter("---\ndescription: qualquer\npaths: a.ts\n---\nCorpo")
  assert.deepEqual(parsed.globs, ["a.ts"])
  // duplicate globs collapse, order kept
  const dup = parseRuleFrontmatter("---\npaths: a.ts, a.ts\n---\nCorpo")
  assert.deepEqual(dup.globs, ["a.ts"])
})

test("parseRuleFile/ruleFileTemplate: file kept, template carries typed globs", () => {
  assert.equal(parseRuleFile(".opencode/rules/x.md", "sem frontmatter").file, ".opencode/rules/x.md")
  const tpl = ruleFileTemplate("src/**/*.ts, docs/**")
  assert.deepEqual(parseRuleFrontmatter(tpl).globs, ["src/**/*.ts", "docs/**"])
  assert.deepEqual(parseRuleFrontmatter(ruleFileTemplate("")).globs, [])
})

test("ruleFileTemplate: each glob double-quoted, parser round-trips its own template", () => {
  const tpl = ruleFileTemplate("*.ts, {a,b}/**/*.md, docs/**")
  assert.ok(tpl.includes('  - "*.ts"'), tpl)
  assert.ok(tpl.includes('  - "{a,b}/**/*.md"'), tpl)
  assert.ok(tpl.includes('  - "docs/**"'), tpl)
  // the parser reads the template back exactly (round-trip)
  assert.deepEqual(parseRuleFrontmatter(tpl).globs, ["*.ts", "{a,b}/**/*.md", "docs/**"])
  // globs with a quote/backslash are escaped in the template and read back
  const tricky = ruleFileTemplate("a\\\\b")
  assert.deepEqual(parseRuleFrontmatter(tricky).globs, ["a\\\\b"])
})

// ---------- globs ----------

test("matchGlob: *, ** and ?", () => {
  assert.equal(matchGlob("*.ts", "a.ts"), true)
  assert.equal(matchGlob("*.ts", "src/a.ts"), false)
  assert.equal(matchGlob("**/*.ts", "a.ts"), true)
  assert.equal(matchGlob("**/*.ts", "src/deep/a.ts"), true)
  assert.equal(matchGlob("src/*.ts", "src/a.ts"), true)
  assert.equal(matchGlob("src/*.ts", "src/deep/a.ts"), false)
  assert.equal(matchGlob("src/?.ts", "src/a.ts"), true)
  assert.equal(matchGlob("src/?.ts", "src/ab.ts"), false)
  assert.equal(matchGlob("**", "qualquer/coisa.txt"), true)
  assert.equal(matchGlob("src/**", "src/a.ts"), true)
  assert.equal(matchGlob("a.ts", "b.ts"), false)
})

test("matchGlob: braces, nested and case-insensitive on Windows", () => {
  assert.equal(matchGlob("**/*.{ts,tsx}", "src/a.tsx"), true)
  assert.equal(matchGlob("**/*.{ts,tsx}", "src/a.js"), false)
  assert.equal(matchGlob("{src,lib}/**/*.ts", "lib/x/y.ts"), true)
  assert.equal(matchGlob("**/{a,{b,c}}.ts", "x/c.ts"), true)
  assert.equal(matchGlob("SRC/**/*.TS", "src/a.ts", true), true)
  assert.equal(matchGlob("SRC/**/*.TS", "src/a.ts", false), false)
})

test("matchGlob/expandBraces: hostile patterns stay bounded", () => {
  const evil = "{a,b}{c,d}{e,f}{g,h}{i,j}{k,l}{m,n}{o,p}{q,r}{s,t}"
  const expanded = expandBraces(evil)
  assert.ok(expanded.length <= 64, `expanded ${expanded.length}`)
  assert.equal(matchGlob(evil, "acegikmoqs"), true)
  assert.equal(matchGlob("x".repeat(600) + "*.ts", "a.ts"), false)
  assert.equal(matchGlob("**/*.ts", ""), false)
  assert.equal(matchGlob("", "a.ts"), false)
  assert.equal(matchGlob(undefined, "a.ts"), false)
})

test("matchGlob: a star-heavy pattern does not backtrack (iterative matcher)", () => {
  // `*a*a*a*…*b` against a long run of `a`s is the classic exponential
  // regex shape; the two-pointer matcher must finish fast.
  const pattern = "*a".repeat(200) + "*b"
  const candidate = "a".repeat(250)
  const started = Date.now()
  assert.equal(matchGlob(pattern, candidate), false)
  assert.ok(Date.now() - started < 100, `took ${Date.now() - started} ms`)
  assert.equal(matchGlob(pattern, candidate + "b"), true)
  assert.equal(matchGlob("*a*b*", "xaxbx"), true)
  assert.equal(matchGlob("a?c", "abc"), true)
  assert.equal(matchGlob("a?c", "ac"), false)
})

// ---------- context paths ----------

test("chipContextPaths/partContextPaths: only file-like chips and parts", () => {
  assert.deepEqual(
    chipContextPaths([
      { kind: "file", label: "src/a.ts" },
      { kind: "selection", label: "src/b.ts#L10-20" },
      { kind: "symbol", label: "src/c.ts#L3 · foo" },
      { kind: "folder", label: "src/pasta" },
      { kind: "image", label: "x.png" },
      { kind: "url", label: "https://exemplo.pt" },
      { kind: "terminal", label: "Terminal" },
    ]),
    ["src/a.ts", "src/b.ts", "src/c.ts", "src/pasta"],
  )
  assert.deepEqual(
    partContextPaths([
      { type: "file", filename: "src/a.ts" },
      { type: "text", text: "@src/b.ts#L5\ncodigo" },
      { type: "text", text: "olá @src/c.ts" },
      { type: "text", text: "sem caminho" },
    ]),
    ["src/a.ts", "src/b.ts"],
  )
})

test("mentionedPaths: @path and plain relative paths, suffixes stripped", () => {
  const got = mentionedPaths("vê @src/a.ts#L10-20 e docs/guia.md:42 e nota.txt, mas não isto.")
  assert.ok(got.includes("src/a.ts"))
  assert.ok(got.includes("docs/guia.md"))
  assert.ok(got.includes("nota.txt"))
  assert.deepEqual(mentionedPaths(""), [])
  assert.deepEqual(mentionedPaths("só palavras sem ficheiros"), [])
  assert.deepEqual(mentionedPaths("email foo@bar.com aqui"), [])
  // a POSIX absolute path keeps its leading `/` for the caller to relativise
  assert.ok(mentionedPaths("vê /src/a.ts e @/docs/guia.md").includes("/src/a.ts"))
  assert.ok(mentionedPaths("vê /src/a.ts e @/docs/guia.md").includes("/docs/guia.md"))
})

// ---------- selection and caps ----------

function rule(file: string, globs: string[], body: string): ParsedRule {
  return { file, globs, body, hasFrontmatter: globs.length > 0 }
}

test("selectRulesForPrompt: matches context, skips always-on and already sent", () => {
  const rules = [
    rule(".opencode/rules/ts.md", ["**/*.ts"], "Usa tipos."),
    rule(".opencode/rules/sempre.md", [], "Sempre.")]
  const picked = selectRulesForPrompt(rules, ["src/a.ts"])
  assert.deepEqual(picked.map((r) => r.file), [".opencode/rules/ts.md"])
  const sent = new Map([[picked[0].file, picked[0].hash]])
  assert.deepEqual(selectRulesForPrompt(rules, ["src/a.ts"], { alreadySent: sent }), [])
  const changed = selectRulesForPrompt([rule(".opencode/rules/ts.md", ["**/*.ts"], "Outra.")], ["src/a.ts"], {
    alreadySent: sent,
  })
  assert.equal(changed.length, 1)
})

test("selectRulesForPrompt: body and total caps, empty body skipped", () => {
  const big = "x".repeat(30_000)
  const picked = selectRulesForPrompt(
    [rule("a.md", ["**"], big), rule("b.md", ["**"], "y".repeat(30_000)), rule("c.md", ["**"], "  ")],
    ["f.ts"],
    { totalMaxChars: 25_000 },
  )
  assert.equal(picked.length, 1)
  assert.equal(picked[0].body.length, 20_000)
  assert.ok(rulePartText(picked[0]).length <= 20_000 + "Regras: a.md\n\n".length)
  assert.equal(capRuleBody(big).length, 20_000)
})

test("selectRulesForPrompt: Windows case-insensitive option", () => {
  const rules = [rule("a.md", ["SRC/**/*.TS"], "corpo")]
  assert.equal(selectRulesForPrompt(rules, ["src/x.ts"], { caseInsensitive: true }).length, 1)
  assert.equal(selectRulesForPrompt(rules, ["src/x.ts"]).length, 0)
})

test("withRuleParts: between chips and user text, input untouched", () => {
  const parts = [
    { type: "file" as const, filename: "src/a.ts" },
    { type: "text" as const, text: "pergunta" },
  ]
  const out = withRuleParts(parts, ["Regras: r.md\n\ncorpo"], "pergunta")
  assert.equal(parts.length, 2)
  assert.equal(out.length, 3)
  assert.deepEqual(out[1], { type: "text", text: "Regras: r.md\n\ncorpo", synthetic: true })
  assert.deepEqual(withRuleParts(parts, [], "pergunta"), parts)
  const noText = withRuleParts(parts, ["R"], "")
  assert.equal(noText.length, 3)
  assert.deepEqual(noText[2], { type: "text", text: "R", synthetic: true })
})

test("withRuleParts: rules go before the hook context (T62)", () => {
  const parts = [
    { type: "file" as const, filename: "src/a.ts" },
    { type: "text" as const, text: "contexto do hook", synthetic: true },
    { type: "text" as const, text: "pergunta" },
  ]
  const texts = withRuleParts(parts, ["R"], "pergunta").map((p) => ("text" in p ? p.text : p.type))
  assert.deepEqual(texts, ["file", "R", "contexto do hook", "pergunta"])
})

test("RuleSendTracker: once per session, clear on revert, new session fresh", () => {
  const tracker = new RuleSendTracker()
  const body = "corpo"
  tracker.record("s1", [{ file: "r.md", hash: ruleContentHash(body) }])
  assert.equal(selectRulesForPrompt([rule("r.md", ["**"], body)], ["a.ts"], { alreadySent: tracker.sentFor("s1") }).length, 0)
  assert.deepEqual(tracker.sentFiles("s1"), ["r.md"])
  tracker.clear("s1")
  assert.equal(selectRulesForPrompt([rule("r.md", ["**"], body)], ["a.ts"], { alreadySent: tracker.sentFor("s1") }).length, 1)
  // another session was never touched
  tracker.record("s2", [{ file: "r.md", hash: "outro" }])
  assert.equal(selectRulesForPrompt([rule("r.md", ["**"], body)], ["a.ts"], { alreadySent: tracker.sentFor("s2") }).length, 1)
})

// ---------- quick memory ----------

test("parseQuickMemory: # note vs normal messages", () => {
  assert.deepEqual(parseQuickMemory("# usar ponto e vírgula"), { kind: "memory", text: "usar ponto e vírgula" })
  assert.deepEqual(parseQuickMemory("#123 issue"), { kind: "normal" })
  assert.deepEqual(parseQuickMemory("## Título"), { kind: "normal" })
  assert.deepEqual(parseQuickMemory("#"), { kind: "normal" })
  assert.deepEqual(parseQuickMemory("#   "), { kind: "normal" })
  assert.deepEqual(parseQuickMemory("# nota\nsegunda linha"), { kind: "normal" })
  assert.deepEqual(parseQuickMemory("mensagem normal"), { kind: "normal" })
  assert.deepEqual(parseQuickMemory("  # nota com espaços à frente"), { kind: "memory", text: "nota com espaços à frente" })
})

test("appendMemoryBullet: returns only the text to append, from the raw bytes", () => {
  const enc = (s: string) => Buffer.from(s, "utf8")
  assert.equal(appendMemoryBullet(enc(""), "nota"), "- nota\n")
  assert.equal(appendMemoryBullet(enc("antiga\n"), "nota"), "- nota\n")
  assert.equal(appendMemoryBullet(enc("antiga"), "nota"), "\n- nota\n")
  assert.equal(appendMemoryBullet(enc("antiga\r\n"), "nota"), "- nota\r\n")
  assert.equal(appendMemoryBullet(enc("antiga\r\nsem fecho"), "nota"), "\r\n- nota\r\n")
  assert.equal(appendMemoryBullet(enc("antiga\n"), "  "), "")
  assert.equal(appendMemoryBullet(undefined, "nota"), "- nota\n")
  // invalid bytes are never re-encoded: only the appended text comes back
  const dirty = Buffer.from([0xff, 0xfe, 0x0a])
  assert.equal(appendMemoryBullet(dirty, "nota"), "- nota\n")
})

// ---------- names and config ----------

test("cleanRuleFileName/ruleFileNameError: separators, .. and reserved names", () => {
  assert.equal(cleanRuleFileName("testes"), "testes")
  assert.equal(cleanRuleFileName("testes.md"), "testes")
  assert.equal(cleanRuleFileName("  notas  "), "notas")
  for (const bad of ["", "..", "../x", "a/b", "a\\b", "con", "CON.md", "com1", "lpt9.txt", "a..b", "nome."]) {
    assert.equal(cleanRuleFileName(bad), undefined, bad)
  }
  assert.equal(ruleFileNameError("ok"), undefined)
  assert.ok(ruleFileNameError("") !== undefined)
  assert.ok(ruleFileNameError("a/b") !== undefined)
})

test("cleanRuleFileName: a colon is refused (Windows alternate data streams)", () => {
  assert.equal(cleanRuleFileName("a:b"), undefined)
  assert.equal(cleanRuleFileName("nome:outro"), undefined)
  assert.ok(ruleFileNameError("a:b") !== undefined)
})

test("instructionCoversRule: exact, glob and ./ entries load a rule", () => {
  assert.equal(instructionCoversRule([".opencode/rules/testes.md"], ".opencode/rules/testes.md"), true)
  assert.equal(instructionCoversRule([".opencode/rules/*.md"], ".opencode/rules/testes.md"), true)
  assert.equal(instructionCoversRule(["./.opencode/rules/*.md"], ".opencode/rules/testes.md"), true)
  assert.equal(instructionCoversRule(["./.opencode/rules/testes.md"], ".opencode/rules/testes.md"), true)
  assert.equal(instructionCoversRule([".opencode/rules/*.md"], ".github/instructions/x.instructions.md"), false)
  assert.equal(instructionCoversRule([], ".opencode/rules/testes.md"), false)
  assert.equal(instructionCoversRule(undefined, ".opencode/rules/testes.md"), false)
  assert.equal(
    serverInstructionsCoverRule({ instructions: ["https://exemplo.pt/regras.md", ".opencode/rules/**"] }, ".opencode/rules/a.md"),
    true,
  )
  assert.equal(serverInstructionsCoverRule({ instructions: ["AGENTS.md"] }, ".opencode/rules/a.md"), false)
})

test("instructionsOf/hasInstruction/mergeInstructionIntoConfig", () => {
  assert.deepEqual(instructionsOf({ instructions: ["a.md", 3, ""] }), ["a.md"])
  assert.deepEqual(instructionsOf({}), [])
  assert.equal(hasInstruction({ instructions: ["a.md"] }, "a.md"), true)
  assert.equal(hasInstruction({ instructions: ["a.md"] }, "b.md"), false)
  const merged = mergeInstructionIntoConfig({ other: 1, instructions: ["a.md"] }, "b.md")
  assert.deepEqual(merged, { other: 1, instructions: ["a.md", "b.md"] })
  const dup = mergeInstructionIntoConfig({ instructions: ["a.md"] }, "a.md")
  assert.deepEqual(dup.instructions, ["a.md"])
  const fromString = mergeInstructionIntoConfig({ instructions: "a.md" }, "b.md")
  assert.deepEqual(fromString.instructions, ["a.md", "b.md"])
})

test("mentionedPaths: a pasted log does not give thousands of candidates", () => {
  const log = Array.from({ length: 5000 }, (_, i) => `at src/file${i}.ts:${i}`).join("\n")
  const found = mentionedPaths(log)
  assert.equal(found.length, 200)
  assert.equal(found[0], "src/file0.ts")
})
