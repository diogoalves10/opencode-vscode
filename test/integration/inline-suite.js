"use strict";
/**
 * Inline chat preview and Quick Chat (T60), run INSIDE the test VS Code
 * against a real model:
 *   harness/integration.sh inline-suite.js <shots-dir>
 */
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const vscode = require("vscode");

const MODEL = (process.env.OPENCODE_INT_MODEL || "").trim();
const SHOTS = (process.env.OPENCODE_INT_SHOTS || "").trim();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const call = (name, arg) => vscode.commands.executeCommand(`opencodeChat._test.${name}`, arg);

function shot(name) {
  const args = ["-NoProfile", "-STA", "-ExecutionPolicy", "Bypass", "-File", path.join(__dirname, "window.ps1"), "-Action", "screenshot", "-Out", path.join(SHOTS, name)];
  const out = execFileSync("powershell.exe", args, { encoding: "utf8", windowsHide: true }).trim();
  assert.equal(out, "OK", out);
}

function keys(k) {
  const args = ["-NoProfile", "-STA", "-ExecutionPolicy", "Bypass", "-File", path.join(__dirname, "window.ps1"), "-Action", "keys", "-Keys", k];
  const out = execFileSync("powershell.exe", args, { encoding: "utf8", windowsHide: true }).trim();
  assert.equal(out, "OK", out);
}

async function poll(what, read, test, timeoutMs = 120_000) {
  const end = Date.now() + timeoutMs;
  let value;
  while (Date.now() < end) {
    value = await read();
    if (test(value)) return value;
    await sleep(200);
  }
  throw new Error(`timeout: ${what}; last=${JSON.stringify(value).slice(0, 500)}`);
}
const idle = () => poll("idle", () => call("state"), (s) => !s.busy && s.queue.length === 0);
const serverIDs = async () => (await call("serverSessions")).map((s) => s.id);
const diffTabs = () => vscode.window.tabGroups.all.flatMap((g) => g.tabs).filter((t) => t.input instanceof vscode.TabInputTextDiff);

const failures = [];
async function step(name, fn) {
  if (process.env.OPENCODE_INT_ONLY && !name.includes(process.env.OPENCODE_INT_ONLY)) return;
  try {
    await fn();
    console.log(`[integration] PASS ${name}`);
  } catch (err) {
    failures.push(name);
    console.error(`[integration] FAIL ${name}: ${(err && err.stack) || err}`);
    await call("webviewMessage", { type: "abort" });
    await sleep(3000);
  }
}

