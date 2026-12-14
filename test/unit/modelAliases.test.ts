import assert from "node:assert/strict"
import * as http from "node:http"
import { test } from "node:test"
import { aliasesUrl, fetchAliases, parseAliases } from "../../src/core/modelAliases.ts"

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

test("aliasesUrl: com /v1, sem /v1, barra final e prefixo de caminho", () => {
  assert.equal(aliasesUrl("http://127.0.0.1:4000/v1"), "http://127.0.0.1:4000/model-proxy/aliases")
  assert.equal(aliasesUrl("http://127.0.0.1:4000"), "http://127.0.0.1:4000/model-proxy/aliases")
  assert.equal(aliasesUrl("http://127.0.0.1:4000/"), "http://127.0.0.1:4000/model-proxy/aliases")
  assert.equal(aliasesUrl("http://127.0.0.1:4000/v1/"), "http://127.0.0.1:4000/model-proxy/aliases")
  assert.equal(aliasesUrl("http://localhost:4000/prefix/v1"), "http://localhost:4000/prefix/model-proxy/aliases")
  assert.equal(aliasesUrl("http://localhost:4000/prefix"), "http://localhost:4000/prefix/model-proxy/aliases")
  assert.equal(aliasesUrl("http://127.0.0.1:4000/v1?x=1#frag"), "http://127.0.0.1:4000/model-proxy/aliases")
})

test("aliasesUrl: hosts não-loopback, credenciais e esquemas recusados", () => {
  assert.equal(aliasesUrl("http://127.0.0.1.evil.com:4000/v1"), undefined)
  assert.equal(aliasesUrl("http://192.168.1.20:4000/v1"), undefined)
  assert.equal(aliasesUrl("http://example.com:4000/v1"), undefined)
  assert.equal(aliasesUrl("http://user:pass@127.0.0.1:4000/v1"), undefined)
  assert.equal(aliasesUrl("http://user@127.0.0.1:4000/v1"), undefined)
  assert.equal(aliasesUrl("file:///tmp/x"), undefined)
  assert.equal(aliasesUrl(""), undefined)
  assert.equal(aliasesUrl("não é um url"), undefined)
})

test("aliasesUrl: https loopback e [::1] passam", () => {
  assert.equal(aliasesUrl("https://127.0.0.1:4000/v1"), "https://127.0.0.1:4000/model-proxy/aliases")
  assert.equal(aliasesUrl("http://[::1]:4000/v1"), "http://[::1]:4000/model-proxy/aliases")
  assert.equal(aliasesUrl("https://localhost/v1"), "https://localhost/model-proxy/aliases")
})

function samplePayload() {
  return {
    version: 1,
    profile: "ember-sub",
    aliases: {
      executor: { model: "deepseek-v4.1-flash", fallbacks: ["step-5", "minimax-m4"], offpeak: true, use: "writing code" },
      planner: { model: "muse-ember", fallbacks: [], use: "planning" },
      auto: { model: null, fallbacks: [], use: "routes", routes_to: ["planner", "executor", "fast", "trivial"] },
      "claude-sonnet-5-5": { model: "claude-sonnet-5-5-real", use: "anthropic named" },
    },
  }
}

test("parseAliases: payload real válido mantém a ordem do endpoint", () => {
  const parsed = parseAliases(samplePayload())
  assert.ok(parsed)
  assert.deepEqual(parsed.entries.map((e) => e.name), ["executor", "planner", "auto", "claude-sonnet-5-5"])
  assert.equal(parsed.entries[0].model, "deepseek-v4.1-flash")
  assert.deepEqual(parsed.entries[0].fallbacks, ["step-5", "minimax-m4"])
  assert.equal(parsed.entries[2].model, null)
  assert.deepEqual(parsed.entries[2].routesTo, ["planner", "executor", "fast", "trivial"])
})

test("parseAliases: versão errada, aliases vazio e formas hostis dão undefined", () => {
  assert.equal(parseAliases({ version: 2, aliases: { executor: { model: "x" } } }), undefined)
  assert.equal(parseAliases({ version: 1, aliases: {} }), undefined)
  assert.equal(parseAliases({ version: 1, aliases: [] }), undefined)
  assert.equal(parseAliases({ version: 1 }), undefined)
  assert.equal(parseAliases(null), undefined)
  assert.equal(parseAliases("texto"), undefined)
  assert.equal(parseAliases([{ version: 1 }]), undefined)
})

