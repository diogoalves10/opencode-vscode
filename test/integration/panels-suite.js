"use strict";
/**
 * Custom agents and MCP panel captures (T52, T53), run INSIDE the test VS Code:
 *   OPENCODE_INT_SUITE=panels-suite.js OPENCODE_INT_SHOTS=<dir> npm run test:integration
 * The fixture has a custom agent and an MCP server that fails on start.
 */
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const vscode = require("vscode");

const MODEL = (process.env.OPENCODE_INT_MODEL || "").trim();
const SHOTS = (process.env.OPENCODE_INT_SHOTS || "").trim();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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

async function run() {
  assert.ok(MODEL && SHOTS, "OPENCODE_INT_MODEL e OPENCODE_INT_SHOTS são obrigatórias");
  const settings = path.join(process.env.OPENCODE_INT_WORKSPACE, ".vscode", "settings.json");
  const current = JSON.parse(fs.readFileSync(settings, "utf8"));
  fs.writeFileSync(settings, JSON.stringify({ ...current, "opencodeChat.models": [{ label: "teste", modelID: MODEL }] }));
  await sleep(1500);
  const ws = process.env.OPENCODE_INT_WORKSPACE;
  fs.mkdirSync(path.join(ws, ".opencode", "agent"), { recursive: true });
  fs.writeFileSync(path.join(ws, ".opencode", "agent", "revisor.md"), "---\ndescription: Reviews code\nmode: primary\n---\nYou review code.\n");
  fs.writeFileSync(path.join(ws, "opencode.json"), JSON.stringify({ mcp: { partido: { type: "local", command: ["node", "-e", "process.exit(1)"] } } }));
  const ext = vscode.extensions.all.find((e) => e.packageJSON && e.packageJSON.name === "opencode-chat");
  await ext.activate();
  await vscode.commands.executeCommand("opencodeChat._test.ensureServer");
  await vscode.commands.executeCommand("opencodeChat.view.focus");
  await sleep(4000);
  const slash = (name) => vscode.commands.executeCommand("opencodeChat._test.webviewMessage", { type: "slash", name, args: "", modelID: MODEL, agent: "build" });
  await slash("agents");
  await sleep(4000);
  testWindow("screenshot", ["-Out", path.join(SHOTS, "w2-agents.png")]);
  await slash("mcp");
  await sleep(4000);
  testWindow("screenshot", ["-Out", path.join(SHOTS, "w2-mcp.png")]);
  console.log("[integration] PASS capturas em " + SHOTS);
}

module.exports = { run };
