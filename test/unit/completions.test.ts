import assert from "node:assert/strict"
import { test } from "node:test"
import {
  CURSOR_MARKER,
  CompletionCache,
  FailureTracker,
  NEIGHBOUR_MAX_CHARS,
  buildCompletionPrompt,
  buildNextEditPrompt,
  cleanCompletion,
  clipWindows,
  completionCacheKey,
  completionsStatusText,
  formatNeighbours,
  isLoopbackHost,
  isSensitiveFileName,
  joinChatCompletionsUrl,
  parseCompletionUrl,
  parseNextEdit,
  providerBaseURL,
  providerSummaries,
  secretKeyForOrigin,
  shouldAutoRequest,
  typedAheadRemainder,
  urlOrigin,
  validateNextEdit,
} from "../../src/core/completions.ts"

// ---------- URLs, origins, secrets ----------

test("urlOrigin: scheme host port, invalid gives undefined", () => {
  assert.equal(urlOrigin("https://api.example.com:8443/v1/chat"), "https://api.example.com:8443")
  assert.equal(urlOrigin("http://127.0.0.1:4000/"), "http://127.0.0.1:4000")
  assert.equal(urlOrigin("not a url"), undefined)
})

test("isLoopbackHost: localhost, a real IPv4 127.x.x.x and ::1 only", () => {
  assert.equal(isLoopbackHost("localhost"), true)
  assert.equal(isLoopbackHost("127.0.0.1"), true)
  assert.equal(isLoopbackHost("127.5.0.9"), true)
  assert.equal(isLoopbackHost("::1"), true)
  assert.equal(isLoopbackHost("[::1]"), true)
  assert.equal(isLoopbackHost("192.168.1.5"), false)
  assert.equal(isLoopbackHost("api.example.com"), false)
  // A hostname that merely starts with "127." is not loopback (spec 4).
  assert.equal(isLoopbackHost("127.evil.com"), false)
  assert.equal(isLoopbackHost("127.0.0.1.evil.com"), false)
  assert.equal(isLoopbackHost("127.256.0.1"), false)
  assert.equal(isLoopbackHost("127.0.0"), false)
  assert.equal(isLoopbackHost("127.0.0.1.5"), false)
  assert.equal(isLoopbackHost("127.00.0.1"), false)
})

test("parseCompletionUrl: http only for loopback, https everywhere, no credentials", () => {
  assert.ok(parseCompletionUrl("https://api.example.com"))
  assert.ok(parseCompletionUrl("http://127.0.0.1:4000"))
  assert.ok(parseCompletionUrl("http://localhost:11434"))
  assert.equal(parseCompletionUrl("http://api.example.com"), undefined)
  assert.equal(parseCompletionUrl("ftp://127.0.0.1"), undefined)
  assert.equal(parseCompletionUrl("https://user:pass@api.example.com"), undefined)
  assert.equal(parseCompletionUrl(""), undefined)
})

test("secretKeyForOrigin: contains the encoded origin", () => {
  const key = secretKeyForOrigin("https://api.example.com:8443")
  assert.match(key, /opencodeChat\.completionsKey:/)
  assert.match(key, /api\.example\.com/)
  assert.notEqual(key, secretKeyForOrigin("http://127.0.0.1:4000"))
})

test("joinChatCompletionsUrl: with/without /v1 and trailing slash gives one endpoint", () => {
  const expected = "https://api.example.com/v1/chat/completions"
  assert.equal(joinChatCompletionsUrl("https://api.example.com"), expected)
  assert.equal(joinChatCompletionsUrl("https://api.example.com/"), expected)
  assert.equal(joinChatCompletionsUrl("https://api.example.com/v1"), expected)
  assert.equal(joinChatCompletionsUrl("https://api.example.com/v1/"), expected)
  assert.equal(joinChatCompletionsUrl("https://api.example.com/base"), "https://api.example.com/base/v1/chat/completions")
  assert.equal(joinChatCompletionsUrl("https://api.example.com/v1/chat/completions"), expected)
  assert.equal(joinChatCompletionsUrl("http://api.example.com"), undefined)
  assert.equal(joinChatCompletionsUrl(""), undefined)
})

