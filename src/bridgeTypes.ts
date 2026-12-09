/**
 * Contrato entre a ponte do SDK (src/server.ts, src/opencodeClient.ts)
 * e o controlador da vista (src/chatView.ts).
 */
import type * as vscode from "vscode"
import type { AgentName, PermissionRequest, SessionSummary, UiPart } from "./protocol"

/** Parts aceites no prompt (subconjunto de TextPartInput / FilePartInput do SDK v1). */
export type PromptPart =
  | { type: "text"; text: string }
  | { type: "file"; mime: string; filename: string; url: string }

export interface PromptArgs {
  parts: PromptPart[]
  providerID: string
  modelID: string
  agent: AgentName
}

/** Eventos do servidor, já filtrados e convertidos para o formato da UI. */
export type BridgeEvent =
  | { kind: "part"; sessionID: string; part: UiPart }
  | { kind: "delta"; sessionID: string; partID: string; messageID: string; partType: "text" | "reasoning"; delta: string }
  | { kind: "permission"; request: PermissionRequest }
  /** `sessionID` pode vir ausente na forma atual de `permission.replied` ({requestID, reply}). */
  | { kind: "permissionResolved"; sessionID?: string; permissionID: string }
  | { kind: "status"; sessionID: string; state: "busy" | "idle" }
  | { kind: "error"; sessionID?: string; message: string }
  | { kind: "disconnected" }
  /** Primeiro evento recebido depois de uma (re)ligação: o controlador deve ressincronizar. */
  | { kind: "connected" }

/** Arranca e pára o processo `opencode serve`. Implementado em src/server.ts. */
export interface IOpencodeServer extends vscode.Disposable {
  /** Arranca (ou reutiliza) o servidor com `cwd` como projeto. Resolve quando /global/health responde. */
  start(cwd: string): Promise<{ baseUrl: string; password: string }>
  stop(): Promise<void>
  readonly running: boolean
  /** Chamado quando o processo termina sem ter sido pedido por stop() (crash). */
  onUnexpectedExit(listener: (detail: string) => void): vscode.Disposable
}

/** Cliente de alto nível sobre o SDK v1. Implementado em src/opencodeClient.ts. */
export interface IOpencodeBridge extends vscode.Disposable {
  createSession(title?: string): Promise<string>
  /** Sessões do projecto (sem filhas), a mais recente primeiro. */
  listSessions(): Promise<SessionSummary[]>
  /** Apaga a sessão e todos os seus dados no servidor. */
  deleteSession(sessionID: string): Promise<void>
  /**
   * Valida que a sessão existe no servidor e devolve o seu resumo.
   * É a validação usada ao retomar/trocar de sessão: o servidor não tem um
   * "switch", quem guarda a sessão activa é o `ChatViewProvider`.
   */
  switchSession(sessionID: string): Promise<SessionSummary>
  /** Envia o prompt sem bloquear (prompt_async). Resolve quando o servidor aceita o pedido. */
  prompt(sessionID: string, args: PromptArgs): Promise<void>
  abort(sessionID: string): Promise<void>
  replyPermission(sessionID: string, permissionID: string, response: "once" | "always" | "reject"): Promise<void>
  /** Liga ao stream SSE (com reconexão) e entrega eventos já convertidos. Só uma subscrição ativa. */
  subscribe(handler: (ev: BridgeEvent) => void): void
  /** Estado atual da sessão, para ressincronizar depois de uma reconexão. */
  getStatus(sessionID: string): Promise<"busy" | "idle">
  /** Pedidos de permissão ainda pendentes da sessão. [] se o SDK v1 não expuser a lista. */
  pendingPermissions(sessionID: string): Promise<PermissionRequest[]>
  /** Histórico da sessão já convertido para a UI, para repor o chat quando o webview é recriado. */
  history(sessionID: string): Promise<Array<{ role: "user"; id: string; text: string } | { role: "assistant"; parts: UiPart[] }>>
}
