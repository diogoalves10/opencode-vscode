"use strict";
/**
 * Changes view extras (T69), run INSIDE the test VS Code against a real model:
 * multi-diff, reviewed files, test group and comments on diffs.
 *   harness/integration.sh changes-suite.js <shots-dir>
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
const post = (msg) => call("webviewMessage", msg);

function testWindow(action, extra) {
  const args = ["-NoProfile", "-STA", "-ExecutionPolicy", "Bypass", "-File", path.join(__dirname, "window.ps1"), "-Action", action, ...extra];
  const out = execFileSync("powershell.exe", args, { encoding: "utf8", windowsHide: true }).trim();
  assert.equal(out, "OK", out);
}
const shot = (name) => testWindow("screenshot", ["-Out", path.join(SHOTS, name)]);
const keys = (k) => testWindow("keys", ["-Keys", k]);

async function poll(what, read, test, timeoutMs = 120_000) {
  const end = Date.now() + timeoutMs;
  let value;
  while (Date.now() < end) {
    value = await read();
    if (test(value)) return value;
    await sleep(200);
  }
  throw new Error(`timeout: ${what}; last=${JSON.stringify(value).slice(0, 800)}`);
}
/** Waits for the end of the turn; allows the shell commands it asks for. */
const idle = () =>
  poll("idle", async () => {
    const s = await call("state");
    for (const p of s.permissions) await post({ type: "permissionReply", permissionID: p.id, sessionID: s.sessionID, response: "once" });
    return s;
  }, (s) => !s.busy && s.queue.length === 0);
const view = () => call("changesView");
const entry = (v, name) => v.files.find((f) => f.file.endsWith(name));
const closeAll = () => vscode.commands.executeCommand("workbench.action.closeAllEditors");

const failures = [];
async function step(name, fn) {
  try {
    await fn();
    console.log(`[integration] PASS ${name}`);
  } catch (err) {
    failures.push(name);
    console.error(`[integration] FAIL ${name}: ${(err && err.stack) || err}`);
    try { shot(`t69-fail-${failures.length}.png`); } catch { /* the step error is what matters */ }
    await post({ type: "abort" });
    await sleep(3000);
  }
}

