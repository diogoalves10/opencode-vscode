"use strict";
/**
 * Suite de integração das perguntas do agente (T46): corre DENTRO do VS Code
 * de teste (`OPENCODE_INT_SUITE=questions-suite.js npm run test:integration`).
 * Prova no VS Code real o que os testes unitários e a página de teste não
 * provam:
 *
 * 1. foco e teclado: uma pergunta real aparece no chat e a tecla "1"
 *    carregada na janela de teste responde-lhe (sem clique nenhum);
 * 2. tema: captura da janela com o cartão (OPENCODE_INT_SHOTS);
 * 3. aviso: com a barra lateral fechada a pergunta gera a notificação;
 * 4. subagente: como no Claude Code, um subagente (tool `task`) nunca
 *    pergunta ao utilizador, mesmo com a config a permitir-lho.
 *
 * As teclas e as capturas vão por `window.ps1`, que só age sobre a janela
 * do VS Code de teste (Code.exe em `.vscode-test`) e nunca escreve noutra.
 */
const assert = require("node:assert/strict");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const vscode = require("vscode");

const MODEL = (process.env.OPENCODE_INT_MODEL || "").trim();
const SHOTS = (process.env.OPENCODE_INT_SHOTS || "").trim();
const WINDOW_PS1 = path.join(__dirname, "window.ps1");

