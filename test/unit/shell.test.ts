import assert from "node:assert/strict"
import { test } from "node:test"
import {
  SHELL_COMMAND_MAX_LENGTH,
  isShellText,
  parseShellInput,
  shellBubbleText,
} from "../../src/core/shell.ts"

// ---------- parseShellInput: normalização ----------

test("parseShellInput: tira o ! inicial e apara os espaços", () => {
  assert.deepEqual(parseShellInput("!echo ola"), { kind: "shell", command: "echo ola" })
  assert.deepEqual(parseShellInput("  !  echo ola  "), { kind: "shell", command: "echo ola" })
  assert.deepEqual(parseShellInput("echo ola"), { kind: "shell", command: "echo ola" })
  // Só um ! se tira: o segundo faz parte do comando.
  assert.deepEqual(parseShellInput("!!echo"), { kind: "shell", command: "!echo" })
})

test("parseShellInput: vazios contam como empty", () => {
  assert.deepEqual(parseShellInput(""), { kind: "empty" })
  assert.deepEqual(parseShellInput("   "), { kind: "empty" })
  assert.deepEqual(parseShellInput("!"), { kind: "empty" })
  assert.deepEqual(parseShellInput("!  "), { kind: "empty" })
  assert.deepEqual(parseShellInput(undefined), { kind: "empty" })
  assert.deepEqual(parseShellInput(null), { kind: "empty" })
  assert.deepEqual(parseShellInput(42), { kind: "empty" })
})

test("parseShellInput: acima do máximo é too-long (com o comando sem !)", () => {
  const long = "x".repeat(SHELL_COMMAND_MAX_LENGTH + 1)
  const res = parseShellInput("!" + long)
  assert.equal(res.kind, "too-long")
  if (res.kind === "too-long") assert.equal(res.command, long)
  const atMax = "x".repeat(SHELL_COMMAND_MAX_LENGTH)
  assert.deepEqual(parseShellInput("!" + atMax), { kind: "shell", command: atMax })
})

test("parseShellInput: mantém espaços internos e acentos", () => {
  assert.deepEqual(parseShellInput("!echo  olá   mundo"), { kind: "shell", command: "echo  olá   mundo" })
})

// ---------- isShellText ----------

test("isShellText: só quando o texto começa por ! (espaços à cabeça contam)", () => {
  assert.equal(isShellText("!ls"), true)
  assert.equal(isShellText("  !ls"), true)
  assert.equal(isShellText("ls"), false)
  assert.equal(isShellText(""), false)
  assert.equal(isShellText(undefined), false)
})

test("shellBubbleText: prefixo ! + comando", () => {
  assert.equal(shellBubbleText("echo ola"), "! echo ola")
})
