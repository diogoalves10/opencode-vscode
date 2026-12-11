import assert from "node:assert/strict"
import { test } from "node:test"
import {
  argvError,
  cleanMcpHeaderName,
  cleanMcpName,
  cleanMcpRemoteUrl,
  detectJsonIndent,
  isValidMcpName,
  localMcpConfig,
  mcpCanAuthenticate,
  mcpCanConnect,
  mcpCanDisconnect,
  mcpHeaderNameError,
  mcpNameError,
  mcpProblemSummary,
  mcpRemoteUrlError,
  mcpStatusLabel,
  mergeMcpIntoProjectConfig,
  parseProjectConfig,
  parseProjectConfigOrEmpty,
  remoteMcpConfig,
  splitArgv,
  toMcpServers,
  toMcpUiStatus,
} from "../../src/core/mcp.ts"
import { parseSlash, BUILTIN_SLASH_COMMANDS } from "../../src/core/slash.ts"

test("isValidMcpName/cleanMcpName: aceita letras, números, hífen e underscore", () => {
  assert.equal(isValidMcpName("graphify"), true)
  assert.equal(isValidMcpName("my-server_2"), true)
  assert.equal(isValidMcpName("ABC123"), true)
  assert.equal(isValidMcpName(""), false)
  assert.equal(isValidMcpName("   "), false)
  assert.equal(isValidMcpName("com espaço"), false)
  assert.equal(isValidMcpName("com/ponto.txt"), false)
  assert.equal(isValidMcpName("ponto."), false)
  assert.equal(isValidMcpName(null), false)
  assert.equal(isValidMcpName(42), false)
  assert.equal(cleanMcpName("  ok-name  "), "ok-name")
  assert.equal(cleanMcpName("não ok"), undefined)
  assert.equal(cleanMcpName(""), undefined)
})

test("mcpNameError: mensagens pt-PT", () => {
  assert.equal(mcpNameError("ok"), undefined)
  assert.match(mcpNameError("") ?? "", /Indica um nome/)
  assert.match(mcpNameError("com espaço") ?? "", /só pode ter/)
  assert.match(mcpNameError(null) ?? "", /Indica um nome/)
})

test("toMcpUiStatus: os cinco valores passam; o resto é failed", () => {
  assert.equal(toMcpUiStatus("connected"), "connected")
  assert.equal(toMcpUiStatus("disabled"), "disabled")
  assert.equal(toMcpUiStatus("failed"), "failed")
  assert.equal(toMcpUiStatus("needs_auth"), "needs_auth")
  assert.equal(toMcpUiStatus("needs_client_registration"), "needs_client_registration")
  assert.equal(toMcpUiStatus(" Conn "), "failed")
  assert.equal(toMcpUiStatus("coisa-nova"), "failed")
  assert.equal(toMcpUiStatus(undefined), "failed")
  assert.equal(toMcpUiStatus(null), "failed")
  assert.equal(toMcpUiStatus(1), "failed")
})

test("mcpStatusLabel: rótulos pt-PT", () => {
  assert.equal(mcpStatusLabel("connected"), "ligado")
  assert.equal(mcpStatusLabel("failed"), "falhou")
  assert.equal(mcpStatusLabel("disabled"), "desativado")
  assert.equal(mcpStatusLabel("needs_auth"), "precisa de autenticação")
  assert.equal(mcpStatusLabel("needs_client_registration"), "precisa de registo do cliente")
  assert.equal(mcpStatusLabel("???"), "falhou")
})

test("toMcpServers: converte o mapa do servidor, ordena e marca geridos", () => {
  const servers = toMcpServers({
    zeta: { status: "failed", error: "MCP error -32000: Connection closed" },
    "álfa": { status: "connected" },
    graphify: { status: "connected" },
    off: { status: "disabled" },
    remote1: { status: "needs_auth" },
    reg: { status: "needs_client_registration", error: "  registo\n pendente " },
    lixo: "não é objeto",
    nulo: null,
  })
  assert.deepEqual(
    servers.map((s) => s.name),
    ["graphify", "off", "reg", "remote1", "zeta", "álfa"],
  )
  const byName = new Map(servers.map((s) => [s.name, s]))
  assert.equal(byName.get("graphify")?.managed, true)
  assert.equal(byName.get("graphify")?.label, "ligado")
  assert.equal(byName.get("zeta")?.error, "MCP error -32000: Connection closed")
  assert.equal(byName.get("zeta")?.label, "falhou")
  assert.equal(byName.get("off")?.label, "desativado")
  assert.equal(byName.get("off")?.managed, false)
  assert.equal(byName.get("remote1")?.label, "precisa de autenticação")
  assert.equal(byName.get("reg")?.label, "precisa de registo do cliente")
  assert.equal(byName.get("reg")?.error, "registo pendente")
  assert.equal(byName.get("álfa")?.status, "connected")
})