test("providerSummaries: raw shape mapped to {id, baseURL}, apiKey stays inside", () => {
  const raw = {
    providers: [
      {
        id: "gateway",
        name: "Gateway",
        options: { baseURL: "http://127.0.0.1:4000", apiKey: "segredo-cru" },
        models: { executor: { id: "executor" } },
      },
      { id: "other", options: {}, models: {} },
      { id: "noopts" },
      { options: { baseURL: "https://sem-id.example" } },
      "junk",
      null,
    ],
  }
  const summaries = providerSummaries(raw)
  assert.deepEqual(summaries, [
    { id: "gateway", baseURL: "http://127.0.0.1:4000" },
    { id: "other" },
    { id: "noopts" },
  ])
  // The raw apiKey must not leave the mapper (spec 8).
  assert.doesNotMatch(JSON.stringify(summaries), /segredo/)
  assert.deepEqual(providerSummaries(undefined), [])
  assert.deepEqual(providerSummaries([{ id: "g", options: { baseURL: "https://a.b" } }]), [
    { id: "g", baseURL: "https://a.b" },
  ])
})

test("providerBaseURL: baseURL of the model's provider among the summaries", () => {
  const summaries = [
    { id: "gateway", baseURL: "http://127.0.0.1:4000" },
    { id: "other" },
  ]
  assert.equal(providerBaseURL(summaries, "gateway/muse-ember"), "http://127.0.0.1:4000")
  assert.equal(providerBaseURL(summaries, "other/x"), undefined)
  assert.equal(providerBaseURL(summaries, "missing/x"), undefined)
  assert.equal(providerBaseURL(undefined, "gateway/x"), undefined)
  assert.equal(providerBaseURL([], "gateway/x"), undefined)
})

// ---------- sensitive files ----------

test("isSensitiveFileName: secret-holding names are excluded", () => {
  for (const name of [
    ".env",
    ".env.local",
    "config/.env.production",
    "cert.pem",
    "server.key",
    "bundle.pfx",
    "id_rsa",
    "id_rsa.pub",
    ".npmrc",
    ".netrc",
    ".git-credentials",
    "credentials.json",
    "secrets.yaml",
    ".gateway-key",
    "src\\.env",
    // Review additions (spec 7).
    "prod.env",
    "backup.p12",
    "deploy.ppk",
    "release.jks",
    "app.keystore",
    "vault.kdbx",
    "id_ed25519",
    "id_ed25519.pub",
    "id_ecdsa",
    "id_dsa",
    "auth.json",
    ".pypirc",
    ".htpasswd",
    "terraform.tfvars",
    "terraform.tfstate",
    ".ssh/id_ed25519",
    "home/user/.ssh/config",
    "home/user/.aws/credentials",
    "home/user/.gnupg/secring.gpg",
    "project/.ssh/known_hosts",
  ]) {
    assert.equal(isSensitiveFileName(name), true, name)
  }
  for (const name of [
    "src/index.ts",
    "README.md",
    "env.ts",
    "mysecrets.ts",
    "keys.ts",
    // Similar-looking but not secret-bearing.
    ".sshrc.ts",
    "aws-config.ts",
    "src/.aws.ts",
  ]) {
    assert.equal(isSensitiveFileName(name), false, name)
  }
})

// ---------- windows / neighbours ----------

test("clipWindows: 2000 chars each, nearest the cursor", () => {
  const prefix = "a".repeat(2500) + "BCURSOR"
  const suffix = "SUFFIX" + "b".repeat(2500)
  const clipped = clipWindows(prefix, suffix)
  assert.equal(clipped.prefix.length, 2000)
  assert.ok(clipped.prefix.endsWith("BCURSOR"))
  assert.equal(clipped.suffix.length, 2000)
  assert.ok(clipped.suffix.startsWith("SUFFIX"))
  assert.deepEqual(clipWindows("ab", "cd"), { prefix: "ab", suffix: "cd" })
})

test("formatNeighbours: first 50 lines, sensitive files skipped", () => {
  const long = Array.from({ length: 60 }, (_, i) => `line${i}`).join("\n")
  const out = formatNeighbours([
    { name: "src/util.ts", text: long },
    { name: ".env", text: "SECRET=1" },
    { name: "empty.ts", text: "   " },
  ])
  assert.match(out, /src\/util\.ts/)
  assert.match(out, /line49/)
  assert.doesNotMatch(out, /line50/)
  assert.doesNotMatch(out, /SECRET/)
  assert.doesNotMatch(out, /empty\.ts/)
})

