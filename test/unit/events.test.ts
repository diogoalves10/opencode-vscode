import assert from "node:assert/strict"
import { test } from "node:test"
import type { Part, Permission } from "@opencode-ai/sdk"
import {
  classifyRetry,
  errText,
  permissionReplied,
  quotaMessage,
  RATE_LIMIT_MESSAGE,
  safeJson,
  toPermissionRequest,
  toPermissionRequestAny,
  toUiPart,
  truncate,
} from "../../src/core/events.ts"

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

test("toUiPart (T37): edit concluída traz UiFileDiff do state.metadata real", () => {
  const abs = "C:\\proj\\existente.txt"
  const patch = [
    `Index: ${abs}`,
    "===================================================================",
    `--- ${abs}`,
    `+++ ${abs}`,
    "@@ -1,3 +1,3 @@",
    " um",
    "-dois",
    "+DOIS",
    " tres",
    "",
  ].join("\n")
  const part: Part = {
    ...base,
    type: "tool",
    callID: "c1",
    tool: "edit",
    state: {
      status: "completed",
      input: { filePath: abs, oldString: "dois", newString: "DOIS" },
      output: "Edit applied successfully.",
      title: "existente.txt",
      metadata: {
        diagnostics: {},
        diff: patch,
        filediff: { file: abs, patch, additions: 1, deletions: 1 },
        truncated: false,
      },
      time: { start: 0, end: 1 },
    },
  }
  const ui = toolUi(toUiPart(part))
  assert.deepEqual(ui.diff, { file: abs, patch, additions: 1, deletions: 1, isNew: false })
})

test("toUiPart (T37): write de ficheiro novo sintetiza diff isNew a partir do input", () => {
  const part: Part = {
    ...base,
    type: "tool",
    callID: "c1",
    tool: "write",
    state: {
      status: "completed",
      input: { filePath: "novo.txt", content: "ola\n" },
      output: "Wrote file successfully.",
      title: "novo.txt",
      metadata: { diagnostics: {}, filepath: "novo.txt", exists: false, truncated: false },
      time: { start: 0, end: 1 },
    },
  }
  const ui = toolUi(toUiPart(part))
  assert.equal(ui.diff?.isNew, true)
  assert.deepEqual([ui.diff?.additions, ui.diff?.deletions], [1, 0])
  assert.ok(ui.diff?.patch.startsWith("--- /dev/null\n"))
})

test("toUiPart (T37): tools sem edição e estados sem metadata não ganham diff", () => {
  const read: Part = {
    ...base,
    type: "tool",
    callID: "c1",
    tool: "read",
    state: {
      status: "completed",
      input: { filePath: "a.txt" },
      output: "x",
      title: "a.txt",
      metadata: { filediff: { file: "a.txt", patch: "--- a\n+++ a\n@@ -1,1 +1,1 @@\n-x\n+y\n" } },
      time: { start: 0, end: 1 },
    },
  }
  assert.equal("diff" in toolUi(toUiPart(read)), false)
  const pending: Part = {
    ...base,
    type: "tool",
    callID: "c1",
    tool: "edit",
    state: { status: "pending", input: { filePath: "a.txt" }, raw: "" },
  }
  assert.equal("diff" in toolUi(toUiPart(pending)), false)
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
    filepath: "src/a.ts",
  })
})

test("toPermissionRequest: detalhe longo é truncado a 500", () => {
  const req = toPermissionRequest(permission({ pattern: "x".repeat(600) }))
  assert.equal(req.detail?.length, 501)
  assert.ok(req.detail?.endsWith("…"))
})

// ---------- toPermissionRequestAny / permissionReplied (T07) ----------

