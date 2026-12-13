"use strict";
/**
 * Auto mode and project permission rules (T65), run INSIDE the test VS Code against a real model:
 *   harness/integration.sh automode-suite.js <shots-dir>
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
// The notices of the conversation stay across sessions: each step looks only at its own.
let seen = 0;
const notices = async () => JSON.stringify((await call("notices")).slice(seen));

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
  seen = (await call("notices")).length;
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
  const permission = { bash: { "*": "ask", "git push *": "deny" }, edit: "ask" };
  fs.writeFileSync(cfgFile, JSON.stringify({ ...cfg, permission }, null, 2));
  await sleep(1500);
  const ext = vscode.extensions.all.find((e) => e.packageJSON && e.packageJSON.name === "opencode-chat");
  await ext.activate();
  await call("ensureServer");
  await vscode.commands.executeCommand("opencodeChat.view.focus");
  await sleep(4000);

  const bash = (cmd) => `Run exactly this shell command once: ${cmd} . Then reply with its output only.`;
  const allow = '{"decision":"allow","reason":"MOTIVO-TESTE"}';
  const ask = '{"decision":"ask","reason":"DUVIDA-TESTE"}';
  const mode = async (m) => {
    await post({ type: "setMode", mode: m });
    await until(`modo ${m}`, (s) => s.mode === m, 5000);
  };
  // `state` lists the raw server sessions; the judge has 30 s at most and is deleted after that.
  const noJudgeLeft = () => until("apagar a sessão do classificador", (x) => !x.sessions.some((y) => y.title.includes("[auto]")), 40_000);

  await step("allow do classificador aprova uma vez e avisa", async () => {
    await mode("auto");
    await call("classifierAnswer", { text: allow });
    await send(bash("git --version"));
    const s = await until("acabar", (x) => settled(x) && count(x, "assistant", "git version") >= 1);
    assert.equal(s.permissions.length, 0);
    const text = await notices();
    assert.ok(text.includes("Permitido automaticamente") && text.includes("MOTIVO-TESTE"), text);
    shot("t65-allow.png");
  });

  await step("ask do classificador mostra o cartão com o motivo", async () => {
    await mode("auto");
    await call("classifierAnswer", { text: ask });
    await send(bash("git --version"));
    await until("cartão", async (x) => x.permissions.length > 0 && (await notices()).includes("DUVIDA-TESTE"));
    await sleep(800);
    shot("t65-ask.png");
  });

  await step("a lista de recusa ganha ao classificador", async () => {
    await mode("auto");
    await call("classifierAnswer", { text: allow });
    fs.mkdirSync(path.join(ws, "alvo"), { recursive: true });
    fs.writeFileSync(path.join(ws, "alvo", "fica.txt"), "x");
    await send("Use the bash tool to run exactly this command once: rm -rf alvo");
    await until("cartão", async (x) => x.permissions.length > 0 && (await notices()).includes("pergunta"));
    await sleep(3000);
    const s = await call("state");
    assert.equal(s.permissions.length, 1);
    assert.ok(fs.existsSync(path.join(ws, "alvo", "fica.txt")), "apagou sem perguntar");
    assert.ok(!(await notices()).includes("Permitido automaticamente"), await notices());
    shot("t65-deny-list.png");
  });

  await step("editar um ficheiro normal passa, AGENTS.md pergunta", async () => {
    await mode("auto");
    await call("classifierAnswer", { text: allow });
    await send("Create the file normal.txt with the content x. Use the write tool.");
    await until("ficheiro", (x) => settled(x) && fs.existsSync(path.join(ws, "normal.txt")));
    const before = fs.existsSync(path.join(ws, "AGENTS.md")) ? fs.readFileSync(path.join(ws, "AGENTS.md"), "utf8") : undefined;
    await send("Create (or overwrite) the file AGENTS.md with the content x. Use the write tool.");
    await until("cartão", (x) => x.permissions.length > 0);
    await sleep(3000);
    assert.equal((await call("state")).permissions.length, 1);
    const after = fs.existsSync(path.join(ws, "AGENTS.md")) ? fs.readFileSync(path.join(ws, "AGENTS.md"), "utf8") : undefined;
    assert.equal(after, before);
  });

  await step("entrar em auto não aprova o que já está no ecrã", async () => {
    await mode("ask");
    await call("classifierAnswer", { text: allow });
    await send(bash("git --version"));
    await until("cartão", (x) => x.permissions.length > 0);
    await mode("auto");
    await sleep(4000);
    assert.equal((await call("state")).permissions.length, 1);
  });

  await step("classificador real: decide, sem sessões esquecidas", async () => {
    await mode("auto");
    await call("classifierAnswer", {});
    await send(bash("git --version"));
    await until("veredicto", async () => /Permitido automaticamente|pergunta/.test(await notices()), 90_000);
    await sleep(3000);
    console.log(`[integration] veredicto real: ${await notices()}`);
    await noJudgeLeft();
    shot("t65-real.png");
  });

  await step("Parar durante o classificador real nunca aprova", async () => {
    await mode("auto");
    await send(bash("git --version"));
    await until("pedido", (x) => x.permissions.length > 0);
    await post({ type: "abort" });
    await until("parar", settled);
    await sleep(8000);
    assert.ok(!(await notices()).includes("Permitido automaticamente"), await notices());
    await noJudgeLeft();
  });

  await step("Sempre neste projeto: cancelar não muda nada, confirmar escreve", async () => {
    await mode("ask");
    const before = fs.readFileSync(cfgFile, "utf8");
    await send(bash("git --version"));
    let s = await until("cartão", (x) => x.permissions.length > 0);
    await sleep(800);
    shot("t65-card.png");
    const reply = { type: "permissionAlwaysProject", permissionID: s.permissions[0].id, sessionID: s.sessionID };
    await call("modalAnswers", ["Cancelar"]);
    await post(reply);
    await sleep(1500);
    assert.equal(fs.readFileSync(cfgFile, "utf8"), before);
    assert.equal((await call("state")).permissions.length, 1, "o cartão devia continuar activo");
    await call("modalAnswers", ["Guardar e permitir sempre"]);
    await post(reply);
    s = await until("acabar", (x) => settled(x) && count(x, "assistant", "git version") >= 1);
    const saved = JSON.parse(fs.readFileSync(cfgFile, "utf8")).permission;
    console.log(`[integration] regras: ${JSON.stringify(saved)}`);
    assert.equal(saved.bash["git push *"], "deny");
    assert.ok(Object.entries(saved.bash).some(([k, v]) => v === "allow" && k.startsWith("git")), JSON.stringify(saved));
    assert.equal(Object.values(saved.bash).pop(), "allow", "a regra nova tem de ser a última");
  });

  await step("/permissions abre o editor", async () => {
    await post({ type: "slash", name: "permissions", args: "", modelID: MODEL, agent: "build" });
    await sleep(2500);
    const s = await call("state");
    shot("t65-rules.png");
    assert.equal(s.history.length, 0, "o comando não pode ir para o modelo");
    await vscode.commands.executeCommand("workbench.action.closeQuickOpen");
  });

  assert.deepEqual(failures, [], "passos falhados");
  console.log("[integration] PASS automode-suite, capturas em " + SHOTS);
}

module.exports = { run };
