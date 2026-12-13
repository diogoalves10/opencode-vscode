"use strict";
/**
 * Ghost-text completions and next edit (T61), run INSIDE the test VS Code
 * against two fake OpenAI-compatible endpoints on loopback (no real key,
 * no real model):
 *   harness/integration.sh completions-suite.js <shots-dir>
 */
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const vscode = require("vscode");

const SHOTS = (process.env.OPENCODE_INT_SHOTS || "").trim();
const FAKE_KEY = "fake-key-for-tests";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const state = () => vscode.commands.executeCommand("opencodeChat._test.completionsState");

function testWindow(action, extra) {
  const args = ["-NoProfile", "-STA", "-ExecutionPolicy", "Bypass", "-File", path.join(__dirname, "window.ps1"), "-Action", action, ...extra];
  const out = execFileSync("powershell.exe", args, { encoding: "utf8", windowsHide: true }).trim();
  assert.equal(out, "OK", out);
}
const shot = (name) => testWindow("screenshot", ["-Out", path.join(SHOTS, name)]);
const keys = (k) => testWindow("keys", ["-Keys", k]);

async function poll(what, read, test, timeoutMs = 10_000) {
  const end = Date.now() + timeoutMs;
  let value;
  while (Date.now() < end) {
    value = await read();
    if (test(value)) return value;
    await sleep(100);
  }
  throw new Error(`timeout: ${what}; last=${JSON.stringify(value)}`);
}

/** Fake endpoint: `reply` is the ghost text, `next` the next-edit reply. */
async function endpoint() {
  const ep = { requests: [], reply: "", next: "", status: 200 };
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const json = JSON.parse(body);
      const isNext = /next edit/.test(json.messages[0].content);
      ep.requests.push({ url: req.url, auth: req.headers.authorization, isNext, json, user: json.messages[1].content });
      res.writeHead(ep.status, { "content-type": "application/json" });
      res.end(JSON.stringify({ choices: [{ message: { content: isNext ? ep.next : ep.reply } }] }));
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  ep.base = `http://127.0.0.1:${server.address().port}`;
  ep.close = () => server.close();
  return ep;
}

const set = (name, value) =>
  vscode.workspace.getConfiguration("opencodeChat.completions").update(name, value, vscode.ConfigurationTarget.Global);

async function open(ws, name, text, line, character, column = vscode.ViewColumn.One) {
  const file = path.join(ws, name);
  fs.writeFileSync(file, text);
  const doc = await vscode.workspace.openTextDocument(file);
  const editor = await vscode.window.showTextDocument(doc, { viewColumn: column, preview: false });
  editor.selection = new vscode.Selection(line, character, line, character);
  await sleep(500);
  return editor;
}
async function closeAll() {
  for (const d of vscode.workspace.textDocuments) if (d.isDirty) await d.save();
  await vscode.commands.executeCommand("workbench.action.closeAllEditors");
}

// OPENCODE_INT_ONLY=<text>: only the steps whose name contains it.
const ONLY = (process.env.OPENCODE_INT_ONLY || "").trim();
const failures = [];
async function step(name, fn) {
  if (ONLY && !name.includes(ONLY)) return;
  try {
    await fn();
    console.log(`[integration] PASS ${name}`);
  } catch (err) {
    failures.push(name);
    console.error(`[integration] FAIL ${name}: ${(err && err.stack) || err}`);
    try { shot(`t61-fail-${failures.length}.png`); } catch { /* the step error is what matters */ }
  }
  await closeAll();
}