test("parseAliases: entradas más são saltadas, as boas ficam", () => {
  const parsed = parseAliases({
    version: 1,
    aliases: {
      executor: { model: "deepseek-v4.1-flash", fallbacks: ["step-5", "minimax-m4"], use: "ok" },
      badmodel: { model: "com espaço e $(", use: "x" },
      noroutes: { model: null, routes_to: [], use: "x" },
      longmodel: { model: "a".repeat(101), use: "x" },
      notobject: "texto",
      arrayentry: [1, 2],
      "nome com espaço": { model: "x" },
    },
  })
  assert.ok(parsed)
  assert.deepEqual(parsed.entries.map((e) => e.name), ["executor"])
})

test("parseAliases: __proto__/constructor nunca poluem nem entram", () => {
  const payload = JSON.parse(
    '{"version":1,"aliases":{"__proto__":{"model":"polluted"},"constructor":{"model":"polluted2"},"executor":{"model":"real"}}}',
  )
  const parsed = parseAliases(payload)
  assert.ok(parsed)
  assert.deepEqual(parsed.entries.map((e) => e.name), ["executor"])
  assert.equal(({} as Record<string, unknown>).polluted, undefined)
  assert.equal(Object.getPrototypeOf({}), Object.prototype)
})

test("parseAliases: fallbacks limitados, sem duplicados, inválidos fora", () => {
  const parsed = parseAliases({
    version: 1,
    aliases: {
      executor: {
        model: "real",
        fallbacks: ["a", "a", 42, " com espaço ", "b/c:d@e+f-g_h.i", "", "c", "d", "e", "f", "g", "h", "i"],
      },
    },
  })
  assert.ok(parsed)
  assert.equal(parsed.entries[0].fallbacks.length, 8)
  assert.equal(parsed.entries[0].fallbacks[0], "a")
  assert.ok(!parsed.entries[0].fallbacks.includes(" com espaço "))
})

test("parseAliases: use de uma linha, sem controlo/bidi, $( partido, máx 80", () => {
  const parsed = parseAliases({
    version: 1,
    aliases: {
      custom: {
        model: "real",
        use: "linha um\nlinha\tdois $(icon) fim\u202e\ufeff" + "x".repeat(200),
      },
    },
  })
  assert.ok(parsed)
  const use = parsed.entries[0].use
  assert.ok(!use.includes("\n") && !use.includes("\t"))
  assert.ok(!use.includes("$("))
  assert.ok(!use.includes("\u202e"))
  assert.ok(use.length <= 80)
})

test("parseAliases: model ausente com routes_to válido é router; sem routes cai", () => {
  const parsed = parseAliases({
    version: 1,
    aliases: {
      auto: { routes_to: ["planner", "executor"] },
      broken: { use: "sem modelo nem rotas" },
      emptyrouter: { model: null, routes_to: ["inválido com espaço"] },
    },
  })
  assert.ok(parsed)
  assert.deepEqual(parsed.entries.map((e) => e.name), ["auto"])
  assert.equal(parsed.entries[0].model, null)
})

interface FakeServer {
  base: string
  requests: { url: string; auth: string | undefined }[]
  close: () => Promise<void>
}

async function fakeServer(handler: (req: http.IncomingMessage, res: http.ServerResponse) => void | Promise<void>): Promise<FakeServer> {
  const requests: FakeServer["requests"] = []
  const server = http.createServer((req, res) => {
    requests.push({ url: req.url ?? "", auth: req.headers.authorization })
    void handler(req, res)
  })
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r))
  const address = server.address()
  assert.ok(address && typeof address === "object")
  return {
    base: `http://127.0.0.1:${address.port}`,
    requests,
    close: () => new Promise<void>((r) => server.close(() => r())),
  }
}

const aliasesBody = (model: string) =>
  JSON.stringify({ version: 1, aliases: { executor: { model, fallbacks: ["step-5"], use: "writing code" } } })

