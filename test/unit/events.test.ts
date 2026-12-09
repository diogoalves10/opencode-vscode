import assert from "node:assert/strict"
import { test } from "node:test"
import type { Part, Permission } from "@opencode-ai/sdk"
import { classifyRetry, errText, quotaMessage, RATE_LIMIT_MESSAGE, safeJson, toPermissionRequest, toUiPart, truncate } from "../../src/core/events.ts"

const base = { id: "p1", sessionID: "s1", messageID: "m1" }

function textPart(text: string, extra: { synthetic?: boolean; ignored?: boolean } = {}): Part {
  return { ...base, type: "text", text, ...extra }
}

function permission(extra: Partial<Permission> = {}): Permission {
  return {
    id: "perm1",
    type: "edit",
    title: "Editar ficheiro",
    sessionID: "s1",
    messageID: "m1",
    metadata: { filePath: "src/a.ts" },
    time: { created: 1 },
    ...extra,
  }
}

/** Estreita o resultado de `toUiPart` para a part tool, ou falha o teste. */
function toolUi(ui: ReturnType<typeof toUiPart>): Extract<NonNullable<ReturnType<typeof toUiPart>>, { type: "tool" }> {
  if (ui === undefined || ui === "delta" || ui.type !== "tool") assert.fail("esperava uma part tool")
  return ui
}

// ---------- toUiPart ----------

test("toUiPart: part de texto normal", () => {
  assert.deepEqual(toUiPart(textPart("olá")), { id: "p1", messageID: "m1", type: "text", text: "olá" })
})

test("toUiPart: texto sintético ou ignorado é descartado", () => {
  assert.equal(toUiPart(textPart("x", { synthetic: true })), undefined)
  assert.equal(toUiPart(textPart("x", { ignored: true })), undefined)
})

test("toUiPart: delta em texto e em reasoning devolve 'delta'", () => {
  assert.equal(toUiPart(textPart("olá"), "ol"), "delta")
  const reasoning: Part = { ...base, type: "reasoning", text: "pensar", time: { start: 0 } }
  assert.equal(toUiPart(reasoning, "pen"), "delta")
  assert.deepEqual(toUiPart(reasoning), { id: "p1", messageID: "m1", type: "reasoning", text: "pensar" })
})

test("toUiPart: tool concluída traz output e título", () => {
  const part: Part = {
    ...base,
    type: "tool",
    callID: "c1",
    tool: "read",
    state: { status: "completed", input: { filePath: "src/a.ts" }, output: "conteúdo", title: "Ler src/a.ts", metadata: {}, time: { start: 0, end: 1 } },
  }
  assert.deepEqual(toUiPart(part), {
    id: "p1",
    messageID: "m1",
    type: "tool",
    tool: "read",
    status: "completed",
    title: "Ler src/a.ts",
    input: '{"filePath":"src/a.ts"}',
    output: "conteúdo",
  })
})

test("toUiPart: tool com erro traz o erro como output e sem título", () => {
  const part: Part = {
    ...base,
    type: "tool",
    callID: "c1",
    tool: "bash",
    state: { status: "error", input: { command: "ls" }, error: "falhou", time: { start: 0, end: 1 } },
  }
  const ui = toolUi(toUiPart(part))
  assert.equal(ui.output, "falhou")
  assert.equal(ui.title, undefined)
  assert.equal(ui.status, "error")
})

test("toUiPart: tool pendente/correr sem output; correr mantém o título", () => {
  const pending: Part = {
    ...base,
    type: "tool",
    callID: "c1",
    tool: "read",
    state: { status: "pending", input: {}, raw: "" },
  }
  const running: Part = {
    ...base,
    type: "tool",
    callID: "c1",
    tool: "read",
    state: { status: "running", input: {}, title: "A ler…", time: { start: 0 } },
  }
  const p = toolUi(toUiPart(pending))
  const r = toolUi(toUiPart(running))
  assert.deepEqual([p.output, p.title], [undefined, undefined])
  assert.deepEqual([r.output, r.title], [undefined, "A ler…"])
})

