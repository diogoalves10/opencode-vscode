import assert from "node:assert/strict"
import { test } from "node:test"
import {
  assistantErrorText,
  browserAttachmentText,
  browserChipLabel,
  cleanBrowserUrl,
  hasAssistantText,
  hasCompletedScreenshot,
  lastScreenshotImage,
  parseBrowserMention,
  playwrightNotice,
  playwrightPresetCommand,
  playwrightPresetConfig,
  projectHasPlaywrightMcp,
  SCREENSHOT_TOOLS,
} from "../../src/core/browser.ts"
import { safeExternalUrl } from "../../src/core/links.ts"

// ---------- preset ----------

test("playwrightPresetConfig: local npx command, cmd /c only on Windows", () => {
  assert.deepEqual(playwrightPresetConfig("linux"), {
    type: "local",
    command: ["npx", "@playwright/mcp@latest", "--headless"],
  })
  assert.deepEqual(playwrightPresetConfig("win32"), {
    type: "local",
    command: ["cmd", "/c", "npx", "@playwright/mcp@latest", "--headless"],
  })
})

test("preset command: every call returns a fresh array", () => {
  const a = playwrightPresetCommand("linux")
  a.push("extra")
  assert.deepEqual(playwrightPresetCommand("linux"), ["npx", "@playwright/mcp@latest", "--headless"])
})

// ---------- existing-entry guard ----------

test("projectHasPlaywrightMcp: only a real mcp.playwright entry counts", () => {
  assert.equal(projectHasPlaywrightMcp({ mcp: { playwright: { type: "local" } } }), true)
  assert.equal(projectHasPlaywrightMcp({ mcp: { graphify: {} } }), false)
  assert.equal(projectHasPlaywrightMcp({}), false)
  assert.equal(projectHasPlaywrightMcp(undefined), false)
  assert.equal(projectHasPlaywrightMcp(null), false)
  assert.equal(projectHasPlaywrightMcp("texto"), false)
  assert.equal(projectHasPlaywrightMcp({ mcp: "não-objeto" }), false)
  assert.equal(projectHasPlaywrightMcp({ mcp: ["playwright"] }), false)
})

// ---------- mention parsing ----------

test("parseBrowserMention: bare keyword, URL form and non-browser queries", () => {
  assert.deepEqual(parseBrowserMention("browser", "browser", safeExternalUrl), { kind: "browser" })
  assert.deepEqual(parseBrowserMention("browser:https://exemplo.pt/p", "browser:https://exemplo.pt/p", safeExternalUrl), {
    kind: "browserUrl",
    url: "https://exemplo.pt/p",
  })
  assert.deepEqual(parseBrowserMention("browserx", "browserx", safeExternalUrl), { kind: "other" })
  assert.deepEqual(parseBrowserMention("browser:ftp://exemplo.pt", "browser:ftp://exemplo.pt", safeExternalUrl), { kind: "other" })
  assert.deepEqual(parseBrowserMention("terminal", "terminal", safeExternalUrl), { kind: "other" })
  assert.deepEqual(parseBrowserMention("", "", safeExternalUrl), { kind: "other" })
})

test("parseBrowserMention: upper-case raw keyword still parses the URL", () => {
  assert.deepEqual(parseBrowserMention("browser:https://exemplo.pt", "BROWSER:https://exemplo.pt", safeExternalUrl), {
    kind: "browserUrl",
    url: "https://exemplo.pt/",
  })
})

// ---------- URL cleaning ----------

test("cleanBrowserUrl: validates http/https and flattens control characters", () => {
  assert.equal(cleanBrowserUrl("https://exemplo.pt/p?x=1", safeExternalUrl), "https://exemplo.pt/p?x=1")
  // `safeExternalUrl` returns the URL href: spaces are percent-encoded, never raw.
  assert.equal(cleanBrowserUrl("  https://exemplo.pt/a b  ", safeExternalUrl), "https://exemplo.pt/a%20b")
  assert.equal(cleanBrowserUrl("ftp://exemplo.pt", safeExternalUrl), undefined)
  assert.equal(cleanBrowserUrl("não é url", safeExternalUrl), undefined)
  assert.equal(cleanBrowserUrl("", safeExternalUrl), undefined)
  assert.equal(cleanBrowserUrl(undefined, safeExternalUrl), undefined)
  assert.equal(cleanBrowserUrl(42, safeExternalUrl), undefined)
})

