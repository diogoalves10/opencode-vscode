import assert from "node:assert/strict"
import { test } from "node:test"
import {
  BOOKMARKS_KEY,
  assistantTurnOf,
  bookmarkExcerpt,
  bookmarksForSession,
  cleanBookmarks,
  conversationToJson,
  conversationToMarkdown,
  exportFileName,
  isBookmarked,
  makeBookmark,
  toggleBookmark,
  turnToMarkdown,
  userTurnToMarkdown,
  type Bookmark,
} from "../../src/core/export.ts"
import type { UiPart } from "../../src/protocol.ts"

function text(id: string, messageID: string, text: string): UiPart {
  return { id, messageID, type: "text", text }
}

function tool(id: string, messageID: string, name: string, extra: Partial<Extract<UiPart, { type: "tool" }>> = {}): UiPart {
  return { id, messageID, type: "tool", tool: name, status: "completed", ...extra } as UiPart
}

// ---------- turnToMarkdown ----------

test("turnToMarkdown: texto verbatim, incluindo cercas de código", () => {
  const md = turnToMarkdown([
    text("p1", "m1", "Antes\n\n```ts\nconst x = 1\n```\n\nDepois"),
  ])
  assert.equal(md, "Antes\n\n```ts\nconst x = 1\n```\n\nDepois")
})

test("turnToMarkdown: tool vira uma linha `> tool: summary`", () => {
  const md = turnToMarkdown([
    text("p1", "m1", "Vou ler."),
    tool("p2", "m1", "read", { title: "src/a.ts", input: '{"filePath":"src/a.ts"}' }),
    text("p3", "m1", "Li."),
  ])
  assert.equal(md, "Vou ler.\n\n> read: src/a.ts\n\nLi.")
})

test("turnToMarkdown: tool sem título usa a primeira linha do input/output", () => {
  const md = turnToMarkdown([
    tool("p1", "m1", "bash", { input: '{"command":"npm test"}', output: "ok" }),
    tool("p2", "m1", "grep", { output: "3 correspondências" }),
    tool("p3", "m1", "skill", {}),
  ])
  assert.match(md, /^> bash: /)
  assert.match(md, /> grep: 3 correspondências/)
  assert.match(md, /> skill\n?$/)
})

test("turnToMarkdown: reasoning, step-finish e patch ficam de fora", () => {
  const md = turnToMarkdown([
    { id: "p1", messageID: "m1", type: "reasoning", text: "pensamento" },
    { id: "p2", messageID: "m1", type: "step-finish", cost: 0.1 },
    { id: "p3", messageID: "m1", type: "patch", files: ["a.ts"] },
    text("p4", "m1", "resposta"),
  ])
  assert.equal(md, "resposta")
})

test("turnToMarkdown: turno vazio ou entrada inválida devolve string vazia", () => {
  assert.equal(turnToMarkdown([]), "")
  assert.equal(turnToMarkdown(undefined), "")
  assert.equal(turnToMarkdown(null), "")
  assert.equal(turnToMarkdown([text("p1", "m1", "  \n  ")]), "")
  assert.equal(turnToMarkdown([{ id: "p1", messageID: "m1", type: "text", text: 42 } as unknown as UiPart]), "")
})

test("turnToMarkdown: tool em erro marca o estado", () => {
  const md = turnToMarkdown([tool("p1", "m1", "edit", { status: "error", title: "a.ts" })])
  assert.equal(md, "> edit (error): a.ts")
})

test("userTurnToMarkdown: texto verbatim; não-texto vira vazio", () => {
  assert.equal(userTurnToMarkdown("olá\nmundo"), "olá\nmundo")
  assert.equal(userTurnToMarkdown(42), "")
  assert.equal(userTurnToMarkdown(undefined), "")
})

// ---------- conversa ----------

