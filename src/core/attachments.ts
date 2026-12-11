/**
 * Image attachments (T51): pure validation and conversion, no `vscode` import.
 *
 * The webview sends a pasted or dropped image as base64; the extension checks
 * it here again before turning it into a chip plus a `file` prompt part with a
 * `data:` URL. The same limits are duplicated in `media/chat.js` (plain JS
 * without imports) so the user gets the error before a large copy is posted.
 */

export const IMAGE_MIMES: readonly string[] = ["image/png", "image/jpeg", "image/gif", "image/webp"]
export const IMAGE_MAX_BYTES = 5 * 1024 * 1024
export const IMAGE_MAX_COUNT = 5

const MIME_BY_EXTENSION: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
}

export interface ImageAttachment {
  mime: string
  filename: string
  /** `data:<mime>;base64,...`, ready for a `file` prompt part and an `<img>`. */
  url: string
}

/** Image mime type of a path by its extension; `undefined` when it is not an accepted image. */
export function imageMimeOfPath(path: string): string | undefined {
  const ext = /\.([a-z0-9]+)$/i.exec(path)?.[1]?.toLowerCase()
  return ext !== undefined && Object.hasOwn(MIME_BY_EXTENSION, ext) ? MIME_BY_EXTENSION[ext] : undefined
}

/** Decoded size of a base64 string, without decoding it. */
export function base64Bytes(data: string): number {
  const padding = data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0
  return Math.floor((data.length * 3) / 4) - padding
}

/** One-line file name without path separators or control characters. */
export function cleanImageName(name: unknown, mime: string): string {
  const raw = typeof name === "string" ? name : ""
  const base = raw.split(/[\\/]/).pop() ?? ""
  // eslint-disable-next-line no-control-regex
  const clean = base.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 120)
  return clean || `imagem.${mime === "image/jpeg" ? "jpg" : mime.slice("image/".length)}`
}

/** Validates an image coming from the webview; `attached` is how many are already on the composer. */
export function toImageAttachment(
  raw: { mime?: unknown; filename?: unknown; dataBase64?: unknown },
  attached: number,
): { image: ImageAttachment } | { error: string } {
  const mime = typeof raw.mime === "string" ? raw.mime.toLowerCase() : ""
  if (!IMAGE_MIMES.includes(mime)) return { error: "Formato de imagem não suportado. Usa PNG, JPEG, GIF ou WebP." }
  const data = typeof raw.dataBase64 === "string" ? raw.dataBase64 : ""
  if (!data || data.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) {
    return { error: "Não foi possível ler a imagem." }
  }
  if (base64Bytes(data) > IMAGE_MAX_BYTES) return { error: "Imagem demasiado grande: o máximo é 5 MB." }
  if (attached >= IMAGE_MAX_COUNT) return { error: `No máximo ${IMAGE_MAX_COUNT} imagens por mensagem.` }
  return { image: { mime, filename: cleanImageName(raw.filename, mime), url: `data:${mime};base64,${data}` } }
}

/** Images of a user message as the server returns it: `file` parts with an image `data:` URL. */
export function imagesOfParts(parts: unknown): { filename: string; url: string }[] {
  if (!Array.isArray(parts)) return []
  const out: { filename: string; url: string }[] = []
  for (const part of parts) {
    const rec = part && typeof part === "object" ? (part as Record<string, unknown>) : undefined
    if (rec?.type !== "file" || typeof rec.mime !== "string" || !IMAGE_MIMES.includes(rec.mime)) continue
    if (typeof rec.url !== "string" || !rec.url.startsWith(`data:${rec.mime};base64,`)) continue
    out.push({ filename: cleanImageName(rec.filename, rec.mime), url: rec.url })
  }
  return out
}
