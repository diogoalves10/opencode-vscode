import assert from "node:assert/strict"
import { test } from "node:test"
import {
  allOutputStyles,
  buildStatusLinePayload,
  builtinStyleInstruction,
  builtinStyles,
  capStyleBody,
  cleanStyleBySession,
  customStyleFileName,
  DEFAULT_STYLE_ID,
  findOutputStyle,
  isCustomStyleID,
  isDefaultStyleID,
  parseCustomStyleFile,
  parseGitBranch,
  parseStyleFrontmatter,
  styleIDForSession,
  styleMapCopiedToFork,
  styleMapWithStyle,
  styleMapWithoutSession,
  STYLE_BODY_MAX,
  truncateChars,
} from "../../src/core/outputStyle.ts"
import {
  firstStatusLine,
  STATUS_LINE_MAX,
  statusLineEnv,
  stripAnsi,
} from "../../src/core/statusLineProcess.ts"

// ---------- built-ins ----------

test("built-ins: ids estáveis, ordem fixa, Padrão sem instrução", () => {
  const styles = builtinStyles()
  assert.deepEqual(
    styles.map((s) => s.id),
    ["default", "concise", "explanatory", "learning"],
  )
  assert.equal(styles[0].name, "Padrão")
  assert.equal(builtinStyleInstruction("default"), "")
  assert.equal(builtinStyleInstruction("desconhecido"), "")
})

test("built-ins: instruções em inglês e sempre a pedir a língua do utilizador", () => {
  for (const id of ["concise", "explanatory", "learning"]) {
    const text = builtinStyleInstruction(id)
    assert.ok(text.length > 20, id)
    assert.match(text, /language the user is writing in/)
    // sem texto em português visível (pt-PT do utilizador não é a instrução)
    assert.doesNotMatch(text, /[ãçõáéíóúâêôà]/)
  }
})

test("isDefaultStyleID / isCustomStyleID / customStyleFileName", () => {
  assert.equal(isDefaultStyleID("default"), true)
  assert.equal(isDefaultStyleID(""), true)
  assert.equal(isDefaultStyleID(undefined), true)
  assert.equal(isDefaultStyleID("concise"), false)
  assert.equal(isCustomStyleID("custom:formal.md"), true)
  assert.equal(isCustomStyleID("custom:"), false)
  assert.equal(isCustomStyleID("concise"), false)
  assert.equal(customStyleFileName("custom:formal.md"), "formal.md")
  assert.equal(customStyleFileName("custom:../evil.md"), undefined)
  assert.equal(customStyleFileName("custom:a/b.md"), undefined)
  assert.equal(customStyleFileName("concise"), undefined)
})

// ---------- catalogue + lookup ----------

test("allOutputStyles: incorporados primeiro, depois os personalizados", () => {
  const customs = [{ id: "custom:formal.md", name: "Formal", description: "D" }]
  const all = allOutputStyles(customs)
  assert.deepEqual(
    all.map((s) => s.id),
    ["default", "concise", "explanatory", "learning", "custom:formal.md"],
  )
})

test("findOutputStyle: sem acentos nem caixa, por id, nome ou ficheiro", () => {
  const styles = allOutputStyles([{ id: "custom:formal.md", name: "Formal", description: "" }])
  assert.equal(findOutputStyle(styles, "padrao")?.id, "default")
  assert.equal(findOutputStyle(styles, "Padrão")?.id, "default")
  assert.equal(findOutputStyle(styles, "CONCISO")?.id, "concise")
  assert.equal(findOutputStyle(styles, "explicativo")?.id, "explanatory")
  assert.equal(findOutputStyle(styles, "aprendizagem")?.id, "learning")
  assert.equal(findOutputStyle(styles, "formal")?.id, "custom:formal.md")
  assert.equal(findOutputStyle(styles, "formal.md")?.id, "custom:formal.md")
  assert.equal(findOutputStyle(styles, "custom:formal.md")?.id, "custom:formal.md")
  assert.equal(findOutputStyle(styles, "desconhecido"), undefined)
  assert.equal(findOutputStyle(styles, ""), undefined)
  assert.equal(findOutputStyle(styles, undefined), undefined)
})

// ---------- custom style files ----------

test("parseStyleFrontmatter: frontmatter simples, aspas e corpo", () => {
  const { meta, body } = parseStyleFrontmatter('---\nname: "Formal"\ndescription: Tom formal\n---\nResponde sempre com formalidade.\n')
  assert.equal(meta.name, "Formal")
  assert.equal(meta.description, "Tom formal")
  assert.equal(body, "Responde sempre com formalidade.\n")
})

