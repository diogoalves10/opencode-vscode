"use strict";
/**
 * Model picker grouped by type with the real model behind each alias
 * (T73), run INSIDE the test VS Code against fake proxy endpoints on
 * loopback (no real key, no real model, no prompt ever sent):
 *
 *   OPENCODE_INT_SUITE=model-picker-suite.js npm run test:integration
 *
 * A fake HTTP server starts BEFORE the extension activates; the workspace
 * fixture gets an `opencode.json` with a provider `fakeproxy` (baseURL on
 * that server, apiKey "fake-key-for-tests", models planner/executor/fast/
 * trivial/auto/claude-sonnet-5-5/step-5) and a second provider `outro`
 * whose server answers 404 on the aliases path. The suite drives the real
 * picker through the click on the model pill: rows come from
 * `opencodeChat._test.modelPicker` (open/value/rows/aliases/activeModelID —
 * what the QuickPick really holds, never the rows of a previous picker).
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
const exec = (name, ...args) => vscode.commands.executeCommand(name, ...args);
const pickerState = () => exec("opencodeChat._test.modelPicker");
// The click on the pill. Not `/model`: that message carries a model id and
// sets the active model itself, which would hide a picker that chooses nothing.
const clickPill = () => exec("opencodeChat._test.webviewMessage", { type: "pickModel" });
const setActive = (modelID) => exec("opencodeChat._test.webviewMessage", { type: "selectModel", modelID });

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

async function poll(what, read, test, timeoutMs = 15_000) {
  const end = Date.now() + timeoutMs;
  let value;
  while (Date.now() < end) {
    value = await read();
    if (test(value)) return value;
    await sleep(150);
  }
  throw new Error(`timeout: ${what}; last=${JSON.stringify(value).slice(0, 600)}`);
}

/**
 * Open the picker for real: clickPill() only starts the async
 * dispatch — `open === true` (between show and hide) is what proves the
 * QuickPick is up. Returns `{elapsed, done}`; `done` resolves when the
 * picker closes (accept or cancel).
 */
async function openPicker() {
  const started = Date.now();
  const done = clickPill();
  done.catch(() => undefined);
  await poll("picker realmente aberto", pickerState, (s) => s.open === true);
  return { elapsed: Date.now() - started, done };
}

/** Close via closeQuickOpen and wait until the picker is really hidden. */
async function closePicker(done) {
  await exec("workbench.action.closeQuickOpen");
  await done;
  const state = await poll("picker fechado", pickerState, (s) => s.open === false);
  return state;
}

/** Mutable fake proxy: `body` is the aliases answer, `hang` never answers. */
function fakeProxy() {
  const ep = {
    requests: [],
    body: "",
    status: 200,
    hang: false,
    delayMs: 0,
    base: "",
    server: null,
  };
  ep.server = http.createServer((req, res) => {
    ep.requests.push({ url: req.url, auth: req.headers.authorization });
    if (ep.hang) return; // never answers: the client timeout must cover it
    const answer = () => {
      res.writeHead(ep.status, { "content-type": "application/json" });
      res.end(ep.body);
    };
    if (ep.delayMs > 0) setTimeout(answer, ep.delayMs);
    else answer();
  });
  return ep;
}

async function listen(ep) {
  await new Promise((r) => ep.server.listen(0, "127.0.0.1", r));
  ep.base = `http://127.0.0.1:${ep.server.address().port}`;
  return ep;
}

