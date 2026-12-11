import assert from "node:assert/strict"
import { test } from "node:test"
import {
  base64Bytes,
  cleanImageName,
  IMAGE_MAX_BYTES,
  IMAGE_MAX_COUNT,
  imageMimeOfPath,
  imagesOfParts,
  toImageAttachment,
} from "../../src/core/attachments.ts"

const DATA = Buffer.from("fake image").toString("base64")

test("a pasted image becomes a data URL", () => {
  assert.deepEqual(toImageAttachment({ mime: "image/png", filename: "a.png", dataBase64: DATA }, 0), {
    image: { mime: "image/png", filename: "a.png", url: `data:image/png;base64,${DATA}` },
  })
})

test("rejects other types, bad base64, too many and too large", () => {
  const error = (raw: object, n = 0) => "error" in toImageAttachment(raw, n)
  assert.ok(error({ mime: "image/svg+xml", dataBase64: DATA }))
  assert.ok(error({ mime: "text/html", dataBase64: DATA }))
  assert.ok(error({ mime: "image/png", dataBase64: "" }))
  assert.ok(error({ mime: "image/png", dataBase64: 'AAAA"onerror=' }))
  assert.ok(error({ mime: "image/png" }))
  assert.ok(error({ mime: "image/png", dataBase64: DATA }, IMAGE_MAX_COUNT))
  assert.ok(!error({ mime: "image/png", dataBase64: DATA }, IMAGE_MAX_COUNT - 1))
  assert.ok(error({ mime: "image/png", dataBase64: Buffer.alloc(IMAGE_MAX_BYTES + 1).toString("base64") }))
  assert.ok(!error({ mime: "image/png", dataBase64: Buffer.alloc(IMAGE_MAX_BYTES).toString("base64") }))
})

test("base64Bytes matches the decoded size", () => {
  for (const n of [1, 2, 3, 4, 100]) assert.equal(base64Bytes(Buffer.alloc(n).toString("base64")), n)
})

test("file names lose paths and control characters, with a fallback", () => {
  assert.equal(cleanImageName("C:\\x\\ecrã.png", "image/png"), "ecrã.png")
  assert.equal(cleanImageName("a\nb.png", "image/png"), "ab.png")
  assert.equal(cleanImageName(undefined, "image/jpeg"), "imagem.jpg")
})

test("imageMimeOfPath only knows the accepted images", () => {
  assert.equal(imageMimeOfPath("docs/A.PNG"), "image/png")
  assert.equal(imageMimeOfPath("a.jpeg"), "image/jpeg")
  assert.equal(imageMimeOfPath("src/a.ts"), undefined)
  assert.equal(imageMimeOfPath("a.constructor"), undefined)
})

test("history images come only from image data URLs", () => {
  const url = `data:image/png;base64,${DATA}`
  assert.deepEqual(
    imagesOfParts([
      { type: "text", text: "olá" },
      { type: "file", mime: "image/png", filename: "a.png", url },
      { type: "file", mime: "text/plain", filename: "a.ts", url: "file:///a.ts" },
      { type: "file", mime: "image/png", filename: "b.png", url: "https://example.com/b.png" },
    ]),
    [{ filename: "a.png", url }],
  )
  assert.deepEqual(imagesOfParts(undefined), [])
})