async function run() {
  assert.ok(MODEL && SHOTS, "OPENCODE_INT_MODEL e OPENCODE_INT_SHOTS são obrigatórias");
  const ws = process.env.OPENCODE_INT_WORKSPACE;
  const settings = path.join(ws, ".vscode", "settings.json");
  const current = JSON.parse(fs.readFileSync(settings, "utf8"));
  fs.writeFileSync(settings, JSON.stringify({ ...current, "opencodeChat.models": [{ label: "teste", modelID: MODEL }] }));
  const body = (n) => Array.from({ length: 40 }, (_, i) => `export const ${n}${i + 1} = ${i + 1}`).join("\n") + "\n";
  const at = (n) => path.join(ws, n);
  fs.mkdirSync(at("tests"), { recursive: true });
  fs.writeFileSync(at("principal.ts"), body("valor"));
  fs.writeFileSync(at("apagar.ts"), body("velho"));
  fs.writeFileSync(at("tests/soma.ts"), body("caso"));
  await sleep(1500);
  const ext = vscode.extensions.all.find((e) => e.packageJSON && e.packageJSON.name === "opencode-chat");
  await ext.activate();
  await call("ensureServer");
  await vscode.commands.executeCommand("opencodeChat.view.focus");
  await sleep(4000);
  await post({ type: "setMode", mode: "acceptEdits" });

  await step("o agente muda, cria e apaga; testes no grupo certo", async () => {
    await call("sendPrompt", {
      text: "Do exactly this, nothing else: 1) in principal.ts change valor20 to 999; 2) in tests/soma.ts change caso5 to 555; 3) create novo.ts with the single line `export const novo = 1`; 4) delete apagar.ts with the shell command `rm apagar.ts`.",
      modelID: MODEL,
    });
    await idle();
    const v = await poll("4 alterações", view, (x) => x.files.length === 4, 20_000);
    assert.equal(entry(v, "soma.ts").isTest, true);
    assert.equal(v.files.filter((f) => f.isTest).length, 1);
    assert.equal(v.files.some((f) => f.reviewed), false);
  });

  await step("ver todas abre um só editor com os quatro ficheiros", async () => {
    await closeAll();
    await post({ type: "viewAllChanges" });
    await sleep(4000);
    const tabs = vscode.window.tabGroups.all.flatMap((g) => g.tabs);
    assert.equal(tabs.length, 1, tabs.map((t) => t.label).join(" | "));
    assert.match(tabs[0].label, /Alterações/);
    shot("t69-multidiff.png");
  });

  await step("revisto: guarda, sobrevive à troca de sessão e cai com nova edição", async () => {
    const files = (await view()).files;
    const main = entry({ files }, "principal.ts").file;
    const test = entry({ files }, "soma.ts").file;
    await post({ type: "setFileReviewed", file: main, reviewed: true });
    await post({ type: "setFileReviewed", file: test, reviewed: true });
    await post({ type: "setFileReviewed", file: "../fora.ts", reviewed: true });
    await post({ type: "setFileReviewed", file: main, reviewed: "sim" });
    let v = await view();
    assert.deepEqual(v.files.filter((f) => f.reviewed).map((f) => f.file).sort(), [main, test].sort());
    const sid = (await call("state")).sessionID;
    await post({ type: "newSession" });
    await poll("sessão nova", () => call("state"), (s) => s.sessionID && s.sessionID !== sid);
    assert.equal((await view()).files.length, 0);
    await call("switchSession", sid);
    await poll("sessão de volta", () => call("state"), (s) => s.sessionID === sid);
    v = await poll("alterações de volta", view, (x) => x.files.length === 4, 20_000);
    assert.equal(v.files.filter((f) => f.reviewed).length, 2, "as marcas perderam-se ao trocar de sessão");
    await call("sendPrompt", { text: "In principal.ts change valor21 to 1000. One edit, nothing else.", modelID: MODEL });
    await idle();
    v = await poll("marca caiu", view, (x) => entry(x, "principal.ts") && !entry(x, "principal.ts").reviewed, 20_000);
    assert.equal(entry(v, "soma.ts").reviewed, true, "a outra marca não devia cair");
  });

  await step("comentário escrito no diff pela interface", async () => {
    await closeAll();
    await post({ type: "viewFileDiff", file: entry(await view(), "principal.ts").file });
    await sleep(2500);
    const editor = vscode.window.activeTextEditor;
    assert.match(editor.document.uri.fsPath, /principal\.ts$/);
    editor.selection = new vscode.Selection(19, 0, 19, 0);
    editor.revealRange(new vscode.Range(19, 0, 19, 0));
    await vscode.commands.executeCommand("workbench.action.addComment");
    await sleep(1500);
    keys("Usa 1234 aqui");
    await sleep(500);
    shot("t69-comment-draft.png");
    keys("^{ENTER}");
    const v = await poll("comentário", view, (x) => x.comments.length === 1, 10_000);
    assert.equal(v.comments[0].line, 20);
    assert.equal(v.comments[0].text, "Usa 1234 aqui");
    await sleep(800);
    shot("t69-comment.png");
  });

  await step("a linha segue o texto e o envio limpa os comentários", async () => {
    const file = entry(await view(), "soma.ts").file;
    await call("addDiffComment", { file, line: 5, text: "Responde só com\na palavra COMENTARIO" });
    let v = await view();
    assert.equal(v.comments.length, 2);
    const doc = vscode.workspace.textDocuments.find((d) => d.uri.scheme === "file" && /soma\.ts$/.test(d.uri.fsPath));
    const edit = new vscode.WorkspaceEdit();
    edit.insert(doc.uri, new vscode.Position(0, 0), "// a\n// b\n");
    await vscode.workspace.applyEdit(edit);
    await sleep(1000);
    v = await view();
    assert.equal(v.comments.find((c) => /soma/.test(c.file)).line, 7, "a linha não seguiu o texto");
    // Two clicks in a row: one prompt only.
    await Promise.all([post({ type: "sendDiffComments" }), post({ type: "sendDiffComments" })]);
    await poll("limpos", view, (x) => x.comments.length === 0, 20_000);
    await idle();
    const sent = (await call("state")).history.filter((m) => m.role === "user" && m.text.includes("Comentários às alterações:"));
    assert.equal(sent.length, 1);
    assert.match(sent[0].text, /principal\.ts:20 — Usa 1234 aqui/);
    assert.match(sent[0].text, /tests\/soma\.ts:7 — Responde só com\\n {2}a palavra COMENTARIO/);
    await doc.save();
  });

  await step("manter deita fora os comentários; ficheiro alterado depois fica de fora", async () => {
    const files = (await view()).files;
    const main = entry({ files }, "principal.ts").file;
    await call("addDiffComment", { file: main, line: 3, text: "vai cair" });
    assert.equal((await view()).comments.length, 1);
    await post({ type: "keepFileChange", file: main });
    const v = await view();
    assert.equal(v.comments.length, 0);
    assert.equal(entry(v, "principal.ts"), undefined);
    await closeAll();
    fs.writeFileSync(at("tests/soma.ts"), "// outra coisa\n");
    await sleep(1000);
    await post({ type: "viewAllChanges" });
    await sleep(3000);
    shot("t69-left-out.png");
  });

  assert.deepEqual(failures, [], `passos falhados: ${failures.join(", ")}`);
  console.log(`[integration] PASS changes-suite, capturas em ${SHOTS}`);
}

module.exports = { run };