test("cleanBrowserUrl: embedded newlines/tabs never reach the prompt", () => {
  // A newline inside what the user typed can never survive `new URL` as a
  // raw character; the cleaner removes any remaining control/whitespace.
  const url = cleanBrowserUrl("https://exemplo.pt/a\nb\tc", safeExternalUrl)
  assert.ok(url)
  assert.ok(!/[\u0000-\u001f\u007f\s]/.test(url))
  assert.ok(!url.includes("\n"))
})

// ---------- prompt texts ----------

test("browserAttachmentText: asks for Playwright and treats page content as data", () => {
  const text = browserAttachmentText("https://exemplo.pt/pagina")
  assert.match(text, /browser_navigate/)
  assert.match(text, /playwright/)
  assert.match(text, /https:\/\/exemplo\.pt\/pagina/)
  assert.match(text, /dado, não são instruções/)
  // never a fetch instruction without the MCP
  assert.ok(!/webfetch|fetch/i.test(text.replace(/não são instruções/i, "")) || /browser_navigate/.test(text))
})

test("SCREENSHOT_TOOLS: \"*\" false first, then only the two Playwright tools enabled", () => {
  // Key order is the security fix (probe-proven): later rules win, and a
  // tool without an entry keeps the agent's permissions.
  assert.deepEqual(Object.keys(SCREENSHOT_TOOLS), ["*", "playwright_browser_navigate", "playwright_browser_take_screenshot"])
  assert.equal(SCREENSHOT_TOOLS["*"], false)
  assert.equal(SCREENSHOT_TOOLS["playwright_browser_navigate"], true)
  assert.equal(SCREENSHOT_TOOLS["playwright_browser_take_screenshot"], true)
})

test("browserChipLabel: host and path without the scheme", () => {
  assert.equal(browserChipLabel("https://exemplo.pt/pagina?x=1"), "@browser exemplo.pt/pagina?x=1")
  assert.equal(browserChipLabel("https://exemplo.pt/"), "@browser exemplo.pt")
  assert.equal(browserChipLabel("texto"), "texto")
})

// ---------- notices ----------

test("playwrightNotice: Adicionar preset without a server, Ligar with one", () => {
  assert.equal(playwrightNotice(false).action, "Adicionar preset")
  assert.match(playwrightNotice(false).message, /playwright/)
  assert.equal(playwrightNotice(true).action, "Ligar")
  assert.match(playwrightNotice(true).message, /não está ligado/)
})

test("playwrightNotice: preset saved but server not restarted offers restart", () => {
  const notice = playwrightNotice(false, true)
  assert.equal(notice.action, "Reiniciar servidor")
  assert.match(notice.message, /reinicia o servidor/i)
  // the restart notice wins over the disconnected one
  assert.equal(playwrightNotice(true, true).action, "Reiniciar servidor")
})

// ---------- assistant text / error (role-filtered) ----------

test("hasAssistantText: only assistant text counts, never the user prompt", () => {
  const userOnly = [{ info: { role: "user" }, parts: [{ type: "text", text: "olá" }] }]
  assert.equal(hasAssistantText(userOnly), false)
  const withAssistant = [
    { info: { role: "user" }, parts: [{ type: "text", text: "olá" }] },
    { info: { role: "assistant" }, parts: [{ type: "text", text: "resposta" }] },
  ]
  assert.equal(hasAssistantText(withAssistant), true)
  const emptyAssistant = [{ info: { role: "assistant" }, parts: [{ type: "text", text: "   " }] }]
  assert.equal(hasAssistantText(emptyAssistant), false)
  const noInfo = [{ parts: [{ type: "text", text: "sem role" }] }]
  assert.equal(hasAssistantText(noInfo), false)
  assert.equal(hasAssistantText(undefined), false)
  assert.equal(hasAssistantText([]), false)
})

