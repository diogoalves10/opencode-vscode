"use strict";
/**
 * Image paste suite (T51), run INSIDE the test VS Code:
 *   OPENCODE_INT_SUITE=images-suite.js OPENCODE_INT_SHOTS=<dir> npm run test:integration
 * Pastes a real image with Ctrl+V in the chat, types a question and sends it.
 * The thumbnail and the answer ("green, orange") are checked on the captures.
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
  const ext = vscode.extensions.all.find((e) => e.packageJSON && e.packageJSON.name === "opencode-chat");
  await ext.activate();
  await vscode.commands.executeCommand("opencodeChat._test.ensureServer");
  await vscode.commands.executeCommand("opencodeChat.view.focus");
  await sleep(4000);
  testWindow("pasteimage");
  await sleep(1000);
  testWindow("screenshot", ["-Out", path.join(SHOTS, "img1-pasted.png")]);
  testWindow("keys", ["-Keys", "Which two colours are in the image, left then right? Answer only the colours.{ENTER}"]);
  await sleep(30_000);
  testWindow("screenshot", ["-Out", path.join(SHOTS, "img2-answer.png")]);
  console.log("[integration] PASS capturas em " + SHOTS);
}

module.exports = { run };