test("toMcpServers: entrada inválida vale lista vazia; erro longo é cortado", () => {
  assert.deepEqual(toMcpServers(null), [])
  assert.deepEqual(toMcpServers("x"), [])
  assert.deepEqual(toMcpServers([]), [])
  const long = "e".repeat(600)
  const [s] = toMcpServers({ a: { status: "failed", error: long } })
  assert.equal(s.error?.length, 501)
})

test("mcpProblemSummary: só falhados e precisa de autenticação contam", () => {
  assert.equal(mcpProblemSummary([]), null)
  assert.equal(mcpProblemSummary(null), null)
  assert.equal(mcpProblemSummary(undefined), null)
  assert.equal(
    mcpProblemSummary([{ name: "a", status: "connected", label: "ligado", managed: false }]),
    null,
  )
  assert.deepEqual(
    mcpProblemSummary([
      { name: "a", status: "failed", label: "falhou", managed: false },
      { name: "b", status: "connected", label: "ligado", managed: false },
    ]),
    { failed: 1, needsAuth: 0, label: "MCP: 1 com erro" },
  )
  assert.deepEqual(
    mcpProblemSummary([
      { name: "a", status: "failed", label: "falhou", managed: false },
      { name: "b", status: "needs_client_registration", label: "x", managed: false },
      { name: "c", status: "needs_auth", label: "x", managed: false },
    ]),
    { failed: 2, needsAuth: 1, label: "MCP: 2 com erro · 1 precisa de autenticação" },
  )
  assert.deepEqual(
    mcpProblemSummary([
      { name: "a", status: "needs_auth", label: "x", managed: false },
      { name: "b", status: "needs_auth", label: "x", managed: false },
    ]),
    { failed: 0, needsAuth: 2, label: "MCP: 2 precisam de autenticação" },
  )
})

test("mcpCanAuthenticate/Connect/Disconnect: geridos nunca ligam/desligam", () => {
  assert.equal(mcpCanAuthenticate({ status: "needs_auth" }), true)
  assert.equal(mcpCanAuthenticate({ status: "needs_client_registration" }), true)
  assert.equal(mcpCanAuthenticate({ status: "failed" }), false)
  assert.equal(mcpCanAuthenticate({ status: "connected" }), false)
  assert.equal(mcpCanAuthenticate(null), false)
  assert.equal(mcpCanConnect({ status: "disabled", managed: false }), true)
  assert.equal(mcpCanConnect({ status: "failed", managed: false }), true)
  assert.equal(mcpCanConnect({ status: "needs_auth", managed: false }), true)
  assert.equal(mcpCanConnect({ status: "connected", managed: false }), false)
  assert.equal(mcpCanConnect({ status: "disabled", managed: true }), false)
  assert.equal(mcpCanDisconnect({ status: "connected", managed: false }), true)
  assert.equal(mcpCanDisconnect({ status: "connected", managed: true }), false)
  assert.equal(mcpCanDisconnect({ status: "disabled", managed: false }), false)
  assert.equal(mcpCanDisconnect(null), false)
})

test("splitArgv: aspas simples e duplas, escapes e caminhos Windows", () => {
  assert.deepEqual(splitArgv("node server.mjs"), ["node", "server.mjs"])
  assert.deepEqual(splitArgv('  npx   -y   "@scope/pkg" --flag '), ["npx", "-y", "@scope/pkg", "--flag"])
  assert.deepEqual(splitArgv("node 'a b' c"), ["node", "a b", "c"])
  assert.deepEqual(splitArgv('"C:\\Program Files\\node.exe"'), ["C:\\Program Files\\node.exe"])
  assert.deepEqual(splitArgv("C:\\tools\\mcp.exe --x"), ["C:\\tools\\mcp.exe", "--x"])
  assert.deepEqual(splitArgv('a"b"c d'), ["abc", "d"])
  assert.deepEqual(splitArgv(""), [])
  assert.deepEqual(splitArgv("   "), [])
  assert.deepEqual(splitArgv('cmd "arg\\"x"'), ["cmd", 'arg"x'])
  assert.equal(splitArgv('cmd "sem fechar'), undefined)
  assert.equal(splitArgv("cmd 'sem fechar"), undefined)
  assert.equal(splitArgv(null), undefined)
})

test("argvError: mensagens pt-PT", () => {
  assert.equal(argvError("node x"), undefined)
  assert.match(argvError("") ?? "", /Indica a linha/)
  assert.match(argvError('cmd "x') ?? "", /aspas não fechadas/)
})