test("toUiPart: trunca input (2000) e output (4000) com reticências", () => {
  const part: Part = {
    ...base,
    type: "tool",
    callID: "c1",
    tool: "bash",
    state: {
      status: "completed",
      input: { command: "x".repeat(3000) },
      output: "y".repeat(5000),
      title: "t",
      metadata: {},
      time: { start: 0, end: 1 },
    },
  }
  const ui = toolUi(toUiPart(part))
  assert.equal(ui.input?.length, 2001)
  assert.ok(ui.input?.endsWith("…"))
  assert.equal(ui.output?.length, 4001)
  assert.ok(ui.output?.endsWith("…"))
})

test("toUiPart: patch e step-finish (com tokens de cache)", () => {
  const patch: Part = { ...base, type: "patch", hash: "h1", files: ["src/a.ts", "src/b.ts"] }
  assert.deepEqual(toUiPart(patch), { id: "p1", messageID: "m1", type: "patch", files: ["src/a.ts", "src/b.ts"] })

  const finish: Part = {
    ...base,
    type: "step-finish",
    reason: "stop",
    cost: 0.5,
    tokens: { input: 10, output: 20, reasoning: 3, cache: { read: 4, write: 5 } },
  }
  assert.deepEqual(toUiPart(finish), {
    id: "p1",
    messageID: "m1",
    type: "step-finish",
    cost: 0.5,
    tokens: { input: 10, output: 20, reasoning: 3, cacheRead: 4, cacheWrite: 5 },
  })
})

test("toUiPart: tipos desconhecidos são ignorados", () => {
  const part = { ...base, type: "snapshot", snapshot: "abc" } as unknown as Part
  assert.equal(toUiPart(part), undefined)
})

// ---------- toPermissionRequest ----------

test("toPermissionRequest: detalhe vem do pattern (string ou lista)", () => {
  assert.equal(toPermissionRequest(permission({ pattern: "src/a.ts" })).detail, "src/a.ts")
  assert.equal(toPermissionRequest(permission({ pattern: ["a", "b"] })).detail, "a, b")
})

test("toPermissionRequest: sem pattern usa os metadados em JSON", () => {
  const req = toPermissionRequest(permission())
  assert.deepEqual(req, {
    id: "perm1",
    sessionID: "s1",
    type: "edit",
    title: "Editar ficheiro",
    detail: '{"filePath":"src/a.ts"}',
  })
})

test("toPermissionRequest: detalhe longo é truncado a 500", () => {
  const req = toPermissionRequest(permission({ pattern: "x".repeat(600) }))
  assert.equal(req.detail?.length, 501)
  assert.ok(req.detail?.endsWith("…"))
})

// ---------- errText ----------

test("errText: Error e string passam tal e qual", () => {
  assert.equal(errText(new Error("boom")), "boom")
  assert.equal(errText("já é texto"), "já é texto")
})

test("errText: erros do SDK com data.message", () => {
  const msg = "OpenCode Go usage limit reached (5-hour, resets in 1h 4m)"
  assert.equal(errText({ data: { message: msg } }), msg)
  assert.equal(errText({ name: "APIError", data: { message: msg } }), `APIError: ${msg}`)
  assert.equal(errText({ message: "outro erro" }), "outro erro")
  assert.equal(errText({ name: "SoloName" }), "SoloName")
})

test("errText: objeto sem mensagem vira JSON truncado; circular não rebenta", () => {
  assert.equal(errText({}), "{}")
  const circular: Record<string, unknown> = {}
  circular["self"] = circular
  assert.equal(errText(circular), "[object Object]")
})

test("errText: valores sem texto viram 'erro desconhecido'", () => {
  assert.equal(errText(undefined), "erro desconhecido")
  assert.equal(errText(null), "erro desconhecido")
  assert.equal(errText(42), "erro desconhecido")
})

// ---------- truncate / safeJson ----------

