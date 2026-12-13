import assert from "node:assert/strict"
import { test } from "node:test"
import {
  buildTerminalPrompt,
  extractSingleCommand,
} from "../../src/core/terminalAsk.ts"

// ---------- buildTerminalPrompt ----------

test("buildTerminalPrompt: pede exactamente um comando numa cerca, sem ferramentas", () => {
  const prompt = buildTerminalPrompt("lista os ficheiros", {})
  assert.match(prompt, /exactamente um comando/)
  assert.match(prompt, /numa só linha/)
  assert.match(prompt, /Não uses ferramentas/)
  assert.match(prompt, /lista os ficheiros/)
})

test("buildTerminalPrompt: inclui shell, plataforma e cwd quando conhecidos", () => {
  const prompt = buildTerminalPrompt("corre os testes", {
    shell: "pwsh",
    platform: "win32",
    cwd: "C:\\proj",
  })
  assert.match(prompt, /pwsh/)
  assert.match(prompt, /win32/)
  assert.match(prompt, /C:\\proj/)
})

test("buildTerminalPrompt: shell desconhecido não inventa shell nenhum", () => {
  const prompt = buildTerminalPrompt("ls", { platform: "linux" })
  assert.match(prompt, /linux/)
  assert.doesNotMatch(prompt, /shell ""/)
})

// ---------- extractSingleCommand: accepted ----------

test("extractSingleCommand: cerca simples com um comando", () => {
  assert.equal(extractSingleCommand("```\ngit status\n```"), "git status")
})

test("extractSingleCommand: cerca com linguagem indicada", () => {
  assert.equal(extractSingleCommand("```pwsh\ngit status\n```"), "git status")
  assert.equal(extractSingleCommand("```powershell\nnpm test\n```"), "npm test")
})

test("extractSingleCommand: linhas em branco à volta da cerca são toleradas", () => {
  assert.equal(extractSingleCommand("\n\n```\nls -la\n```\n\n"), "ls -la")
})

test("extractSingleCommand: linhas em branco dentro da cerca são toleradas", () => {
  assert.equal(extractSingleCommand("```\n\nls -la\n\n```"), "ls -la")
})

test("extractSingleCommand: prompt $ ou PS> é retirado dentro da cerca", () => {
  assert.equal(extractSingleCommand("```\n$ git status\n```"), "git status")
  assert.equal(extractSingleCommand("```\nPS> git status\n```"), "git status")
})

test("extractSingleCommand: cerca de uma linha (```cmd```) e crase única aceitam", () => {
  assert.equal(extractSingleCommand("```git status```"), "git status")
  assert.equal(extractSingleCommand("`git status`"), "git status")
  assert.equal(extractSingleCommand("`$ npm test`"), "npm test")
})

test("extractSingleCommand: texto sem cerca nem crases rejeita (sem heurística de prosa)", () => {
  assert.equal(extractSingleCommand("git status"), undefined)
  assert.equal(extractSingleCommand("npm run build -- --watch"), undefined)
  assert.equal(extractSingleCommand("$ npm test"), undefined)
  assert.equal(extractSingleCommand("PS> npm test"), undefined)
  assert.equal(extractSingleCommand("node server.js"), undefined)
  assert.equal(extractSingleCommand("git add README.md"), undefined)
})

test("extractSingleCommand: CRLF é normalizado", () => {
  assert.equal(extractSingleCommand("```\r\ngit status\r\n```"), "git status")
})

test("extractSingleCommand: tab dentro do comando é aceite", () => {
  assert.equal(extractSingleCommand("```\ngit\tstatus\n```"), "git\tstatus")
})

test("extractSingleCommand: ponto final dentro da cerca é aceite como parte do comando", () => {
  assert.equal(extractSingleCommand("```\nnode server.js\n```"), "node server.js")
})

test("extractSingleCommand: controlos direccionais e invisíveis rejeitam", () => {
  // U+202E, U+2066, U+200E e zero-width podem esconder o comando real.
  assert.equal(extractSingleCommand("```\ngit\u202estatus\n```"), undefined)
  assert.equal(extractSingleCommand("```\ngit\u2066status\n```"), undefined)
  assert.equal(extractSingleCommand("```\ngit\u200estatus\n```"), undefined)
  assert.equal(extractSingleCommand("```\ngit\u200bstatus\n```"), undefined)
  assert.equal(extractSingleCommand("`git\u2028status`"), undefined)
  assert.equal(extractSingleCommand("```\ngit\u0085status\n```"), undefined)
})

// ---------- extractSingleCommand: rejected ----------

test("extractSingleCommand: resposta vazia ou só espaços", () => {
  assert.equal(extractSingleCommand(""), undefined)
  assert.equal(extractSingleCommand("   \n\t  "), undefined)
  assert.equal(extractSingleCommand(undefined), undefined)
  assert.equal(extractSingleCommand(null), undefined)
  assert.equal(extractSingleCommand(42), undefined)
})

test("extractSingleCommand: várias linhas rejeitam (sem executar)", () => {
  assert.equal(extractSingleCommand("```\ngit status\ngit diff\n```"), undefined)
})

test("extractSingleCommand: várias cercas rejeitam", () => {
  assert.equal(extractSingleCommand("```\ngit status\n```\n```\ngit diff\n```"), undefined)
})

test("extractSingleCommand: prosa à volta da cerca rejeita", () => {
  assert.equal(extractSingleCommand("Aqui tens:\n```\ngit status\n```"), undefined)
  assert.equal(extractSingleCommand("```\ngit status\n```\nEspero que ajude."), undefined)
})

test("extractSingleCommand: cerca sem fecho ou só de abertura rejeita", () => {
  assert.equal(extractSingleCommand("```\ngit status"), undefined)
  assert.equal(extractSingleCommand("git status\n```"), undefined)
})

test("extractSingleCommand: caracteres de controlo rejeitam", () => {
  assert.equal(extractSingleCommand("```\ngit status\x07\n```"), undefined)
  assert.equal(extractSingleCommand("```\ngit\x1b[31mstatus\n```"), undefined)
  assert.equal(extractSingleCommand("```\ngit\x00status\n```"), undefined)
})

test("extractSingleCommand: prosa óbvia sem cerca rejeita", () => {
  assert.equal(extractSingleCommand("Claro! Aqui tens o comando que pediste."), undefined)
  assert.equal(extractSingleCommand("Podes correr o comando seguinte no terminal."), undefined)
  assert.equal(extractSingleCommand("O comando é este: git status"), undefined)
  assert.equal(extractSingleCommand("Usa isto para veres o estado do repositório."), undefined)
})

test("extractSingleCommand: frase com ponto final rejeita mesmo curta", () => {
  assert.equal(extractSingleCommand("Executa isto no terminal."), undefined)
})
