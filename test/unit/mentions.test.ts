import assert from "node:assert/strict"
import { test } from "node:test"
import {
  MENTION_DEBOUNCE_MS,
  MENTION_MAX_RESULTS,
  mentionAtCursor,
  removeMentionFragment,
  toMentionResults,
} from "../../src/core/mentions.ts"

// ---------- mentionAtCursor ----------

test("mentionAtCursor: @ no início abre o menu com a query vazia", () => {
  assert.deepEqual(mentionAtCursor("@", 1), { start: 0, end: 1, query: "" })
  assert.deepEqual(mentionAtCursor("@src/ch", 7), { start: 0, end: 7, query: "src/ch" })
})

test("mentionAtCursor: @ depois de espaço a meio da frase", () => {
  const text = "olha @src/chat.ts isto"
  assert.deepEqual(mentionAtCursor(text, 14), { start: 5, end: 17, query: "src/chat" })
})

test("mentionAtCursor: cursor a meio do token — query até ao cursor, end no fim do token", () => {
  const text = "@src/chat.ts resto"
  assert.deepEqual(mentionAtCursor(text, 5), { start: 0, end: 12, query: "src/" })
})

test("mentionAtCursor: sem menção — palavra sem @, cursor antes do @ e palavra seguinte", () => {
  assert.equal(mentionAtCursor("olá mundo", 9), undefined)
  assert.equal(mentionAtCursor("@src", 0), undefined)
  assert.equal(mentionAtCursor("@src chat", 9), undefined)
  assert.equal(mentionAtCursor("", 0), undefined)
})

test("mentionAtCursor: @ colado a palavra, email ou caminho não é menção", () => {
  assert.equal(mentionAtCursor("foo@bar", 7), undefined)
  assert.equal(mentionAtCursor("mail foo@exemplo.pt", 19), undefined)
  assert.equal(mentionAtCursor("src/@chat", 9), undefined)
  assert.equal(mentionAtCursor("@@src", 5), undefined)
  assert.equal(mentionAtCursor("./@src", 6), undefined)
})

test("mentionAtCursor: @ depois de pontuação que não é palavra nem caminho é menção", () => {
  assert.deepEqual(mentionAtCursor("(@src/ch", 8), { start: 1, end: 8, query: "src/ch" })
  assert.deepEqual(mentionAtCursor('diz "@src', 9), { start: 5, end: 9, query: "src" })
})

test("mentionAtCursor: com vários @ vale o mais perto do cursor", () => {
  const text = "@a.ts e @src/b"
  assert.deepEqual(mentionAtCursor(text, text.length), { start: 8, end: 14, query: "src/b" })
})

test("mentionAtCursor: caret fora dos limites é cortado ao texto", () => {
  assert.deepEqual(mentionAtCursor("@src", 99), { start: 0, end: 4, query: "src" })
  assert.equal(mentionAtCursor("@src", -1), undefined)
})

// ---------- removeMentionFragment ----------

test("removeMentionFragment: tira o fragmento e não deixa espaços duplicados nem soltos", () => {
  assert.equal(removeMentionFragment("@src/ch", mentionAtCursor("@src/ch", 7)!), "")
  assert.equal(removeMentionFragment("olha @src/ch isto", mentionAtCursor("olha @src/ch isto", 12)!), "olha isto")
  assert.equal(removeMentionFragment("@src/ch isto", mentionAtCursor("@src/ch isto", 7)!), "isto")
  assert.equal(removeMentionFragment("olha @src/ch", mentionAtCursor("olha @src/ch", 12)!), "olha ")
})

test("removeMentionFragment: cursor a meio do token remove o token todo", () => {
  const text = "vê @src/chat.ts agora"
  assert.equal(removeMentionFragment(text, mentionAtCursor(text, 8)!), "vê agora")
})

// ---------- toMentionResults ----------

test("toMentionResults: limpa caminhos do find.files e elimina repetidos", () => {
  const out = toMentionResults(["src\\chat.ts", "@src/chatView.ts", "./src/a.ts", "src\\chat.ts", " README.md "])
  assert.deepEqual(out, ["src/chat.ts", "src/chatView.ts", "src/a.ts", "README.md"])
})

test("toMentionResults: descarta vazios, não-texto e segmentos ..", () => {
  assert.deepEqual(toMentionResults(["", "  ", 42, null, "../fora.ts", "src/../../fora.ts", "src/ok.ts"]), [
    "src/ok.ts",
  ])
  assert.deepEqual(toMentionResults(undefined), [])
  assert.deepEqual(toMentionResults("src/a.ts"), [])
})

test("toMentionResults: limita a 20 por defeito e respeita um limite menor", () => {
  const many = Array.from({ length: 30 }, (_, i) => `src/f${i}.ts`)
  assert.equal(MENTION_MAX_RESULTS, 20)
  assert.equal(toMentionResults(many).length, 20)
  assert.deepEqual(toMentionResults(many, 3), ["src/f0.ts", "src/f1.ts", "src/f2.ts"])
  assert.deepEqual(toMentionResults(many, 0), [])
  assert.equal(toMentionResults(many, 99).length, 20)
})

test("constantes do menu: debounce de 150 ms", () => {
  assert.equal(MENTION_DEBOUNCE_MS, 150)
})
