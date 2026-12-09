import assert from "node:assert/strict"
import { test } from "node:test"
import {
  codeBlockFilePath,
  COMMAND_PREVIEW_MAX_LENGTH,
  commandPreview,
  filePathFromInfoString,
  filePathFromPrecedingLine,
  isShellLanguage,
  normalizeLanguage,
  planCodeBlock,
  prepareRunInTerminal,
  SHELL_LANGUAGES,
  TERMINAL_NAME,
  usableCodeText,
} from "../../src/core/codeBlocks.ts"

// ---------- linguagens shell (T24: só bash, sh, powershell, ps1, cmd) ----------

test("SHELL_LANGUAGES são exactamente as cinco do plano", () => {
  assert.deepEqual([...SHELL_LANGUAGES], ["bash", "sh", "powershell", "ps1", "cmd"])
  assert.equal(TERMINAL_NAME, "OpenCode")
})

test("isShellLanguage: as cinco, sem distinguir caixa nem contexto", () => {
  for (const lang of ["bash", "BASH", "sh", "powershell", "PowerShell", "ps1", "PS1", "cmd"]) {
    assert.equal(isShellLanguage(lang), true, lang)
  }
  assert.equal(isShellLanguage("bash -e"), true)
  assert.equal(isShellLanguage(".sh"), true)
  // A info string pode ser um caminho de script: a extensão manda.
  assert.equal(isShellLanguage("src/run.sh"), true)
  assert.equal(isShellLanguage("scripts/build.ps1"), true)
})

test("isShellLanguage: o resto não corre no terminal", () => {
  for (const lang of ["typescript", "ts", "js", "python", "shell", "console", "", "src/a.ts"]) {
    assert.equal(isShellLanguage(lang), false, lang || "(vazio)")
  }
  assert.equal(isShellLanguage(undefined), false)
  assert.equal(isShellLanguage(42), false)
})

test("normalizeLanguage: primeira palavra em minúsculas, extensão quando é caminho", () => {
  assert.equal(normalizeLanguage("TS"), "ts")
  assert.equal(normalizeLanguage(" bash extra "), "bash")
  assert.equal(normalizeLanguage("src/A.TS"), "ts")
  assert.equal(normalizeLanguage("C:\\proj\\run.PS1"), "ps1")
  assert.equal(normalizeLanguage(""), "")
  assert.equal(normalizeLanguage(undefined), "")
})

// ---------- caminho na info string ----------

test("filePathFromInfoString: caminho directo, com linguagem e com title=", () => {
  assert.equal(filePathFromInfoString("src/a.ts"), "src/a.ts")
  assert.equal(filePathFromInfoString("ts src/a.ts"), "src/a.ts")
  assert.equal(filePathFromInfoString("ts title=src/a.ts"), "src/a.ts")
  assert.equal(filePathFromInfoString('ts title="src/a.ts"'), "src/a.ts")
  assert.equal(filePathFromInfoString("a.ts"), "a.ts")
})

test("filePathFromInfoString: sufixo de linha sai, drive do Windows fica", () => {
  assert.equal(filePathFromInfoString("src/a.ts:42"), "src/a.ts")
  assert.equal(filePathFromInfoString("src/a.ts#L10-20"), "src/a.ts")
  assert.equal(filePathFromInfoString("C:\\proj\\a.ts"), "C:\\proj\\a.ts")
})

test("filePathFromInfoString: linguagem solta e URLs não são caminho", () => {
  assert.equal(filePathFromInfoString("typescript"), undefined)
  assert.equal(filePathFromInfoString("ts"), undefined)
  assert.equal(filePathFromInfoString("c++"), undefined)
  assert.equal(filePathFromInfoString(".ts"), undefined)
  assert.equal(filePathFromInfoString("https://exemplo.com/a.ts"), undefined)
  assert.equal(filePathFromInfoString(""), undefined)
  assert.equal(filePathFromInfoString(undefined), undefined)
})

// ---------- caminho na linha de cima ----------

test("filePathFromPrecedingLine: caminho sozinho, com decoração e com texto à volta", () => {
  assert.equal(filePathFromPrecedingLine("src/a.ts"), "src/a.ts")
  assert.equal(filePathFromPrecedingLine("**src/a.ts**"), "src/a.ts")
  assert.equal(filePathFromPrecedingLine("`src/a.ts`"), "src/a.ts")
  assert.equal(filePathFromPrecedingLine("## src/a.ts"), "src/a.ts")
  assert.equal(filePathFromPrecedingLine("- src/a.ts"), "src/a.ts")
  assert.equal(filePathFromPrecedingLine("Ficheiro: src/a.ts"), "src/a.ts")
  assert.equal(filePathFromPrecedingLine("Ver src/a.ts:42 para detalhes"), "src/a.ts")
  assert.equal(filePathFromPrecedingLine("Edita-o em src/a.ts."), "src/a.ts")
})