test("truncate: curto e no limite ficam iguais; longo ganha reticências", () => {
  assert.equal(truncate("abc", 10), "abc")
  assert.equal(truncate("abcde", 5), "abcde")
  assert.equal(truncate("abcdef", 5), "abcde…")
  assert.equal(truncate("", 5), "")
})

test("safeJson: objeto, string, número e undefined", () => {
  assert.equal(safeJson({ a: 1 }), '{"a":1}')
  assert.equal(safeJson("abc"), '"abc"')
  assert.equal(safeJson(42), "42")
  assert.equal(safeJson(undefined), "")
})

test("safeJson: objeto circular cai para String(v)", () => {
  const circular: Record<string, unknown> = {}
  circular["self"] = circular
  assert.equal(safeJson(circular), "[object Object]")
})

// ---------- classifyRetry / mensagens de limite ----------

// Mensagem real do OpenCode Go (llm-gateway/logs/proxy.log), citada no plano da T03.
const GO_USAGE_LIMIT = "OpenCode Go usage limit reached (5-hour, resets in 1h 4m)"

test("classifyRetry: quota pela mensagem real do Go com 'usage limit'", () => {
  assert.equal(classifyRetry(GO_USAGE_LIMIT), "quota")
  assert.equal(classifyRetry(`GoUsageLimitError: ${GO_USAGE_LIMIT}`), "quota")
  assert.equal(classifyRetry("USAGE LIMIT REACHED"), "quota")
})

test("classifyRetry: quota pelo nome GoUsageLimitError e pela razão account_rate_limit", () => {
  assert.equal(classifyRetry("GoUsageLimitError"), "quota")
  assert.equal(classifyRetry("pedido recusado", "account_rate_limit"), "quota")
})

test("classifyRetry: quota tem precedência sobre 429 (429 com 'usage limit' não é só ritmo)", () => {
  assert.equal(classifyRetry(`429 Too Many Requests: ${GO_USAGE_LIMIT}`), "quota")
  assert.equal(classifyRetry("429 Too Many Requests", "account_rate_limit"), "quota")
})

test("classifyRetry: rate para 429 / rate limit / Too Many Requests sem 'usage limit'", () => {
  assert.equal(classifyRetry("429 Too Many Requests"), "rate")
  assert.equal(classifyRetry("Rate limit exceeded, retry in 20s"), "rate")
  assert.equal(classifyRetry("HTTP 429 from provider"), "rate")
  assert.equal(classifyRetry("Too Many Requests", "provider_overloaded"), "rate")
})

test("classifyRetry: other para o resto (503, rede, mensagem vazia ou predefinida)", () => {
  assert.equal(classifyRetry("503 Service Unavailable"), "other")
  assert.equal(classifyRetry("connection reset by peer", "network_error"), "other")
  assert.equal(classifyRetry("erro do provider"), "other")
  assert.equal(classifyRetry(""), "other")
})

test("quotaMessage: inclui o modelo em uso e termina com 'Pedido cancelado.'", () => {
  assert.equal(
    quotaMessage("gateway/muse-ember", GO_USAGE_LIMIT),
    `Limite de quota atingido (gateway/muse-ember): ${GO_USAGE_LIMIT} Pedido cancelado.`,
  )
  assert.equal(
    quotaMessage("opencode-go/minimax-m4", GO_USAGE_LIMIT),
    `Limite de quota atingido (opencode-go/minimax-m4): ${GO_USAGE_LIMIT} Pedido cancelado.`,
  )
})

test("quotaMessage: sem modelo conhecido omite o parêntese", () => {
  const expected = `Limite de quota atingido: ${GO_USAGE_LIMIT} Pedido cancelado.`
  assert.equal(quotaMessage(undefined, GO_USAGE_LIMIT), expected)
  assert.equal(quotaMessage("", GO_USAGE_LIMIT), expected)
})

test("RATE_LIMIT_MESSAGE: texto exato do aviso de limite por minuto", () => {
  assert.equal(RATE_LIMIT_MESSAGE, "Limite por minuto, a repetir…")
})