test("localMcpConfig/remoteMcpConfig: constrói configs validadas", () => {
  assert.deepEqual(localMcpConfig("node srv.mjs --port 1"), { type: "local", command: ["node", "srv.mjs", "--port", "1"] })
  assert.deepEqual(localMcpConfig("node srv.mjs", false), { type: "local", command: ["node", "srv.mjs"], enabled: false })
  assert.equal(localMcpConfig(""), undefined)
  assert.equal(localMcpConfig('cmd "x'), undefined)
  assert.deepEqual(remoteMcpConfig("https://example.com/mcp"), { type: "remote", url: "https://example.com/mcp" })
  assert.deepEqual(remoteMcpConfig("https://example.com/mcp", "Authorization", "Bearer tok"), {
    type: "remote",
    url: "https://example.com/mcp",
    headers: { Authorization: "Bearer tok" },
  })
  assert.equal(remoteMcpConfig("ftp://x"), undefined)
  assert.equal(remoteMcpConfig(""), undefined)
  assert.equal(remoteMcpConfig("https://example.com/mcp", "Authorization", ""), undefined)
  assert.equal(remoteMcpConfig("https://example.com/mcp", "", "valor"), undefined)
  assert.equal(remoteMcpConfig("https://example.com/mcp", "má nome", "valor"), undefined)
})

test("cleanMcpRemoteUrl/mcpRemoteUrlError/cabeçalhos", () => {
  assert.equal(cleanMcpRemoteUrl("https://example.com/mcp"), "https://example.com/mcp")
  assert.equal(cleanMcpRemoteUrl(" http://127.0.0.1:4310 "), "http://127.0.0.1:4310/")
  assert.equal(cleanMcpRemoteUrl("example.com/mcp"), undefined)
  assert.equal(cleanMcpRemoteUrl("file:///x"), undefined)
  assert.equal(mcpRemoteUrlError(""), "Indica o URL do servidor MCP remoto.")
  assert.match(mcpRemoteUrlError("bla") ?? "", /URL inválido/)
  assert.equal(mcpRemoteUrlError("https://ok"), undefined)
  assert.equal(cleanMcpHeaderName("X-Api-Key"), "X-Api-Key")
  assert.equal(cleanMcpHeaderName("com espaço"), undefined)
  assert.equal(cleanMcpHeaderName("com:dois-pontos"), undefined)
  assert.equal(mcpHeaderNameError(""), undefined)
  assert.match(mcpHeaderNameError("a b") ?? "", /cabeçalho/)
})

test("mergeMcpIntoProjectConfig: preserva chaves e não muta a entrada", () => {
  const existing = { $schema: "x", mcp: { antigo: { type: "local", command: ["a"] } }, theme: "dark" }
  const merged = mergeMcpIntoProjectConfig(existing, "novo", { type: "remote", url: "https://ok" })
  assert.deepEqual(merged, {
    $schema: "x",
    mcp: { antigo: { type: "local", command: ["a"] }, novo: { type: "remote", url: "https://ok" } },
    theme: "dark",
  })
  assert.deepEqual(Object.keys(existing.mcp), ["antigo"])
  assert.deepEqual(mergeMcpIntoProjectConfig(null, "a", { type: "local", command: ["x"] }), {
    mcp: { a: { type: "local", command: ["x"] } },
  })
  assert.deepEqual(mergeMcpIntoProjectConfig({ mcp: 5 }, "a", { type: "local", command: ["x"] }), {
    mcp: { a: { type: "local", command: ["x"] } },
  })
  // Substituir um servidor existente não apaga os outros.
  const replaced = mergeMcpIntoProjectConfig(merged, "novo", { type: "local", command: ["y"] })
  assert.deepEqual((replaced.mcp as Record<string, unknown>).novo, { type: "local", command: ["y"] })
  assert.ok("antigo" in (replaced.mcp as Record<string, unknown>))
})

test("parseProjectConfig: JSON estrito; vazio tratável; indentação detetada", () => {
  assert.deepEqual(parseProjectConfig('{"a":1}'), { a: 1 })
  assert.equal(parseProjectConfig(""), undefined)
  assert.equal(parseProjectConfig(undefined), undefined)
  assert.equal(parseProjectConfig("{ inválido"), undefined)
  assert.equal(parseProjectConfig("[1,2]"), undefined)
  assert.equal(parseProjectConfig('{ // comentário\n"a":1 }'), undefined)
  assert.deepEqual(parseProjectConfigOrEmpty(""), {})
  assert.deepEqual(parseProjectConfigOrEmpty(null), {})
  assert.equal(parseProjectConfigOrEmpty("{ inválido"), undefined)
  assert.equal(detectJsonIndent('{\n    "a": 1\n}'), "    ")
  assert.equal(detectJsonIndent('{\n\t"a": 1\n}'), "\t")
  assert.equal(detectJsonIndent("{}"), "  ")
})

test("/mcp está nos incorporados e o parser o reconhece", () => {
  assert.ok(BUILTIN_SLASH_COMMANDS.some((c) => c.name === "mcp" && c.source === "builtin"))
  assert.equal(parseSlash("/mcp")?.kind, "mcp")
  assert.equal(parseSlash("/MCP lista")?.kind, "mcp")
  assert.equal(parseSlash("/mcp")?.name, "mcp")
})
