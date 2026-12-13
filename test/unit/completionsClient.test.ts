import assert from "node:assert/strict"
import * as http from "node:http"
import { test } from "node:test"
import type { AddressInfo } from "node:net"
import {
  CompletionsHttpError,
  requestCompletion,
  type CompletionRequest,
} from "../../src/core/completionsClient.ts"

const REQ: CompletionRequest = { model: "fast-model", system: "SYS", user: "USR", maxTokens: 32 }

interface SeenRequest {
  url?: string
  method?: string
  authorization?: string
  body?: string
}

function startServer(
  handler: (req: http.IncomingMessage, res: http.ServerResponse) => void,
): Promise<{ baseURL: string; seen: SeenRequest; close: () => Promise<void> }> {
  const seen: SeenRequest = {}
  const server = http.createServer((req, res) => {
    seen.url = req.url
    seen.method = req.method
    seen.authorization = req.headers.authorization
    let data = ""
    req.on("data", (chunk: Buffer) => {
      data += chunk.toString("utf8")
    })
    req.on("end", () => {
      seen.body = data
      handler(req, res)
    })
  })
  return new Promise((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", () => {
      const address = server.address() as AddressInfo
      resolve({
        baseURL: `http://127.0.0.1:${address.port}`,
        seen,
        close: () =>
          new Promise<void>((done) => {
            server.closeAllConnections?.()
            server.close(() => done())
          }),
      })
    })
  })
}

function okJson(text: string) {
  return (_req: http.IncomingMessage, res: http.ServerResponse) => {
    res.writeHead(200, { "content-type": "application/json" })
    res.end(JSON.stringify({ choices: [{ message: { content: text } }] }))
  }
}

test("requestCompletion: correct URL, body and text out", async () => {
  const { baseURL, seen, close } = await startServer(okJson("sugestão"))
  try {
    const out = await requestCompletion({ baseURL }, REQ)
    assert.equal(seen.url, "/v1/chat/completions")
    assert.equal(seen.method, "POST")
    assert.equal(seen.authorization, undefined)
    const body = JSON.parse(seen.body ?? "{}") as Record<string, unknown>
    assert.equal(body.model, "fast-model")
    assert.equal(body.max_tokens, 32)
    const messages = body.messages as Array<{ role: string; content: string }>
    assert.deepEqual(messages[0], { role: "system", content: "SYS" })
    assert.deepEqual(messages[1], { role: "user", content: "USR" })
    assert.equal(out.text, "sugestão")
    assert.equal(out.status, 200)
    assert.equal(out.origin, baseURL)
  } finally {
    await close()
  }
})

test("requestCompletion: Authorization only for the right origin", async () => {
  const a = await startServer(okJson("a"))
  const b = await startServer(okJson("b"))
  try {
    await requestCompletion(
      { baseURL: a.baseURL, apiKey: "segredo-test", keyOrigin: a.baseURL },
      REQ,
    )
    assert.equal(a.seen.authorization, "Bearer segredo-test")
    // Same key, wrong origin: not sent.
    await requestCompletion(
      { baseURL: b.baseURL, apiKey: "segredo-test", keyOrigin: a.baseURL },
      REQ,
    )
    assert.equal(b.seen.authorization, undefined)
  } finally {
    await a.close()
    await b.close()
  }
})

test("requestCompletion: abort closes the request (server never answers)", async () => {
  const { baseURL, close } = await startServer(() => {
    // never respond
  })
  try {
    const controller = new AbortController()
    const pending = requestCompletion({ baseURL }, REQ, controller.signal)
    controller.abort()
    await assert.rejects(pending, (err: unknown) => {
      assert.ok(err instanceof CompletionsHttpError)
      assert.equal((err as CompletionsHttpError).kind, "cancelled")
      return true
    })
  } finally {
    await close()
  }
})

test("requestCompletion: an already-aborted caller signal is honoured before fetch (spec 6)", async () => {
  let hits = 0
  const server = http.createServer((_req, res) => {
    hits++
    res.end("never reached")
  })
  const baseURL = await new Promise<string>((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const address = server.address() as AddressInfo
      resolve(`http://127.0.0.1:${address.port}`)
    })
  })
  try {
    const controller = new AbortController()
    controller.abort()
    await assert.rejects(requestCompletion({ baseURL }, REQ, controller.signal), (err: unknown) => {
      assert.ok(err instanceof CompletionsHttpError)
      assert.equal((err as CompletionsHttpError).kind, "cancelled")
      return true
    })
    assert.equal(hits, 0)
  } finally {
    server.closeAllConnections?.()
    await new Promise<void>((done) => server.close(() => done()))
  }
})