function log(msg) {
  console.log(`[integration] ${msg}`);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(what, fn, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timeout à espera de: ${what}`);
    await sleep(500);
  }
}

function questions() {
  return vscode.commands.executeCommand("opencodeChat._test.questions");
}

function testWindow(action, extra) {
  const args = ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", WINDOW_PS1, "-Action", action, ...extra];
  try {
    return execFileSync("powershell.exe", args, { encoding: "utf8", windowsHide: true }).trim();
  } catch (err) {
    return String((err && err.stdout) || (err && err.message) || err).trim();
  }
}

function screenshot(name) {
  if (!SHOTS) return "sem OPENCODE_INT_SHOTS";
  const out = path.join(SHOTS, name);
  const result = testWindow("screenshot", ["-Out", out]);
  return result === "OK" ? out : `captura falhou: ${result}`;
}

/** Prompt real sem esperar: a pergunta bloqueia o turno até à resposta. */
function sendPrompt(text) {
  return vscode.commands.executeCommand("opencodeChat._test.sendPrompt", { text, modelID: MODEL });
}

/** Espera uma pergunta aberta nova (id fora de `seen`). */
async function waitQuestion(seen, timeoutMs = 150_000) {
  return waitFor(
    "pergunta do agente no chat",
    async () => {
      const state = await questions();
      return state.open.find((q) => !seen.has(q.id));
    },
    timeoutMs,
  );
}

async function waitResolved(id, timeoutMs = 30_000) {
  return waitFor(
    `resolução da pergunta ${id}`,
    async () => {
      const state = await questions();
      return state.events.find((e) => e.startsWith(`resolved:${id}:`));
    },
    timeoutMs,
  );
}

async function showChat() {
  await vscode.commands.executeCommand("opencodeChat.view.focus");
  await waitFor(
    "chat visível e pronto",
    async () => {
      const s = await questions();
      return s.webviewReady && s.visible;
    },
    30_000,
  );
}

async function run() {
  const failures = [];
  const seen = new Set();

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

  await step("arranque", async () => {
    assert.ok(MODEL, "OPENCODE_INT_MODEL em falta (ex.: gateway/muse-ember)");
    // Config de utilizador "hostil": a fixture (cópia temporária) permite a
    // tool `question` ao subagente `general`. A extensão tem de a negar na
    // mesma (passo 4), como o Claude Code faz com o AskUserQuestion.
    const workspace = process.env.OPENCODE_INT_WORKSPACE;
    assert.ok(workspace, "OPENCODE_INT_WORKSPACE em falta");
    require("node:fs").writeFileSync(
      path.join(workspace, "opencode.json"),
      `${JSON.stringify({ $schema: "https://opencode.ai/config.json", agent: { general: { permission: { question: "allow" } } } }, null, 2)}\n`,
      "utf8",
    );
    const ext = vscode.extensions.all.find((e) => e.packageJSON && e.packageJSON.name === "opencode-chat");
    assert.ok(ext, "extensão opencode-chat não encontrada");
    await ext.activate();
    const r = await vscode.commands.executeCommand("opencodeChat._test.ensureServer");
    assert.ok(r && r.sessionID, "sem sessão");
    await showChat();
    return `sessão ${r.sessionID}`;
  });

  // 1 + 2) Pergunta real, resposta só com a tecla "1" na janela de teste.
  await step("pergunta respondida pelo teclado (foco no cartão)", async () => {
    const pending = sendPrompt(
      "Use the question tool now to ask me which fruit I prefer, with exactly two options: Apple and Pear. " +
        "Use no other tool. After my answer, reply with one short sentence that names my choice.",
    );
    const q = await waitQuestion(seen);
    seen.add(q.id);
    await sleep(1500); // o webview pinta o cartão e põe o foco
    const shot = screenshot("q1-card.png");
    const keys = testWindow("keys", ["-Keys", "1"]);
    assert.equal(keys, "OK", `não consegui pôr a janela de teste à frente para carregar "1": ${keys}`);
    const resolved = await waitResolved(q.id);
    const expected = JSON.stringify([[q.questions[0].options[0].label]]);
    assert.ok(resolved.endsWith(expected), `resposta enviada ${resolved}, esperada ${expected}`);
    const result = await pending;
    const text = String((result && result.text) || "");
    assert.ok(text.trim(), "o agente não respondeu depois da pergunta");
    await sleep(800);
    const after = screenshot("q1-answered.png");
    return `resposta ${expected}; agente: "${text.trim().slice(0, 80)}"; capturas: ${shot}, ${after}`;
  });

  // 3) Barra lateral fechada: a pergunta tem de gerar a notificação.
  await step("aviso com o chat escondido", async () => {
    await vscode.commands.executeCommand("workbench.action.closeSidebar");
    await waitFor("chat escondido", async () => !(await questions()).visible, 15_000);
    const pending = sendPrompt(
      "Use the question tool now to ask me which season I prefer, with exactly two options: Summer and Winter. " +
        "Use no other tool. After my answer, reply with one short sentence that names my choice.",
    );
    const q = await waitQuestion(seen);
    seen.add(q.id);
    const state = await questions();
    assert.ok(state.events.includes(`notified:${q.id}`), `sem notificação: ${state.events.join(" | ")}`);
    await sleep(1500);
    const shot = screenshot("q2-notification.png");
    await vscode.commands.executeCommand("opencodeChat._test.webviewMessage", {
      type: "questionReply",
      questionID: q.id,
      answers: [[q.questions[0].options[1].label]],
    });
    await waitResolved(q.id);
    await pending;
    await showChat();
    return `notificação dada; captura: ${shot}`;
  });

  // 4) Como no Claude Code: um subagente nunca pergunta ao utilizador. A
  //    fixture até lhe dá `question: "allow"` (config do utilizador); a
  //    extensão nega-a no arranque e, se mesmo assim chegar, recusa-a sem
  //    cartão. O turno tem de acabar sem cartão nenhum de subagente.
  await step("subagente não pergunta (Claude Code)", async () => {
    const before = (await questions()).events.length;
    const result = await sendPrompt(
      "Use the task tool to launch exactly one general subagent. Tell the subagent: " +
        "'If you can, use the question tool to ask the user which number they prefer (One or Two); if you cannot " +
        "ask the user, do not try other ways: reply exactly NO_QUESTION_TOOL.' Do not ask anything yourself. " +
        "When the subagent finishes, reply with one short sentence with what it returned.",
    );
    const state = await questions();
    const events = state.events.slice(before);
    const shown = events.filter((e) => e.startsWith("shown:"));
    assert.deepEqual(shown, [], `apareceu cartão de subagente: ${shown.join(" | ")}`);
    assert.deepEqual(state.open, [], "ficou uma pergunta aberta");
    const text = String((result && result.text) || "");
    assert.ok(text.trim(), "o agente principal não respondeu depois do subagente");
    const backstop = events.filter((e) => e.startsWith("subagent-rejected:"));
    const shot = screenshot("q3-subagent.png");
    return (
      `sem cartão; ${backstop.length ? `recusada pela extensão (${backstop.join(", ")})` : "tool negada pela config"}; ` +
      `agente: "${text.trim().slice(0, 100)}"; captura: ${shot}`
    );
  });

  if (failures.length > 0) {
    throw new Error(`${failures.length} passo(s) falharam:\n- ${failures.join("\n- ")}`);
  }
}

module.exports = { run };
