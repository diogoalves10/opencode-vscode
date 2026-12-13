import assert from "node:assert/strict"
import { test } from "node:test"
import {
  DictationController,
  INSTALL_ACTION,
  type DictationDeps,
  type DictationHost,
} from "../../src/core/dictation.ts"
import {
  DICTATION_START_COMMAND,
  DICTATION_STOP_COMMAND,
} from "../../src/core/voice.ts"

// Minimal TextDocument/Editor fakes (structural; the controller only
// reads text/uri/isClosed/lineCount and the deps do the rest).
interface FakeDoc {
  uri: { toString(): string }
  isClosed: boolean
  lineCount: number
  getText(): string
}

function fakeDoc(text = ""): FakeDoc & { setText(t: string): void } {
  let value = text
  const doc = {
    uri: { toString: () => "untitled:faketest" },
    isClosed: false,
    get lineCount() {
      return value.split("\n").length
    },
    getText: () => value,
    setText: (t: string) => {
      value = t
    },
  }
  return doc as never
}

function fakeHost(): DictationHost & {
  messages: { type: string; [k: string]: unknown }[]
  disposed: boolean
  focused: number
} {
  const host = {
    messages: [] as { type: string; [k: string]: unknown }[],
    disposed: false,
    focused: 0,
    beside: false,
    postToWebview(msg: { type: string; [k: string]: unknown }) {
      if (host.disposed) return false
      host.messages.push(msg)
      return true
    },
    async focus() {
      host.focused++
    },
    isDisposed() {
      return host.disposed
    },
  }
  return host as never
}

interface Harness {
  deps: DictationDeps
  doc: ReturnType<typeof fakeDoc>
  commands: string[]
  clipboard: string[]
  clipboardFails: boolean
  infos: string[]
  errors: string[]
  openCalls: number
  closeCalls: { doc: unknown; result: boolean }[]
  closeResult: boolean
  nowMs: number
  timers: { id: number; fn: () => void; at: number; interval: number }[]
  listeners: {
    active: ((e: never) => void)[]
    close: ((d: never) => void)[]
    change: ((e: { document: never }) => void)[]
  }
  activeDoc: FakeDoc | undefined
  startGate: { promise: Promise<unknown>; resolve(v?: unknown): void }
  noticeGate: { promise: Promise<string | undefined>; resolve(v?: string | undefined): void }
  speechInstalled: boolean
}

function harness(speechInstalled = true): Harness {
  const doc = fakeDoc("")
  let resolveStart: (v?: unknown) => void = () => undefined
  const startPromise = new Promise<unknown>((r) => {
    resolveStart = r
  })
  let resolveNotice: (v?: string | undefined) => void = () => undefined
  const noticePromise = new Promise<string | undefined>((r) => {
    resolveNotice = r
  })
  const h: Omit<Harness, "deps"> & { deps?: DictationDeps } = {
    doc,
    commands: [] as string[],
    clipboard: [] as string[],
    clipboardFails: false,
    infos: [] as string[],
    errors: [] as string[],
    openCalls: 0,
    closeCalls: [] as { doc: unknown; result: boolean }[],
    closeResult: true,
    nowMs: 1_000_000,
    timers: [] as Harness["timers"],
    listeners: { active: [], close: [], change: [] },
    activeDoc: undefined,
    startGate: { promise: startPromise, resolve: (v?: unknown) => resolveStart(v) },
    noticeGate: { promise: noticePromise, resolve: (v?: string | undefined) => resolveNotice(v) },
    speechInstalled,
  }
  let nextTimer = 1
  const deps: DictationDeps = {
    speechExtensionInstalled: () => h.speechInstalled,
    executeCommand: async (command) => {
      h.commands.push(command)
      if (command === DICTATION_START_COMMAND) await h.startGate.promise
      return undefined
    },
    openUntitled: async () => {
      h.openCalls++
      h.activeDoc = doc as never
      return { document: doc } as never
    },
    closeDocument: async (document) => {
      h.closeCalls.push({ doc: document, result: h.closeResult })
      if (h.closeResult) doc.setText("")
      if (h.activeDoc === (document as never)) h.activeDoc = undefined
      return h.closeResult
    },
    writeClipboard: async (text) => {
      if (h.clipboardFails) throw new Error("clipboard down")
      h.clipboard.push(text)
    },
    showInfo: async (message) => {
      h.infos.push(message)
      return h.noticeGate.promise
    },
    showError: async (message) => {
      h.errors.push(message)
    },
    openExtensionPage: async () => undefined,
    log: () => undefined,
    activeEditorDocument: () => h.activeDoc as never,
    onDidChangeActiveTextEditor: (listener) => {
      h.listeners.active.push(listener as never)
      return { dispose: () => undefined }
    },
    onDidCloseTextDocument: (listener) => {
      h.listeners.close.push(listener as never)
      return { dispose: () => undefined }
    },
    onDidChangeTextDocument: (listener) => {
      h.listeners.change.push(listener as never)
      return { dispose: () => undefined }
    },
    setTimeout: (fn, ms) => {
      const id = nextTimer++
      // Short timers (the settle poll) fire immediately and advance
      // the fake clock by their delay, so the settle loop makes
      // progress; long ones (left-check, install hold) stay queued.
      if (ms <= 60) {
        h.nowMs += ms
        queueMicrotask(fn)
        return id
      }
      h.timers.push({ id, fn, at: h.nowMs + ms, interval: 0 })
      return id
    },
    clearTimeout: (handle) => {
      h.timers = h.timers.filter((t) => t.id !== handle)
    },
    setInterval: (fn, ms) => {
      const id = nextTimer++
      h.timers.push({ id, fn, at: h.nowMs + ms, interval: ms })
      return id
    },
    clearInterval: (handle) => {
      h.timers = h.timers.filter((t) => t.id !== handle)
    },
    now: () => h.nowMs,
  }
  h.deps = deps
  return h as Harness
}