test("requestCompletion: abort while the body is being read counts as cancelled, not invalid (spec 6)", async () => {
  const { baseURL, close } = await startServer((_req, res) => {
    res.writeHead(200, { "content-type": "application/json" })
    res.write('{"choices":[{"message":{"content":"parcial')
    // then silence: the body read hangs until the abort lands
  })
  try {
    const controller = new AbortController()
    const pending = requestCompletion({ baseURL }, REQ, controller.signal)
    setTimeout(() => controller.abort(), 60)
    await assert.rejects(pending, (err: unknown) => {
      assert.ok(err instanceof CompletionsHttpError)
      assert.equal((err as CompletionsHttpError).kind, "cancelled")
      return true
    })
  } finally {
    await close()
  }
})

test("requestCompletion: a server that never stops sending is cancelled at the cap (spec 5)", async () => {
  const { baseURL, close } = await startServer((_req, res) => {
    res.writeHead(200, { "content-type": "application/json" })
    // No content-length: an endless stream past any cap.
    const timer = setInterval(() => {
      res.write("x".repeat(1024))
    }, 5)
    res.on("close", () => clearInterval(timer))
  })
  try {
    await assert.rejects(
      requestCompletion({ baseURL, maxResponseBytes: 4096, timeoutMs: 5000 }, REQ),
      (err: unknown) => {
        assert.ok(err instanceof CompletionsHttpError)
        assert.equal((err as CompletionsHttpError).kind, "too-large")
        return true
      },
    )
  } finally {
    await close()
  }
})

test("requestCompletion: redirect refused", async () => {
  const { baseURL, close } = await startServer((_req, res) => {
    res.writeHead(302, { location: "http://127.0.0.1:9/elsewhere" })
    res.end()
  })
  try {
    await assert.rejects(requestCompletion({ baseURL }, REQ), (err: unknown) => {
      assert.ok(err instanceof CompletionsHttpError)
      assert.doesNotMatch((err as Error).message, /elsewhere/)
      return true
    })
  } finally {
    await close()
  }
})

test("requestCompletion: timeout", async () => {
  const { baseURL, close } = await startServer(() => {
    // never respond
  })
  try {
    await assert.rejects(
      requestCompletion({ baseURL, timeoutMs: 120 }, REQ),
      (err: unknown) => {
        assert.ok(err instanceof CompletionsHttpError)
        assert.equal((err as CompletionsHttpError).kind, "timeout")
        return true
      },
    )
  } finally {
    await close()
  }
})

test("requestCompletion: oversized response rejected (content-length early)", async () => {
  const big = "x".repeat(4096)
  const { baseURL, close } = await startServer((_req, res) => {
    res.writeHead(200, { "content-type": "application/json", "content-length": String(big.length + 64) })
    res.end(JSON.stringify({ choices: [{ message: { content: big } }] }))
  })
  try {
    await assert.rejects(
      requestCompletion({ baseURL, maxResponseBytes: 512 }, REQ),
      (err: unknown) => {
        assert.ok(err instanceof CompletionsHttpError)
        assert.equal((err as CompletionsHttpError).kind, "too-large")
        return true
      },
    )
  } finally {
    await close()
  }
})

test("requestCompletion: non-2xx surfaces the status only, never the body", async () => {
  const { baseURL, close } = await startServer((_req, res) => {
    res.writeHead(401, { "content-type": "application/json" })
    res.end(JSON.stringify({ error: "bad key segredo-test" }))
  })
  try {
    await assert.rejects(
      requestCompletion({ baseURL, apiKey: "segredo-test", keyOrigin: baseURL }, REQ),
      (err: unknown) => {
        assert.ok(err instanceof CompletionsHttpError)
        assert.equal((err as CompletionsHttpError).kind, "http")
        assert.equal((err as CompletionsHttpError).status, 401)
        assert.doesNotMatch((err as Error).message, /segredo/)
        return true
      },
    )
  } finally {
    await close()
  }
})

test("requestCompletion: plain http to a non-loopback host is refused before fetch", async () => {
  await assert.rejects(requestCompletion({ baseURL: "http://api.example.com" }, REQ), (err: unknown) => {
    assert.ok(err instanceof CompletionsHttpError)
    assert.equal((err as CompletionsHttpError).kind, "invalid")
    return true
  })
})
