/**
 * Extensões de código/config que contam como ficheiro num nome solto (sem
 * separador de pasta). Lista única: é desta constante que deriva a pesquisa;
 * o webview (`media/chat.js`) tem uma cópia duplicada desta regra porque é
 * JS puro sem imports.
 */
export const FILE_EXTENSIONS = [
  "ts",
  "tsx",
  "js",
  "jsx",
  "mjs",
  "cjs",
  "json",
  "jsonc",
  "md",
  "css",
  "scss",
  "html",
  "py",
  "ps1",
  "sh",
  "yaml",
  "yml",
  "toml",
  "txt",
  "go",
  "rs",
  "java",
  "cs",
  "c",
  "cpp",
  "h",
  "sql",
  "xml",
  "env",
  "lock",
] as const

const FILE_EXTENSION_SET: ReadonlySet<string> = new Set(FILE_EXTENSIONS)

/**
 * Decisão pura "é referência de ficheiro?": recebe uma referência candidata
 * (ex.: o texto que uma regex apanhou) e diz se deve virar botão de ficheiro.
 *
 * - Com separador de pasta (`/` ou `\`): continua como sempre — basta uma
 *   extensão com letra inicial no nome base (`src/a.ts`, `C:\proj\a.ts`),
 *   qualquer extensão, sem exigir linha nem estar em crases.
 * - Sem separador (nome solto): só conta se a extensão (depois do último
 *   `.` do nome) estiver em `FILE_EXTENSIONS` E houver sufixo de linha
 *   (`:42`, `:10-20`, `:42:5`, `#L10`, `#L10-20`) OU a referência estiver
 *   dentro de crases (`inBackticks`, ou a própria string vem entre crases).
 *   É isto que deixa `"Node.js"`, `"opencode.ai"`, `"e.g.ts"`, `"v1.2.js"` e
 *   um `"package.json"` solto de fora, mas aceita `"README.md:3"` e
 *   `` `package.json` ``.
 * - URLs (`://`) nunca são ficheiros.
 */
export function isFileReference(ref: string, options?: { inBackticks?: boolean }): boolean {
  let inBackticks = options?.inBackticks ?? false
  let trimmed = ref.trim()
  if (trimmed.length >= 2 && trimmed.startsWith("`") && trimmed.endsWith("`")) {
    trimmed = trimmed.slice(1, -1).trim()
    inBackticks = true
  }
  trimmed = trimmed.replace(/^@/, "")
  if (trimmed === "" || trimmed.includes("://")) return false
  const suffix = /^(.*?)(#L\d+(?:-\d+)?|:\d+(?:-\d+)?(?::\d+)?)?$/.exec(trimmed)
  const bare = suffix?.[1] ?? trimmed
  const hasLineSuffix = suffix?.[2] !== undefined
  if (bare === "") return false
  const sep = Math.max(bare.lastIndexOf("/"), bare.lastIndexOf("\\"))
  if (sep >= 0) {
    const base = bare.slice(sep + 1)
    return base !== "" && /\.[A-Za-z]\w{0,9}$/.test(base)
  }
  const dot = bare.lastIndexOf(".")
  if (dot < 0) return false
  const ext = bare.slice(dot + 1).toLowerCase()
  if (!FILE_EXTENSION_SET.has(ext)) return false
  return hasLineSuffix || inBackticks
}

/**
 * Validação pura de URLs externos (sem imports de `vscode`).
 *
 * O webview nunca abre URLs directamente: envia `openExternal` e só a
 * extensão abre, e apenas `http:`/`https:` com hostname (AGENTS.md, regra 4).
 * Devolve a URL normalizada pronta para `vscode.env.openExternal`, ou
 * `undefined` se não for um URL web aceitável.
 */
export function safeExternalUrl(raw: string): string | undefined {
  let url: URL
  try {
    url = new URL(raw.trim())
  } catch {
    return undefined
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return undefined
  if (url.hostname === "") return undefined
  return url.href
}