async function run() {
  assert.ok(MODEL && SHOTS, "OPENCODE_INT_MODEL e OPENCODE_INT_SHOTS são obrigatórias");
  const ws = process.env.OPENCODE_INT_WORKSPACE;
  const settings = path.join(ws, ".vscode", "settings.json");
  const current = JSON.parse(fs.readFileSync(settings, "utf8"));
  fs.writeFileSync(settings, JSON.stringify({ ...current, "opencodeChat.models": [{ label: "teste", modelID: MODEL }] }));
  const file = path.join(ws, "longo.ts");
  const lines = [];
  for (let i = 1; i <= 150; i++) lines.push(`export const valor${i} = ${i}`);
  fs.writeFileSync(file, lines.join("\n") + "\n");
  await sleep(1500);
  const ext = vscode.extensions.all.find((e) => e.packageJSON && e.packageJSON.name === "opencode-chat");
  await ext.activate();
  await call("ensureServer");
  await vscode.commands.executeCommand("opencodeChat.view.focus");
  await sleep(4000);
  await call("webviewMessage", { type: "setMode", mode: "acceptEdits" });

  await step("inline: a trabalhar, edição revelada, sem separador de diff", async () => {
    await call("inlineChat", { file, line: 2, instruction: "Using one edit, add the line `// topo` as the new first line of longo.ts, and using another edit change valor120 to 999. Do nothing else." });
    const shown = await poll("marca a trabalhar", () => call("inlineState"), (s) => s.length === 1, 20_000);
    assert.equal(shown[0].line, 2);
    shot("t60-working.png");
    // Another conversation that opens must not clear the mark of this one.
    const quick = await call("quickChat");
    const still = await call("inlineState");
    const busy = (await call("state")).busy;
    const edited = fs.readFileSync(file, "utf8") !== lines.join("\n") + "\n";
    if (busy && !edited) assert.equal(still.length, 1, "o chat rápido apagou a marca da sidebar");
    await call("closePanel", { id: quick.id });
    await idle();
    assert.equal((await call("inlineState")).length, 0, "a marca ficou para trás");
    await sleep(4000);
    assert.equal(diffTabs().length, 0, "abriu um separador de diff");
    const snap = await call("editorChanges", { file });
    assert.ok(snap.hunks.length >= 1, "sem decorações");
    assert.match(fs.readFileSync(file, "utf8"), /valor120 = 999/);
    shot("t60-edited.png");
  });

  await step("inline: bloco longe do cursor é revelado", async () => {
    await call("inlineChat", { file, line: 1, instruction: "Change the value of valor140 in longo.ts to 4242. One edit, nothing else." });
    await idle();
    await sleep(4000);
    const text = fs.readFileSync(file, "utf8");
    assert.match(text, /valor140 = 4242/);
    const line = text.split("\n").findIndex((l) => l.includes("valor140"));
    const editor = vscode.window.visibleTextEditors.find((e) => e.document.uri.fsPath.toLowerCase() === file.toLowerCase());
    assert.ok(editor.visibleRanges.some((r) => r.start.line <= line && line <= r.end.line), `linha ${line} fora da vista`);
    assert.equal((await call("inlineState")).length, 0);
    shot("t60-reveal.png");
  });

  await step("inline: parar tira a marca", async () => {
    await call("inlineChat", { file, line: 5, instruction: "Write the integers from 1 to 400 in words, one per line. No tools." });
    await poll("marca", () => call("inlineState"), (s) => s.length === 1, 20_000);
    await sleep(2000);
    await call("webviewMessage", { type: "abort" });
    await idle();
    assert.equal((await call("inlineState")).length, 0);
  });

  await step("terminal: Ctrl+I pede, mostra e insere um comando (ver capturas)", async () => {
    const before = await serverIDs();
    const terminal = vscode.window.createTerminal("t60");
    terminal.show();
    await sleep(5000);
    keys("^i");
    await sleep(1500);
    keys("print the node version{ENTER}");
    await poll("sessão temporária criada", serverIDs, (ids) => ids.length > before.length, 15_000);
    await poll("sessão temporária apagada", serverIDs, (ids) => ids.length === before.length, 60_000);
    await sleep(1500);
    shot("t60-terminal-pick.png");
    keys("{ENTER}");
    await sleep(1500);
    shot("t60-terminal-inserted.png");
    terminal.dispose();
  });

  await step("chat rápido: fechar apaga só a sessão dele", async () => {
    const before = await serverIDs();
    const q = await call("quickChat");
    await sleep(3000);
    shot("t60-quick.png");
    assert.ok((await serverIDs()).includes(q.sessionID));
    assert.deepEqual((await call("quickState")).pending, [q.sessionID], "id não guardado ao criar");
    await call("closePanel", { id: q.id });
    const after = await poll("sessão apagada", serverIDs, (ids) => !ids.includes(q.sessionID), 15_000);
    assert.deepEqual([...after].sort(), [...before].sort());
    await poll("pendentes vazios", () => call("quickState"), (s) => s.pending.length === 0, 5_000);
  });

  await step("chat rápido: fechar a meio da resposta", async () => {
    const q = await call("quickChat");
    await call("panelMessage", { id: q.id, msg: { type: "send", text: "Write the integers from 1 to 400 in words. No tools.", modelID: MODEL, agent: "build" } });
    await sleep(4000);
    await call("closePanel", { id: q.id });
    await poll("sessão apagada", serverIDs, (ids) => !ids.includes(q.sessionID), 20_000);
  });

  await step("chat rápido: Manter conserva a sessão", async () => {
    const q = await call("quickChat");
    await call("panelMessage", { id: q.id, msg: { type: "keepQuickChat" } });
    const s = await call("quickState");
    assert.equal(s.open[0].kept, true);
    assert.deepEqual(s.pending, []);
    await sleep(1500);
    shot("t60-kept.png");
    await call("closePanel", { id: q.id });
    await sleep(4000);
    assert.ok((await serverIDs()).includes(q.sessionID), "sessão mantida foi apagada");
  });

  await step("chat rápido: nova sessão no separador apaga as duas", async () => {
    const q = await call("quickChat");
    await call("panelMessage", { id: q.id, msg: { type: "newSession" } });
    const s = await poll("segunda sessão", () => call("quickState"), (x) => x.open[0] && x.open[0].created.length === 2, 15_000);
    await call("closePanel", { id: q.id });
    await poll("ambas apagadas", serverIDs, (ids) => !s.open[0].created.some((id) => ids.includes(id)), 15_000);
  });

  assert.deepEqual(failures, [], "passos falhados");
  console.log("[integration] PASS inline-suite, capturas em " + SHOTS);
}

module.exports = { run };