test("filePathFromPrecedingLine: nome solto só embrulhado, com linha ou sozinho", () => {
  assert.equal(filePathFromPrecedingLine("a.ts"), "a.ts")
  assert.equal(filePathFromPrecedingLine("`a.ts`"), "a.ts")
  assert.equal(filePathFromPrecedingLine("a.ts:42"), "a.ts")
  // Numa frase, sem embrulho nem linha, "Node.js" não é um caminho.
  assert.equal(filePathFromPrecedingLine("Usa Node.js 20:"), undefined)
  assert.equal(filePathFromPrecedingLine("Ficheiro a.ts aqui"), undefined)
})

test("filePathFromPrecedingLine: sem caminho não inventa nenhum", () => {
  assert.equal(filePathFromPrecedingLine("Corre isto:"), undefined)
  assert.equal(filePathFromPrecedingLine(""), undefined)
  assert.equal(filePathFromPrecedingLine("   "), undefined)
  assert.equal(filePathFromPrecedingLine(undefined), undefined)
  assert.equal(filePathFromPrecedingLine("https://exemplo.com/a.ts"), undefined)
  assert.equal(filePathFromPrecedingLine("```"), undefined)
})

test("filePathFromPrecedingLine: caminhos de fora passam aqui e são travados na extensão", () => {
  // Quem bloqueia é o isInsideFolders do chatView; aqui só se extrai o candidato.
  assert.equal(filePathFromPrecedingLine("../fora/a.ts"), "../fora/a.ts")
  assert.equal(filePathFromPrecedingLine("src/lib/Makefile"), "src/lib/Makefile")
})

// ---------- plano e validações ----------

test("codeBlockFilePath: a info string manda sobre a linha de cima", () => {
  assert.equal(codeBlockFilePath("src/b.ts", "src/a.ts"), "src/b.ts")
  assert.equal(codeBlockFilePath("ts", "src/a.ts"), "src/a.ts")
  assert.equal(codeBlockFilePath("ts", "Corre isto:"), undefined)
  assert.equal(codeBlockFilePath(undefined, undefined), undefined)
})

test("planCodeBlock: linguagem, shell e caminho juntos", () => {
  assert.deepEqual(planCodeBlock("bash", "src/run.sh"), { language: "bash", shell: true, file: "src/run.sh" })
  assert.deepEqual(planCodeBlock("src/run.sh"), { language: "sh", shell: true, file: "src/run.sh" })
  assert.deepEqual(planCodeBlock("ts", "src/a.ts"), { language: "ts", shell: false, file: "src/a.ts" })
  assert.deepEqual(planCodeBlock("python"), { language: "python", shell: false })
  assert.deepEqual(planCodeBlock(""), { language: "", shell: false })
})

test("usableCodeText: vazio não serve, o resto vem como está", () => {
  assert.equal(usableCodeText("código"), "código")
  assert.equal(usableCodeText("  código  "), "  código  ")
  assert.equal(usableCodeText(""), undefined)
  assert.equal(usableCodeText("  \n\t "), undefined)
  assert.equal(usableCodeText(undefined), undefined)
  assert.equal(usableCodeText(42), undefined)
})

test("prepareRunInTerminal: só shell com código", () => {
  assert.deepEqual(prepareRunInTerminal("bash", "echo olá"), { language: "bash", text: "echo olá" })
  assert.deepEqual(prepareRunInTerminal("PowerShell", "Get-Date"), { language: "powershell", text: "Get-Date" })
  assert.equal(prepareRunInTerminal("python", "print(1)"), undefined)
  assert.equal(prepareRunInTerminal("bash", "  "), undefined)
  assert.equal(prepareRunInTerminal(undefined, "echo olá"), undefined)
  assert.equal(prepareRunInTerminal("bash", undefined), undefined)
})

test("commandPreview: curto fica inteiro, até exactamente ao limite", () => {
  assert.equal(commandPreview("echo olá"), "echo olá")
  assert.equal(commandPreview("1234567890", 10), "1234567890")
  assert.equal(commandPreview("", 10), "")
})

test("commandPreview (T32): acima do limite recusa, sem truncar em silêncio", () => {
  // Um carácter a mais já não devolve prévia nenhuma — nunca um corte com marca.
  assert.equal(commandPreview("1234567890!", 10), undefined)
  assert.equal(COMMAND_PREVIEW_MAX_LENGTH, 1000)
  const atLimit = "x".repeat(COMMAND_PREVIEW_MAX_LENGTH)
  assert.equal(commandPreview(atLimit), atLimit)
  assert.equal(commandPreview(`${atLimit}x`), undefined)
  assert.equal(commandPreview(undefined), undefined)
  assert.equal(commandPreview(42), undefined)
})