function aliasesBody(executorModel, extra = "") {
  return JSON.stringify({
    version: 1,
    profile: "test",
    aliases: {
      executor: { model: executorModel, fallbacks: ["step-5", "minimax-m4"], offpeak: true, use: "writing code" },
      planner: { model: "real-planner", fallbacks: [], use: "planning" },
      fast: { model: "real-fast", fallbacks: [], use: "quick" },
      trivial: { model: "real-trivial", fallbacks: [], use: "trivial" },
      auto: { model: null, fallbacks: [], use: "routes", routes_to: ["planner", "executor", "fast", "trivial"] },
      ...(extra ? { fantasma: { model: "real-fantasma", use: "ghost" } } : {}),
    },
  });
}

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
    try { await exec("workbench.action.closeQuickOpen"); } catch { /* already closed */ }
    try {
      await poll("picker fechado após falha", pickerState, (s) => s.open === false, 5_000);
    } catch { /* a falha original é o que importa */ }
    try { shot(`t73-fail-${failures.length}.png`); } catch { /* the step error is what matters */ }
  }
}

function rowsOf(state) {
  return state.rows || [];
}
function modelRows(state) {
  return rowsOf(state).filter((r) => r.kind === "model");
}
function separators(state) {
  return rowsOf(state).filter((r) => r.kind === "separator").map((r) => r.label);
}
function hasAgora(state) {
  return modelRows(state).some((m) => (m.description || "").includes("agora:"));
}

