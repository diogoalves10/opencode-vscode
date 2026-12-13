import assert from "node:assert/strict"
import { test } from "node:test"
import {
  DICTATION_SILENCE_AFTER_TEXT_MS,
  DICTATION_SILENCE_NO_TEXT_MS,
  SPEECH_CHUNK_MAX,
  dictationDeadline,
  dictationShouldStop,
  dictatedInsertion,
  pickSpeechVoice,
  speechChunks,
  speechTextFromMarkdown,
  turnSpeechText,
} from "../../src/core/voice.ts"

// ---------- speech text from Markdown ----------

test("speechTextFromMarkdown: drops fenced code blocks entirely", () => {
  const md = "Antes.\n\n```ts\nconst x = 1\nconsole.log(x)\n```\n\nDepois."
  assert.equal(speechTextFromMarkdown(md), "Antes. Depois.")
})

test("speechTextFromMarkdown: unterminated fence drops to EOF", () => {
  assert.equal(speechTextFromMarkdown("Antes.\n\n```\ncodigo sem fecho"), "Antes.")
})

test("speechTextFromMarkdown: tilde fences and info strings drop too", () => {
  assert.equal(speechTextFromMarkdown("A\n~~~python\nprint(1)\n~~~\nB"), "A B")
})

test("speechTextFromMarkdown: inline code keeps its text without ticks", () => {
  assert.equal(speechTextFromMarkdown("Usa `npm test` para testar."), "Usa npm test para testar.")
  assert.equal(speechTextFromMarkdown("O ``duplo`` tick."), "O duplo tick.")
})

test("speechTextFromMarkdown: links keep their text, URLs never spoken", () => {
  assert.equal(
    speechTextFromMarkdown("Vê [a documentação](https://exemplo.com/a?b=1) e https://exemplo.com/x agora."),
    "Vê a documentação e agora.",
  )
  assert.equal(speechTextFromMarkdown("Autolink <https://exemplo.com> aqui."), "Autolink aqui.")
  assert.equal(speechTextFromMarkdown("Email <ana@exemplo.com> aqui."), "Email aqui.")
  assert.equal(speechTextFromMarkdown("Ref [texto][1].\n\n[1]: https://exemplo.com"), "Ref texto.")
})

test("speechTextFromMarkdown: headings, lists, quotes and tables lose their marks", () => {
  const md = "# Título\n\n- item um\n- item dois\n\n> citação\n\n| A | B |\n|---|---|\n| 1 | 2 |"
  // Blocks end with a full stop (item 13); the table row is one block.
  assert.equal(speechTextFromMarkdown(md), "Título. item um. item dois. citação A B. 1 2.")
})

test("speechTextFromMarkdown: emphasis and strikethrough keep the words", () => {
  assert.equal(speechTextFromMarkdown("**negrito** e *itálico* e ~~riscado~~ fim."), "negrito e itálico e riscado fim.")
})

test("speechTextFromMarkdown: HTML tags go, inner text stays", () => {
  assert.equal(speechTextFromMarkdown("<p>Olá <b>mundo</b>.</p>"), "Olá mundo.")
  assert.equal(speechTextFromMarkdown("A &amp; B &lt; C"), "A & B < C")
})

test("speechTextFromMarkdown: images keep their alt text", () => {
  assert.equal(speechTextFromMarkdown("Foto ![gato preto](img.png) fim."), "Foto gato preto fim.")
})

test("speechTextFromMarkdown: indented code after a blank line drops", () => {
  assert.equal(speechTextFromMarkdown("Parágrafo.\n\n    codigo indentado\n\nDepois."), "Parágrafo. Depois.")
})

test("speechTextFromMarkdown: empty and non-string input yield empty", () => {
  assert.equal(speechTextFromMarkdown(""), "")
  assert.equal(speechTextFromMarkdown(null), "")
  assert.equal(speechTextFromMarkdown(42), "")
  assert.equal(speechTextFromMarkdown("   \n\n  "), "")
})

test("turnSpeechText: only text parts, joined and cleaned", () => {
  const parts = [
    { type: "reasoning", text: "pensamento secreto" },
    { type: "text", text: "# Olá\n\nPrimeira **parte**." },
    { type: "tool", text: "não entra" },
    { type: "text", text: "Segunda parte com `codigo`." },
  ]
  assert.equal(turnSpeechText(parts), "Olá. Primeira parte. Segunda parte com codigo.")
})

