"use strict";
/**
 * Browser agent (T68), run INSIDE the test VS Code against a real model:
 *   harness/integration.sh browser-suite.js <shots-dir>
 * A fake local MCP takes the place of Playwright: nothing is downloaded.
 * The real preset is written once, checked and replaced before any restart.
 */
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const vscode = require("vscode");

const MODEL = (process.env.OPENCODE_INT_MODEL || "").trim();
const SHOTS = (process.env.OPENCODE_INT_SHOTS || "").trim();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const exec = (name, ...args) => vscode.commands.executeCommand(name, ...args);
const call = (name, arg) => exec(`opencodeChat._test.${name}`, arg);
const post = (msg) => call("webviewMessage", msg);

function testWindow(action, extra = []) {
  const args = ["-NoProfile", "-STA", "-ExecutionPolicy", "Bypass", "-File", path.join(__dirname, "window.ps1"), "-Action", action, ...extra];
  let out;
  try {
    out = execFileSync("powershell.exe", args, { encoding: "utf8", windowsHide: true }).trim();
  } catch (err) {
    out = String((err && err.stdout) || (err && err.message) || err).trim();
  }
  assert.equal(out, "OK", `${action}: ${out}`);
}
const shot = (name) => testWindow("screenshot", ["-Out", path.join(SHOTS, name)]);
const keys = (text) => testWindow("keys", ["-Keys", text]);

async function until(what, test, timeoutMs = 120_000) {
  const end = Date.now() + timeoutMs;
  let state;
  while (Date.now() < end) {
    state = await call("state");
    if (test(state)) return state;
    await sleep(400);
  }
  const { history, ...rest } = state;
  throw new Error(`timeout: ${what}; ${JSON.stringify(rest).slice(0, 1500)}; messages=${history.length}`);
}

const failures = [];
async function step(name, fn) {
  try {
    await fn();
    console.log(`[integration] PASS ${name}`);
  } catch (err) {
    failures.push(name);
    console.error(`[integration] FAIL ${name}: ${(err && err.stack) || err}`);
    await exec("workbench.action.closeQuickOpen");
    await post({ type: "abort" });
    await sleep(2000);
  }
}

async function run() {
  assert.ok(MODEL && SHOTS, "OPENCODE_INT_MODEL e OPENCODE_INT_SHOTS são obrigatórias");
  const ws = process.env.OPENCODE_INT_WORKSPACE;
  const config = path.join(ws, "opencode.json");
  const calls = path.join(path.dirname(ws), "mcp-calls.txt");
  const toolCalls = () => (fs.existsSync(calls) ? fs.readFileSync(calls, "utf8").trim().split("\n").map((l) => JSON.parse(l)) : []);
  const settings = path.join(ws, ".vscode", "settings.json");
  fs.writeFileSync(settings, JSON.stringify({
    ...JSON.parse(fs.readFileSync(settings, "utf8")),
    "opencodeChat.models": [{ label: "teste", modelID: MODEL, images: true }],
    "window.dialogStyle": "custom",
    "opencodeChat.implicitContext": false,
  }));
  await sleep(1500);
  await vscode.extensions.all.find((e) => e.packageJSON && e.packageJSON.name === "opencode-chat").activate();
  await call("ensureServer");
  await exec("opencodeChat.view.focus");
  await sleep(3000);
  const url = "https://example.com/pagina";
  const chips = async () => (await call("state")).chips;

  await step("sem MCP: cancelar o aviso não anexa nem grava", async () => {
    await call("modalAnswers", [null]);
    await post({ type: "addBrowserUrlChip", url });
    assert.equal((await chips()).length, 0);
    assert.ok(!fs.existsSync(config));
    await post({ type: "addBrowserUrlChip", url: "file:///c:/segredo.txt" });
    assert.equal((await chips()).length, 0);
  });

  await step("preset: só opencode.jsonc recusa; aceitar grava", async () => {
    const jsonc = path.join(ws, "opencode.jsonc");
    fs.writeFileSync(jsonc, "{\n  // nota\n}\n");
    await call("modalAnswers", ["Adicionar preset"]);
    await post({ type: "addBrowserUrlChip", url });
    assert.ok(!fs.existsSync(config));
    fs.unlinkSync(jsonc);
    await call("modalAnswers", ["Adicionar preset", "Adicionar preset"]);
    // It ends only when the "Reiniciar servidor" notification is closed.
    void post({ type: "addBrowserUrlChip", url }).then(undefined, () => undefined);
    await sleep(3000);
    shot("d-browser-preset.png");
    const saved = JSON.parse(fs.readFileSync(config, "utf8"));
    assert.deepEqual(saved.mcp.playwright, { type: "local", command: ["cmd", "/c", "npx", "@playwright/mcp@latest", "--headless"] });
    await exec("notifications.clearAll");
  });

  // From here on the fake server replaces the preset, before any restart.
  fs.writeFileSync(config, JSON.stringify({
    mcp: { playwright: { type: "local", command: ["node", path.join(__dirname, "fixtures", "fake-playwright-mcp.js"), calls] } },
  }));

  await step("gravado mas não arrancado: o aviso reinicia o servidor", async () => {
    await call("modalAnswers", ["Reiniciar servidor"]);
    await post({ type: "addBrowserUrlChip", url });
    await until("servidor reiniciado", (s) => !s.busy, 60_000);
    await sleep(4000);
    assert.equal((await chips()).length, 0);
  });

  await step("@browser: chip e o agente abre a página", async () => {
    await post({ type: "addBrowserUrlChip", url });
    assert.deepEqual((await chips()).map((c) => [c.kind, c.label]), [["browser", "@browser example.com/pagina"]]);
    shot("d-browser-chip.png");
    const before = (await call("state")).history.length;
    await post({ type: "send", text: "What is the title of the page? Reply only with it.", modelID: MODEL, agent: "build" });
    const s = await until("resposta", (x) => !x.busy && x.history.length >= before + 2 && /LARANJA-42/.test(x.history[x.history.length - 1].text));
    assert.ok(s.history.length > before);
    assert.ok(toolCalls().some((c) => c.name === "browser_navigate" && String(c.args.url).startsWith("https://example.com/pagina")));
  });

  await step("captura de página: chip de imagem, sessão temporária apagada", async () => {
    const before = await call("state");
    const run = exec("opencodeChat.attachPageScreenshot");
    await sleep(2500);
    shot("d-browser-url.png");
    keys(`${url}{ENTER}`);
    await run;
    const s = await call("state");
    assert.deepEqual(s.chips.map((c) => c.kind), ["image"]);
    assert.equal(s.sessionID, before.sessionID);
    assert.equal(s.history.length, before.history.length);
    const names = toolCalls().map((c) => c.name);
    assert.ok(names.includes("browser_take_screenshot"), names.join());
    assert.ok(!names.includes("browser_evaluate"));
    await sleep(500);
    shot("d-browser-screenshot.png");
  });

  await step("captura cancelada no URL não anexa nada", async () => {
    const before = (await chips()).length;
    const run = exec("opencodeChat.attachPageScreenshot");
    await sleep(2000);
    keys("{ESC}");
    await run;
    assert.equal((await chips()).length, before);
  });

  assert.deepEqual(failures, [], "passos falhados");
  console.log(`[integration] PASS browser-suite, capturas em ${SHOTS}`);
}

module.exports = { run };
