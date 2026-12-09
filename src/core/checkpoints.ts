/**
 * Associação entre o id provisório de uma mensagem enviada ao vivo e o id
 * real que o servidor lhe dá (T17, revisão): sem isto, o botão "Voltar a
 * este ponto" só funcionava nas mensagens vindas do histórico, porque a
 * bolha otimista leva um UUID que o servidor não conhece.
 *
 * A extensão mostra a bolha logo ao enviar, com um id provisório, e o
 * servidor responde depois com `message.updated` (`role === "user"`) já com
 * o id real (`msg_…`). Esta fila guarda os provisórios por enviar ainda por
 * associar, por ordem de envio: cada id real que chega da sessão activa
 * associa-se ao provisório mais antigo pendente. Chegadas sem provisório
 * pendente — mensagens de slash commands e de comandos do projeto, que
 * também geram mensagens do utilizador no servidor mas não passam por
 * `send`, ou repetições que a bridge já devia ter filtrado — são ignoradas
 * e não consomem nada da fila.
 *
 * Lógica pura (sem imports de `vscode`), testável em Node.
 */

/** Um provisório já associado ao id real do servidor. */
export interface UserMessageAssociation {
  /** Id provisório (UUID) com que a bolha foi mostrada ao webview. */
  tempID: string
  /** Id real do servidor (`msg_…`) para essa mesma mensagem. */
  messageID: string
}

export class PendingUserMessageIDs {
  /** Sessão dona da fila; `undefined` enquanto nenhuma é conhecida. */
  private sessionID: string | undefined
  /** Ids provisórios ainda por associar, por ordem de envio. */
  private queue: string[] = []
  /** Provisório -> real, das associações já feitas nesta sessão. */
  private readonly realByTemp = new Map<string, string>()
  /** Ids reais já associados, para uma repetição não consumir outro provisório. */
  private readonly associatedReal = new Set<string>()

  /**
   * Fixa a sessão activa. Mudar para outra sessão (ou para nenhuma) descarta
   * a fila e as associações da anterior; repetir a mesma sessão não mexe
   * em nada. É o mesmo contrato de `PendingPermissions.setSession`.
   */
  setSession(sessionID: string | undefined): void {
    if (sessionID === this.sessionID) return
    this.sessionID = sessionID
    this.clear()
  }

  /** Esvazia a fila e as associações, mantendo a sessão fixada. */
  clear(): void {
    this.queue = []
    this.realByTemp.clear()
    this.associatedReal.clear()
  }

  /**
   * Põe um id provisório no fim da fila, quando uma mensagem é enviada
   * nesta sessão. Sem sessão conhecida, a do envio passa a ser a activa;
   * envio de outra sessão, id vazio ou id já pendente/associado são
   * ignorados. Devolve `true` se ficou pendente.
   */
  add(tempID: string, sessionID: string): boolean {
    if (!tempID || !sessionID) return false
    if (this.sessionID === undefined) this.sessionID = sessionID
    if (sessionID !== this.sessionID) return false
    if (this.queue.includes(tempID) || this.realByTemp.has(tempID)) return false
    this.queue.push(tempID)
    return true
  }

  /**
   * Tira um provisório da fila sem o associar (o envio falhou no servidor:
   * esse id nunca vai chegar, e deixá-lo na fila roubaria o id real da
   * mensagem seguinte). Id já associado ou desconhecido não faz nada.
   * Devolve `true` se estava pendente.
   */
  discard(tempID: string): boolean {
    const idx = this.queue.indexOf(tempID)
    if (idx < 0) return false
    this.queue.splice(idx, 1)
    return true
  }

  /**
   * Associa o id real que acabou de chegar ao provisório mais antigo
   * pendente e devolve a associação, para a extensão a mandar ao webview
   * (`userMessageID`). Sem pendente, de outra sessão, com id vazio ou com
   * um id real já associado devolve `undefined` (ignorar) e não consome
   * nada da fila — é o caso das mensagens que os slash commands e os
   * comandos do projeto geram no servidor sem passar por `send`.
   */
  associate(sessionID: string, messageID: string): UserMessageAssociation | undefined {
    if (!messageID || sessionID !== this.sessionID) return undefined
    if (this.associatedReal.has(messageID)) return undefined
    const tempID = this.queue.shift()
    if (tempID === undefined) return undefined
    this.realByTemp.set(tempID, messageID)
    this.associatedReal.add(messageID)
    return { tempID, messageID }
  }

  /** Id real já associado a um provisório desta sessão, ou `undefined`. */
  realIDFor(tempID: string): string | undefined {
    return this.realByTemp.get(tempID)
  }

  /** Cópia dos provisórios ainda por associar, por ordem de envio. */
  pending(): string[] {
    return [...this.queue]
  }

  /** Sessão dona da fila, ou `undefined` enquanto nenhuma é conhecida. */
  get currentSessionID(): string | undefined {
    return this.sessionID
  }
}
