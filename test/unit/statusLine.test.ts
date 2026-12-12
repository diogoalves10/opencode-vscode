import assert from "node:assert/strict"
import { test } from "node:test"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import {
  gitBranchOf,
  runStatusLineCommand,
  STATUS_LINE_STDOUT_MAX_BYTES,
} from "../../src/core/statusLineProcess.ts"

// ---------- process part (no vscode): real child processes via node -e ----------

/** Quoted `node -e "<script>"` command runnable through the shell. */
function nodeCommand(script: string): string {
  return `node -e "${script.replace(/"/g, '\\"')}"`
}

test("runStatusLineCommand: echoes a field of the stdin JSON", { timeout: 15000 }, async () => {
  const script = [
    "let d='';process.stdin.on('data',(c)=>{d+=c});",
    "process.stdin.on('end',()=>{const j=JSON.parse(d);process.stdout.write(j.model+' · '+j.git_branch)});",
  ].join("")
  const handle = runStatusLineCommand(
    nodeCommand(script),
    JSON.stringify({ model: "gateway/executor", git_branch: "main" }),
    { cwd: os.tmpdir(), timeoutMs: 8000 },
  )
  assert.equal(await handle.done, "gateway/executor · main")
  assert.equal(handle.child, undefined)
})

test("runStatusLineCommand: timeout rejects about the limit and the child is gone", { timeout: 15000 }, async () => {
  const script = "process.stdin.resume();setInterval(()=>{},1000);"
  const started = Date.now()
  const handle = runStatusLineCommand(nodeCommand(script), "{}", {
    cwd: os.tmpdir(),
    timeoutMs: 600,
  })
  const pid = handle.child?.pid
  assert.ok(pid !== undefined, "child spawned")
  await assert.rejects(handle.done, /excedeu/)
  const elapsed = Date.now() - started
  assert.ok(elapsed >= 500 && elapsed < 4000, `elapsed ${elapsed} ms, expected about 600 ms`)
  assert.equal(handle.child, undefined, "child reference cleared after the timeout")
  // the pid must be dead (taskkill is async, so poll briefly): dispose/kill
  // afterwards must not target a reused pid, and the hung process must not
  // still be running
  handle.kill()
  let dead = false
  for (let i = 0; i < 20 && !dead; i++) {
    try {
      process.kill(pid, 0)
    } catch {
      dead = true
    }
    if (!dead) await new Promise((r) => setTimeout(r, 250))
  }
  assert.ok(dead, `pid ${pid} still alive after the timeout kill`)
})

test("runStatusLineCommand: stdout over 64 KB is capped to the first line, decoded once", { timeout: 15000 }, async () => {
  // 'ã' is 2 bytes: 40_000 chars = 80 KB > 64 KB cap. The surviving prefix
  // must be valid text (no replacement chars) and within the 120-char cap.
  const script = "process.stdout.write('\\u00e3'.repeat(40000)+'\\nsegunda');"
  const handle = runStatusLineCommand(nodeCommand(script), "{}", {
    cwd: os.tmpdir(),
    timeoutMs: 8000,
  })
  const line = await handle.done
  assert.ok(line.length <= 120, `line length ${line.length}`)
  assert.ok(!line.includes("\uFFFD"), "no broken decode")
  assert.ok(line.startsWith("\u00e3".repeat(10)), "kept the real prefix")
})

test("runStatusLineCommand: a command that never reads stdin still finishes", { timeout: 15000 }, async () => {
  // Big stdin that nobody reads: EPIPE on the write side is swallowed and
  // the command's own output still resolves the run.
  const script = "process.stdout.write('sem-leitura');"
  const bigStdin = "x".repeat(1024 * 1024)
  const handle = runStatusLineCommand(nodeCommand(script), bigStdin, {
    cwd: os.tmpdir(),
    timeoutMs: 8000,
  })
  assert.equal(await handle.done, "sem-leitura")
})

test("runStatusLineCommand: multi-byte character split between chunks is not broken", { timeout: 15000 }, async () => {
  // '€' is 3 bytes (E2 82 AC); write it byte by byte with a pause so the
  // chunks really split the character. Decoding once at the end keeps it.
  const script = [
    "process.stdout.write(Buffer.from([0xE2]));",
    "setTimeout(()=>{process.stdout.write(Buffer.from([0x82,0xAC]));",
    "setTimeout(()=>process.stdout.write(' fim'),50);},50);",
  ].join("")
  const handle = runStatusLineCommand(nodeCommand(script), "{}", {
    cwd: os.tmpdir(),
    timeoutMs: 8000,
  })
  const line = await handle.done
  assert.equal(line, "\u20AC fim")
  assert.ok(!line.includes("\uFFFD"), "no replacement characters")
})

// ---------- gitBranchOf (filesystem, temporary folders) ----------

function makeFolder(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "t70-git-"))
}

test("gitBranchOf: directory .git with refs/heads", () => {
  const dir = makeFolder()
  try {
    fs.mkdirSync(path.join(dir, ".git"))
    fs.writeFileSync(path.join(dir, ".git", "HEAD"), "ref: refs/heads/feature/x\n", "utf8")
    assert.equal(gitBranchOf(dir), "feature/x")
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("gitBranchOf: worktree with ABSOLUTE gitdir", () => {
  const dir = makeFolder()
  const other = makeFolder()
  try {
    fs.mkdirSync(path.join(other, "gitdir"))
    fs.writeFileSync(path.join(other, "gitdir", "HEAD"), "ref: refs/heads/abs-branch\n", "utf8")
    fs.writeFileSync(path.join(dir, ".git"), `gitdir: ${path.join(other, "gitdir")}\n`, "utf8")
    assert.equal(gitBranchOf(dir), "abs-branch")
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
    fs.rmSync(other, { recursive: true, force: true })
  }
})

test("gitBranchOf: worktree with RELATIVE gitdir", () => {
  const dir = makeFolder()
  try {
    fs.mkdirSync(path.join(dir, "real-gitdir"))
    fs.writeFileSync(path.join(dir, "real-gitdir", "HEAD"), "ref: refs/heads/rel-branch\n", "utf8")
    fs.writeFileSync(path.join(dir, ".git"), "gitdir: ./real-gitdir\n", "utf8")
    assert.equal(gitBranchOf(dir), "rel-branch")
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("gitBranchOf: detached HEAD and missing .git give undefined", () => {
  const dir = makeFolder()
  try {
    fs.mkdirSync(path.join(dir, ".git"))
    fs.writeFileSync(
      path.join(dir, ".git", "HEAD"),
      "0123456789abcdef0123456789abcdef01234567\n",
      "utf8",
    )
    assert.equal(gitBranchOf(dir), undefined)
    const bare = makeFolder()
    try {
      assert.equal(gitBranchOf(bare), undefined)
    } finally {
      fs.rmSync(bare, { recursive: true, force: true })
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("runStatusLineCommand: stdout cap constant is 64 KB", () => {
  assert.equal(STATUS_LINE_STDOUT_MAX_BYTES, 64 * 1024)
})
