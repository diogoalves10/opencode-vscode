"use strict";
/**
 * Track A (T59 side questions, T63 background tasks), run INSIDE the test
 * VS Code against a real model:
 *   harness/integration.sh track-a-suite.js <shots-dir>
 */
const assert = require("node:assert/strict");
const path = require("node:path");
const fs = require("node:fs");
const net = require("node:net");
const { execFileSync } = require("node:child_process");
const vscode = require("vscode");

const MODEL = (process.env.OPENCODE_INT_MODEL || "").trim();
const SHOTS = (process.env.OPENCODE_INT_SHOTS || "").trim();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const call = (name, arg) => vscode.commands.executeCommand(`opencodeChat._test.${name}`, arg);
const post = (msg) => call("webviewMessage", msg);
const send = (text) => post({ type: "send", text, modelID: MODEL, agent: "build" });
const slash = (name, args) => post({ type: "slash", name, args, modelID: MODEL, agent: "build" });

function shot(name) {
  const args = ["-NoProfile", "-STA", "-ExecutionPolicy", "Bypass", "-File", path.join(__dirname, "window.ps1"), "-Action", "screenshot", "-Out", path.join(SHOTS, name)];
  const out = execFileSync("powershell.exe", args, { encoding: "utf8", windowsHide: true }).trim();
  assert.equal(out, "OK", out);
}

async function until(what, test, timeoutMs = 180_000) {
  const end = Date.now() + timeoutMs;
  let state;
  while (Date.now() < end) {
    state = await call("state");
    if (test(state)) return state;
    await sleep(500);
  }
  throw new Error(`timeout: ${what}; busy=${state.busy} side=${JSON.stringify(state.side || null).slice(0, 300)} tasks=${JSON.stringify(state.tasks)}`);
}
const settled = (s) => !s.busy && s.queue.length === 0;
const portOpen = (port) =>
  new Promise((resolve) => {
    const sock = net.connect({ host: "127.0.0.1", port }, () => { sock.destroy(); resolve(true); });
    sock.on("error", () => resolve(false));
  });
const userIDs = (s) => s.history.filter((m) => m.role === "user").map((m) => JSON.parse(m.text).id);
const userTexts = (s) => s.history.filter((m) => m.role === "user").map((m) => m.text);

