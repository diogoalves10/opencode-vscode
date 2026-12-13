"use strict";
/**
 * Fake `playwright` MCP server over stdio (plain Node, no packages) for
 * browser-suite.js. `browser_take_screenshot` returns a real 320x200 PNG.
 * Every call is appended to the file given as the first argument.
 */
const fs = require("node:fs");
const zlib = require("node:zlib");

function png(width, height) {
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
    const out = Buffer.alloc(body.length + 8);
    out.writeUInt32BE(data.length, 0);
    body.copy(out, 4);
    out.writeUInt32BE(zlib.crc32(body), body.length + 4);
    return out;
  };
  const head = Buffer.alloc(13);
  head.writeUInt32BE(width, 0);
  head.writeUInt32BE(height, 4);
  head.set([8, 2, 0, 0, 0], 8);
  const row = Buffer.concat([Buffer.from([0]), Buffer.alloc(width * 3, Buffer.from([200, 60, 40]))]);
  const rows = Buffer.concat(Array.from({ length: height }, () => row));
  return Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), chunk("IHDR", head), chunk("IDAT", zlib.deflateSync(rows)), chunk("IEND", Buffer.alloc(0))]);
}

const send = (id, result) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n");
const tool = (name, description) => ({ name, description, inputSchema: { type: "object", properties: { url: { type: "string" } } } });

function handle({ id, method, params }) {
  if (method === "initialize") {
    send(id, { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "fake-playwright", version: "0.0.1" } });
  } else if (method === "tools/list") {
    send(id, { tools: [tool("browser_navigate", "Navigate to a URL"), tool("browser_take_screenshot", "Take a screenshot of the page"), tool("browser_evaluate", "Evaluate JavaScript in the page")] });
  } else if (method === "tools/call") {
    fs.appendFileSync(process.argv[2], JSON.stringify({ name: params.name, args: params.arguments }) + "\n");
    const content = [{ type: "text", text: params.name === "browser_navigate" ? "Page title: LARANJA-42" : "done" }];
    if (params.name === "browser_take_screenshot") content.push({ type: "image", data: png(320, 200).toString("base64"), mimeType: "image/png" });
    send(id, { content, isError: false });
  } else if (id !== undefined) {
    send(id, {});
  }
}

let pending = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (data) => {
  const lines = (pending + data).split("\n");
  pending = lines.pop();
  for (const line of lines) if (line.trim()) handle(JSON.parse(line));
});