/** Fires due timers (advancing fake time is the test's job). */
function fireDue(h: Harness): void {
  const due = h.timers.filter((t) => t.at <= h.nowMs).sort((a, b) => a.at - b.at)
  for (const t of due) {
    if (t.interval > 0) t.at = h.nowMs + t.interval
    else h.timers = h.timers.filter((x) => x.id !== t.id)
    t.fn()
  }
}

async function flush(): Promise<void> {
  for (let i = 0; i < 30; i++) await Promise.resolve()
}

test("dictation: explicit want start/stop (item 2)", async () => {
  const h = harness()
  const c = new DictationController(h.deps)
  const host = fakeHost()
  // A stop request with nothing active does nothing.
  await c.toggle(host, false)
  assert.equal(h.openCalls, 0)
  const starting = c.toggle(host, true)
  await flush()
  h.startGate.resolve()
  await starting
  assert.equal(c.recording, true)
  assert.equal(h.openCalls, 1)
  // A start request while already recording for this host: no second doc.
  await c.toggle(host, true)
  assert.equal(h.openCalls, 1)
  h.doc.setText("olá mundo")
  await c.toggle(host, false)
  assert.equal(c.recording, false)
  assert.ok(host.messages.some((m) => m.type === "dictatedText" && m.text === "olá mundo"))
  c.dispose()
})

test("dictation: palette toggle without want toggles (item 2)", async () => {
  const h = harness()
  const c = new DictationController(h.deps)
  const host = fakeHost()
  const starting = c.toggle(host)
  await flush()
  h.startGate.resolve()
  await starting
  assert.equal(c.recording, true)
  h.doc.setText("texto ditado")
  await c.toggle(host)
  assert.equal(c.recording, false)
  c.dispose()
})

test("dictation: slot reserved before first await; second click opens nothing (item 4)", async () => {
  const h = harness(false)
  const c = new DictationController(h.deps)
  const host = fakeHost()
  const first = c.start(host)
  await flush()
  // The install notice is unanswered, but the slot is held.
  assert.equal(h.infos.length, 1)
  const second = c.start(host)
  await second
  assert.equal(h.infos.length, 1, "no stacked notices")
  assert.equal(h.openCalls, 0)
  h.noticeGate.resolve(undefined)
  await first
  // Notice hold released: a later start asks again (not blocked forever).
  h.speechInstalled = true
  const third = c.start(host)
  h.startGate.resolve()
  await third
  assert.equal(h.openCalls, 1)
  c.dispose()
})

test("dictation: stop while start command runs still runs the stop command (item 4)", async () => {
  const h = harness()
  const c = new DictationController(h.deps)
  const host = fakeHost()
  const starting = c.start(host)
  await flush()
  assert.deepEqual(h.commands, [DICTATION_START_COMMAND])
  // The host goes away (conversation dispose path) mid-start.
  const stopping = c.stopForHost(host)
  void stopping
  h.startGate.resolve()
  await starting
  await flush()
  assert.ok(h.commands.includes(DICTATION_STOP_COMMAND), "stop command ran after start returned")
  assert.equal(c.recording, false)
  c.dispose()
})

