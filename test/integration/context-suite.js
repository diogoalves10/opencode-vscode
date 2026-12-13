"use strict";
/**
 * Memory, path-scoped rules, output styles and status line (T66, T70), run
 * INSIDE the test VS Code against a real model:
 *   harness/integration.sh context-suite.js <shots-dir>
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
const send = (text, delivery) => post({ type: "send", text, modelID: MODEL, agent: "build", ...(delivery ? { delivery } : {}) });
const slash = (name, args = "") => post({ type: "slash", name, args, modelID: MODEL, agent: "build" });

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

async function until(what, test, timeoutMs = 120_000) {
  const end = Date.now() + timeoutMs;
  let state;
  while (Date.now() < end) {
    state = await call("state");
    if (test(state)) return state;
    await sleep(400);
  }
  const { history, terminals, ...rest } = state;
  throw new Error(`timeout: ${what}; ${JSON.stringify(rest)}; messages=${history.length}`);
}
const settled = (s) => !s.busy && s.queue.length === 0;
const lastAnswer = (s) => (s.history.filter((m) => m.role === "assistant").pop() || { text: "" }).text;

async function ask(text) {
  const before = (await call("state")).history.length;
  await send(text);
  return until(`resposta a ${text.slice(0, 40)}`, (s) => settled(s) && s.history.length >= before + 2 && s.history[s.history.length - 1].role === "assistant");
}
async function newSession() {
  await slash("new");
  await sleep(2500);
}
/** Starts an action that waits for a dialog, without waiting for its end. */
function start(promise) {
  let done = false;
  const p = promise.then(() => (done = true), (err) => { done = true; throw err; });
  p.catch(() => undefined);
  return { finished: () => done, promise: p };
}
const keys = (text) => testWindow("keys", ["-Keys", text]);
const accept = () => exec("workbench.action.acceptSelectedQuickOpenItem");
const cancel = () => exec("workbench.action.closeQuickOpen");

const failures = [];
const ONLY = (process.env.OPENCODE_INT_STEP || "").trim();
async function step(name, fn) {
  if (ONLY && !ONLY.split(",").some((part) => name.includes(part))) return;
  try {
    await fn();
    console.log(`[integration] PASS ${name}`);
  } catch (err) {
    failures.push(name);
    console.error(`[integration] FAIL ${name}: ${(err && err.stack) || err}`);
    await cancel();
    await post({ type: "abort" });
    await sleep(2500);
  }
}