test("parseStyleFrontmatter: BOM, CRLF e sem fecho => sem frontmatter", () => {
  const crlf = parseStyleFrontmatter("﻿---\r\nname: X\r\n---\r\ncorpo\r\n")
  assert.equal(crlf.meta.name, "X")
  assert.equal(crlf.body, "corpo\n")
  const unclosed = parseStyleFrontmatter("---\nname: X\ncorpo sem fecho\n")
  assert.deepEqual(unclosed.meta, {})
  assert.match(unclosed.body, /corpo sem fecho/)
  const none = parseStyleFrontmatter("só corpo\n")
  assert.deepEqual(none.meta, {})
  assert.equal(none.body, "só corpo\n")
})

test("parseCustomStyleFile: id, nome do frontmatter ou do ficheiro, corpo aparado", () => {
  const withMeta = parseCustomStyleFile(
    "formal.md",
    "---\nname: Formal\ndescription: Tom formal\n---\n\n  Responde com formalidade.  \n",
  )
  assert.equal(withMeta.id, "custom:formal.md")
  assert.equal(withMeta.name, "Formal")
  assert.equal(withMeta.description, "Tom formal")
  assert.equal(withMeta.body, "Responde com formalidade.")
  assert.equal(withMeta.fileName, "formal.md")

  const noMeta = parseCustomStyleFile("minhas-regras.md", "Corpo directo.\n")
  assert.equal(noMeta.name, "minhas-regras")
  assert.equal(noMeta.description, "")
  assert.equal(noMeta.body, "Corpo directo.")
})

test("parseCustomStyleFile: corpo limitado a 20 000 caracteres", () => {
  const long = "x".repeat(STYLE_BODY_MAX + 5000)
  const style = parseCustomStyleFile("longo.md", long)
  assert.equal(style.body.length, STYLE_BODY_MAX)
  assert.equal(capStyleBody(123), "")
  assert.equal(capStyleBody("curto"), "curto")
})

// ---------- persistence ----------

test("cleanStyleBySession: só entradas de texto não vazio", () => {
  assert.deepEqual(cleanStyleBySession(undefined), {})
  assert.deepEqual(cleanStyleBySession([]), {})
  assert.deepEqual(cleanStyleBySession({ a: "concise", b: "", c: 42, d: " custom:x.md " }), {
    a: "concise",
    d: "custom:x.md",
  })
})

test("persistence: por sessão, default apaga, fork copia", () => {
  let map: Record<string, string> = {}
  assert.equal(styleIDForSession(map, "s1"), DEFAULT_STYLE_ID)
  map = styleMapWithStyle(map, "s1", "concise")
  assert.equal(styleIDForSession(map, "s1"), "concise")
  assert.equal(styleIDForSession(map, "s2"), DEFAULT_STYLE_ID)
  map = styleMapWithStyle(map, "s1", "default")
  assert.deepEqual(map, {})
  map = styleMapWithStyle(map, "s1", "custom:formal.md")
  const forked = styleMapCopiedToFork(map, "s1", "s2")
  assert.equal(styleIDForSession(forked, "s2"), "custom:formal.md")
  assert.equal(styleIDForSession(forked, "s1"), "custom:formal.md")
  const plainFork = styleMapCopiedToFork(map, "desconhecida", "s3")
  assert.equal(styleIDForSession(plainFork, "s3"), DEFAULT_STYLE_ID)
})

test("styleMapWithoutSession: sessão apagada perde a entrada", () => {
  const map = { s1: "concise", s2: "custom:x.md" }
  assert.deepEqual(styleMapWithoutSession(map, "s1"), { s2: "custom:x.md" })
  assert.deepEqual(styleMapWithoutSession(map, "desconhecida"), { s1: "concise", s2: "custom:x.md" })
  assert.deepEqual(styleMapWithoutSession(undefined, "s1"), {})
})

// ---------- payload ----------