test("conversationToMarkdown: cabeçalho, utilizador e assistente", () => {
  const md = conversationToMarkdown(
    [
      { role: "user", text: "Cria ola.txt" },
      { role: "assistant", parts: [text("p1", "m2", "Criado."), tool("p2", "m2", "write", { title: "ola.txt" })] },
      { role: "salesman", text: "ignorado" },
      { role: "user", text: "" },
      { role: "assistant", parts: [] },
    ],
    "Minha sessão",
  )
  assert.equal(md, "# Minha sessão\n\nCria ola.txt\n\nCriado.\n\n> write: ola.txt")
})

test("conversationToMarkdown: sem título não há cabeçalho; vazia devolve vazio", () => {
  assert.equal(conversationToMarkdown([], undefined), "")
  assert.equal(conversationToMarkdown(undefined, ""), "")
  assert.equal(conversationToMarkdown([{ role: "user", text: "oi" }], null), "oi")
})

test("conversationToJson: lista crua do servidor, pretty; não-lista vira []", () => {
  const raw = [
    { info: { id: "msg_1", role: "user", time: { created: 1 } }, parts: [{ id: "prt_1", type: "text", text: "oi" }] },
    { info: { id: "msg_2", role: "assistant" }, parts: [{ id: "prt_2", type: "text", text: "olá" }] },
  ]
  const json = conversationToJson(raw)
  assert.equal(json, JSON.stringify(raw, null, 2))
  assert.equal(JSON.parse(json)[0].info.id, "msg_1")
  assert.equal(conversationToJson(undefined), "[]")
  assert.equal(conversationToJson({}), "[]")
})

// ---------- nome de ficheiro ----------

test("exportFileName: título limpo vira `<título>.md`", () => {
  assert.equal(exportFileName("Minha sessão"), "Minha sessão.md")
  assert.equal(exportFileName("  espaços   a mais  "), "espaços a mais.md")
  assert.equal(exportFileName("Minha sessão", "json"), "Minha sessão.json")
})