const failures = [];
// OPENCODE_INT_STEP=<text> runs only the steps whose name contains it.
const ONLY = (process.env.OPENCODE_INT_STEP || "").trim();
async function step(name, fn) {
  if (ONLY && !name.includes(ONLY)) return;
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

const LONG = "Write the integers from 1 to 300 in words, one per line. No tools.";

async function run() {
  assert.ok(MODEL && SHOTS, "OPENCODE_INT_MODEL e OPENCODE_INT_SHOTS são obrigatórias");
  const ext = vscode.extensions.all.find((e) => e.packageJSON && e.packageJSON.name === "opencode-chat");
  await ext.activate();
  await call("ensureServer");
  await vscode.commands.executeCommand("opencodeChat.view.focus");
  await sleep(4000);

  await step("btw: pergunta lateral com o agente a trabalhar, sem tocar na sessão", async () => {
    await send("Reply only with the word READY.");
    await until("primeira volta", (s) => settled(s) && s.sessionID);
    await send(LONG);
    await until("a trabalhar", (s) => s.busy);
    await slash("btw", "What is the first line of README.md? Answer in one short line.");
    const s = await until("resposta lateral", (x) => x.side && x.side.state === "done" && x.side.text.length > 0);
    assert.ok(s.sideForkID, "sem fork");
    assert.ok(!s.side.text.includes("READY"), "o cartão mostra texto copiado da sessão principal: " + s.side.text);
    const fork = s.sessions.find((x) => x.id === s.sideForkID);
    assert.ok(fork && fork.title.startsWith("[btw]"), "fork sem marcador: " + JSON.stringify(fork));
    shot("a-btw-card.png");
    await until("volta principal acabou", settled, 300_000);
    const main = await call("state");
    assert.ok(!userTexts(main).some((t) => t.includes("README.md")), "a pergunta entrou na sessão principal");
    await post({ type: "dismissSideQuestion" });
    const after = await until("fork apagado", (x) => !x.sideForkID && !x.sessions.some((y) => y.id === s.sideForkID), 30_000);
    assert.ok(!after.sessions.some((y) => y.title.startsWith("[btw]")), "sobrou um fork [btw]");
  });

  await step("btw: mudar de sessão apaga o fork", async () => {
    await slash("btw", "Reply only with OK.");
    const s = await until("fork criado", (x) => x.sideForkID);
    const forkID = s.sideForkID;
    await slash("new", "");
    await until("fork apagado ao mudar de sessão", (x) => !x.sideForkID && !x.sessions.some((y) => y.id === forkID), 60_000);
  });

  await step("tasks: subagente listado e parado sem parar a volta principal", async () => {
    await send(
      "Use the task tool with the general subagent. Ask it to run the shell command `ping -n 90 127.0.0.1` and report the last line. " +
        "Wait for it. After the task tool returns (even if it failed or was cancelled), reply with the word PARENT_DONE.",
    );
    const s = await until("subagente a correr", (x) => x.tasks.some((t) => t.kind === "subagent" && t.sessionID), 180_000);
    shot("a-tasks-pill.png");
    const child = s.tasks.find((t) => t.kind === "subagent" && t.sessionID);
    await post({ type: "stopTask", sessionID: "ses_not_a_child" });
    assert.ok((await call("state")).busy, "um id falso parou alguma coisa");
    await post({ type: "stopTask", sessionID: child.sessionID });
    const done = await until("volta principal acabou", settled, 240_000);
    assert.equal(done.tasks.length, 0, "tarefas ainda listadas");
    const last = done.history.filter((m) => m.role === "assistant").pop();
    assert.ok(last && last.text.includes("PARENT_DONE"), "o pai não continuou depois de parar o subagente");
    shot("a-tasks-stopped.png");
  });

  await step("notificação: conversa escondida avisa ao acabar", async () => {
    await vscode.commands.executeCommand("workbench.action.closeSidebar");
    await sleep(1500);
    await send("Reply only with the word HIDDEN.");
    await until("acabou escondida", settled);
    await sleep(1000);
    const s = await call("state");
    assert.ok(s.finishNotice && s.finishNotice.startsWith("Concluído:"), "sem notificação: " + s.finishNotice);
    shot("a-notify.png");
    await vscode.commands.executeCommand("opencodeChat.view.focus");
    await sleep(1000);
  });

  const ws = process.env.OPENCODE_INT_WORKSPACE;
  const read = (f) => (fs.existsSync(path.join(ws, f)) ? fs.readFileSync(path.join(ws, f), "utf8").trim() : null);

  await step("checkpoint: só o código desfaz desta mensagem em diante e poupa edições à mão", async () => {
    await post({ type: "setMode", mode: "acceptEdits" });
    await slash("new", "");
    await sleep(1500);
    await send("Create a file named um.txt whose whole content is the line ONE. Use the write tool. Make no other change.");
    await until("volta 1", (s) => settled(s) && read("um.txt") === "ONE");
    await send(
      "Overwrite um.txt so its whole content is the line ONE-B, create dois.txt with the line TWO and create tres.txt with the line THREE. Use the write tool. Make no other change.",
    );
    const s2 = await until("volta 2", (s) => settled(s) && read("dois.txt") === "TWO" && read("tres.txt") === "THREE" && read("um.txt") === "ONE-B");
    fs.writeFileSync(path.join(ws, "tres.txt"), "HAND\n");
    const ids = userIDs(s2);
    assert.equal(ids.length, 2, JSON.stringify(ids));
    await call("modalAnswers", ["Desfazer código"]);
    await post({ type: "checkpointVariant", messageID: ids[1], variant: "codeOnly" });
    const end = Date.now() + 30_000;
    while (Date.now() < end && !(read("um.txt") === "ONE" && read("dois.txt") === null)) await sleep(500);
    assert.equal(read("um.txt"), "ONE", "um.txt depois de desfazer");
    assert.equal(read("dois.txt"), null, "dois.txt depois de desfazer");
    assert.equal(read("tres.txt"), "HAND", "uma edição à mão foi desfeita");
    const s3 = await call("state");
    assert.equal(userIDs(s3).length, 2, "a conversa mudou");
    shot("a-code-only.png");
  });

  await step("checkpoint: variante desconhecida não faz nada", async () => {
    const before = await call("state");
    await post({ type: "checkpointVariant", messageID: userIDs(before)[1], variant: "bogus" });
    await sleep(1500);
    assert.equal((await call("state")).sessionID, before.sessionID);
  });

  await step("checkpoint: só a conversa ramifica e não mexe nos ficheiros", async () => {
    const before = await call("state");
    fs.writeFileSync(path.join(ws, "um.txt"), "KEEP\n");
    await post({ type: "checkpointVariant", messageID: userIDs(before)[1], variant: "conversationOnly" });
    const s = await until("mudou para o ramo", (x) => x.sessionID && x.sessionID !== before.sessionID, 30_000);
    assert.equal(userIDs(s).length, 1, "o ramo devia ter só a primeira mensagem");
    assert.equal(read("um.txt"), "KEEP");
    assert.ok(s.sessions.some((x) => x.id === before.sessionID), "a sessão original desapareceu");
  });

  await step("checkpoint: resumir a partir daqui", async () => {
    await send("Reply only with the word SECOND.");
    const s0 = await until("volta", (s) => settled(s) && userIDs(s).length === 2);
    await post({ type: "checkpointVariant", messageID: userIDs(s0)[1], variant: "summarizeFromHere" });
    const s = await until("ramo resumido", (x) => x.sessionID !== s0.sessionID && !x.busy, 180_000);
    assert.ok(s.history.some((m) => m.role === "assistant"), "sem resumo no ramo");
    shot("a-summarize.png");
  });

  await step("worktree: conversa num servidor próprio, apagar pede segunda confirmação", async () => {
    await vscode.commands.executeCommand("opencodeChat.newWorktreeConversation", "feat/wt-test");
    const wt = await (async () => {
      const end = Date.now() + 60_000;
      while (Date.now() < end) {
        const list = await call("worktrees");
        if (list.length && list[0].running) return list[0];
        await sleep(500);
      }
      throw new Error("servidor da worktree não arrancou");
    })();
    assert.ok(fs.existsSync(wt.root), "pasta da worktree");
    assert.ok(await portOpen(wt.port), "porta do servidor da worktree");
    const tab = () => vscode.window.tabGroups.all.flatMap((g) => g.tabs).find((t) => t.label.startsWith("[feat/wt-test]"));
    assert.ok(tab(), "separador da worktree");
    // A conversa da worktree fala com o servidor dela e escreve na worktree.
    await call("worktreeSend", { text: "Create a file named wt.txt whose whole content is the line WT. Use the write tool.", modelID: MODEL });
    assert.equal(fs.readFileSync(path.join(wt.root, "wt.txt"), "utf8").trim(), "WT", "o ficheiro não foi escrito na worktree");
    assert.ok(!fs.existsSync(path.join(ws, "wt.txt")), "a conversa da worktree escreveu no repositório principal");
    shot("a-worktree.png");
    fs.writeFileSync(path.join(wt.root, "sujo.txt"), "x\n");
    // Apagar -> aviso de alterações por commitar -> cancelar: a pasta fica.
    await call("modalAnswers", ["Apagar worktree", null]);
    await vscode.window.tabGroups.close(tab());
    const end = Date.now() + 30_000;
    while (Date.now() < end && (await call("worktrees")).length) await sleep(500);
    assert.equal((await call("worktrees")).length, 0, "a worktree continua registada");
    await sleep(3000);
    assert.equal(await portOpen(wt.port), false, "o servidor da worktree continua a correr");
    assert.ok(fs.existsSync(path.join(wt.root, "sujo.txt")), "apagou sem a segunda confirmação");
    execFileSync("git", ["worktree", "remove", "--force", wt.root], { cwd: ws });
  });

  assert.deepEqual(failures, [], "passos falhados");
  console.log("[integration] PASS track-a-suite, capturas em " + SHOTS);
}

module.exports = { run };