test("formatNeighbours: total text capped at 8000 characters (spec 2)", () => {
  assert.equal(NEIGHBOUR_MAX_CHARS, 8000)
  const neighbours = Array.from({ length: 10 }, (_, i) => ({
    name: `src/f${i}.ts`,
    text: "x".repeat(50 * 20),
  }))
  const out = formatNeighbours(neighbours)
  assert.ok(out.length <= NEIGHBOUR_MAX_CHARS, `length ${out.length}`)
})

test("shouldAutoRequest: only closing punctuation to the right", () => {
  assert.equal(shouldAutoRequest(""), true)
  assert.equal(shouldAutoRequest(")"), true)
  assert.equal(shouldAutoRequest("]);"), true)
  assert.equal(shouldAutoRequest("  }  "), true)
  assert.equal(shouldAutoRequest(" + 1"), false)
  assert.equal(shouldAutoRequest(".toString()"), false)
  assert.equal(shouldAutoRequest("activeItem"), false)
})

test("buildCompletionPrompt: one block with a cursor marker, no newline next to it (spec 14)", () => {
  const { system, user } = buildCompletionPrompt({
    prefix: "const x = ",
    suffix: ";\n",
    languageId: "typescript",
    fileName: "src/a.ts",
    neighbours: "--- src/b.ts ---\nexport const y = 1",
  })
  assert.match(system, /ONLY/)
  // The prefix is glued to the marker and the suffix starts right after
  // it: no added newline is ambiguous about which side it belongs to.
  assert.match(user, new RegExp(`<code>const x = ${CURSOR_MARKER};\\n</code>`))
  assert.doesNotMatch(user, /<before>|<after>/)
  assert.match(user, /src\/b\.ts/)
})

test("buildNextEditPrompt: numbered lines and strict JSON instruction", () => {
  const { system, user } = buildNextEditPrompt({
    lines: [
      { line: 41, text: "const a = 1" },
      { line: 42, text: "const b = 2" },
    ],
    cursorLine: 42,
    languageId: "python",
  })
  assert.match(system, /JSON/)
  assert.match(user, /41: const a = 1/)
  assert.match(user, /42: const b = 2/)
})

// ---------- cache ----------

test("completionCacheKey: differs by model, origin, language, prefix or suffix", () => {
  const base = { model: "m", origin: "https://a", languageId: "ts", prefix: "p", suffix: "s" }
  const key = completionCacheKey(base)
  assert.equal(completionCacheKey(base), key)
  assert.notEqual(completionCacheKey({ ...base, model: "m2" }), key)
  assert.notEqual(completionCacheKey({ ...base, origin: "https://b" }), key)
  assert.notEqual(completionCacheKey({ ...base, suffix: "s2" }), key)
})

test("CompletionCache: LRU eviction at 100, touch refreshes, empty not stored", () => {
  const cache = new CompletionCache(100)
  for (let i = 0; i < 100; i++) cache.set(`k${i}`, `v${i}`)
  assert.equal(cache.get("k0"), "v0")
  cache.set("k100", "v100")
  assert.equal(cache.size, 100)
  assert.equal(cache.get("k1"), undefined)
  assert.equal(cache.get("k0"), "v0")
  cache.set("empty", "")
  assert.equal(cache.get("empty"), undefined)
})

test("typedAheadRemainder: keeps the untyped rest, rejects mismatches", () => {
  assert.equal(typedAheadRemainder("helloWorld", "hello"), "World")
  assert.equal(typedAheadRemainder("helloWorld", "helloWorld"), undefined)
  assert.equal(typedAheadRemainder("helloWorld", "hellx"), undefined)
  assert.equal(typedAheadRemainder("helloWorld", ""), undefined)
})

// ---------- response cleaning ----------

test("cleanCompletion: strips one outer fence, keeps inner newlines/indentation", () => {
  const out = cleanCompletion("```ts\n  const a = 1\n  const b = 2\n```", {
    prefix: "function f() {\n",
    suffix: "\n}",
    eol: "\n",
  })
  assert.equal(out, "  const a = 1\n  const b = 2")
})