test("exportFileName: caracteres inválidos do Windows são substituídos", () => {
  const name = exportFileName('a/b\\c:d*e?f"g<h>i|j')
  assert.equal(name, "a b c d e f g h i j.md")
  assert.ok(!/[<>:"/\\|?*]/.test(name))
  assert.equal(exportFileName("nome..."), "nome.md")
})

test("exportFileName: vazio cai para 'sessao'; reservado ganha sufixo", () => {
  assert.equal(exportFileName(""), "sessao.md")
  assert.equal(exportFileName(null), "sessao.md")
  assert.equal(exportFileName("   "), "sessao.md")
  assert.equal(exportFileName("CON"), "CON sessao.md")
  assert.equal(exportFileName("com1"), "com1 sessao.md")
  assert.equal(exportFileName("aux.txt"), "aux.txt sessao.md")
})

test("exportFileName: unicode e comprimento", () => {
  assert.equal(exportFileName("sessão çãõ"), "sessão çãõ.md")
  const long = exportFileName("x".repeat(200))
  assert.ok(long.length <= 84)
  assert.ok(long.endsWith(".md"))
})

// ---------- marcadores ----------

test("bookmarkExcerpt: uma linha, truncada; vazio sem texto", () => {
  assert.equal(bookmarkExcerpt("  uma\n  linha\t aqui "), "uma linha aqui")
  assert.equal(bookmarkExcerpt(""), "")
  assert.equal(bookmarkExcerpt(null), "")
  assert.ok(bookmarkExcerpt("x".repeat(300)).length <= 121)
})

test("makeBookmark: normaliza; sem sessão/id devolve undefined", () => {
  assert.deepEqual(makeBookmark(" s1 ", " m1 ", "texto\ncom quebras", 123), {
    sessionID: "s1",
    messageID: "m1",
    excerpt: "texto com quebras",
    createdAt: 123,
  })
  assert.equal(makeBookmark("", "m1", "x", 1), undefined)
  assert.equal(makeBookmark("s1", "", "x", 1), undefined)
  assert.equal(makeBookmark(null, "m1", "x"), undefined)
  const now = makeBookmark("s1", "m1", "x")
  assert.ok(now && now.createdAt > 0)
})

test("cleanBookmarks: tolerante, deduplica ficando com a mais recente", () => {
  const cleaned = cleanBookmarks([
    { sessionID: "s1", messageID: "m1", excerpt: "velho", createdAt: 10 },
    { sessionID: "s1", messageID: "m1", excerpt: "novo", createdAt: 20 },
    { sessionID: "s1", messageID: "m2", excerpt: "outro", createdAt: 15 },
    { sessionID: "", messageID: "m3", excerpt: "sem sessão", createdAt: 30 },
    "lixo",
    null,
    42,
  ])
  assert.deepEqual(cleaned.map((b) => b.messageID), ["m1", "m2"])
  assert.equal(cleaned[0].excerpt, "novo")
  assert.deepEqual(cleanBookmarks(undefined), [])
  assert.deepEqual(cleanBookmarks({}), [])
})

test("bookmarksForSession: só da sessão, mais recentes primeiro", () => {
  const list: Bookmark[] = [
    { sessionID: "s1", messageID: "m1", excerpt: "um", createdAt: 10 },
    { sessionID: "s2", messageID: "m9", excerpt: "noutra", createdAt: 99 },
    { sessionID: "s1", messageID: "m2", excerpt: "dois", createdAt: 30 },
  ]
  assert.deepEqual(bookmarksForSession(list, "s1").map((b) => b.messageID), ["m2", "m1"])
  assert.deepEqual(bookmarksForSession(list, "sx"), [])
  assert.deepEqual(bookmarksForSession(undefined, "s1"), [])
})

test("toggleBookmark: acrescenta e tira alternando", () => {
  const bm = makeBookmark("s1", "m1", "texto", 100)!
  const on = toggleBookmark([], bm)
  assert.equal(on.bookmarked, true)
  assert.deepEqual(on.bookmarks, [bm])
  const off = toggleBookmark(on.bookmarks, bm)
  assert.equal(off.bookmarked, false)
  assert.deepEqual(off.bookmarks, [])
  const other = makeBookmark("s1", "m2", "outro", 200)!
  const both = toggleBookmark(on.bookmarks, other)
  assert.equal(both.bookmarks.length, 2)
  assert.equal(both.bookmarks[0].messageID, "m2")
})

test("toggleBookmark: não ultrapassa o cap de 200", () => {
  let list: Bookmark[] = []
  for (let i = 0; i < 205; i++) {
    list = toggleBookmark(list, makeBookmark("s1", `m${i}`, "t", i + 1)!).bookmarks
  }
  assert.equal(list.length, 200)
})

test("isBookmarked: chave sessão+mensagem", () => {
  const list = [makeBookmark("s1", "m1", "x", 1)!]
  assert.equal(isBookmarked(list, "s1", "m1"), true)
  assert.equal(isBookmarked(list, "s1", "m2"), false)
  assert.equal(isBookmarked(list, "s2", "m1"), false)
  assert.equal(isBookmarked(undefined, "s1", "m1"), false)
})

test("assistantTurnOf: por id e o último por omissão (T50)", () => {
  const hist = [
    { role: "user", text: "oi" },
    { role: "assistant", parts: [text("p1", "m1", "antes")] },
    { role: "assistant", parts: [text("p2", "m2", "depois"), tool("p3", "m2", "read", { title: "a.ts" })] },
  ] as never
  assert.deepEqual(assistantTurnOf(hist, "m1"), { messageID: "m1", text: "antes" })
  assert.equal(assistantTurnOf(hist, "m2")?.text, "depois")
  assert.equal(assistantTurnOf(hist)?.messageID, "m2")
  assert.equal(assistantTurnOf(hist, "inexistente"), undefined)
  assert.equal(assistantTurnOf([], undefined), undefined)
})

test("BOOKMARKS_KEY é a chave do workspaceState", () => {
  assert.equal(BOOKMARKS_KEY, "opencodeChat.bookmarks")
})