test("turnSpeechText: malformed parts count as absent", () => {
  assert.equal(turnSpeechText([null, 7, {}, { type: "text" }]), "")
  assert.equal(turnSpeechText("não é lista" as unknown as unknown[]), "")
})

// ---------- chunking ----------

test("speechChunks: short text is one chunk", () => {
  assert.deepEqual(speechChunks("Texto curto."), ["Texto curto."])
  assert.deepEqual(speechChunks("  espaços   a    mais  "), ["espaços a mais"])
})

test("speechChunks: empty text yields no chunks", () => {
  assert.deepEqual(speechChunks(""), [])
  assert.deepEqual(speechChunks("   "), [])
  assert.deepEqual(speechChunks(undefined), [])
})

test("speechChunks: packs sentences up to the limit, at sentence ends", () => {
  const s1 = "A".repeat(90) + "."
  const s2 = "B".repeat(90) + "."
  const s3 = "C".repeat(90) + "."
  const chunks = speechChunks(`${s1} ${s2} ${s3}`)
  assert.equal(chunks.length, 2)
  assert.equal(chunks[0], `${s1} ${s2}`)
  assert.equal(chunks[1], s3)
  assert.ok(chunks.every((c) => c.length <= SPEECH_CHUNK_MAX))
})

test("speechChunks: a long sentence hard-splits at a space", () => {
  const text = Array.from({ length: 60 }, () => "palavra").join(" ")
  const chunks = speechChunks(text)
  assert.ok(chunks.length > 1)
  assert.ok(chunks.every((c) => c.length <= SPEECH_CHUNK_MAX))
  assert.equal(chunks.join(" "), text)
})

test("speechChunks: a word longer than the limit hard-splits at the limit", () => {
  const chunks = speechChunks("x".repeat(450))
  assert.equal(chunks.length, 3)
  assert.ok(chunks.every((c) => c.length <= SPEECH_CHUNK_MAX))
  assert.equal(chunks.join(""), "x".repeat(450))
})

test("speechChunks: custom limit is honoured, invalid falls back to 200", () => {
  assert.deepEqual(speechChunks("Um. Dois. Tres.", 6), ["Um.", "Dois.", "Tres."])
  assert.ok(speechChunks("a".repeat(250), 0).every((c) => c.length <= 200))
})

// ---------- voice choice ----------

test("pickSpeechVoice: pt-PT wins over pt and default", () => {
  const voices = [
    { name: "en", lang: "en-US", default: true },
    { name: "br", lang: "pt-BR" },
    { name: "pt", lang: "pt-PT" },
  ]
  assert.equal(pickSpeechVoice(voices)?.name, "pt")
})

test("pickSpeechVoice: pt_PT underscore form counts as pt-PT", () => {
  const voices = [
    { name: "br", lang: "pt-BR" },
    { name: "pt", lang: "pt_PT" },
  ]
  assert.equal(pickSpeechVoice(voices)?.name, "pt")
})

test("pickSpeechVoice: any pt voice beats the default", () => {
  const voices = [
    { name: "en", lang: "en-US", default: true },
    { name: "br", lang: "pt-BR" },
  ]
  assert.equal(pickSpeechVoice(voices)?.name, "br")
})

test("pickSpeechVoice: default, then first voice", () => {
  assert.equal(
    pickSpeechVoice([
      { name: "fr", lang: "fr-FR" },
      { name: "en", lang: "en-US", default: true },
    ])?.name,
    "en",
  )
  assert.equal(pickSpeechVoice([{ name: "fr", lang: "fr-FR" }])?.name, "fr")
})

test("pickSpeechVoice: no voices yields undefined", () => {
  assert.equal(pickSpeechVoice([]), undefined)
  assert.equal(pickSpeechVoice(undefined as unknown as []), undefined)
})

// ---------- dictation silence ----------

test("dictationShouldStop: 2 s after the last change once text was dictated", () => {
  const timing = { startedAt: 1000, firstTextAt: 2000, lastChangeAt: 2500 }
  assert.equal(dictationShouldStop(timing, 2500 + DICTATION_SILENCE_AFTER_TEXT_MS - 1), false)
  assert.equal(dictationShouldStop(timing, 2500 + DICTATION_SILENCE_AFTER_TEXT_MS), true)
})