async function run() {
  assert.ok(SHOTS, "OPENCODE_INT_SHOTS é obrigatória");
  const ws = process.env.OPENCODE_INT_WORKSPACE;
  assert.ok(ws, "OPENCODE_INT_WORKSPACE é obrigatória");

  // Fake servers BEFORE activating the extension (T73): the provider
  // config below points at them, so the first catalog read already sees
  // the loopback baseURLs (and their keys) via config.providers.
  const proxy = await listen(fakeProxy());
  proxy.body = aliasesBody("real-executor-um-bem-longo", "sim");
  const outro = await listen(fakeProxy());
  outro.status = 404;
  outro.body = "{}";

  const modelDefs = {
    planner: { name: "planner" },
    executor: { name: "executor" },
    fast: { name: "fast" },
    trivial: { name: "trivial" },
    auto: { name: "auto" },
    "claude-sonnet-5-5": { name: "Claude Sonnet 5.5" },
    "step-5": { name: "Step 5" },
  };
  const config = {
    provider: {
      fakeproxy: {
        npm: "@ai-sdk/openai-compatible",
        name: "Proxy de teste",
        options: { baseURL: `${proxy.base}/v1`, apiKey: FAKE_KEY },
        models: modelDefs,
      },
      outro: {
        npm: "@ai-sdk/openai-compatible",
        name: "Outro",
        options: { baseURL: `${outro.base}/v1`, apiKey: FAKE_KEY },
        models: { "modelo-x": { name: "Modelo X" }, "claude-sonnet-5-5": { name: "Claude Sonnet 5.5" } },
      },
    },
  };
  fs.writeFileSync(path.join(ws, "opencode.json"), JSON.stringify(config, null, 2));

  const ext = vscode.extensions.all.find((e) => e.packageJSON && e.packageJSON.name === "opencode-chat");
  await ext.activate();
  await exec("opencodeChat._test.ensureServer");
  await exec("opencodeChat.view.focus");
  await sleep(3000);

  await step("chave chega ao endpoint como bearer", async () => {
    await poll("pedido de aliases", () => proxy.requests.length, (n) => n > 0);
    const req = proxy.requests.at(-1);
    assert.equal(req.url, "/model-proxy/aliases");
    assert.equal(req.auth, `Bearer ${FAKE_KEY}`);
    assert.ok(outro.requests.length > 0, "o segundo provider também foi consultado");
  });

  await step("linhas têm os grupos por ordem com agora:", async () => {
    const { done } = await openPicker();
    try {
      const state = await poll(
        "linhas do picker",
        pickerState,
        (s) => s.open === true && modelRows(s).some((m) => (m.description || "").includes("agora: real-executor-um-bem-longo")),
      );
      const seps = separators(state);
      // Full relative order the suite controls, by index positions (the
      // user's global config may add other providers between them):
      // proxy groups < OpenCode Go (when present) < Outro (plain label).
      const iProxy = seps.indexOf("Proxy de teste · por finalidade");
      const iExact = seps.indexOf("Proxy de teste · modelos por nome exato");
      const iGo = seps.indexOf("OpenCode Go (direto)");
      const iOutro = seps.indexOf("Outro");
      assert.ok(iProxy >= 0 && iExact > iProxy, seps.join(" | "));
      if (iGo >= 0) assert.ok(iGo > iExact, seps.join(" | "));
      assert.ok(iOutro > iExact && (iGo < 0 || iOutro > iGo), seps.join(" | "));
      const executor = modelRows(state).find((m) => m.modelID === "fakeproxy/executor");
      assert.ok(executor, "executor em falta");
      assert.ok(executor.description.includes("agora: real-executor-um-bem-longo"), executor.description);
      assert.ok((executor.detail || "").includes("se falhar: step-5"), executor.detail);
      const auto = modelRows(state).find((m) => m.modelID === "fakeproxy/auto");
      assert.ok(auto.detail.includes("Escolhe o modelo em cada pedido"), auto.detail);
      assert.ok(!auto.description.includes("agora:"), auto.description);
      await sleep(1200);
      shot("t73-picker.png");
    } finally {
      await closePicker(done);
    }
  });

  await step("alias que o provider não oferece não é mostrado", async () => {
    const { done } = await openPicker();
    try {
      const state = await pickerState();
      const ids = modelRows(state).map((m) => m.modelID);
      assert.ok(!ids.some((id) => id.includes("fantasma")), ids.join(","));
      const serialized = JSON.stringify(state);
      assert.ok(!serialized.includes(FAKE_KEY), "a chave vazou nas linhas/mensagem");
    } finally {
      await closePicker(done);
    }
  });

  await step("escolher digitando o modelo real e a pílula mostra o atrás", async () => {
    await setActive("fakeproxy/planner");
    const { done } = await openPicker();
    try {
      keys("real-executor-um-bem-longo"); // sem {ENTER}: só digitar, sem aceitar ainda
      const typed = await poll(
        "texto digitado no picker",
        pickerState,
        (s) => s.open === true && s.value.includes("real-executor-um-bem-longo"),
      );
      assert.ok(typed);
      await exec("workbench.action.acceptSelectedQuickOpenItem");
      await done;
      const closed = await poll("picker fechado após aceitar", pickerState, (s) => s.open === false);
      assert.equal(closed.activeModelID, "fakeproxy/executor");
      await sleep(800);
      shot("t73-pill.png");
      const picker = await pickerState();
      const entry = (picker.aliases || []).find((a) => a.modelID === "fakeproxy/executor");
      assert.ok(entry && entry.model === "real-executor-um-bem-longo", JSON.stringify(entry));
    } catch (err) {
      await closePicker(done).catch(() => undefined);
      throw err;
    }
  });

  await step("cancelar não muda nada", async () => {
    const before = (await pickerState()).activeModelID;
    assert.equal(before, "fakeproxy/executor");
    const { done } = await openPicker();
    await exec("opencodeChat._test.modelPicker", { type: "trivial" });
    await closePicker(done);
    const after = await pickerState();
    assert.equal(after.activeModelID, before);
  });

  await step("refresh a meio da digitação mantém o texto", async () => {
    await sleep(10_500); // cache de 10 s da runtime expirada
    proxy.delayMs = 1000; // a resposta só chega 1 s depois do pedido
    proxy.body = aliasesBody("real-executor-dois");
    const { done } = await openPicker();
    try {
      // Not `keys`: it starts a process and takes longer than the refresh.
      await exec("opencodeChat._test.modelPicker", { type: "trivial" });
      const typed = await poll("texto digitado", pickerState, (s) => s.open === true && s.value === "trivial");
      assert.ok(!JSON.stringify(typed.rows).includes("real-executor-dois"), "o refresh chegou antes do texto");
      // O refresh (1 s) substitui as linhas já com o corpo novo, sem apagar
      // o que foi digitado.
      const refreshed = await poll(
        "linhas novas do refresh",
        pickerState,
        (s) => s.open === true && modelRows(s).some((m) => (m.description || "").includes("agora: real-executor-dois")),
      );
      assert.ok(refreshed.value.includes("trivial"), `value=${refreshed.value}`);
      await exec("workbench.action.acceptSelectedQuickOpenItem");
      await done;
      const closed = await poll("picker fechado após aceitar", pickerState, (s) => s.open === false);
      assert.equal(closed.activeModelID, "fakeproxy/trivial");
    } catch (err) {
      proxy.delayMs = 0;
      await closePicker(done).catch(() => undefined);
      throw err;
    }
    proxy.delayMs = 0;
  });

  await step("endpoint pendurado: abre em menos de 1 s e o agora: antigo cai após o timeout", async () => {
    proxy.hang = true;
    await sleep(10_500); // cache expirada: o próximo refresh vai ao endpoint pendurado
    const { elapsed, done } = await openPicker();
    try {
      assert.ok(elapsed < 1000, `o picker demorou ${elapsed} ms a abrir`);
      const state = await pickerState();
      assert.ok(
        modelRows(state).some((m) => (m.description || "").includes("agora: real-executor-dois")),
        "o agora: antigo devia estar nas linhas ao abrir",
      );
      assert.ok(separators(state).includes("Proxy de teste · por finalidade"), "os grupos mantêm-se");
      // Picker ABERTO: o timeout (1,5 s) do fetch faz cair o agora: antigo.
      await poll(
        "agora: antigo removido com o picker aberto",
        pickerState,
        (s) => s.open === true && !hasAgora(s),
        10_000,
      );
      const after = await pickerState();
      assert.ok(separators(after).includes("Proxy de teste · por finalidade"), "os grupos mantêm-se após o timeout");
      assert.ok(separators(after).includes("Proxy de teste · modelos por nome exato"), "os grupos mantêm-se após o timeout");
    } finally {
      await closePicker(done);
      proxy.hang = false;
    }
  });

  await step("404 depois de dados bons: o agora: volta e depois cai", async () => {
    await sleep(10_500); // cache expirada
    // Primeiro o endpoint volta a responder bem: o agora: regressa.
    proxy.status = 200;
    proxy.body = aliasesBody("real-executor-dois");
    {
      const { done } = await openPicker();
      try {
        await poll(
          "agora: regressa",
          pickerState,
          (s) => s.open === true && modelRows(s).some((m) => (m.description || "").includes("agora: real-executor-dois")),
          20_000,
        );
      } finally {
        await closePicker(done);
      }
    }
    // Depois 404 + expiração da cache: já não há agora:.
    proxy.status = 404;
    proxy.body = "{}";
    await sleep(10_500);
    const { done } = await openPicker();
    try {
      const state = await poll(
        "picker com 404",
        pickerState,
        (s) => s.open === true && !hasAgora(s),
        20_000,
      );
      assert.ok(separators(state).includes("Proxy de teste · por finalidade"));
      assert.ok(!hasAgora(state));
    } finally {
      await closePicker(done);
    }
    proxy.status = 200;
  });

  await step("a chave não está em nenhuma linha, mensagem nem estado publicado", async () => {
    const picker = await pickerState();
    const serialized = JSON.stringify(picker);
    assert.ok(!serialized.includes(FAKE_KEY), "chave nas linhas ou na mensagem de aliases");
    assert.ok(!serialized.includes(proxy.base), "URL do proxy nas linhas ou na mensagem");
    const state = await exec("opencodeChat._test.state");
    assert.ok(!JSON.stringify(state).includes(FAKE_KEY), "chave no estado publicado");
  });

  proxy.server.close();
  outro.server.close();
  assert.deepEqual(failures, [], `passos falhados: ${failures.join(", ")}`);
  console.log("[integration] PASS model-picker-suite, capturas em " + SHOTS);
}

module.exports = { run };
