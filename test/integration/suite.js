"use strict";
/**
 * Suite dos testes de integração (T30): corre DENTRO do VS Code de teste,
 * carregada pelo anfitrião de extensões como `extensionTestsPath` (ver
 * `test/integration/run.mjs`, que a passa ao `@vscode/test-electron`).
 * Exporta `run()`, que o VS Code chama e que tem de lançar se algum passo
 * falhar — sem framework de testes (não há mocha instalado): cada passo
 * é uma função assíncrona com asserts do `node:assert`, o nome e o
 * resultado vão para o stdout (que o runner encaminha) e os passos
 * independentes continuam mesmo se um falhar, para o relatório mostrar
 * todos os problemas de uma vez. O passo do prompt depende do do
 * servidor: se o servidor não arrancou, falha com essa explicação.
 *
 * JS puro em CommonJS (é assim que o anfitrião de extensões carrega este
 * ficheiro); aqui não há tipos do `vscode` nenhuns.
 */
const assert = require("node:assert/strict");
const vscode = require("vscode");

const PROMPT_TEXT = "Responde só: ok";
const PROMPT_MODEL = "gateway/muse-ember";
const WORKSPACE_WAIT_MS = 30_000;

function log(msg) {
  console.log(`[integration] ${msg}`);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function truncate(text, max) {
  const s = String(text ?? "");
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

/** A extensão pelo nome do manifesto (`packageJSON.name`). */
function findExtension() {
  return vscode.extensions.all.find(
    (e) => e.packageJSON && e.packageJSON.name === "opencode-chat",
  );
}

/** Espera (limitado) que o VS Code tenha aberto a pasta da fixture. */
async function waitForWorkspace() {
  const deadline = Date.now() + WORKSPACE_WAIT_MS;
  while (Date.now() < deadline) {
    const folders = vscode.workspace.workspaceFolders;
    if (folders && folders.length > 0) return folders[0];
    await sleep(500);
  }
  throw new Error(
    "o VS Code de teste não abriu nenhuma pasta de workspace em 30 s " +
      "(o runner passa a pasta da fixture como primeiro launchArg)",
  );
}

/** Compara caminhos ignorando separadores e caixa (Windows). */
function samePath(a, b) {
  const norm = (p) => String(p).replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
  return norm(a) === norm(b);
}

async function run() {
  const failures = [];
  let ext;
  let commands = [];
  let serverStarted = false;

  async function step(name, fn) {
    try {
      const detail = await fn();
      log(`PASS ${name}${detail ? ` — ${detail}` : ""}`);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      log(`FAIL ${name}: ${message}`);
      failures.push(`${name}: ${message}`);
    }
  }

  // 1) Workspace aberto na fixture e extensão activada. A activação pode
  //    já ter acontecido (`onStartupFinished` no manifesto); `activate()`
  //    devolve a mesma promessa e é ela que garante os comandos registados.
  await step("activação", async () => {
    assert.equal(
      process.env.OPENCODE_CHAT_TEST,
      "1",
      'OPENCODE_CHAT_TEST não é "1": os comandos _test não são registados ' +
        "(só o runner de integração os define, via extensionTestsEnv)",
    );
    const folder = await waitForWorkspace();
    const wanted = process.env.OPENCODE_INT_WORKSPACE;
    if (wanted) {
      assert.ok(
        samePath(folder.uri.fsPath, wanted),
        `a pasta aberta é ${folder.uri.fsPath}, devia ser a fixture ${wanted}`,
      );
    }
    ext = findExtension();
    assert.ok(ext, "extensão opencode-chat não encontrada entre as extensões carregadas");
    await ext.activate();
    assert.ok(ext.isActive, "a extensão continua inactiva depois de activate()");
    return `${ext.id} activa em ${folder.uri.fsPath}`;
  });

  // 2) Todos os comandos declarados no package.json estão registados.
  //    getCommands() sem argumento inclui os registados à mão
  //    (codeAction e os _test); os do manifesto têm de lá estar todos.
  await step("comandos do package.json registados", async () => {
    assert.ok(ext, "sem extensão (passo de activação falhou)");
    commands = await vscode.commands.getCommands();
    const declared = (ext.packageJSON.contributes?.commands ?? []).map((c) => c.command);
    assert.ok(declared.length > 0, "o package.json não declara comandos nenhuns");
    const missing = declared.filter((id) => !commands.includes(id));
    assert.deepEqual(
      missing,
      [],
      `comandos do package.json não registados: ${missing.join(", ")}`,
    );
    return `${declared.length} comando(s): ${declared.join(", ")}`;
  });

  // 3) Os dois comandos que a revisão pede explicitamente por nome.
  await step("comandos de commit e de chat inline existem", async () => {
    for (const id of ["opencodeChat.generateCommitMessage", "opencodeChat.inlineChat"]) {
      assert.ok(commands.includes(id), `${id} não está registado`);
    }
    return "opencodeChat.generateCommitMessage, opencodeChat.inlineChat";
  });

  // 4) O comando interno do T23 existe (a lâmpada invoca-o) mas não aparece
  //    na paleta: menu commandPalette com when "false" no manifesto.
  await step("codeAction fora da paleta de comandos", async () => {
    assert.ok(ext, "sem extensão (passo de activação falhou)");
    assert.ok(
      commands.includes("opencodeChat.codeAction"),
      "opencodeChat.codeAction não está registado (a lâmpada do T23 invoca-o por comando)",
    );
    const palette = ext.packageJSON.contributes?.menus?.commandPalette ?? [];
    const entry = palette.find((m) => m.command === "opencodeChat.codeAction");
    assert.ok(
      entry,
      "sem entrada opencodeChat.codeAction em menus.commandPalette no package.json",
    );
    assert.equal(
      String(entry.when ?? "").trim(),
      "false",
      `menus.commandPalette de opencodeChat.codeAction devia ter when "false", tem ${JSON.stringify(entry.when)}`,
    );
    return 'registado, com when "false" na paleta';
  });

  // 5) O servidor OpenCode arranca pela extensão (porta da fixture, ver o
  //    runner) e fica uma sessão activa.
  await step("servidor OpenCode arranca", async () => {
    assert.ok(
      commands.includes("opencodeChat._test.ensureServer"),
      "opencodeChat._test.ensureServer não está registado (OPENCODE_CHAT_TEST=1 só no runner)",
    );
    const result = await vscode.commands.executeCommand("opencodeChat._test.ensureServer");
    assert.ok(
      result && result.running === true,
      `servidor não ficou de pé: ${truncate(JSON.stringify(result), 300)}`,
    );
    assert.ok(
      typeof result.sessionID === "string" && result.sessionID !== "",
      `sem sessionID depois de arrancar: ${truncate(JSON.stringify(result), 300)}`,
    );
    serverStarted = true;
    return `running=true, sessão ${result.sessionID}`;
  });

  // 6) Prompt real com gateway/muse-ember pela extensão: o comando de
  //    teste devolve sessão, texto e parts do assistente do turno.
  await step("prompt com gateway/muse-ember devolve texto do assistente", async () => {
    if (!serverStarted) {
      throw new Error("saltado: o passo do servidor falhou (sem servidor não há prompt)");
    }
    assert.ok(
      commands.includes("opencodeChat._test.sendPrompt"),
      "opencodeChat._test.sendPrompt não está registado (OPENCODE_CHAT_TEST=1 só no runner)",
    );
    const result = await vscode.commands.executeCommand("opencodeChat._test.sendPrompt", {
      text: PROMPT_TEXT,
      modelID: PROMPT_MODEL,
      agent: "build",
    });
    assert.ok(result, "o comando de teste não devolveu nada");
    assert.ok(
      Array.isArray(result.parts) && result.parts.length > 0,
      `sem parts do assistente: ${truncate(JSON.stringify(result), 500)}`,
    );
    const textParts = result.parts.filter(
      (p) =>
        p &&
        p.type === "text" &&
        typeof p.text === "string" &&
        p.text.trim() !== "",
    );
    assert.ok(
      textParts.length > 0,
      `nenhuma part text com texto: ${truncate(JSON.stringify(result.parts), 500)}`,
    );
    assert.ok(
      typeof result.text === "string" && result.text.trim() !== "",
      "o resultado não traz texto do assistente",
    );
    assert.match(
      result.text,
      /ok/i,
      `o texto devia responder "ok" ao prompt, veio ${truncate(JSON.stringify(result.text), 200)}`,
    );
    return (
      `sessão ${result.sessionID}, parts [${result.parts.map((p) => p.type).join(", ")}], ` +
      `texto ${truncate(JSON.stringify(result.text), 120)}`
    );
  });

  if (failures.length > 0) {
    throw new Error(
      `[integration] ${failures.length} passo(s) falharam:\n  - ${failures.join("\n  - ")}`,
    );
  }
  log("PASS — todos os passos concluídos");
}

module.exports = { run };