test("cleanCompletion: code that legitimately contains a fence is not emptied", () => {
  const out = cleanCompletion("const s = `\n```\n`;", {
    prefix: "x\n",
    suffix: "",
    eol: "\n",
  })
  assert.equal(out, "const s = `\n```\n`;")
})

test("cleanCompletion: suffix overlap that is only closers keeps the balanced ones (spec 11)", () => {
  // `print(|)` + `foo(bar)`: the document's `)` must not be eaten.
  assert.equal(
    cleanCompletion("foo(bar)", { prefix: "print(", suffix: ")\n", eol: "\n" }),
    "foo(bar)",
  )
  // `foo(bar))`: only the excess closer is a duplicate of the suffix.
  assert.equal(
    cleanCompletion("foo(bar))", { prefix: "print(", suffix: ")\n", eol: "\n" }),
    "foo(bar)",
  )
  // `x)`: the closer matches nothing inside the completion — it belongs
  // to the suffix and is dropped.
  assert.equal(cleanCompletion("x)", { prefix: "f(", suffix: ")", eol: "\n" }), "x")
})

test("cleanCompletion: cuts the longest overlap with the suffix, incl. a lone ')'", () => {
  const mono = cleanCompletion("foo(bar));", { prefix: "g(", suffix: ");\nnext();", eol: "\n" })
  assert.equal(mono, "foo(bar)")
  const paren = cleanCompletion("x + y)", { prefix: "const r = f(", suffix: ")", eol: "\n" })
  assert.equal(paren, "x + y")
  const none = cleanCompletion("abc", { prefix: "p", suffix: "xyz", eol: "\n" })
  assert.equal(none, "abc")
})

test("cleanCompletion: CRLF is normalised BEFORE the overlap comparisons (spec 10)", () => {
  // A CRLF document: prefix/suffix carry \r\n; the raw reply uses \n.
  const out = cleanCompletion("foo(bar)\r\nbaz()", {
    prefix: "print(\r\n",
    suffix: "\r\n}",
    eol: "\r\n",
  })
  assert.equal(out, "foo(bar)\r\nbaz()")
  // Overlap with a CRLF suffix matches too (the suffix is normalised first).
  const cut = cleanCompletion("x\r\ny\r\n", {
    prefix: "a\r\n",
    suffix: "y\r\n",
    eol: "\r\n",
  })
  assert.equal(cut, "x\r\n")
})

test("cleanCompletion: line-prefix echo needs at least 3 chars (spec 12)", () => {
  // A lone "}" or "(" on the line is content, never an echo to drop.
  assert.equal(cleanCompletion("} else {", { prefix: "if (x) {\n}", suffix: "", eol: "\n" }), "} else {")
  assert.equal(cleanCompletion("(arg)", { prefix: "f(\n(", suffix: "", eol: "\n" }), "(arg)")
  // Two characters are still content.
  assert.equal(cleanCompletion("ab", { prefix: "x\nab", suffix: "", eol: "\n" }), "ab")
  // Three or more: the echo is dropped (existing behaviour).
  assert.equal(
    cleanCompletion("const total = compute();", {
      prefix: "function f() {\n  const total = ",
      suffix: "\n}",
      eol: "\n",
    }),
    "compute();",
  )
})

test("cleanCompletion: drops repetition of the current line prefix", () => {
  const out = cleanCompletion("const total = compute();", {
    prefix: "function f() {\n  const total = ",
    suffix: "\n}",
    eol: "\n",
  })
  assert.equal(out, "compute();")
})

test("cleanCompletion: prose refusals and empty replies are rejected", () => {
  const opts = { prefix: "p\n", suffix: "", eol: "\n" }
  assert.equal(cleanCompletion("I can't help with that.", opts), undefined)
  assert.equal(cleanCompletion("Sorry, I cannot complete this.", opts), undefined)
  assert.equal(cleanCompletion("", opts), undefined)
  assert.equal(cleanCompletion("   \n  ", opts), undefined)
  assert.equal(cleanCompletion(undefined, opts), undefined)
  assert.equal(cleanCompletion(42, opts), undefined)
})