test("dictation: close result false leaves the document and says so (item 5)", async () => {
  const h = harness()
  h.closeResult = false
  const c = new DictationController(h.deps)
  const host = fakeHost()
  const starting = c.start(host)
  h.startGate.resolve()
  await starting
  h.doc.setText("texto importante")
  await c.toggle(host, false)
  assert.equal(h.closeCalls.length, 1)
  assert.equal(h.closeCalls[0].result, false)
  // Text was delivered AND the left-open truth was reported (webview).
  assert.ok(host.messages.some((m) => m.type === "dictatedText"))
  assert.ok(
    host.messages.some(
      (m) => m.type === "error" && String(m.message).includes("não foi possível fechar"),
    ),
    JSON.stringify(host.messages),
  )
  c.dispose()
})

test("dictation: webview gone + clipboard failure leaves document open, truth told (item 6a)", async () => {
  const h = harness()
  h.clipboardFails = true
  const c = new DictationController(h.deps)
  const host = fakeHost()
  const starting = c.start(host)
  h.startGate.resolve()
  await starting
  h.doc.setText("frase ditada")
  host.disposed = true
  await c.toggle(host, false)
  assert.equal(h.closeCalls.length, 0, "document NOT closed on clipboard failure")
  assert.ok(
    h.infos.some((i) => i.includes("não deu para pôr o texto no clipboard")),
    JSON.stringify(h.infos),
  )
  assert.ok(h.errors.length >= 1, "truth popup when the webview is gone")
  c.dispose()
})

test("dictation: dispose runs the stop command and clipboards the text (item 6b)", async () => {
  const h = harness()
  const c = new DictationController(h.deps)
  const host = fakeHost()
  const starting = c.start(host)
  h.startGate.resolve()
  await starting
  h.doc.setText("últimas palavras")
  host.disposed = true
  c.dispose()
  await flush()
  await flush()
  assert.ok(h.commands.includes(DICTATION_STOP_COMMAND))
  assert.deepEqual(h.clipboard, ["últimas palavras"])
  assert.equal(h.closeCalls.length, 1)
})

test("dictation: settle wait picks up late words after the stop command (item 6c)", async () => {
  const h = harness()
  const c = new DictationController(h.deps)
  const host = fakeHost()
  const starting = c.start(host)
  h.startGate.resolve()
  await starting
  h.doc.setText("primeira parte")
  const stopping = c.toggle(host, false)
  // Engine delivers the last words right after the stop command,
  // before the settle window closes.
  h.doc.setText("primeira parte e o resto")
  await stopping
  const last = host.messages.filter((m) => m.type === "dictatedText").pop()
  assert.equal(last?.text, "primeira parte e o resto")
  c.dispose()
})

test("dictation: a failed stop shows the stop error once, in the webview (item 7)", async () => {
  const h = harness()
  const c = new DictationController(h.deps)
  const host = fakeHost()
  const starting = c.start(host)
  h.startGate.resolve()
  await starting
  // Make the stop command fail.
  const original = h.deps.executeCommand
  h.deps.executeCommand = async (command, ...args) => {
    if (command === DICTATION_STOP_COMMAND) throw new Error("stop failed")
    return original(command, ...args)
  }
  h.doc.setText("")
  await c.toggle(host, false)
  const stateMsg = host.messages.find((m) => m.type === "dictationState" && m.recording === false)
  assert.ok(String(stateMsg?.error ?? "").includes("parar o ditado"), JSON.stringify(host.messages))
  assert.equal(h.errors.length, 0, "not shown twice")
  c.dispose()
})

test("dictation: install offer opens the page only on Instalar (gate)", async () => {
  const h = harness(false)
  const c = new DictationController(h.deps)
  const host = fakeHost()
  let opened = 0
  h.deps.openExtensionPage = async () => {
    opened++
  }
  const starting = c.start(host)
  await flush()
  h.noticeGate.resolve(INSTALL_ACTION)
  await starting
  assert.equal(opened, 1)
  assert.deepEqual(h.commands, [], "dictation commands never run without the extension")
  c.dispose()
})

test("dictation: an unanswered install notice never blocks the next click", async () => {
  const h = harness(false)
  const c = new DictationController(h.deps)
  const host = fakeHost()
  void c.toggle(host, true)
  await flush()
  assert.equal(c.recording, false)
  // The user installs the extension and clicks again, with the notice still open.
  h.deps.speechExtensionInstalled = () => true
  const second = c.toggle(host, true)
  await flush()
  assert.equal(h.openCalls, 1)
  assert.equal(c.recording, true)
  assert.equal(c.ownsDocument("untitled:faketest"), true)
  h.startGate.resolve()
  await second
  // The old notice, answered late, must not touch the running dictation.
  h.noticeGate.resolve(undefined)
  await flush()
  assert.equal(c.recording, true)
  c.dispose()
})
