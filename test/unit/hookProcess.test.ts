import assert from "node:assert/strict"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { test } from "node:test"
import { killRunningHooks, runHookProcess } from "../../src/core/hookProcess.ts"

const node = (script: string): string => `node -e "${script.replace(/"/g, '\\"')}"`

test("runHookProcess: exit 0 with stdout and stdin payload", async () => {
  const r = await runHookProcess(node("process.stdin.once('data',d=>{process.stdout.write('got:'+d)})"), {
    cwd: ".",
    payload: "hello",
  })
  assert.equal(r.exitCode, 0)
  assert.equal(r.stdout, "got:hello")
  assert.equal(r.timedOut, false)
  assert.equal(r.failed, false)
})

test("runHookProcess: non-zero exit is reported, not a failure", async () => {
  const r = await runHookProcess(node("process.stderr.write('oops\\n');process.exit(3)"), {
    cwd: ".",
    payload: "",
  })
  assert.equal(r.exitCode, 3)
  assert.match(r.stderr, /oops/)
  assert.equal(r.failed, false)
})

test("runHookProcess: timeout kills the child", async () => {
  const started = Date.now()
  const r = await runHookProcess(node("setTimeout(()=>{},60000)"), { cwd: ".", payload: "", timeoutMs: 300 })
  assert.equal(r.timedOut, true)
  assert.ok(Date.now() - started < 5000, "timeout returned promptly")
})

test("runHookProcess: stdout over the cap is truncated", async () => {
  const r = await runHookProcess(node("process.stdout.write('x'.repeat(5000))"), {
    cwd: ".",
    payload: "",
    stdoutMax: 1024,
  })
  assert.equal(r.truncated, true)
  assert.ok(r.stdout.length <= 1024)
})

test("runHookProcess: invalid command fails without rejecting", async () => {
  const r = await runHookProcess("comando-que-nao-existe-xyz-12345", { cwd: ".", payload: "" })
  // Through a shell the missing command surfaces as a non-zero exit (or a
  // spawn failure) — either way the caller must not treat it as success.
  assert.ok(r.failed || (r.exitCode !== undefined && r.exitCode !== 0))
})

test("runHookProcess: early exit with a large stdin does not crash (EPIPE)", async () => {
  const big = "y".repeat(200 * 1024)
  const r = await runHookProcess(node("process.exit(0)"), { cwd: ".", payload: big })
  assert.equal(r.exitCode, 0)
})

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms))
}

test("runHookProcess: timeout kills the grandchild too (heartbeat stops)", async () => {
  // Parent spawns a long-lived grandchild writing a heartbeat file; after
  // the timeout the file must stop growing — proves the tree kill works on
  // Windows (taskkill /T waited on, not raced by the shell's own death).
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hook-gc-"))
  const beat = path.join(dir, "beat.txt").replace(/\\/g, "/")
  const childScript =
    `const fs=require('fs');const f=${JSON.stringify(beat)};` +
    `setInterval(()=>{try{fs.appendFileSync(f,'x')}catch{}},20)`
  const parentScript =
    `const{spawn}=require('child_process');` +
    `spawn(process.execPath,['-e',${JSON.stringify(childScript)}],{stdio:'ignore'});` +
    `setTimeout(()=>{},60000)`
  try {
    const r = await runHookProcess(node(parentScript), { cwd: dir, payload: "", timeoutMs: 800 })
    assert.equal(r.timedOut, true)
    // Let any in-flight beat land, then measure over a window.
    await sleep(150)
    const size1 = fs.existsSync(beat) ? fs.statSync(beat).size : 0
    await sleep(600)
    const size2 = fs.existsSync(beat) ? fs.statSync(beat).size : 0
    assert.equal(size2, size1, "grandchild still writing after the timeout kill")
  } finally {
    killRunningHooks()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("killRunningHooks kills a running hook tree on dispose", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hook-dispose-"))
  const beat = path.join(dir, "beat.txt").replace(/\\/g, "/")
  const childScript =
    `const fs=require('fs');const f=${JSON.stringify(beat)};` +
    `setInterval(()=>{try{fs.appendFileSync(f,'x')}catch{}},20)`
  const parentScript =
    `const{spawn}=require('child_process');` +
    `spawn(process.execPath,['-e',${JSON.stringify(childScript)}],{stdio:'ignore'});` +
    `setTimeout(()=>{},60000)`
  try {
    const pending = runHookProcess(node(parentScript), { cwd: dir, payload: "" })
    await sleep(1200)
    killRunningHooks()
    const r = await pending
    assert.ok(r.timedOut || r.failed || r.exitCode !== 0)
    await sleep(150)
    const size1 = fs.existsSync(beat) ? fs.statSync(beat).size : 0
    await sleep(500)
    const size2 = fs.existsSync(beat) ? fs.statSync(beat).size : 0
    assert.equal(size2, size1, "grandchild still writing after dispose kill")
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("runHookProcess: UTF-8 split across chunk borders survives", async () => {
  // Writes a 3-byte character in two writes; the decoder must not corrupt it.
  const r = await runHookProcess(
    node("const b=Buffer.from('€uro','utf8');process.stdout.write(b.subarray(0,1));setTimeout(()=>process.stdout.write(b.subarray(1)),30)"),
    { cwd: ".", payload: "" },
  )
  assert.equal(r.exitCode, 0)
  assert.equal(r.stdout, "€uro")
})