test("fetchAliases: bearer vai quando há chave; sem chave não há cabeçalho", async () => {
  const srv = await fakeServer((_req, res) => {
    res.writeHead(200, { "content-type": "application/json" })
    res.end(aliasesBody("deepseek-v4.1-flash"))
  })
  try {
    const withKey = await fetchAliases({ baseURL: `${srv.base}/v1`, apiKey: "fake-key-for-tests" })
    assert.equal(withKey?.entries[0].model, "deepseek-v4.1-flash")
    assert.equal(srv.requests.at(-1)?.auth, "Bearer fake-key-for-tests")
    assert.equal(srv.requests.at(-1)?.url, "/model-proxy/aliases")
    const withoutKey = await fetchAliases({ baseURL: `${srv.base}/v1` })
    assert.ok(withoutKey)
    assert.equal(srv.requests.at(-1)?.auth, undefined)
  } finally {
    await srv.close()
  }
})

test("fetchAliases: 401, 404 e JSON inválido dão undefined sem lançar", async () => {
  let status = 401
  const srv = await fakeServer((_req, res) => {
    res.writeHead(status, { "content-type": "application/json" })
    res.end(status === 200 ? "não-json" : "{}")
  })
  try {
    assert.equal(await fetchAliases({ baseURL: `${srv.base}/v1`, apiKey: "k" }), undefined)
    status = 404
    assert.equal(await fetchAliases({ baseURL: `${srv.base}/v1`, apiKey: "k" }), undefined)
    status = 200
    assert.equal(await fetchAliases({ baseURL: `${srv.base}/v1`, apiKey: "k" }), undefined)
  } finally {
    await srv.close()
  }
})

test("fetchAliases: redirect é erro e o destino não recebe pedido nenhum", async () => {
  const target = await fakeServer((_req, res) => {
    res.writeHead(200, { "content-type": "application/json" })
    res.end(aliasesBody("nunca"))
  })
  const redir = await fakeServer((_req, res) => {
    res.writeHead(302, { location: `${target.base}/model-proxy/aliases` })
    res.end()
  })
  try {
    assert.equal(await fetchAliases({ baseURL: `${redir.base}/v1`, apiKey: "k" }), undefined)
    await sleep(150)
    assert.equal(target.requests.length, 0)
  } finally {
    await redir.close()
    await target.close()
  }
})

test("fetchAliases: headers lentos esgotam o timeout (cobre o corpo)", async () => {
  const srv = await fakeServer(async (_req, res) => {
    await sleep(600)
    res.writeHead(200, { "content-type": "application/json" })
    res.end(aliasesBody("tarde"))
  })
  try {
    const started = Date.now()
    assert.equal(await fetchAliases({ baseURL: `${srv.base}/v1`, timeoutMs: 150 }), undefined)
    assert.ok(Date.now() - started < 550, "não esperou pelos headers lentos")
  } finally {
    await srv.close()
  }
})

test("fetchAliases: corpo lento esgota o timeout a meio do streaming", async () => {
  const srv = await fakeServer(async (_req, res) => {
    res.writeHead(200, { "content-type": "application/json" })
    res.write('{"version":1,"aliases":{')
    await sleep(600)
    res.end('"executor":{"model":"tarde"}}}')
  })
  try {
    const started = Date.now()
    assert.equal(await fetchAliases({ baseURL: `${srv.base}/v1`, timeoutMs: 200 }), undefined)
    assert.ok(Date.now() - started < 550, "não cortou o corpo lento")
  } finally {
    await srv.close()
  }
})

test("fetchAliases: corpo maior que o teto é cortado a meio do streaming", async () => {
  const srv = await fakeServer((_req, res) => {
    res.writeHead(200, { "content-type": "application/json" })
    res.write("x".repeat(4096))
    res.end("x".repeat(4096))
  })
  try {
    assert.equal(await fetchAliases({ baseURL: `${srv.base}/v1`, maxBytes: 1024 }), undefined)
  } finally {
    await srv.close()
  }
})

test("fetchAliases: baseURL não-loopback nunca é chamado", async () => {
  let calls = 0
  const fetchFn = (async () => {
    calls++
    throw new Error("não devia chamar")
  }) as typeof fetch
  assert.equal(await fetchAliases({ baseURL: "http://192.168.1.20:4000/v1", apiKey: "k", fetchFn }), undefined)
  assert.equal(calls, 0)
})