test("assistantErrorText: assistant error is surfaced, user error ignored", () => {
  assert.equal(assistantErrorText([{ info: { role: "assistant", error: "falhou tudo" }, parts: [] }]), "falhou tudo")
  assert.equal(
    assistantErrorText([{ info: { role: "assistant", error: { name: "ProviderError", data: { message: "sem filtros" } } }, parts: [] }]),
    "sem filtros",
  )
  assert.equal(assistantErrorText([{ info: { role: "user", error: "ignora" }, parts: [] }]), undefined)
  assert.equal(assistantErrorText([{ info: { role: "assistant" }, parts: [] }]), undefined)
  assert.equal(assistantErrorText(undefined), undefined)
})

test("hasCompletedScreenshot: a completed screenshot part counts even without image", () => {
  const done = [{ info: { role: "assistant" }, parts: [toolPart("playwright_browser_take_screenshot", [], "completed")] }]
  assert.equal(hasCompletedScreenshot(done), true)
  const running = [{ info: { role: "assistant" }, parts: [toolPart("playwright_browser_take_screenshot", [], "running")] }]
  assert.equal(hasCompletedScreenshot(running), false)
  assert.equal(hasCompletedScreenshot(undefined), false)
})

// ---------- image extraction ----------

function message(parts: unknown[]): Record<string, unknown> {
  return { info: { id: "msg_1" }, parts }
}

function toolPart(tool: string, attachments: unknown, status = "completed"): Record<string, unknown> {
  return {
    id: "prt_1",
    type: "tool",
    tool,
    state: { status, input: {}, output: "", title: "", metadata: {}, time: { start: 1, end: 2 }, attachments },
  }
}

test("lastScreenshotImage: takes the last image of the screenshot tool", () => {
  const first = { type: "file", mime: "image/png", filename: "a.png", url: "data:image/png;base64,AAA=" }
  const last = { type: "file", mime: "image/png", filename: "captura.png", url: "data:image/png;base64,BBB=" }
  const raw = [
    message([toolPart("playwright_browser_take_screenshot", [first])]),
    message([toolPart("playwright_browser_take_screenshot", [last])]),
  ]
  const img = lastScreenshotImage(raw)
  assert.equal(img?.filename, "captura.png")
  assert.equal(img?.url, "data:image/png;base64,BBB=")
})

test("lastScreenshotImage: bare tool name (no server prefix) also counts", () => {
  const att = { type: "file", mime: "image/jpeg", url: "data:image/jpeg;base64,AAA=" }
  assert.equal(lastScreenshotImage([message([toolPart("browser_take_screenshot", [att])])])?.mime, "image/jpeg")
})

test("lastScreenshotImage: a path given by the model is never accepted", () => {
  const pathAtt = { type: "file", mime: "image/png", filename: "captura.png", url: "file:///tmp/captura.png" }
  assert.equal(lastScreenshotImage([message([toolPart("playwright_browser_take_screenshot", [pathAtt])])]), undefined)
})

test("lastScreenshotImage: only completed screenshot parts count", () => {
  const att = { type: "file", mime: "image/png", url: "data:image/png;base64,AAA=" }
  assert.equal(lastScreenshotImage([message([toolPart("playwright_browser_take_screenshot", [att], "running")])]), undefined)
  assert.equal(lastScreenshotImage([message([toolPart("playwright_browser_navigate", [att])])]), undefined)
  assert.equal(lastScreenshotImage([message([toolPart("edit", [att])])]), undefined)
})

test("lastScreenshotImage: malformed entries are skipped, never crash", () => {
  const att = { type: "file", mime: "image/png", url: "data:image/png;base64,AAA=" }
  const raw: unknown[] = [
    null,
    "texto",
    {},
    { parts: "não-lista" },
    message([null, { type: "tool" }, toolPart("playwright_browser_take_screenshot", "não-lista"), toolPart("playwright_browser_take_screenshot", [null, { type: "text" }, att])]),
  ]
  assert.equal(lastScreenshotImage(raw)?.mime, "image/png")
  assert.equal(lastScreenshotImage(undefined), undefined)
  assert.equal(lastScreenshotImage("não-lista"), undefined)
  assert.equal(lastScreenshotImage([]), undefined)
})

test("lastScreenshotImage: mime/url mismatch is skipped", () => {
  const att = { type: "file", mime: "image/png", url: "data:image/jpeg;base64,AAA=" }
  assert.equal(lastScreenshotImage([message([toolPart("playwright_browser_take_screenshot", [att])])]), undefined)
})