test("dictationShouldStop: 15 s from the start when nothing was said", () => {
  const timing = { startedAt: 1000 }
  assert.equal(dictationShouldStop(timing, 1000 + DICTATION_SILENCE_NO_TEXT_MS - 1), false)
  assert.equal(dictationShouldStop(timing, 1000 + DICTATION_SILENCE_NO_TEXT_MS), true)
})

test("dictationShouldStop: invalid marks never stop", () => {
  assert.equal(dictationShouldStop({ startedAt: Number.NaN }, 10 ** 12), false)
  assert.equal(dictationShouldStop(undefined as unknown as { startedAt: number }, 10 ** 12), false)
  assert.equal(dictationShouldStop({ startedAt: 0 }, Number.NaN), false)
})

test("dictationDeadline: matches the stop rule", () => {
  assert.equal(dictationDeadline({ startedAt: 1000 }), 1000 + DICTATION_SILENCE_NO_TEXT_MS)
  assert.equal(
    dictationDeadline({ startedAt: 1000, firstTextAt: 2000, lastChangeAt: 3000 }),
    3000 + DICTATION_SILENCE_AFTER_TEXT_MS,
  )
  assert.equal(dictationDeadline({ startedAt: 1000, firstTextAt: 2000 }), 2000 + DICTATION_SILENCE_AFTER_TEXT_MS)
})

// ---------- dictated insertion ----------

test("dictatedInsertion: trims and separates from the text before the caret", () => {
  assert.equal(dictatedInsertion("Olá", "mundo"), " mundo")
  assert.equal(dictatedInsertion("Olá ", " mundo "), "mundo")
  assert.equal(dictatedInsertion("", "mundo"), "mundo")
  assert.equal(dictatedInsertion("Olá\n", "mundo"), "mundo")
})

test("dictatedInsertion: empty dictated text inserts nothing", () => {
  assert.equal(dictatedInsertion("Olá", ""), "")
  assert.equal(dictatedInsertion("Olá", "   "), "")
  assert.equal(dictatedInsertion("Olá", undefined), "")
  assert.equal(dictatedInsertion(undefined, "mundo"), "mundo")
})

test("speechTextFromMarkdown: identifiers and operators survive emphasis rules", () => {
  assert.equal(speechTextFromMarkdown("A snake_case_name aqui."), "A snake_case_name aqui.")
  assert.equal(speechTextFromMarkdown("Calcula 2 * 3 * 4 por favor."), "Calcula 2 * 3 * 4 por favor.")
  assert.equal(speechTextFromMarkdown("**negrito** e *itálico* fim."), "negrito e itálico fim.")
})

test("speechTextFromMarkdown: inline code is protected before other rules", () => {
  assert.equal(speechTextFromMarkdown("Usa `a_b_c` no código."), "Usa a_b_c no código.")
  assert.equal(speechTextFromMarkdown("A tag `<div>` é markup."), "A tag <div> é markup.")
})

test("speechTextFromMarkdown: only real HTML tags are removed", () => {
  assert.equal(speechTextFromMarkdown("a < b and c > d, ok?"), "a < b and c > d, ok?")
  assert.equal(speechTextFromMarkdown("<p>Olá <b>mundo</b>.</p>"), "Olá mundo.")
})

test("speechTextFromMarkdown: nested list items after a blank line are kept", () => {
  assert.equal(
    speechTextFromMarkdown("- a\n\n    - b\n- c"),
    "a. b. c.",
  )
  assert.equal(
    speechTextFromMarkdown("- a\n\n    continuação indentada\n- c"),
    "a. continuação indentada c.",
  )
})

test("speechTextFromMarkdown: headings and list items end with a full stop", () => {
  assert.equal(
    speechTextFromMarkdown("# Título\n\n- Primeiro item\n- Segundo item"),
    "Título. Primeiro item. Segundo item.",
  )
  assert.equal(
    speechTextFromMarkdown("| A | B |\n|---|---|\n| 1 | 2 |"),
    "A B. 1 2.",
  )
})