async function run() {
  assert.ok(MODEL && SHOTS, "OPENCODE_INT_MODEL e OPENCODE_INT_SHOTS são obrigatórias");
  const ws = process.env.OPENCODE_INT_WORKSPACE;
  const file = (...p) => path.join(ws, ...p);
  const read = (...p) => fs.readFileSync(file(...p), "utf8");
  const write = (text, ...p) => {
    fs.mkdirSync(path.dirname(file(...p)), { recursive: true });
    fs.writeFileSync(file(...p), text);
  };
  const settings = file(".vscode", "settings.json");
  const setSettings = (extra) =>
    fs.writeFileSync(settings, JSON.stringify({ ...JSON.parse(fs.readFileSync(settings, "utf8")), ...extra }));
  setSettings({ "opencodeChat.models": [{ label: "teste", modelID: MODEL }], "window.dialogStyle": "custom", "opencodeChat.implicitContext": false });
  write("export const a = 1\n", "src", "a.ts");
  write("texto\n", "docs", "n.txt");
  write('---\npaths:\n  - "src/**/*.ts"\n---\nWhen the user asks for the rule word, the rule word is ZEBRA-RULE.\n', ".opencode", "rules", "ts.md");
  write("Always-on rule.\n", ".opencode", "rules", "sempre.md");
  write("---\nname: Formal de Teste\ndescription: estilo da suite\n---\nEnd every answer with the exact word STYLEMARK.\n", ".opencode", "styles", "formal.md");
  // The status line command proves the payload: it echoes fields of the JSON on stdin.
  const script = path.join(path.dirname(ws), "status.js");
  fs.writeFileSync(script, 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>{const p=JSON.parse(d);require("fs").appendFileSync(__dirname+"/runs.txt",d+"\\n");console.log("\\x1b[32mL "+p.git_branch+" "+(p.session_id||"-").slice(-6)+" "+p.context_percent+"%\\x1b[0m\\nsecond")})');
  const runs = () => (fs.existsSync(path.join(path.dirname(ws), "runs.txt")) ? fs.readFileSync(path.join(path.dirname(ws), "runs.txt"), "utf8").trim().split("\n") : []);
  await sleep(1500);

  const ext = vscode.extensions.all.find((e) => e.packageJSON && e.packageJSON.name === "opencode-chat");
  await ext.activate();
  await call("ensureServer");
  await exec("opencodeChat.view.focus");
  await sleep(4000);

  await step("regra com globs: só com contexto que casa, uma vez por sessão", async () => {
    let s = await ask("What is the rule word? If you were not given one, reply only NONE. Do not use tools.");
    assert.deepEqual(s.rulesSent, []);
    await newSession();
    await post({ type: "addFileChip", path: "src/a.ts" });
    s = await ask("What is the rule word? Reply only with it. Do not use tools.");
    assert.deepEqual(s.rulesSent, [".opencode/rules/ts.md"]);
    assert.ok(lastAnswer(s).includes("ZEBRA-RULE"), "o modelo não recebeu a regra: " + lastAnswer(s).slice(0, 300));
    const user = s.history.filter((m) => m.role === "user").pop().text;
    assert.ok(!user.includes("Regras:") && !user.includes("ZEBRA-RULE"), "a regra aparece na bolha: " + user);
    await newSession();
    assert.deepEqual((await call("state")).rulesSent, [], "o registo passou para a sessão nova");
    s = await ask("See src/a.ts by name only. What is the rule word? Reply only with it. Do not use tools.");
    assert.deepEqual(s.rulesSent, [".opencode/rules/ts.md"], "ficheiro escrito no texto não casou");
  });

  await step("nota rápida: cancelar não grava; gravar acrescenta e não envia", async () => {
    write("# Projeto\r\n\r\n- um", "AGENTS.md");
    const before = (await call("state")).history.length;
    let run = start(send("# nota cancelada"));
    await sleep(1500);
    shot("d-quick-memory.png");
    await cancel();
    await run.promise;
    assert.equal(read("AGENTS.md"), "# Projeto\r\n\r\n- um");
    await sleep(500);
    shot("d-quick-memory-restored.png");
    // The composer has the focus and holds the cancelled text: type the new note for real.
    // VS Code closes a QuickPick when another app takes the focus: do not touch the PC here.
    keys("^a{#} usa tabs{ENTER}".replace("{#}", "#"));
    await sleep(2000);
    shot("d-quick-memory-typed.png");
    keys("{ENTER}");
    await sleep(2000);
    shot("d-quick-memory-saved.png");
    assert.equal(read("AGENTS.md"), "# Projeto\r\n\r\n- um\r\n- usa tabs\r\n");
    assert.equal((await call("state")).history.length, before, "a nota foi enviada ao agente");
  });

  await step("nota rápida com o documento aberto e alterado", async () => {
    const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(file("AGENTS.md")));
    const editor = await vscode.window.showTextDocument(doc);
    await editor.edit((e) => e.insert(new vscode.Position(0, 0), "RASCUNHO "));
    assert.ok(doc.isDirty);
    const run = start(send("# segunda"));
    await sleep(1500);
    await accept();
    await run.promise;
    assert.equal(read("AGENTS.md"), "RASCUNHO # Projeto\r\n\r\n- um\r\n- usa tabs\r\n- segunda\r\n");
    await exec("workbench.action.closeActiveEditor");
  });

  await step("/memory: cancelar não faz mais nada", async () => {
    const run = start(slash("memory"));
    await sleep(2500);
    shot("d-memory.png");
    await cancel();
    await sleep(1500);
    assert.ok(run.finished(), "depois de cancelar ficou um diálogo aberto");
    assert.ok(!fs.existsSync(file("opencode.json")));
  });

  await step("estilo: escolha, efeito, sessão nova e ficheiro apagado", async () => {
    await newSession();
    await slash("output-style", "FORMAL de teste");
    assert.equal((await call("state")).outputStyle, "custom:formal.md");
    let s = await ask("Say hello in one short sentence. Do not use tools.");
    assert.ok(lastAnswer(s).includes("STYLEMARK"), lastAnswer(s).slice(0, 300));
    shot("d-style.png");
    await slash("output-style", "não existe");
    assert.equal((await call("state")).outputStyle, "custom:formal.md");
    const run = start(slash("output-style"));
    await sleep(1500);
    shot("d-style-picker.png");
    await cancel();
    await run.promise;
    assert.equal((await call("state")).outputStyle, "custom:formal.md", "cancelar mudou o estilo");
    fs.rmSync(file(".opencode", "styles", "formal.md"));
    s = await ask("Say goodbye in one short sentence. Do not use tools.");
    assert.equal(s.outputStyle, "default");
    await slash("output-style", "conciso");
    assert.equal((await call("state")).outputStyle, "concise");
    await newSession();
    assert.equal((await call("state")).outputStyle, "default", "o estilo passou para a sessão nova");
  });

  await step("linha de estado: payload, ANSI, uma corrida por turno, vazia esconde", async () => {
    setSettings({ "opencodeChat.statusLine.command": `node "${script}"` });
    let s = await until("linha de estado", (x) => x.statusLine.startsWith("L "), 20_000);
    const head = fs.readFileSync(file(".git", "HEAD"), "utf8").trim().replace("ref: refs/heads/", "");
    assert.ok(s.statusLine.startsWith(`L ${head} `), s.statusLine);
    assert.ok(!/[\x1b\n]|second/.test(s.statusLine));
    const before = runs().length;
    s = await ask("Reply only: ok. Do not use tools.");
    await sleep(3000);
    const made = runs().length - before;
    assert.ok(made >= 1 && made <= 2, `corridas num turno: ${made}`);
    const last = JSON.parse(runs().pop());
    assert.equal(last.model, MODEL);
    assert.equal(path.resolve(last.cwd).toLowerCase(), path.resolve(ws).toLowerCase());
    assert.ok(!/password|apikey|token/i.test(runs().pop()));
    await slash("output-style", "conciso");
    await sleep(500);
    shot("d-statusline.png");
    await newSession();
    await sleep(2000);
    const after = JSON.parse(runs().pop());
    assert.notEqual(after.session_id, last.session_id, "a sessão nova não correu a linha de estado");
    setSettings({ "opencodeChat.statusLine.command": "node -e \"setTimeout(()=>console.log('TARDE'),8000)\"" });
    await sleep(4500);
    assert.notEqual((await call("state")).statusLine, "TARDE");
    setSettings({ "opencodeChat.statusLine.command": "" });
    await until("linha escondida", (x) => x.statusLine === "", 10_000);
  });

  assert.deepEqual(failures, [], "passos falhados");
  console.log("[integration] PASS context-suite, capturas em " + SHOTS);
}

module.exports = { run };