test("cleanCompletion: normalises EOL to CRLF documents", () => {
  const out = cleanCompletion("a\nb\r\nc\rd", { prefix: "p\n", suffix: "", eol: "\r\n" })
  assert.equal(out, "a\r\nb\r\nc\r\nd")
})

test("cleanCompletion: leading whitespace is meaningful and preserved", () => {
  const out = cleanCompletion("    indented()", { prefix: "if (x) {\n", suffix: "", eol: "\n" })
  assert.equal(out, "    indented()")
})

// ---------- next edit parsing/validation ----------

test("parseNextEdit: strict JSON only, fences stripped, junk rejected", () => {
  assert.deepEqual(parseNextEdit('{"line":3,"oldText":"a","newText":"b"}'), {
    line: 3,
    oldText: "a",
    newText: "b",
  })
  assert.deepEqual(parseNextEdit('```json\n{"line":1,"oldText":"x","newText":"y"}\n```'), {
    line: 1,
    oldText: "x",
    newText: "y",
  })
  assert.equal(parseNextEdit("Here is the edit: {}"), undefined)
  assert.equal(parseNextEdit('{"line":0,"oldText":"","newText":"b"}'), undefined)
  assert.equal(parseNextEdit('{"line":2,"oldText":"a","newText":"a"}'), undefined)
  assert.equal(parseNextEdit('{"line":"2","oldText":"a","newText":"b"}'), undefined)
  assert.equal(parseNextEdit(""), undefined)
})

test("validateNextEdit: exact match at the given line within the window", () => {
  const lines = ["one", "two", "three"]
  assert.deepEqual(validateNextEdit({ line: 2, oldText: "two", newText: "TWO" }, lines, 1), {
    lineIndex: 1,
    oldText: "two",
    newText: "TWO",
  })
  // Multi-line oldText.
  assert.deepEqual(
    validateNextEdit({ line: 1, oldText: "one\ntwo", newText: "1\n2" }, lines, 0),
    { lineIndex: 0, oldText: "one\ntwo", newText: "1\n2" },
  )
  // Wrong line but unique in window: resolved.
  assert.deepEqual(validateNextEdit({ line: 9, oldText: "three", newText: "3" }, lines, 1), {
    lineIndex: 2,
    oldText: "three",
    newText: "3",
  })
})

test("validateNextEdit: exact match at the given line wins over duplicates", () => {
  const dupes = ["same", "same", "other"]
  assert.deepEqual(validateNextEdit({ line: 1, oldText: "same", newText: "x" }, dupes, 2), {
    lineIndex: 0,
    oldText: "same",
    newText: "x",
  })
  // Wrong line + duplicate matches in the window: ambiguous, discarded.
  assert.equal(validateNextEdit({ line: 9, oldText: "same", newText: "x" }, dupes, 2), undefined)
})

test("validateNextEdit: stale or out-of-window edits are discarded", () => {
  const dupes = ["same", "same", "other"]
  assert.equal(validateNextEdit({ line: 3, oldText: "gone", newText: "x" }, dupes, 2), undefined)
  const far = Array.from({ length: 80 }, (_, i) => `l${i}`)
  assert.equal(validateNextEdit({ line: 75, oldText: "l74", newText: "x" }, far, 0), undefined)
  assert.equal(validateNextEdit({ line: 1, oldText: "l0", newText: "l0" }, far, 0), undefined)
})

// ---------- failure backoff / status ----------

test("FailureTracker: pauses 60s after 3 consecutive failures, success resets", () => {
  const t = new FailureTracker()
  assert.equal(t.recordFailure(0), false)
  assert.equal(t.recordFailure(1000), false)
  assert.equal(t.recordFailure(2000), true)
  assert.equal(t.isPaused(2000), true)
  assert.equal(t.isPaused(61999), true)
  assert.equal(t.isPaused(62000), false)
  t.recordSuccess()
  assert.equal(t.isPaused(2000), false)
  assert.equal(t.consecutive, 0)
})

test("completionsStatusText: pt-PT on/off/paused labels", () => {
  assert.equal(completionsStatusText(true, false), "Sugestões: ligadas")
  assert.equal(completionsStatusText(false, false), "Sugestões: desligadas")
  assert.equal(completionsStatusText(true, true), "Sugestões: pausadas")
})
