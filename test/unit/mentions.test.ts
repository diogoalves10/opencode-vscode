import assert from "node:assert/strict"
import { test } from "node:test"
import {
  buildWorkspaceMentionExcludeGlob,
  EMPTY_MENTION_EXCLUDE_DIRS,
  EMPTY_MENTION_MAX_FILES,
  isEmptyMentionQuery,
  MENTION_DEBOUNCE_MS,
  MENTION_MAX_RESULTS,
  mentionAtCursor,
  removeMentionFragment,
  toMentionResults,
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
    ["C:\\Users\\u\\Proj\\src\\a.ts", "c:/users/u/proj/README.md", "C:\\Users\\u\\other\\b.ts"],
    ["C:\\Users\\u\\Proj"],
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
