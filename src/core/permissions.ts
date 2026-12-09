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
import type { PermissionRequest } from "../protocol"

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
  add(request: PermissionRequest): void {
    if (this.sessionID === undefined) this.sessionID = request.sessionID
    if (request.sessionID !== this.sessionID) return
    this.byID.set(request.id, request)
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
