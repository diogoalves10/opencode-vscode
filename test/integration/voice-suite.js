"use strict";
/**
 * Dictation (T71), run INSIDE the test VS Code against a real model:
 *   harness/integration.sh voice-suite.js <shots-dir>
 * The suite plays the part of the speech extension: it replaces the "is it
 * installed" check and the start/stop commands, and writes the words in the
 * dictation document. No microphone and no sound: those are a manual check.
 * Do not touch the PC while it runs: changing the active window breaks it.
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
  const settings = path.join(ws, ".vscode", "settings.json");
  fs.writeFileSync(settings, JSON.stringify({
    ...JSON.parse(fs.readFileSync(settings, "utf8")),
    "opencodeChat.models": [{ label: "teste", modelID: MODEL }],
    "window.dialogStyle": "custom",
  }));
  fs.writeFileSync(path.join(ws, "outro.txt"), "outro\n");
  await sleep(1500);
  await vscode.extensions.all.find((e) => e.packageJSON && e.packageJSON.name === "opencode-chat").activate();
  await call("ensureServer");
  await exec("opencodeChat.view.focus");
  await sleep(3000);

  const commands = [];
  const speech = (installed) => call("dictation", { speechInstalled: installed, executeCommand: async (name) => void commands.push(name.split(".").pop()) });
  const mic = (recording) => post({ type: "toggleDictation", recording });
  const tabs = () => vscode.window.tabGroups.all.flatMap((g) => g.tabs);
  const untitled = () => tabs().filter((t) => t.input instanceof vscode.TabInputText && t.input.uri.scheme === "untitled");
  const dictation = async () => (await call("state")).dictation;
  async function say(text) {
    const { uri } = await dictation();
    const doc = vscode.workspace.textDocuments.find((d) => d.uri.toString() === uri);
    const edit = new vscode.WorkspaceEdit();
    edit.insert(doc.uri, doc.lineAt(doc.lineCount - 1).range.end, text);
    assert.ok(await vscode.workspace.applyEdit(edit));
  }
  async function stopped(ms) {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      if (!(await dictation()).recording && untitled().length === 0) return;
      await sleep(200);
    }
    throw new Error(`o ditado não parou: ${JSON.stringify(await dictation())}, separadores sem título: ${untitled().length}`);
  }

  await step("sem a extensão de voz: aviso, nada instalado nem aberto", async () => {
    await speech(false);
    void mic(false);
    await sleep(1500);
    shot("d-voice-install.png");
    assert.deepEqual(commands, []);
    assert.equal(untitled().length, 0);
    assert.equal((await dictation()).recording, false);
    await exec("notifications.clearAll");
  });

  await step("ditar: um só documento, pára no silêncio, texto no compositor sem enviar", async () => {
    await speech(true);
    const before = (await call("state")).history.length;
    await Promise.all([mic(false), mic(false)]);
    assert.equal(untitled().length, 1);
    await say("Reply only: ok.");
    await sleep(1000);
    shot("d-voice-recording.png");
    await say(" Do not use tools.");
    await stopped(6000);
    assert.deepEqual(commands, ["start", "stop"]);
    await sleep(700);
    shot("d-voice-inserted.png");
    assert.equal((await call("state")).history.length, before, "o texto foi enviado sozinho");
    // The composer has the focus again: Enter sends exactly the dictated text.
    keys("{ENTER}");
    const s = await until("resposta", (x) => !x.busy && x.history.length >= before + 2);
    assert.equal(JSON.parse(s.history[before].text).text.trim(), "Reply only: ok. Do not use tools.");
    await sleep(1000);
    // The turn actions show on hover. `shot` cannot be used: the tooltip of the
    // answer takes the place of the main window. Capture the sidebar area here.
    const hover = [
      "Add-Type -A System.Windows.Forms,System.Drawing",
      "$k = [Windows.Forms.Screen]::PrimaryScreen.Bounds.Width / (Get-CimInstance Win32_VideoController | Select-Object -First 1).CurrentHorizontalResolution",
      "foreach ($p in @(@(190,360),@(200,370))) { [Windows.Forms.Cursor]::Position = New-Object Drawing.Point([int]($p[0] * $k), [int]($p[1] * $k)); Start-Sleep -m 400 }",
      "$b = New-Object Drawing.Bitmap 360, 400; $g = [Drawing.Graphics]::FromImage($b); $g.CopyFromScreen(80, 170, 0, 0, $b.Size)",
      `$b.Save('${path.join(SHOTS, "d-voice-read-aloud.png")}')`,
      "[Windows.Forms.Cursor]::Position = New-Object Drawing.Point([int](950 * $k), [int](500 * $k))",
    ].join("; ");
    execFileSync("powershell.exe", ["-NoProfile", "-Command", hover], { windowsHide: true });
  });

  await step("parar com o botão sem texto não deixa nada; parar outra vez não recomeça", async () => {
    commands.length = 0;
    await mic(false);
    assert.equal(untitled().length, 1);
    await mic(true);
    await stopped(3000);
    await mic(true);
    await sleep(500);
    assert.equal(untitled().length, 0);
    assert.deepEqual(commands, ["start", "stop"]);
  });

  await step("mudar de editor pára, entrega o texto e não fecha o outro ficheiro", async () => {
    commands.length = 0;
    await mic(false);
    await say("Reply only: sim. Do not use tools.");
    await vscode.window.showTextDocument(vscode.Uri.file(path.join(ws, "outro.txt")), { preview: false });
    await stopped(4000);
    assert.ok(tabs().some((t) => t.label === "outro.txt"));
    assert.deepEqual(commands, ["start", "stop"]);
    await sleep(700);
    shot("d-voice-left.png");
    // The word is in the composer: send it and look at the message.
    const before = (await call("state")).history.length;
    keys("{ENTER}");
    const s = await until("mensagem", (x) => x.history.length > before && !x.busy);
    assert.equal(JSON.parse(s.history[before].text).text.trim(), "Reply only: sim. Do not use tools.");
    await exec("workbench.action.closeAllEditors");
  });

  await step("chat num separador: o documento abre ao lado", async () => {
    commands.length = 0;
    await exec("opencodeChat.openInEditor");
    await sleep(4000);
    void exec("opencodeChat.toggleDictation");
    await sleep(2500);
    shot("d-voice-panel.png");
    assert.equal(untitled().length, 1);
    const chat = tabs().find((t) => t.input instanceof vscode.TabInputWebview);
    assert.notEqual(chat.group.viewColumn, untitled()[0].group.viewColumn);
    await exec("opencodeChat.toggleDictation");
    await stopped(4000);
    assert.deepEqual(commands, ["start", "stop"]);
    assert.ok(tabs().some((t) => t.input instanceof vscode.TabInputWebview), "o chat foi fechado");
  });

  assert.deepEqual(failures, [], "passos falhados");
  console.log(`[integration] PASS voice-suite, capturas em ${SHOTS}`);
}

module.exports = { run };
