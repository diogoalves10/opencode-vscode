import assert from "node:assert/strict"
import { test } from "node:test"
import {
  agentsViewUrl,
  cleanTracesPath,
  cleanTracesPort,
  DEFAULT_TRACES_PATH,
  expandHome,
  DEFAULT_TRACES_PORT,
  parseShowAgentsRequest,
  tracesHealthUrl,
} from "../../src/core/agentsView.ts"

// ---------- porta e pasta ----------

test("cleanTracesPort: aceita inteiros 1..65535; o resto cai para 4310", () => {
  assert.equal(cleanTracesPort(4310), 4310)
  assert.equal(cleanTracesPort(4320), 4320)
  assert.equal(cleanTracesPort(1), 1)
  assert.equal(cleanTracesPort(65535), 65535)
  assert.equal(cleanTracesPort(0), DEFAULT_TRACES_PORT)
  assert.equal(cleanTracesPort(-1), DEFAULT_TRACES_PORT)
  assert.equal(cleanTracesPort(65536), DEFAULT_TRACES_PORT)
  assert.equal(cleanTracesPort(4310.5), DEFAULT_TRACES_PORT)
  assert.equal(cleanTracesPort("4310"), DEFAULT_TRACES_PORT)
  assert.equal(cleanTracesPort(undefined), DEFAULT_TRACES_PORT)
  assert.equal(cleanTracesPort(null), DEFAULT_TRACES_PORT)
})

test("cleanTracesPath: apara; vazio/inválido cai para o repo predefinido", () => {
  assert.equal(cleanTracesPath("  D:\\traces  "), "D:\\traces")
  assert.equal(cleanTracesPath(""), DEFAULT_TRACES_PATH)
  assert.equal(cleanTracesPath("   "), DEFAULT_TRACES_PATH)
  assert.equal(cleanTracesPath(undefined), DEFAULT_TRACES_PATH)
  assert.equal(cleanTracesPath(42), DEFAULT_TRACES_PATH)
  assert.equal(DEFAULT_TRACES_PATH, "~\\Desktop\\dev\\agent-traces")
  assert.equal(expandHome(DEFAULT_TRACES_PATH, "C:\\Users\\me"), "C:\\Users\\me\\Desktop\\dev\\agent-traces")
  assert.equal(expandHome("~", "C:\\Users\\me\\"), "C:\\Users\\me")
  assert.equal(expandHome("D:\\x\\~y", "C:\\Users\\me"), "D:\\x\\~y")
  assert.equal(expandHome("~other\\x", "C:\\Users\\me"), "~other\\x")
})

// ---------- URL da página ----------

test("agentsViewUrl: dir e session percent-encoded, sempre 127.0.0.1", () => {
  assert.equal(
    agentsViewUrl({ port: 4310, dir: "C:\\proj", sessionID: "ses_123" }),
    "http://127.0.0.1:4310/?dir=C%3A%5Cproj&session=ses_123",
  )
  // Espaços, acentos e & num caminho Windows não partem a query.
  const url = agentsViewUrl({ dir: "C:\\Meu Projeto & código", sessionID: "ses_+a b" })
  assert.ok(url)
  const parsed = new URL(url)
  assert.equal(parsed.hostname, "127.0.0.1")
  assert.equal(parsed.searchParams.get("dir"), "C:\\Meu Projeto & código")
  assert.equal(parsed.searchParams.get("session"), "ses_+a b")
})

test("agentsViewUrl: porta personalizada e porta inválida", () => {
  assert.equal(
    agentsViewUrl({ port: 9000, dir: "D:\\x" }),
    "http://127.0.0.1:9000/?dir=D%3A%5Cx",
  )
  assert.equal(
    agentsViewUrl({ port: 99999, dir: "D:\\x" }),
    "http://127.0.0.1:4310/?dir=D%3A%5Cx",
  )
  assert.equal(
    agentsViewUrl({ port: "4310", dir: "D:\\x" }),
    "http://127.0.0.1:4310/?dir=D%3A%5Cx",
  )
})

test("agentsViewUrl: sem sessão omite o parâmetro; sem pasta devolve undefined", () => {
  assert.equal(
    agentsViewUrl({ dir: "C:\\proj" }),
    "http://127.0.0.1:4310/?dir=C%3A%5Cproj",
  )
  assert.equal(
    agentsViewUrl({ dir: "C:\\proj", sessionID: "   " }),
    "http://127.0.0.1:4310/?dir=C%3A%5Cproj",
  )
  assert.equal(
    agentsViewUrl({ dir: "C:\\proj", sessionID: 42 }),
    "http://127.0.0.1:4310/?dir=C%3A%5Cproj",
  )
  assert.equal(agentsViewUrl({}), undefined)
  assert.equal(agentsViewUrl({ dir: "" }), undefined)
  assert.equal(agentsViewUrl({ dir: "   " }), undefined)
  assert.equal(agentsViewUrl({ dir: 123 }), undefined)
})

test("agentsViewUrl: sessionID com espaços à volta é aparado", () => {
  assert.equal(
    agentsViewUrl({ dir: "C:\\proj", sessionID: "  ses_9  " }),
    "http://127.0.0.1:4310/?dir=C%3A%5Cproj&session=ses_9",
  )
})

// ---------- saúde ----------

test("tracesHealthUrl: /api/projects na porta limpa", () => {
  assert.equal(tracesHealthUrl(4310), "http://127.0.0.1:4310/api/projects")
  assert.equal(tracesHealthUrl(4320), "http://127.0.0.1:4320/api/projects")
  assert.equal(tracesHealthUrl(undefined), "http://127.0.0.1:4310/api/projects")
  assert.equal(tracesHealthUrl(0), "http://127.0.0.1:4310/api/projects")
})

// ---------- pedido do webview ----------

test("parseShowAgentsRequest: só aceita objecto com sessionID de texto", () => {
  assert.deepEqual(parseShowAgentsRequest({ sessionID: " ses_1 " }), { sessionID: "ses_1" })
  assert.deepEqual(parseShowAgentsRequest({}), {})
  assert.deepEqual(parseShowAgentsRequest({ sessionID: "" }), {})
  assert.deepEqual(parseShowAgentsRequest({ sessionID: "   " }), {})
  assert.deepEqual(parseShowAgentsRequest({ sessionID: 42 }), {})
  assert.deepEqual(parseShowAgentsRequest(null), {})
  assert.deepEqual(parseShowAgentsRequest(undefined), {})
  assert.deepEqual(parseShowAgentsRequest("ses_1"), {})
  assert.deepEqual(parseShowAgentsRequest([]), {})
})