// Payloads com a forma observada no e2e T06b: `permission.asked` com
// {id, sessionID, permission, patterns, metadata, always, tool?} (sem `title`
// nem `type`) e `permission.replied` com {sessionID?, requestID, reply}. O
// pedido real foi um `edit` para criar hello.txt; o diff longo abaixo é
// representativo desse `metadata.diff` para exercitar o truncamento (o log
// do harness só guardou o detalhe já truncado a 500).
const ASKED_EDIT = {
  id: "per_hello",
  sessionID: "ses_e2e",
  permission: "edit",
  patterns: ["hello.txt"],
  metadata: {
    filepath: "e2e/exemplo/hello.txt",
    diff: ["--- a/hello.txt", "+++ b/hello.txt", "@@ -0,0 +1 @@", "+ola", ...Array.from({ length: 80 }, (_, i) => `+linha ${i}`)].join(
      "\n",
    ),
  },
  always: ["hello.txt"],
  tool: { messageID: "msg_1", callID: "call_1" },
}

test("toPermissionRequestAny: permission.asked (edit/hello.txt do T06b) vira PermissionRequest válido", () => {
  const req = toPermissionRequestAny(ASKED_EDIT)
  assert.deepEqual(req, {
    id: "per_hello",
    sessionID: "ses_e2e",
    type: "edit",
    // sem title no payload: constrói-se do tipo + metadata.filepath
    title: "edit: e2e/exemplo/hello.txt",
    // detail = patterns juntos; o diff não entra inteiro
    detail: "hello.txt",
    filepath: "e2e/exemplo/hello.txt",
    // padrões pedidos e os que o "sempre" guarda (herança para subagentes)
    patterns: ["hello.txt"],
    always: ["hello.txt"],
  })
  assert.ok((req.detail?.length ?? 0) <= 501)
  assert.ok(!(req.detail ?? "").includes("+ola"))
})

test("toPermissionRequestAny: metadata.diff sem patterns/command é o detalhe, truncado a 500", () => {
  const diff = `+ola\n${"x".repeat(2000)}`
  const req = toPermissionRequestAny({
    id: "per_diff",
    sessionID: "ses_e2e",
    permission: "edit",
    patterns: [],
    metadata: { filepath: "hello.txt", diff },
  })
  assert.equal(req.type, "edit")
  assert.equal(req.title, "edit: hello.txt")
  assert.equal(req.detail?.length, 501)
  assert.ok(req.detail?.startsWith("+ola\n"))
  assert.ok(req.detail?.endsWith("…"))
  assert.ok(!req.detail?.includes("x".repeat(600)))
})

test("toPermissionRequestAny: permission.asked de bash usa metadata.command como detalhe", () => {
  const req = toPermissionRequestAny({
    id: "per_bash",
    sessionID: "ses_e2e",
    permission: "bash",
    patterns: [],
    metadata: { command: "echo ola > hello.txt" },
    always: ["echo ola *"],
  })
  assert.deepEqual(req, {
    id: "per_bash",
    sessionID: "ses_e2e",
    type: "bash",
    title: "bash",
    detail: "echo ola > hello.txt",
    command: "echo ola > hello.txt",
    always: ["echo ola *"],
  })
})

test("toPermissionRequestAny: patterns juntos ganham ao command no detalhe", () => {
  const req = toPermissionRequestAny({
    id: "per_ambos",
    sessionID: "s1",
    permission: "bash",
    patterns: ["ls", "pwd"],
    metadata: { command: "ls -la" },
  })
  assert.equal(req.detail, "ls, pwd")
})

test("toPermissionRequestAny: title constrói-se dos patterns quando não há filepath", () => {
  const req = toPermissionRequestAny({
    id: "per_pat",
    sessionID: "s1",
    permission: "external_directory",
    patterns: ["C:/fora/**"],
    metadata: {},
  })
  assert.equal(req.title, "external_directory: C:/fora/**")
  assert.equal(req.detail, "C:/fora/**")
})