async function run() {
  assert.ok(SHOTS, "OPENCODE_INT_SHOTS é obrigatória");
  const ws = process.env.OPENCODE_INT_WORKSPACE;
  const ext = vscode.extensions.all.find((e) => e.packageJSON && e.packageJSON.name === "opencode-chat");
  await ext.activate();
  const a = await endpoint();
  const b = await endpoint();
  const trigger = () => vscode.commands.executeCommand("editor.action.inlineSuggest.trigger");
  const SRC = "export function soma(a: number, b: number) {\n  return \n}\n";

  await step("desligado por omissão: nada é pedido", async () => {
    await set("baseURL", a.base);
    await set("model", "fake-fast");
    await open(ws, "off.ts", SRC, 1, 9);
    await vscode.commands.executeCommand("type", { text: "a" });
    await sleep(1500);
    assert.equal((await state()).enabled, false);
    assert.equal(a.requests.length, 0);
  });

  await step("texto fantasma: pedido certo, Tab aceita", async () => {
    await set("enabled", true);
    a.reply = "a + b";
    const editor = await open(ws, "ghost.ts", SRC, 1, 9);
    await trigger();
    await poll("sugestão", state, (s) => s.lastGhost === "a + b");
    await sleep(500);
    shot("t61-ghost.png");
    const r = a.requests.at(-1);
    assert.equal(r.url, "/v1/chat/completions");
    assert.equal(r.json.model, "fake-fast");
    assert.equal(r.auth, undefined, "enviou uma chave sem haver chave");
    keys("{TAB}");
    await poll("aceite", () => editor.document.lineAt(1).text, (t) => t === "  return a + b");
  });

  await step("escrever o início da sugestão reutiliza-a sem novo pedido", async () => {
    a.reply = "valor.total";
    const editor = await open(ws, "ahead.ts", SRC.replace("soma", "total"), 1, 9);
    await trigger();
    await poll("sugestão", state, (s) => s.lastGhost === "valor.total");
    await sleep(500);
    const n = a.requests.length;
    keys("val");
    await sleep(1500);
    assert.equal(a.requests.length, n, "voltou a pedir");
    keys("{TAB}");
    await poll("aceite", () => editor.document.lineAt(1).text, (t) => t === "  return valor.total");
  });

  await step("Tab sem sugestão indenta como sempre", async () => {
    a.reply = "";
    const editor = await open(ws, "tab.ts", "const x = 1\n", 0, 0);
    keys("{TAB}");
    await poll("indentação", () => editor.document.lineAt(0).text, (t) => /^\s+const x = 1$/.test(t));
  });

  await step("ficheiros sensíveis nunca são enviados", async () => {
    a.reply = "a";
    await open(ws, "secrets.ts", "export const marca = 'SEGREDO_MARCA'\n", 0, 5);
    const n = a.requests.length;
    await trigger();
    await sleep(1200);
    assert.equal(a.requests.length, n, "pediu para um ficheiro sensível");
    await open(ws, "vizinho.ts", "export const VIZINHO_MARCA = 1\n", 0, 0, vscode.ViewColumn.Two);
    await open(ws, "main.ts", SRC.replace("soma", "principal"), 1, 9, vscode.ViewColumn.Three);
    await trigger();
    await poll("pedido", () => a.requests.length, (x) => x > n);
    const user = a.requests.at(-1).user;
    assert.match(user, /VIZINHO_MARCA/);
    assert.doesNotMatch(user, /SEGREDO_MARCA/);
  });

  await step("a chave escrita só vai para a origem dela", async () => {
    const asked = vscode.commands.executeCommand("opencodeChat.setCompletionsKey");
    await sleep(1000);
    keys(`${FAKE_KEY}{ENTER}`);
    await asked;
    a.reply = "a * b";
    await open(ws, "key.ts", SRC.replace("soma", "produto"), 1, 9);
    let n = a.requests.length;
    await trigger();
    await poll("pedido", () => a.requests.length, (x) => x > n);
    assert.ok(a.requests.at(-1).auth === `Bearer ${FAKE_KEY}`, "cabeçalho errado");
    await closeAll();
    await set("baseURL", b.base);
    b.reply = "a / b";
    await open(ws, "other.ts", SRC.replace("soma", "divisao"), 1, 9);
    await trigger();
    await poll("pedido à outra origem", () => b.requests.length, (x) => x > 0);
    assert.equal(b.requests.at(-1).auth, undefined, "a chave foi para outra origem");
    await set("baseURL", a.base);
  });

  await step("próxima edição: Tab salta, Tab aplica, Esc dispensa", async () => {
    await set("baseURL", a.base);
    await set("model", "fake-fast");
    await set("enabled", true);
    await set("nextEdit", true);
    a.reply = "";
    a.next = JSON.stringify({ line: 6, oldText: "console.log(nome)", newText: "console.log(nomeCompleto)" });
    const text = "const nome = 1\n\n\n\n\nconsole.log(nome)\n";
    const editor = await open(ws, "next.ts", text, 0, 10);
    await vscode.commands.executeCommand("type", { text: "C" });
    const s = await poll("próxima edição", state, (x) => x.nextEdit !== null);
    assert.equal(s.nextEdit.line, 5);
    await sleep(500);
    shot("t61-next-edit.png");
    keys("{TAB}");
    await poll("saltou", state, (x) => x.atCursor);
    assert.equal(editor.selection.active.line, 5);
    assert.equal(editor.document.lineAt(5).text, "console.log(nome)");
    const n = a.requests.filter((r) => r.isNext).length;
    keys("{TAB}");
    await poll("aplicou", () => editor.document.lineAt(5).text, (t) => t === "console.log(nomeCompleto)");
    await sleep(1800);
    assert.equal(a.requests.filter((r) => r.isNext).length, n, "a própria aplicação voltou a pedir");
    assert.equal((await state()).nextEdit, null);
    await closeAll();
    const again = await open(ws, "next2.ts", text, 0, 10);
    await vscode.commands.executeCommand("type", { text: "C" });
    await poll("próxima edição", state, (x) => x.nextEdit !== null);
    // The word popup of VS Code takes the first Esc: close it before.
    await sleep(500);
    await vscode.commands.executeCommand("hideSuggestWidget");
    keys("{ESC}");
    await poll("dispensada", state, (x) => x.nextEdit === null);
    assert.equal(again.document.lineAt(5).text, "console.log(nome)");
    await set("nextEdit", false);
  });

  await step("três falhas seguidas pausam os pedidos", async () => {
    a.status = 500;
    const editor = await open(ws, "fail.ts", SRC, 1, 9);
    for (let i = 0; i < 3; i++) {
      await editor.edit((e) => e.insert(new vscode.Position(0, 0), `// ${i}\n`));
      const n = a.requests.length;
      await trigger();
      await poll("pedido", () => a.requests.length, (x) => x > n);
      await sleep(300);
    }
    await poll("pausa", state, (s) => s.paused && /pausadas/.test(s.statusText));
    const n = a.requests.length;
    await trigger();
    await sleep(1000);
    assert.equal(a.requests.length, n);
    shot("t61-paused.png");
  });

  a.close();
  b.close();
  assert.deepEqual(failures, [], `passos falhados: ${failures.join(", ")}`);
}

module.exports = { run };
