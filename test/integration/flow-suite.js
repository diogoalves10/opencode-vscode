"use strict";
/**
 * Queue delivery, plan review and context mentions (T55, T56, T58), run INSIDE
 * the test VS Code against a real model:
 *   OPENCODE_INT_SUITE=flow-suite.js OPENCODE_INT_SHOTS=<dir> npm run test:integration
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
const send = (text, delivery) => post({ type: "send", text, modelID: MODEL, agent: "build", ...(delivery ? { delivery } : {}) });

function shot(name) {
  const args = ["-NoProfile", "-STA", "-ExecutionPolicy", "Bypass", "-File", path.join(__dirname, "window.ps1"), "-Action", "screenshot", "-Out", path.join(SHOTS, name)];
  const out = execFileSync("powershell.exe", args, { encoding: "utf8", windowsHide: true }).trim();
  assert.equal(out, "OK", out);
}

async function until(what, test, timeoutMs = 120_000) {
  const end = Date.now() + timeoutMs;
  let state;
  while (Date.now() < end) {
    state = await call("state");
    if (test(state)) return state;
    await sleep(500);
  }
  throw new Error(`timeout: ${what}; busy=${state.busy} paused=${state.paused} queue=${state.queue.length} mode=${state.mode} plan=${state.plan}`);
}
const settled = (s) => !s.busy && s.queue.length === 0;
const count = (s, role, text) => s.history.filter((m) => m.role === role && m.text.includes(text)).length;

const failures = [];
async function step(name, fn) {
  try {
    await fn();
    console.log(`[integration] PASS ${name}`);
  } catch (err) {
    failures.push(name);
    console.error(`[integration] FAIL ${name}: ${(err && err.stack) || err}`);
    await post({ type: "abort" });
    await sleep(3000);
  }
}

const LONG = "Write the integers from 1 to 400 in words, one per line. No tools.";

async function run() {
  assert.ok(MODEL && SHOTS, "OPENCODE_INT_MODEL e OPENCODE_INT_SHOTS são obrigatórias");
  const ws = process.env.OPENCODE_INT_WORKSPACE;
  const settings = path.join(ws, ".vscode", "settings.json");
  const current = JSON.parse(fs.readFileSync(settings, "utf8"));
  fs.writeFileSync(settings, JSON.stringify({ ...current, "opencodeChat.models": [{ label: "teste", modelID: MODEL }] }));
  fs.mkdirSync(path.join(ws, "pasta"), { recursive: true });
  fs.writeFileSync(path.join(ws, "pasta", "um.ts"), "export function zebraUm() {\n  return 1\n}\nexport function zebraDois() {\n  return 2\n}\n");
  fs.writeFileSync(path.join(ws, "pasta", "Makefile"), "all:\n\techo ok\n");
  fs.writeFileSync(path.join(ws, "pasta", "grande.txt"), "x".repeat(300 * 1024));
  await sleep(1500);
  const ext = vscode.extensions.all.find((e) => e.packageJSON && e.packageJSON.name === "opencode-chat");
  await ext.activate();
  await call("ensureServer");
  await vscode.commands.executeCommand("opencodeChat.view.focus");
  await sleep(4000);

  await step("parar e enviar entrega já e a fila segue depois", async () => {
    await send(LONG);
    await until("a trabalhar", (s) => s.busy);
    await sleep(4000);
    // "Forget the list": without it the model sometimes resumes the stopped
    // answer (1 to 400) instead of replying to the message.
    await send("Forget the list of integers. Reply only with the word QUEUED.");
    assert.equal((await call("state")).queue.length, 1);
    await send("Forget the list of integers. Reply only with the word URGENT.", "stopAndSend");
    shot("w3-stop-and-send.png");
    const s = await until("fila vazia", settled);
    assert.equal(s.paused, false);
    const order = s.history.filter((m) => m.role === "user").map((m) => (m.text.includes("URGENT") ? "U" : m.text.includes("QUEUED") ? "Q" : "L"));
    assert.deepEqual(order, ["L", "U", "Q"]);
    const roles = s.history.map((m) => m.role).join(",");
    assert.equal(roles, "user,assistant,user,assistant,user,assistant", "uma resposta por mensagem, por ordem");
    assert.equal(count(s, "assistant", "URGENT") >= 1 && count(s, "assistant", "QUEUED") >= 1, true, `respostas em falta: ${JSON.stringify(s.history.filter((m) => m.role === "assistant").map((m) => String(m.text).slice(-200)))}`);
  });

  await step("orientar a meio da volta", async () => {
    await send("Run the shell command `node -e \"setTimeout(()=>console.log(1),6000)\"` once, then reply only with the word STEP.");
    await until("a trabalhar", (s) => s.busy);
    await sleep(3000);
    await send("Also reply with the word STEERED.", "steer");
    const s0 = await call("state");
    assert.equal(s0.queue.length, 0);
    const s = await until("acabar", settled);
    assert.ok(count(s, "assistant", "STEERED") >= 1, "sem resposta ao steer");
  });

  await step("editar em fila devolve texto e todos os chips", async () => {
    await send(LONG);
    await until("a trabalhar", (s) => s.busy);
    await post({ type: "addMentionChip", item: { kind: "folder", label: "pasta/", value: "pasta/" } });
    await post({ type: "addMentionChip", item: { kind: "symbol", label: "zebraDois", value: "pasta/um.ts", symbol: "zebraDois", line: 4 } });
    const before = (await call("state")).chips;
    assert.equal(before.length, 2, JSON.stringify(before));
    assert.equal(before[0].parts, 3, "pasta: manifesto + 2 ficheiros pequenos " + JSON.stringify(before));
    await send("Depois disto");
    const queued = await call("state");
    assert.equal(queued.chips.length, 0);
    await post({ type: "editQueued", id: queued.queue[0] });
    const after = await call("state");
    assert.deepEqual(after.chips, before);
    assert.equal(after.queue.length, 0);
    shot("w3-edit-queued.png");
    await post({ type: "abort" });
    await until("parar", settled);
    await post({ type: "addMentionChip", item: { kind: "symbol", label: "x", value: "../fora.ts", symbol: "x", line: 1 } });
    assert.equal((await call("state")).chips.length, 2, "símbolo fora do projeto foi anexado");
    await post({ type: "newSession" });
    await sleep(3000);
  });

  await step("procura de símbolos e saída do terminal", async () => {
    await vscode.window.showTextDocument(vscode.Uri.file(path.join(ws, "pasta", "um.ts")));
    await sleep(6000);
    const found = await vscode.commands.executeCommand("vscode.executeWorkspaceSymbolProvider", "zebra");
    assert.ok(found.length >= 2, `símbolos: ${found.length}`);
    await post({ type: "mentionQuery", query: "zebra" });
    const term = vscode.window.createTerminal({ name: "longo", shellPath: "powershell.exe" });
    term.show(true);
    for (let i = 0; i < 40 && !term.shellIntegration; i++) await sleep(500);
    assert.ok(term.shellIntegration, "sem integração de shell");
    // Ainda a correr quando se anexa: a saída tem de já lá estar.
    term.shellIntegration.executeCommand("1..60 | % { \"linha $_\"; Start-Sleep -Milliseconds 500 }");
    await sleep(5000);
    const s = await call("state");
    assert.ok(s.terminals.some((t) => t.some((l) => l.includes("linha 3"))), JSON.stringify(s.terminals).slice(0, 400));
    term.dispose();
  });

  await step("plano: rever, editar e implementar", async () => {
    await post({ type: "setMode", mode: "acceptEdits" });
    const mode0 = (await call("state")).mode;
    await post({ type: "setMode", mode: "plan" });
    assert.equal((await call("state")).mode, "plan");
    await post({ type: "send", text: "Plan in two short bullet points how to create a file called plano.txt in the project root folder (not in a subfolder). Do not use tools. Do not ask questions.", modelID: MODEL, agent: "plan" });
    const s = await until("barra do plano", (x) => !x.busy && x.plan);
    await post({ type: "openPlanReview", messageID: s.plan });
    await sleep(1500);
    const docs = () => vscode.workspace.textDocuments.filter((d) => d.isUntitled && /plan-/.test(d.uri.path));
    assert.equal(docs().length, 1);
    const edit = new vscode.WorkspaceEdit();
    edit.insert(docs()[0].uri, docs()[0].lineAt(docs()[0].lineCount - 1).range.end, "\n- The file content must be exactly ZEBRA-EDITED.\n");
    await vscode.workspace.applyEdit(edit);
    await post({ type: "openPlanReview", messageID: s.plan });
    assert.equal(docs().length, 1, "reabrir duplicou o documento");
    assert.equal(vscode.window.visibleTextEditors.filter((e) => e.document === docs()[0]).length, 1, "duas colunas");
    assert.ok(docs()[0].getText().includes("ZEBRA-EDITED"));
    shot("w3-plan.png");
    void post({ type: "implementPlan", messageID: s.plan, modelID: MODEL, agent: "build" });
    const s2 = await until("prompt de implementação", (x) => count(x, "user", "ZEBRA-EDITED") === 1, 30_000);
    assert.equal(s2.mode, mode0);
    await until("acabar", settled);
    assert.equal(fs.readFileSync(path.join(ws, "plano.txt"), "utf8").trim(), "ZEBRA-EDITED");
  });

  assert.deepEqual(failures, [], "passos falhados");
  console.log("[integration] PASS flow-suite, capturas em " + SHOTS);
}

module.exports = { run };
