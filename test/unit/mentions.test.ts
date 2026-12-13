import assert from "node:assert/strict"
import { test } from "node:test"
import {
  buildWorkspaceMentionExcludeGlob,
  chipCategoryIcon,
  EMPTY_MENTION_EXCLUDE_DIRS,
  EMPTY_MENTION_MAX_FILES,
  FOLDER_MAX_BYTES,
  FOLDER_MAX_FILES,
  folderAttachmentText,
  folderCapWarning,
  immediateMentionItems,
  isEmptyMentionQuery,
  MENTION_CATEGORY_LIMIT,
  MENTION_DEBOUNCE_MS,
  MENTION_MAX_RESULTS,
  mentionAtCursor,
  mentionItemsToFiles,
  mergeMentionItems,
  parseMentionQuery,
  PROBLEMS_MAX,
  problemsAttachmentText,
  removeMentionFragment,
  symbolKindLabel,
  TERMINAL_MAX_LINES,
  terminalAttachmentText,
  toFileFolderMentionItems,
  toMentionResults,
  toSymbolMentionItems,
  urlAttachmentText,
  workspaceMentionResults,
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

// ---------- query vazia: lista do workspace (T33) ----------

test("isEmptyMentionQuery: vazia resolve pelo workspace, com texto pelo servidor", () => {
  assert.equal(EMPTY_MENTION_MAX_FILES, 50)
  assert.equal(isEmptyMentionQuery(""), true)
  assert.equal(isEmptyMentionQuery("   "), true)
  assert.equal(isEmptyMentionQuery(undefined), true)
  assert.equal(isEmptyMentionQuery("src"), false)
  assert.equal(isEmptyMentionQuery(" src/a.ts"), false)
})

test("workspaceMentionResults (win32): absolutos viram relativos à pasta, sem caixa", () => {
  const out = workspaceMentionResults(
    ["C:\\work\\demo\\src\\a.ts", "c:/work/demo/README.md", "C:\\work\\other\\b.ts"],
    ["C:\\work\\demo"],
    undefined,
    "win32",
  )
  // Ordenado por profundidade: o ficheiro da raiz vem antes do aninhado.
  assert.deepEqual(out, ["README.md", "src/a.ts"])
})

test("workspaceMentionResults (posix): dentro de qualquer pasta, fora cai", () => {
  const out = workspaceMentionResults(
    ["/home/u/proj/src/a.ts", "/work/b/x.ts", "/etc/passwd", "/home/u/proj2/f.ts"],
    ["/home/u/proj", "/work/b"],
    undefined,
    "linux",
  )
  // Ordenado por profundidade: `x.ts` (raiz da segunda pasta) antes de `src/a.ts`.
  assert.deepEqual(out, ["x.ts", "src/a.ts"])
})

test("workspaceMentionResults: limpa repetidos, vazios e .., já relativos ficam como estão", () => {
  const out = workspaceMentionResults(
    ["/p/src/a.ts", "/p/src/a.ts", "", 42, "/p/../fora.ts", "src/b.ts", "./src/c.ts"],
    ["/p"],
    undefined,
    "linux",
  )
  // "/p/../fora.ts" começa por "/p" na forma normalizada por cadeias, mas o
  // segmento `..` fá-lo cair, tal como no toMentionResults.
  assert.deepEqual(out, ["src/a.ts", "src/b.ts", "src/c.ts"])
})

test("workspaceMentionResults: corta a 50 por omissão e respeita um limite menor", () => {
  const many = Array.from({ length: 60 }, (_, i) => `/p/f${String(i).padStart(2, "0")}.ts`)
  assert.equal(workspaceMentionResults(many, ["/p"], undefined, "linux").length, 50)
  assert.deepEqual(workspaceMentionResults(many, ["/p"], 3, "linux"), ["f00.ts", "f01.ts", "f02.ts"])
  assert.deepEqual(workspaceMentionResults(many, ["/p"], 0, "linux"), [])
})

test("buildWorkspaceMentionExcludeGlob: sem search.exclude vale a base explícita", () => {
  assert.deepEqual(EMPTY_MENTION_EXCLUDE_DIRS, [
    "node_modules",
    ".git",
    "dist",
    "out",
    "build",
    ".vscode-test",
    "coverage",
  ])
  // Grupo plano único, um item por pasta — sem extras também é plano
  // (o glob do VS Code não suporta grupos `{}` aninhados).
  const base =
    "{**/node_modules/**,**/.git/**,**/dist/**,**/out/**,**/build/**,**/.vscode-test/**,**/coverage/**}"
  assert.equal(buildWorkspaceMentionExcludeGlob(undefined), base)
  assert.equal(buildWorkspaceMentionExcludeGlob(null), base)
  assert.equal(buildWorkspaceMentionExcludeGlob("**/*.log"), base)
  assert.equal(buildWorkspaceMentionExcludeGlob({ "**/*.log": false }), base)
})

test("buildWorkspaceMentionExcludeGlob: junta ao glob só as chaves de search.exclude a true", () => {
  const glob = buildWorkspaceMentionExcludeGlob({
    "**/*.log": true,
    "**/temp/**": true,
    " ligado ": true,
    naoLigado: false,
    numero: 1,
    texto: "true",
    "": true,
    // Com `{` ou `}` não dá para achatar sem aninhar grupos: caem.
    "**/{a,b}/**": true,
    "**/x}": true,
    "{**/y": true,
  })
  assert.equal(
    glob,
    "{**/node_modules/**,**/.git/**,**/dist/**,**/out/**,**/build/**,**/.vscode-test/**,**/coverage/**,**/*.log,**/temp/**,ligado}",
  )
  // Um único grupo plano: nenhuma chaveta dentro do grupo exterior.
  assert.equal(glob.slice(1, -1).includes("{"), false)
  assert.equal(glob.slice(1, -1).includes("}"), false)
})

test("workspaceMentionResults: ordena por profundidade e depois alfabeticamente, antes do corte", () => {
  const out = workspaceMentionResults(
    ["/p/src/deep/x.ts", "/p/src/z.ts", "/p/b.ts", "/p/src/a.ts", "/p/a.ts"],
    ["/p"],
    undefined,
    "linux",
  )
  assert.deepEqual(out, ["a.ts", "b.ts", "src/a.ts", "src/z.ts", "src/deep/x.ts"])
  // O corte vem depois da ordenação: com limite 2 ficam os da raiz, mesmo
  // chegando os aninhados primeiro na lista.
  assert.deepEqual(workspaceMentionResults(["/p/src/a.ts", "/p/src/deep/x.ts", "/p/root.ts"], ["/p"], 2, "linux"), [
    "root.ts",
    "src/a.ts",
  ])
})

// ---------- richer mentions (T58) ----------

test("parseMentionQuery: immediates, problems scopes and url", () => {
  assert.deepEqual(parseMentionQuery("terminal"), { kind: "terminal" })
  assert.deepEqual(parseMentionQuery(" Terminal "), { kind: "terminal" })
  assert.deepEqual(parseMentionQuery("problemas"), { kind: "problems", scope: "active" })
  assert.deepEqual(parseMentionQuery("problemas:todos"), { kind: "problems", scope: "workspace" })
  assert.deepEqual(parseMentionQuery("url:https://example.com/a"), { kind: "url", url: "https://example.com/a" })
  assert.deepEqual(parseMentionQuery("url:http://example.com"), { kind: "url", url: "http://example.com/" })
  // Invalid URL falls back to search (never fetched).
  assert.equal(parseMentionQuery("url:ftp://example.com").kind, "search")
  assert.deepEqual(parseMentionQuery("src/chat"), { kind: "search", query: "src/chat" })
  assert.deepEqual(parseMentionQuery(undefined), { kind: "search", query: "" })
})

test("immediateMentionItems: empty shows all four (T68 browser), filter narrows", () => {
  const all = immediateMentionItems("")
  assert.deepEqual(
    all.map((i) => i.kind),
    ["terminal", "problems", "problemsAll", "browser"],
  )
  assert.deepEqual(
    immediateMentionItems("term").map((i) => i.kind),
    ["terminal"],
  )
  assert.deepEqual(
    immediateMentionItems("prob").map((i) => i.kind),
    ["problems", "problemsAll"],
  )
  assert.deepEqual(immediateMentionItems("brow").map((i) => i.kind), ["browser"])
  assert.deepEqual(immediateMentionItems("xyz"), [])
})

test("folder caps: 50 files and 200 KB with pt-PT warning", () => {
  assert.equal(FOLDER_MAX_FILES, 50)
  assert.equal(FOLDER_MAX_BYTES, 200 * 1024)
  assert.equal(folderCapWarning(3, 3, 100, 100), undefined)
  const byFiles = folderCapWarning(50, 80, 100, 100)
  assert.ok(byFiles && byFiles.includes("50 de 80"))
  const byBytes = folderCapWarning(2, 2, 100, 300 * 1024)
  assert.ok(byBytes && byBytes.includes("200 KB"))
  const text = folderAttachmentText("src", ["src/a.ts", "src/b.ts"], byFiles)
  assert.ok(text.includes("@src"))
  assert.ok(text.includes("src/a.ts"))
  assert.ok(text.includes("Aviso:"))
})

test("terminalAttachmentText keeps the last 200 lines", () => {
  assert.equal(TERMINAL_MAX_LINES, 200)
  const lines = Array.from({ length: 250 }, (_, i) => `linha ${i}`)
  const text = terminalAttachmentText(lines)
  assert.ok(text.includes("últimas 200 linhas"))
  assert.ok(text.includes("linha 50"))
  assert.ok(!text.includes("linha 49\n"))
})

test("problemsAttachmentText caps at 100 and formats lines", () => {
  assert.equal(PROBLEMS_MAX, 100)
  const diags = Array.from({ length: 120 }, (_, i) => ({
    fileLabel: "src/a.ts",
    line: i + 1,
    severity: "Erro",
    message: `falha ${i}`,
  }))
  const { text, kept, total, capped } = problemsAttachmentText(diags)
  assert.equal(kept, 100)
  assert.equal(total, 120)
  assert.equal(capped, true)
  assert.ok(text.startsWith("src/a.ts:1 Erro falha 0"))
  assert.ok(text.includes("(+20 mais"))
  const one = problemsAttachmentText([
    { fileLabel: "src/b.ts", line: 3, severity: "Aviso", message: "x", source: "ts", code: 2304 },
  ])
  assert.ok(one.text.includes("(ts)"))
  assert.ok(one.text.includes("[2304]"))
  assert.equal(one.capped, false)
})

test("urlAttachmentText instructs the agent to fetch, without fetching", () => {
  const text = urlAttachmentText("https://example.com/doc")
  assert.ok(text.includes("https://example.com/doc"))
  assert.ok(text.toLowerCase().includes("fetch"))
})

test("symbolKindLabel maps LSP kinds to pt-PT", () => {
  assert.equal(symbolKindLabel(5), "Classe")
  assert.equal(symbolKindLabel(12), "Função")
  assert.equal(symbolKindLabel(999), "Símbolo")
  assert.equal(symbolKindLabel("12"), "Símbolo")
})

test("toSymbolMentionItems converts find.symbols output", () => {
  assert.equal(MENTION_CATEGORY_LIMIT, 10)
  const out = toSymbolMentionItems([
    {
      name: "send",
      kind: 12,
      location: { uri: "file:///p/src/chatView.ts", range: { start: { line: 9 }, end: { line: 9, character: 3 } } },
    },
    {
      name: "send",
      kind: 12,
      location: { uri: "file:///p/src/chatView.ts", range: { start: { line: 9 }, end: { line: 9, character: 3 } } },
    },
    { name: "", kind: 12, location: { uri: "file:///p/a.ts", range: { start: { line: 0 }, end: { line: 0, character: 1 } } } },
    "lixo",
    {
      name: "Widget",
      kind: 5,
      container: "ui",
      location: { uri: "file:///p/src/ui.ts", range: { start: { line: 4 }, end: { line: 4, character: 6 } } },
    },
  ])
  assert.equal(out.length, 2)
  assert.equal(out[0].kind, "symbol")
  assert.equal(out[0].symbol, "send")
  assert.equal(out[0].line, 10)
  assert.equal(out[0].symbolKind, "Função")
  assert.ok(out[0].detail?.includes("src/chatView.ts"))
  assert.ok(out[1].detail?.includes("Classe"))
  assert.ok(out[1].detail?.includes("ui"))
  assert.deepEqual(toSymbolMentionItems(undefined), [])
})

test("toFileFolderMentionItems splits files and folders, merge dedupes", () => {
  const items = toFileFolderMentionItems(["src/a.ts", "src\\", "docs/", "README.md", "Makefile", "../fora.ts"])
  assert.deepEqual(
    items.map((i) => i.kind),
    ["file", "folder", "folder", "file", "file"],
  )
  const merged = mergeMentionItems(items, items, [])
  assert.equal(merged.length, 5)
  assert.deepEqual(mentionItemsToFiles(items), ["src/a.ts", "README.md", "Makefile"])
})

test("mergeMentionItems keeps several symbols of the same file", () => {
  const at = (name: string, line: number) => ({
    name,
    kind: 12,
    location: { uri: "src/a.ts", range: { start: { line } } },
  })
  const symbols = toSymbolMentionItems([at("um", 0), at("dois", 4)])
  assert.equal(mergeMentionItems([], [], [...symbols, ...symbols]).length, 2)
})

test("chipCategoryIcon covers the new kinds", () => {
  assert.equal(chipCategoryIcon("folder"), "🗂")
  assert.equal(chipCategoryIcon("symbol"), "ƒ")
  assert.equal(chipCategoryIcon("terminal"), ">_")
  assert.equal(chipCategoryIcon("problems"), "⚠")
  assert.equal(chipCategoryIcon("url"), "🔗")
  assert.equal(chipCategoryIcon("file"), "📄")
})
