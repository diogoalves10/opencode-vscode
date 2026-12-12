"use strict";
/**
 * Lifecycle hooks (T62), run INSIDE the test VS Code against a real model:
 *   harness/integration.sh hooks-suite.js <shots-dir>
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
const send = (text) => post({ type: "send", text, modelID: MODEL, agent: "build" });
const notices = async () => JSON.stringify(await call("notices"));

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
    if (await test(state)) return state;
    await sleep(500);
  }
  throw new Error(`timeout: ${what}; busy=${state.busy} queue=${state.queue.length} pending=${JSON.stringify(state.permissions)} notices=${await notices()}`);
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
  }
  await post({ type: "abort" });
  await sleep(2000);
  await post({ type: "newSession" });
  await sleep(3000);
}

async function run() {
  assert.ok(MODEL && SHOTS, "OPENCODE_INT_MODEL e OPENCODE_INT_SHOTS são obrigatórias");
  const ws = process.env.OPENCODE_INT_WORKSPACE;
  const settings = path.join(ws, ".vscode", "settings.json");
  const current = JSON.parse(fs.readFileSync(settings, "utf8"));
  fs.writeFileSync(settings, JSON.stringify({ ...current, "opencodeChat.models": [{ label: "teste", modelID: MODEL }] }));
  const cfgFile = path.join(ws, "opencode.json");
  const cfg = fs.existsSync(cfgFile) ? JSON.parse(fs.readFileSync(cfgFile, "utf8")) : {};
  fs.writeFileSync(cfgFile, JSON.stringify({ ...cfg, permission: { bash: "ask", edit: "ask" } }, null, 2));
  const seen = path.join(ws, "seen.log");
  const script = path.join(ws, "hook.js");
  // One script for every event: logs its payload and behaves as its first argument says.
  fs.writeFileSync(script, `
const fs = require("fs"); let s = "";
process.stdin.on("data", (d) => (s += d)).on("end", () => {
  const p = JSON.parse(s); const mode = process.argv[2];
  fs.appendFileSync(${JSON.stringify(seen)}, JSON.stringify({ mode, ...p }) + "\\n");
  if (mode === "allow") console.log('{"decision":"allow","reason":"teste"}');
  else if (mode === "deny") console.log('{"decision":"deny","reason":"RAZAO-NEGADA"}');
  else if (mode === "bad") console.log("allow");
  else if (mode === "block") { if (p.prompt.includes("BLOQUEIA")) { console.error("PROMPT-BLOQUEADO"); process.exit(2); } console.log("The secret word is GIRAFA."); }
  else if (mode === "start") console.log("The project code name is LONTRA.");
  else if (mode === "warn") { console.error("linha um"); console.error("AVISO-FORMATADOR"); process.exit(1); }
  else if (mode === "stop") { console.error("Reply only with the word CONTINUED."); process.exit(2); }
});
`);
  const log = () => (fs.existsSync(seen) ? fs.readFileSync(seen, "utf8").trim().split("\n").map((l) => JSON.parse(l)) : []);
  const hook = (mode, matcher) => [{ ...(matcher ? { matcher } : {}), command: `node "${script}" ${mode}` }];
  const hooksFile = path.join(ws, ".opencode", "chat-hooks.json");
  const write = async (config, approve = true) => {
    fs.mkdirSync(path.dirname(hooksFile), { recursive: true });
    fs.writeFileSync(hooksFile, JSON.stringify(config));
    fs.rmSync(seen, { force: true });
    await sleep(800);
    if (approve) await call("approveHooks");
  };
  await sleep(1500);
  const ext = vscode.extensions.all.find((e) => e.packageJSON && e.packageJSON.name === "opencode-chat");
  await ext.activate();
  await call("ensureServer");
  await vscode.commands.executeCommand("opencodeChat.view.focus");
  await sleep(4000);
  const bash = (word) => `Run exactly this shell command once: node -e "console.log('${word}')" . Then reply with its output only.`;

  await step("hooks por aprovar não correm", async () => {
    await write({ PreToolUse: hook("allow", "bash"), UserPromptSubmit: hook("block") }, false);
    await send(bash("um"));
    const s = await until("cartão", (x) => x.permissions.length > 0);
    assert.equal(s.permissions[0].type, "bash");
    assert.deepEqual(log(), []);
    shot("t62-unapproved.png");
  });

  await step("PreToolUse allow responde ao cartão", async () => {
    await write({ PreToolUse: hook("allow", "Bash|edit") });
    await send(bash("dois"));
    const s = await until("acabar", (x) => settled(x) && log().length > 0);
    assert.ok(count(s, "assistant", "dois") >= 1);
    assert.equal(s.permissions.length, 0);
    const p = log()[0];
    assert.equal(p.hook_event_name, "PreToolUse");
    assert.equal(p.tool_name, "bash");
    assert.ok(JSON.stringify(p.tool_input).includes("dois"), JSON.stringify(p));
  });

  await step("PreToolUse deny recusa e mostra a razão", async () => {
    await write({ PreToolUse: hook("deny", "edit") });
    await send("Create the file negado.txt with the content x. Use the write tool.");
    await until("recusa", async () => (await notices()).includes("RAZAO-NEGADA"));
    await until("acabar", settled);
    assert.equal(fs.existsSync(path.join(ws, "negado.txt")), false);
    shot("t62-deny.png");
  });

  await step("resposta inválida mostra o cartão", async () => {
    await write({ PreToolUse: hook("bad", "bash") });
    await send(bash("tres"));
    await until("cartão", (x) => x.permissions.length > 0 && log().length > 0);
    shot("t62-invalid.png");
  });

  await step("UserPromptSubmit bloqueia sem perder o texto e junta contexto", async () => {
    await write({ UserPromptSubmit: hook("block"), SessionStart: hook("start") });
    await send("BLOQUEIA isto");
    await sleep(4000);
    let s = await call("state");
    assert.equal(s.busy, false);
    assert.equal(s.history.length, 0, "a mensagem bloqueada foi enviada");
    assert.ok((await notices()).includes("PROMPT-BLOQUEADO"), await notices());
    shot("t62-blocked.png");
    await send("What are the secret word and the project code name? Reply with the two words only.");
    s = await until("resposta", (x) => settled(x) && x.history.some((m) => m.role === "assistant"));
    assert.ok(count(s, "assistant", "GIRAFA") >= 1, "sem contexto do UserPromptSubmit");
    assert.ok(count(s, "assistant", "LONTRA") >= 1, "sem contexto do SessionStart");
    await send("Reply only with ok.");
    await until("segunda", (x) => settled(x) && x.history.filter((m) => m.role === "assistant").length >= 2);
    assert.equal(log().filter((p) => p.hook_event_name === "SessionStart").length, 1);
    shot("t62-context.png");
  });

  await step("PostToolUse avisa uma vez", async () => {
    await write({ PreToolUse: hook("allow", "bash"), PostToolUse: hook("warn", "bash") });
    await send(bash("quatro"));
    await until("acabar", (x) => settled(x) && log().some((p) => p.hook_event_name === "PostToolUse"));
    await sleep(1500);
    const text = await notices();
    assert.ok(text.includes("AVISO-FORMATADOR"), text);
    assert.equal(log().filter((p) => p.hook_event_name === "PostToolUse").length, 1);
    shot("t62-post.png");
  });

  await step("Stop continua no máximo três vezes", async () => {
    await write({ Stop: hook("stop") });
    await send("Reply only with ok.");
    const s = await until("parar", (x) => settled(x) && log().length >= 4, 180_000);
    await sleep(6000);
    assert.equal((await call("state")).busy, false);
    assert.equal(log().length, 4, "1 volta do utilizador + 3 do hook");
    assert.equal(count(s, "assistant", "CONTINUED") >= 3, true);
    shot("t62-stop.png");
  });

  await step("Stop não corre depois de abortar", async () => {
    await write({ Stop: hook("stop") });
    await send("Write the integers from 1 to 400 in words, one per line. No tools.");
    await until("a trabalhar", (s) => s.busy);
    await sleep(4000);
    await post({ type: "abort" });
    await until("parar", settled);
    await sleep(5000);
    assert.deepEqual(log(), []);
    assert.equal((await call("state")).busy, false);
  });

  assert.deepEqual(failures, [], "passos falhados");
  console.log("[integration] PASS hooks-suite, capturas em " + SHOTS);
}

module.exports = { run };
