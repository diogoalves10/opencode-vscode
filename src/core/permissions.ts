/**
 * Mapa das permissões pendentes da sessão activa (sem imports de `vscode`).
 *
 * O SDK v1 não tem endpoint para listar permissões pendentes, por isso a
 * extensão guarda as que já recebeu (`permission`) e volta a enviá-las ao
 * webview quando ele é recriado ou há uma reconexão — sem isto, um pedido em
 * aberto desaparecia do ecrã e a sessão ficava presa à espera da resposta.
 * Cada pedido fica no mapa até chegar a sua resolução (`permissionResolved`)
 * ou até a sessão activa mudar.
 */
import type { AgentName, PermissionMode, PermissionRequest } from "../protocol"

export class PendingPermissions {
  /** Sessão dona das permissões guardadas; undefined enquanto nenhuma é conhecida. */
  private sessionID: string | undefined
  /** permissionID -> pedido, por ordem de chegada. */
  private readonly byID = new Map<string, PermissionRequest>()

  /**
   * Fixa a sessão activa. Mudar para outra sessão (ou para nenhuma) descarta
   * as pendentes da anterior; repetir a mesma sessão não mexe no mapa.
   */
  setSession(sessionID: string | undefined): void {
    if (sessionID === this.sessionID) return
    this.sessionID = sessionID
    this.byID.clear()
  }

  /**
   * Guarda um pedido pendente. Um pedido com o mesmo `id` substitui o
   * anterior em vez de duplicar. Pedidos de outra sessão são ignorados; sem
   * sessão conhecida, a do pedido passa a ser a sessão activa.
   */
  add(request: PermissionRequest, fromSubagent = false): void {
    if (fromSubagent) {
      // Pedido de um subagente (sessão filha), já encaminhado para esta conversa.
      if (this.sessionID !== undefined) this.byID.set(request.id, request)
      return
    }
    if (this.sessionID === undefined) this.sessionID = request.sessionID
    if (request.sessionID !== this.sessionID) return
    this.byID.set(request.id, request)
  }

  /** Pedido pendente pelo id, ou `undefined`. */
  get(permissionID: string): PermissionRequest | undefined {
    return this.byID.get(permissionID)
  }

  /** Esquece um pedido já resolvido. Id desconhecido não faz nada. */
  resolve(permissionID: string): void {
    this.byID.delete(permissionID)
  }

  /** Cópia das pendentes da sessão indicada, por ordem de chegada — para repor no webview. */
  forSession(sessionID: string): PermissionRequest[] {
    if (sessionID !== this.sessionID) return []
    return [...this.byID.values()]
  }
}

/**
 * Validação de uma resposta manual a uma permissão vinda do webview (T33):
 * devolve a mensagem de erro em português de Portugal quando a resposta
 * não pode ser enviada, ou `undefined` quando pode. Sem isto, responder
 * sem ligação (`bridge` undefined) ou para outra sessão que não a activa
 * terminava em silêncio — o webview já tinha desactivado os botões do
 * cartão do pedido e ele ficava desactivado e pendente sem explicação.
 * Em falha, quem chama avisa o webview (`permissionFailed`) para voltar
 * a activar o cartão e mostrar o erro.
 */
export function validatePermissionReply(input: {
  activeSessionID: string | undefined
  hasBridge: boolean
  sessionID: unknown
  permissionID: unknown
  /** A sessão do pedido é um subagente (filha) da sessão activa. */
  fromSubagent?: boolean
}): string | undefined {
  const { activeSessionID, hasBridge, sessionID, permissionID, fromSubagent } = input ?? {}
  if (
    typeof sessionID !== "string" ||
    sessionID.trim() === "" ||
    typeof permissionID !== "string" ||
    permissionID.trim() === ""
  ) {
    return "Pedido de permissão inválido: não foi possível responder."
  }
  if (!hasBridge) {
    return "Não há ligação ao servidor: não foi possível responder ao pedido de permissão."
  }
  if (!activeSessionID || (sessionID !== activeSessionID && !fromSubagent)) {
    return "Este pedido de permissão é de outra sessão: não foi possível responder-lhe."
  }
  return undefined
}

// ---------- Modos de permissão (T14) ----------

/** Modos pela ordem do ciclo do `Shift+Tab` (a mesma do seletor no cabeçalho). */
export const PERMISSION_MODES: readonly PermissionMode[] = ["ask", "acceptEdits", "auto", "plan"]

/** Verdadeiro só para os modos conhecidos do contrato. */
export function isPermissionMode(value: unknown): value is PermissionMode {
  return value === "ask" || value === "acceptEdits" || value === "auto" || value === "plan"
}

/** Rótulo em português de Portugal de cada modo, como no seletor. */
export function permissionModeLabel(mode: PermissionMode): string {
  switch (mode) {
    case "acceptEdits":
      return "Aceitar edições"
    case "auto":
      return "Automático"
    case "plan":
      return "Plan"
    default:
      return "Perguntar"
  }
}

/**
 * Próximo modo do ciclo `ask -> acceptEdits -> auto -> plan -> ask` (o
 * `Shift+Tab` do input). Um valor desconhecido conta como sem modo e cai no
 * primeiro (`ask`): é o modo de hoje, o mais seguro.
 */
export function nextPermissionMode(mode: unknown): PermissionMode {
  if (mode === "ask") return "acceptEdits"
  if (mode === "acceptEdits") return "auto"
  if (mode === "auto") return "plan"
  return "ask"
}

/**
 * Decisão de auto-aprovação de um pedido de permissão: devolve a resposta a
 * enviar sem perguntar, ou `undefined` para mostrar o pedido ao utilizador.
 *
 * Só o modo `acceptEdits` aprova, e só permissões `edit` (com `always`, que o
 * servidor guarda para esta sessão). `bash` nunca é aprovado automaticamente
 * — nem em `acceptEdits` — e os modos `ask`/`plan` perguntam sempre, como
 * hoje. O tipo é comparado sem caixa nem espaços à volta, porque o que chega
 * do servidor não é garantido em minúsculas.
 */
export function autoReply(mode: PermissionMode, permissionType: string): "always" | undefined {
  if (mode !== "acceptEdits") return undefined
  if (typeof permissionType !== "string") return undefined
  return permissionType.trim().toLowerCase() === "edit" ? "always" : undefined
}

/**
 * Agente depois de trocar de modo: entrar em `plan` põe o agente `plan`;
 * sair de `plan` (para `ask` ou `acceptEdits`) volta ao agente `build`;
 * qualquer outra troca mantém o agente actual. Um agente actual desconhecido
 * conta como `build` (o predefinido).
 */
export function agentAfterModeChange(
  previousMode: PermissionMode,
  nextMode: PermissionMode,
  currentAgent: AgentName,
): AgentName {
  if (nextMode === "plan") return "plan"
  if (previousMode === "plan") return "build"
  // Qualquer agente primário escolhido na pílula (T52) mantém-se: entrar ou
  // sair de `acceptEdits` não volta ao `build` por omissão.
  return typeof currentAgent === "string" && currentAgent.trim() !== "" ? currentAgent : "build"
}
