import assert from "node:assert/strict"
import { test } from "node:test"
import {
  classifierSessionIDs,
  classifyPermission,
  type ClassifierBridge,
  type ClassifyArgs,
} from "../../src/autoMode.ts"
import type { PermissionRequest } from "../../src/protocol.ts"

const REQUEST: PermissionRequest = {
  id: "perm-1",
  sessionID: "sess-1",
  type: "bash",
  title: "bash",
  patterns: ["npm test"],
  command: "npm test",
}

type History = Awaited<ReturnType<ClassifierBridge["history"]>>

/** A fake bridge (no model): every call resolves unless a hook overrides it. */
function fakeBridge(overrides: Partial<ClassifierBridge> = {}): ClassifierBridge & {
  deleted: string[]
  aborted: string[]
} {
  const deleted: string[] = []
  const aborted: string[] = []
  const bridge: ClassifierBridge = {
    createSession: async () => "temp-1",
    deleteSession: async (id) => {
      deleted.push(id)
    },
    abort: async (id) => {
      aborted.push(id)
    },
    prompt: async () => undefined,
    getStatus: async () => "idle",
    history: async () => [{ role: "assistant", parts: [{ type: "text", text: '{"decision":"allow","reason":"ok"}' }] }],
    replyPermission: async () => undefined,
    ...overrides,
  }
  return Object.assign(bridge, { deleted, aborted })
}

function args(bridge: ClassifierBridge, timeoutMs = 2_000): ClassifyArgs {
  return {
    bridge,
    request: REQUEST,
    providerID: "gateway",
    modelID: "muse-ember",
    cwd: "C:/ws",
    recentUserMessages: ["corre os testes"],
    timeoutMs,
  }
}

test("classifier host (B1): a bridge whose calls never resolve still times out as ask", async () => {
  const never = (): Promise<never> => new Promise<never>(() => undefined)
  const bridge = fakeBridge({
    createSession: never,
    prompt: never,
    getStatus: never,
    history: never,
  })
  const started = Date.now()
  const verdict = await classifyPermission(args(bridge, 150))
  assert.equal(verdict.decision, "ask")
  assert.ok(Date.now() - started < 2_000, "must not hang past the budget")
})

test("classifier host (B1): a createSession that resolves after the timeout is deleted", async () => {
  let resolveCreate: ((id: string) => void) | undefined
  const bridge = fakeBridge({
    createSession: () =>
      new Promise<string>((resolve) => {
        resolveCreate = resolve
      }),
  })
  const verdict = await classifyPermission(args(bridge, 120))
  assert.equal(verdict.decision, "ask")
  // The late session now lands; the settled job must delete it. The
  // job continues into prompt/getStatus, so this bridge's defaults let
  // it settle quickly (idle + text) and the cleanup chain then runs.
  resolveCreate?.("temp-late")
  for (let i = 0; i < 40 && !bridge.deleted.includes("temp-late"); i++) {
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  assert.ok(bridge.deleted.includes("temp-late"), "late session deleted")
  assert.ok(!classifierSessionIDs().has("temp-late"))
})

test("classifier host (B2): a fast answer (never busy) is accepted when stable in 3 idle reads", async () => {
  const bridge = fakeBridge({
    // Always idle from the first poll, complete text already there.
    getStatus: async () => "idle",
    history: async (): Promise<History> => [
      { role: "assistant", parts: [{ type: "text", text: '{"decision":"allow","reason":"simples"}' }] },
    ],
  })
  const verdict = await classifyPermission(args(bridge, 5_000))
  assert.deepEqual(verdict, { decision: "allow", reason: "simples" })
  // Normal end: deleted WITHOUT abort, live set cleaned after settle.
  assert.deepEqual(bridge.deleted, ["temp-1"])
  assert.deepEqual(bridge.aborted, [])
  assert.ok(!classifierSessionIDs().has("temp-1"))
})

test("classifier host (B3): a non-normal end aborts before delete; live set drops only after delete settles", async () => {
  const order: string[] = []
  let releaseDelete: (() => void) | undefined
  const bridge = fakeBridge({
    abort: async () => {
      order.push("abort")
    },
    deleteSession: async () => {
      order.push("delete-start")
      await new Promise<void>((resolve) => {
        releaseDelete = resolve
      })
      order.push("delete-end")
    },
    prompt: async () => {
      throw new Error("prompt falhou")
    },
  })
  const pending = classifyPermission(args(bridge, 2_000))
  // Give the failure path time to reach the delete.
  await new Promise((resolve) => setTimeout(resolve, 60))
  assert.deepEqual(order, ["abort", "delete-start"])
  assert.ok(classifierSessionIDs().has("temp-1"), "still live while delete is in flight")
  // The verdict does not wait for the delete.
  const verdict = await pending
  assert.equal(verdict.decision, "ask")
  releaseDelete?.()
  await new Promise((resolve) => setTimeout(resolve, 10))
  assert.deepEqual(order, ["abort", "delete-start", "delete-end"])
  assert.ok(!classifierSessionIDs().has("temp-1"), "removed only after delete settled")
})

test("classifier host (B3): timeout aborts before delete", async () => {
  const order: string[] = []
  const bridge = fakeBridge({
    abort: async () => {
      order.push("abort")
    },
    deleteSession: async () => {
      order.push("delete")
    },
    getStatus: async () => "busy",
    history: async (): Promise<History> => [],
  })
  const verdict = await classifyPermission(args(bridge, 200))
  assert.equal(verdict.decision, "ask")
  assert.deepEqual(order, ["abort", "delete"])
})

test("classifier host (B1): an abort or a delete that never resolves does not hold the verdict", async () => {
  const never = (): Promise<never> => new Promise<never>(() => undefined)
  const started = Date.now()
  const hung = await classifyPermission(args(fakeBridge({ createSession: async () => "temp-hung-1", prompt: never, abort: never }), 150))
  assert.equal(hung.decision, "ask")
  const normal = await classifyPermission(args(fakeBridge({ createSession: async () => "temp-hung-2", deleteSession: never })))
  assert.equal(normal.decision, "allow")
  assert.ok(Date.now() - started < 1_800, "no wait for the hung calls")
})

test("classifier host (B1): a session created after the timeout gets no prompt", async () => {
  let prompts = 0
  const bridge = fakeBridge({
    createSession: () => new Promise((resolve) => setTimeout(() => resolve("temp-late"), 150)),
    prompt: async () => {
      prompts++
    },
  })
  const verdict = await classifyPermission(args(bridge, 50))
  assert.equal(verdict.decision, "ask")
  await new Promise((resolve) => setTimeout(resolve, 200))
  assert.equal(prompts, 0)
  assert.deepEqual(bridge.deleted, ["temp-late"])
})