test("toPermissionRequestAny: forma v1 (permission.updated) mantém type/title/pattern", () => {
  const req = toPermissionRequestAny({
    id: "perm1",
    type: "edit",
    title: "Editar ficheiro",
    sessionID: "s1",
    messageID: "m1",
    pattern: ["src/a.ts", "src/b.ts"],
    metadata: { filePath: "src/a.ts" },
    time: { created: 1 },
  })
  assert.deepEqual(req, {
    id: "perm1",
    sessionID: "s1",
    type: "edit",
    title: "Editar ficheiro",
    detail: "src/a.ts, src/b.ts",
    filepath: "src/a.ts",
    patterns: ["src/a.ts", "src/b.ts"],
  })
})

test("toPermissionRequestAny: v1 sem pattern cai para os metadados em JSON (como toPermissionRequest)", () => {
  const req = toPermissionRequestAny(permission())
  assert.deepEqual(req, toPermissionRequest(permission()))
  assert.equal(req.detail, '{"filePath":"src/a.ts"}')
})

test("toPermissionRequestAny: permission ganha a type; title existente ganha ao construído", () => {
  const req = toPermissionRequestAny({
    id: "per_x",
    sessionID: "s1",
    permission: "edit",
    type: "write",
    title: "Título do servidor",
    patterns: ["a.ts"],
    metadata: { filepath: "src/a.ts" },
  })
  assert.equal(req.type, "edit")
  assert.equal(req.title, "Título do servidor")
})

test("toPermissionRequestAny: campos em falta ou de outro tipo não lançam", () => {
  assert.deepEqual(toPermissionRequestAny({}), { id: "", sessionID: "", type: "permission", title: "permission" })
  assert.deepEqual(toPermissionRequestAny(undefined), { id: "", sessionID: "", type: "permission", title: "permission" })
  assert.deepEqual(toPermissionRequestAny({ id: 42, permission: ["edit"], patterns: "a.ts", metadata: "texto" }), {
    id: "",
    sessionID: "",
    type: "permission",
    // patterns como string vale por um padrão; sem tipo conhecido usa o genérico
    title: "permission: a.ts",
    detail: "a.ts",
    patterns: ["a.ts"],
  })
})

test("toPermissionRequestAny: patterns muito longos são truncados no detalhe e no título construído", () => {
  const req = toPermissionRequestAny({
    id: "per_longo",
    sessionID: "s1",
    permission: "edit",
    patterns: ["p".repeat(900)],
    metadata: {},
  })
  assert.equal(req.detail?.length, 501)
  assert.ok(req.detail?.endsWith("…"))
  assert.equal(req.title.length, 501)
  assert.ok(req.title?.endsWith("…"))
})

test("permissionReplied: forma v1 {sessionID, permissionID, response}", () => {
  assert.deepEqual(permissionReplied({ sessionID: "s1", permissionID: "p1", response: "once" }), {
    sessionID: "s1",
    permissionID: "p1",
  })
})

test("permissionReplied: forma atual {sessionID, requestID, reply} do T06b", () => {
  assert.deepEqual(permissionReplied({ sessionID: "ses_e2e", requestID: "per_hello", reply: "once" }), {
    sessionID: "ses_e2e",
    permissionID: "per_hello",
  })
})

test("permissionReplied: sem sessionID devolve só o permissionID (de requestID)", () => {
  const r = permissionReplied({ requestID: "per_sem_sessao", reply: "always" })
  assert.deepEqual(r, { permissionID: "per_sem_sessao" })
  assert.equal(r.sessionID, undefined)
  assert.ok(!("sessionID" in r))
})

test("permissionReplied: permissionID ganha a requestID; sem nenhum dos dois fica vazio", () => {
  assert.deepEqual(permissionReplied({ sessionID: "s1", permissionID: "p_v1", requestID: "p_novo", reply: "once" }), {
    sessionID: "s1",
    permissionID: "p_v1",
  })
  assert.deepEqual(permissionReplied({}), { permissionID: "" })
  assert.deepEqual(permissionReplied(undefined), { permissionID: "" })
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

// Mensagem real do OpenCode Go, citada no plano da T03.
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

