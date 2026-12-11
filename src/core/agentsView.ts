/**
 * Lógica pura do botão "Agentes" (T44): montar o URL da página do
 * agent-traces e ler as definições, sem imports de `vscode`, testável em
 * Node. O servidor do agent-traces serve em `127.0.0.1:<porta>`, a UI em `/`
 * com `?dir=&session=` e a saúde em `GET /api/projects` (200, JSON array) —
 * ver `docs/PLAN.md` T44. Aqui só se decide o URL e a porta: arrancar/parar o
 * processo, o Simple Browser e a resolução remota são de `src/traces.ts`.
 */

export const DEFAULT_TRACES_PORT = 4310
export const DEFAULT_TRACES_PATH = "~\\Desktop\\dev\\agent-traces"

/**
 * Expande um `~` inicial para a pasta pessoal (`home`). As predefinições das
 * definições usam `~` para não terem um caminho de utilizador fixo.
 */
export function expandHome(path: string, home: string): string {
  return /^~(?=[\\/]|$)/.test(path) ? home.replace(/[\\/]+$/, "") + path.slice(1) : path
}

/** Porta válida do agent-traces: inteiro entre 1 e 65535; o resto cai para a predefinida. */
export function cleanTracesPort(value: unknown): number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 65_535
    ? value
    : DEFAULT_TRACES_PORT
}

/** Caminho da pasta do agent-traces aparado; vazio/inválido cai para o predefinido. */
export function cleanTracesPath(value: unknown): string {
  if (typeof value !== "string") return DEFAULT_TRACES_PATH
  const trimmed = value.trim()
  return trimmed || DEFAULT_TRACES_PATH
}

/**
 * URL local da página do agent-traces para uma pasta e (opcionalmente) uma
 * sessão. Sempre `127.0.0.1:<porta>`; `dir` vem sempre percent-encoded (um
 * caminho Windows com espaços, acentos ou `#` não parte a query) e `session`
 * só entra quando há texto não-vazio. Sem pasta válida devolve `undefined`:
 * sem workspace não há o que mostrar — quem chama pede para abrir uma pasta.
 */
export function agentsViewUrl(args: {
  port?: unknown
  dir?: unknown
  sessionID?: unknown
}): string | undefined {
  const dir = typeof args.dir === "string" ? args.dir.trim() : ""
  if (!dir) return undefined
  const port = cleanTracesPort(args.port)
  const sessionID = typeof args.sessionID === "string" ? args.sessionID.trim() : ""
  const base = `http://127.0.0.1:${port}/?dir=${encodeURIComponent(dir)}`
  return sessionID ? `${base}&session=${encodeURIComponent(sessionID)}` : base
}

/** URL de saúde do agent-traces na porta dada (a mesma limpeza da porta do URL). */
export function tracesHealthUrl(port: unknown): string {
  return `http://127.0.0.1:${cleanTracesPort(port)}/api/projects`
}

/**
 * Argumentos de um pedido vindo do webview: `sessionID` aparado, ou
 * `undefined` quando não há texto válido (o botão do cabeçalho não indica
 * sessão nenhuma e a conversa dona decide a sua). Nunca devolve a sessão de
 * outra conversa: null, números e texto vazio contam como ausente.
 */
export function parseShowAgentsRequest(value: unknown): { sessionID?: string } {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {}
  const rec = value as Record<string, unknown>
  const sessionID = typeof rec.sessionID === "string" ? rec.sessionID.trim() : ""
  return sessionID ? { sessionID } : {}
}