test("speechChunks: decimals and file names are not split at dots", () => {
  const text = (`O valor é 3.5 em chat.js e ` + "x ".repeat(120)).trim()
  const chunks = speechChunks(text)
  assert.equal(chunks.join(" "), text)
  for (const c of chunks) assert.ok(!c.endsWith("3."), JSON.stringify(c))
})

test("speechChunks: joining chunks reproduces the cleaned text, also leading dots", () => {
  const cases = [
    "...começo com reticências. Depois outra frase! E mais uma? Sim...",
    "Frase um. Frase dois! Frase três? Frase quatro sem ponto",
    "... só reticências ...",
  ]
  for (const raw of cases) {
    const chunks = speechChunks(raw)
    assert.equal(chunks.join(" "), raw.replace(/\s+/g, " ").trim(), JSON.stringify(raw))
  }
  // A single over-long word hard-splits exactly at the limit: joining
  // with "" reproduces it (no character lost or invented).
  const word = "a".repeat(450)
  assert.equal(speechChunks(word).join(""), word)
})

test("dictatedInsertion: end-of-selection rule and trailing space", () => {
  // before = text up to the END of the selection, after = the rest.
  assert.equal(dictatedInsertion("Olá mundo", "palavra", " resto"), " palavra")
  assert.equal(dictatedInsertion("Olá ", "palavra", "resto"), "palavra ")
  assert.equal(dictatedInsertion("Olá", "palavra", ". resto"), " palavra")
  assert.equal(dictatedInsertion("", "palavra", ""), "palavra")
})

test("voice copy parity: media/chat.js matches src/core/voice.ts", async () => {
  const { readFileSync } = await import("node:fs")
  const { fileURLToPath } = await import("node:url")
  const { dirname, join } = await import("node:path")
  const here = dirname(fileURLToPath(import.meta.url))
  const js = readFileSync(join(here, "..", "..", "media", "chat.js"), "utf8")
  const begin = js.indexOf("// BEGIN VOICE COPY")
  const end = js.indexOf("// END VOICE COPY")
  assert.ok(begin >= 0 && end > begin, "voice copy markers present")
  const block = js.slice(begin, end)
  const load = new Function(
    `${block}\nreturn { speechTextFromMarkdownJs, speechChunksJs, pickSpeechVoiceJs, dictatedInsertionJs, splitSentencesJs };`,
  )
  const copy = load()
  const inputs = [
    "Antes.\n\n```ts\nconst x = 1\n```\n\nDepois.",
    "Usa `snake_case_name` e `a_b_c` e snake_case_name aqui.",
    "Calcula 2 * 3 * 4. **negrito** e *itálico* fim.",
    "a < b and c > d, ok?",
    "- a\n\n    - b\n- c",
    "# Título\n\n- Primeiro item\n- Segundo item",
    "| A | B |\n|---|---|\n| 1 | 2 |",
    "O valor é 3.5 em chat.js agora mesmo.",
    "...começo com reticências. Depois outra frase!",
    "Vê [a documentação](https://exemplo.com/a?b=1) e https://exemplo.com/x agora.",
    "<p>Olá <b>mundo</b>.</p> A &amp; B &lt; C",
    "Parágrafo.\n\n    codigo indentado\n\nDepois.",
  ]
  for (const input of inputs) {
    assert.equal(copy.speechTextFromMarkdownJs(input), speechTextFromMarkdown(input), JSON.stringify(input))
    const spoken = speechTextFromMarkdown(input)
    // Chunks of the SPEECH text (what the webview actually speaks).
    assert.deepEqual(copy.speechChunksJs(spoken), speechChunks(spoken), JSON.stringify(input))
  }
  assert.deepEqual(copy.speechChunksJs("Um. Dois. Tres.", 6), speechChunks("Um. Dois. Tres.", 6))
  const voices = [
    { name: "en", lang: "en-US", default: true },
    { name: "br", lang: "pt-BR" },
    { name: "pt", lang: "pt-PT" },
  ]
  assert.equal(copy.pickSpeechVoiceJs(voices)?.name, pickSpeechVoice(voices)?.name)
  assert.equal(copy.dictatedInsertionJs("Olá", "mundo", " resto"), dictatedInsertion("Olá", "mundo", " resto"))
  assert.equal(copy.dictatedInsertionJs("Olá ", "mundo", "resto"), dictatedInsertion("Olá ", "mundo", "resto"))
})