test("buildStatusLinePayload: valores conhecidos, desconhecidos a null", () => {
  const payload = buildStatusLinePayload({
    model: " gateway/executor ",
    agent: "build",
    mode: "ask",
    sessionID: "ses_abc",
    sessionTitle: "A minha\nsessão",
    contextPercent: 23.6,
    cost: 0.0123,
    cwd: "C:\\proj",
    gitBranch: "main",
  })
  assert.deepEqual(payload, {
    model: "gateway/executor",
    agent: "build",
    mode: "ask",
    session_id: "ses_abc",
    session_title: "A minha sessão",
    context_percent: 24,
    cost: 0.0123,
    cwd: "C:\\proj",
    git_branch: "main",
  })
  const empty = buildStatusLinePayload({})
  assert.deepEqual(empty, {
    model: null,
    agent: null,
    mode: null,
    session_id: null,
    session_title: null,
    context_percent: null,
    cost: null,
    cwd: null,
    git_branch: null,
  })
})

test("buildStatusLinePayload: números inválidos e strings vazias a null", () => {
  const payload = buildStatusLinePayload({
    model: "   ",
    agent: 42,
    contextPercent: -1,
    cost: Number.NaN,
    gitBranch: "",
  })
  assert.equal(payload.model, null)
  assert.equal(payload.agent, null)
  assert.equal(payload.context_percent, null)
  assert.equal(payload.cost, null)
  assert.equal(payload.git_branch, null)
  assert.equal(buildStatusLinePayload({ contextPercent: Number.POSITIVE_INFINITY }).context_percent, null)
})

// ---------- git branch ----------

test("parseGitBranch: ref de branch, detached e lixo", () => {
  assert.equal(parseGitBranch("ref: refs/heads/main\n"), "main")
  assert.equal(parseGitBranch("ref: refs/heads/feature/x-y\r\n"), "feature/x-y")
  assert.equal(parseGitBranch("0123456789abcdef0123456789abcdef01234567\n"), undefined)
  assert.equal(parseGitBranch("ref: refs/tags/v1\n"), undefined)
  assert.equal(parseGitBranch(""), undefined)
  assert.equal(parseGitBranch(undefined), undefined)
})

// ---------- env ----------

test("statusLineEnv: denylist por nome (palavra-passe, config com chaves)", () => {
  const env = statusLineEnv({
    PATH: "C:\\Windows",
    OPENCODE_SERVER_PASSWORD: "segredo",
    opencode_server_password: "segredo2",
    OPENCODE_CONFIG_CONTENT: '{"provider":{"fake":{"options":{"apiKey":"chave"}}}',
    opencode_config_content: "{}",
    OUTRO: "segredo",
    VAZIO: "",
  })
  assert.deepEqual(env, { PATH: "C:\\Windows", OUTRO: "segredo", VAZIO: "" })
  // outras variáveis ficam; a denylist é insensitive à caixa
  assert.deepEqual(statusLineEnv({ OpenCode_Config_Content: "x", A: "1" }), { A: "1" })
})

// ---------- ANSI / first line ----------

test("stripAnsi: CSI (cores), OSC e hyperlink, outros controlos", () => {
  assert.equal(stripAnsi("\x1b[31mvermelho\x1b[0m"), "vermelho")
  assert.equal(stripAnsi("\x1b]8;;https://exemplo.com\x07link\x1b]8;;\x07"), "link")
  assert.equal(stripAnsi("\x1b]0;título\x07texto"), "texto")
  assert.equal(stripAnsi("a\x07b\x08c\x0bd"), "abcd")
  assert.equal(stripAnsi("sem ansi"), "sem ansi")
  assert.equal(stripAnsi("tab\tfica"), "tab\tfica")
})

test("firstStatusLine: primeira linha limpa, vazia quando não há saída", () => {
  assert.equal(firstStatusLine("\x1b[32m$0,01\x1b[0m · main\nsegunda linha"), "$0,01 · main")
  assert.equal(firstStatusLine(""), "")
  assert.equal(firstStatusLine("   \nsegunda"), "")
  assert.equal(firstStatusLine(undefined), "")
  assert.equal(firstStatusLine(42), "")
})

test("firstStatusLine: 120 caracteres sem partir par surrogate", () => {
  const line = firstStatusLine("a".repeat(200))
  assert.equal(line.length, STATUS_LINE_MAX)
  // emoji ocupando os últimos lugares: o par não se corta
  const withEmoji = "a".repeat(119) + "😀" + "b".repeat(50)
  const cut = firstStatusLine(withEmoji)
  assert.ok(cut.length <= STATUS_LINE_MAX)
  assert.equal(cut, "a".repeat(119))
  assert.equal(truncateChars("ab😀cd", 3), "ab")
  assert.equal(truncateChars("curto", 10), "curto")
})
