/**
 * Fila de mensagens enviadas enquanto o agente está ocupado (T18): Enter com
 * o agente a trabalhar não manda logo a mensagem — fica em fila, visível e
 * removível no webview, e é enviada quando o estado passa a `idle`.
 *
 * Lógica pura (sem imports de `vscode`), testável em Node. A extensão é quem
 * guarda a fila (como as permissões pendentes de T04): é ela quem sabe se o
 * agente está ocupado, captura os chips/modelo/agente no momento em que a
 * mensagem entra na fila e a envia quando a sessão fica idle. O webview só
 * pinta a lista (`queueChanged`) e pede remoções (`removeQueued`).
 *
 * Parar o agente (`abort`, pelo botão "Parar" ou pelo `Esc` no input) limpa a
 * fila na extensão: parar tem de parar tudo, senão a mensagem seguinte da fila
 * arrancava mal o agente parasse. Trocar de sessão descarta a fila anterior,
 * como as permissões pendentes e os provisórios do T17. Um erro de quota ou um
 * `session.error` pausa a fila (revisão T18): o `idle` que vem a seguir ao erro
 * não pode drenar a mensagem seguinte para o mesmo modelo esgotado; a retoma é
 * manual (botão "Retomar fila" ou um envio à mão).
 */
import type { AgentName, ContextChip, QueuedMessage } from "../protocol"

/** Parts de uma mensagem em fila: as mesmas formas de `PromptPart` na bridge. */
export type QueuedPromptPart =
  | { type: "text"; text: string; synthetic?: boolean }
  | { type: "file"; mime: string; filename: string; url: string }

/**
 * Uma mensagem em fila, já com tudo o que o envio precisa: texto, modelo,
 * agente, variante de esforço (T41) e a fotografia dos chips/parts no
 * momento em que entrou na fila (os chips actuais do input podem mudar
 * enquanto ela espera). Só `id`/`text`/`chips` vão para o webview
 * (`toQueuedMessage`); o resto fica na extensão.
 */
export interface QueuedSend {
  id: string
  sessionID: string
  text: string
  modelID: string
  agent: AgentName
  /**
   * Variante de esforço escolhida para o modelo no momento em que a
   * mensagem entrou na fila (T41), já validada contra as variantes que o
   * modelo oferece; ausente é o "Padrão" (prompt sem `variant`). Fica na
   * extensão, como o modelo: `toQueuedMessage` não o projeta.
   */
  variant?: string
  chips: ContextChip[]
  parts: QueuedPromptPart[]
  /**
   * Os mesmos chips com as parts de cada um (T55), para "Editar" os devolver
   * ao compositor exactamente como estavam: um chip pode ter mais do que uma
   * part (símbolo, pasta). Só na extensão.
   */
  chipParts?: { chip: ContextChip; part: QueuedPromptPart; extraParts?: QueuedPromptPart[] }[]
  /**
   * Candidatos de caminho do alvo quando a mensagem vem do chat inline
   * (T22): só na extensão, nunca para o webview (`toQueuedMessage` não o
   * projeta) — é com eles que, ao entregar a mensagem, se regista a espera
   * do diff do ficheiro no fim da volta. Ausente nas mensagens do chat.
   */
  inlineFileCandidates?: string[]
  /**
   * Âncora do editor para o pedido inline (T60): ficheiro/linha/coluna
   * fotografados pelo chamador (extension.ts/chatView.ts), para mostrar o
   * "a trabalhar…" na linha original e revelar a primeira edição desta
   * volta. Só na extensão, nunca para o webview.
   */
  inlineAnchor?: import("./inlineRequest").InlineAnchor
  /**
   * Comando shell do modo `!` (T48): quando presente, `text` é a bolha
   * (`! <comando>`) e `command` é o comando sem o `!`, para a entrega
   * chamar `runShell` em vez de `prompt`. Só na extensão, como o modelo:
   * `toQueuedMessage` não o projeta — a fila mostra a bolha como as outras.
   */
  shellCommand?: string
  /**
   * Extension-built prompt (T56 plan implement/feedback, T22/T23
   * prepared prompts, compaction/test sends; review C1): the text was
   * not typed by the user as-is, so it never enters the auto-mode
   * classifier's recent-messages context. Stored on the entry itself
   * so the provenance survives the queue (a queued synthetic prompt
   * delivered later is still synthetic). Only on the extension side,
   * like the model: `toQueuedMessage` never projects it.
   */
  synthetic?: boolean
}

/** Projeção de uma mensagem em fila para o webview: sem modelo, parts nem sessão. */
export function toQueuedMessage(entry: QueuedSend): QueuedMessage {
  return {
    id: entry.id,
    text: entry.text,
    chips: entry.chips.map((c) => ({ ...c })),
  }
}

/**
 * Decidir se uma mensagem nova entra na fila em vez de ser enviada já:
 * com o agente ocupado (`busy`) ou com mensagens à frente dela na fila
 * (uma fila parada por um erro não pode ser saltada pela seguinte).
 */
export function shouldQueueMessage(busy: boolean, queued: number): boolean {
  return busy || queued > 0
}

/**
 * Como uma mensagem enviada com o agente ocupado deve entrar (T55, G6):
 * - `queue`: fica em fila, como hoje (Enter / "Pôr na fila");
 * - `steer`: vai já para o servidor a meio da volta ("Orientar", Ctrl+Enter):
 *   a sonda T55 confirmou que o `prompt_async` a meio de uma volta é aceite
 *   e guardado de imediato, sendo respondido assim que a tool actual acaba;
 * - `stopAndSend`: aborta a volta actual e envia já ("Parar e enviar",
 *   Ctrl+Shift+Enter); a sonda confirmou que o prompt é aceite logo após o
 *   abort e que a mensagem parcial do assistente fica no histórico.
 */
export type SendDelivery = "queue" | "steer" | "stopAndSend"

/**
 * Resolve a entrega pretendida com o estado da conversa (T55): sem agente
 * ocupado não há volta a orientar nem a parar — tudo devolve `queue`, que o
 * chamador trata como envio directo quando a fila está vazia (o caminho
 * actual de `send`). Com a conversa ocupada, `queue` mantém o comportamento
 * actual; `steer` só vale com a fila vazia (com fila à frente continua
 * `queue`, para não saltar ninguém a meio de uma fila pausada por erro) e
 * `stopAndSend` vale sempre que está ocupado.
 */
export function resolveSendDelivery(
  requested: SendDelivery | undefined,
  busy: boolean,
  queued: number,
): SendDelivery {
  const want = requested === "steer" || requested === "stopAndSend" ? requested : "queue"
  if (!busy) return "queue"
  if (want === "queue") return "queue"
  if (want === "steer") return queued > 0 ? "queue" : "steer"
  return "stopAndSend"
}

/** Mover um item da fila para a frente (drag-and-drop, T55): o novo índice, com limites. */
export function clampQueueIndex(toIndex: number, size: number): number {
  if (!Number.isFinite(toIndex) || size <= 0) return 0
  const n = Math.trunc(toIndex)
  if (n < 0) return 0
  if (n > size - 1) return size - 1
  return n
}

/** Classificação de um erro da bridge para efeitos da fila (a mesma de `RetryKind`). */
export type QueueErrorKind = "quota" | "rate" | "other"

/**
 * Sinal de erro já classificado pela bridge, sem texto: `errorKind` é a
 * classificação (`quota`/`rate`/`other`, ver `classifyRetry` em
 * `core/events.ts`) e `sessionError` marca os erros vindos de um evento
 * `session.error` do servidor.
 */
export interface QueueErrorSignal {
  errorKind?: QueueErrorKind
  sessionError?: boolean
}

/**
 * Decidir se um erro pausa a fila (revisão T18): um erro de quota pausa —
 * a bridge cancela o pedido e a seguir vem um `idle` que drenaria a
 * mensagem seguinte para o mesmo modelo esgotado — e um `session.error`
 * também pausa, seja qual for a classificação. Um limite por minuto
 * (`rate`) não pausa: a bridge está a repetir com o agente ocupado e o
 * dreno só acontece ao `idle` a sério. Retomar é manual (botão
 * "Retomar fila" ou enviar uma mensagem à mão); até lá nada é drenado.
 */
export function shouldPauseQueueOnError(signal: QueueErrorSignal | undefined | null): boolean {
  if (!signal) return false
  return signal.sessionError === true || signal.errorKind === "quota"
}

/**
 * Texto que o `↑` com o input vazio recupera: a última mensagem do
 * utilizador, só quando o input está mesmo vazio (sem espaços) e há uma
 * última mensagem não-vazia. Qualquer outro caso devolve `undefined` e a
 * tecla segue o seu caminho normal.
 */
export function recoverLastMessage(
  inputValue: string,
  lastUserText: string | undefined,
): string | undefined {
  if (inputValue !== "") return undefined
  if (typeof lastUserText !== "string" || lastUserText.trim() === "") return undefined
  return lastUserText
}

export class MessageQueue {
  /** Sessão dona da fila; `undefined` enquanto nenhuma é conhecida. */
  private sessionID: string | undefined
  /** Mensagens em fila, por ordem de chegada (FIFO). */
  private items: QueuedSend[] = []
  /**
   * Fila pausada por um erro (revisão T18, ver `shouldPauseQueueOnError`):
   * enquanto estiver `true` nada é drenado, nem ao passar a `idle` — a
   * mensagem seguinte iria para o mesmo modelo esgotado. Sai da pausa por
   * retoma explícita (`resumeQueue` ou um envio manual, decididos na
   * extensão) ou quando a fila cai (`clear`/troca de sessão).
   */
  private pausedFlag = false

  /**
   * Fixa a sessão activa. Mudar para outra sessão (ou para nenhuma) descarta
   * a fila da anterior e a pausa; repetir a mesma sessão não mexe em nada.
   * É o mesmo contrato de `PendingPermissions.setSession`.
   */
  setSession(sessionID: string | undefined): void {
    if (sessionID === this.sessionID) return
    this.sessionID = sessionID
    this.items = []
    this.pausedFlag = false
  }

  /** Sessão dona da fila, ou `undefined` enquanto nenhuma é conhecida. */
  get currentSessionID(): string | undefined {
    return this.sessionID
  }

  /** Quantas mensagens estão em fila. */
  get size(): number {
    return this.items.length
  }

  /** Se a fila está pausada por um erro (revisão T18): nada drena até retomar. */
  get paused(): boolean {
    return this.pausedFlag
  }

  /** Pausa a fila: o próximo `idle` já não drena a mensagem seguinte (ver `shouldPauseQueueOnError`). */
  pause(): void {
    this.pausedFlag = true
  }

  /** Retoma a fila depois da pausa (botão "Retomar fila" ou envio manual). */
  resume(): void {
    this.pausedFlag = false
  }

  /**
   * Põe uma mensagem no fim da fila. Sem sessão conhecida, a da mensagem
   * passa a ser a activa; mensagem de outra sessão, sem id, sem sessão ou
   * com texto vazio/só espaços são ignoradas, assim como um `id` já em
   * fila. Devolve `true` se ficou em fila.
   */
  enqueue(entry: QueuedSend): boolean {
    if (!entry || !entry.id || !entry.sessionID) return false
    if (typeof entry.text !== "string") return false
    // Sem texto só entra quando leva anexos (ex.: só uma imagem, T51).
    if (entry.text.trim() === "" && entry.chips.length === 0) return false
    if (this.sessionID === undefined) this.sessionID = entry.sessionID
    if (entry.sessionID !== this.sessionID) return false
    if (this.items.some((e) => e.id === entry.id)) return false
    this.items.push(entry)
    return true
  }

  /** Tira uma mensagem da fila pelo id (o botão de remover). Id desconhecido não faz nada. */
  remove(id: string): boolean {
    const idx = this.items.findIndex((e) => e.id === id)
    if (idx < 0) return false
    this.items.splice(idx, 1)
    return true
  }

  /** Item em fila pelo id, sem o tirar (o "Enviar agora" / "Editar" decidem depois). */
  get(id: string): QueuedSend | undefined {
    return this.items.find((e) => e.id === id)
  }

  /** Índice de um item em fila, ou -1 quando não está. */
  indexOf(id: string): number {
    return this.items.findIndex((e) => e.id === id)
  }

  /**
   * Reordena a fila (drag-and-drop, T55): move o item `id` para `toIndex`
   * (0-based, limitado ao tamanho). Devolve `true` quando a ordem mudou;
   * id desconhecido, índice inválido ou já na posição devolvem `false`.
   */
  move(id: string, toIndex: number): boolean {
    const from = this.items.findIndex((e) => e.id === id)
    if (from < 0) return false
    const to = clampQueueIndex(toIndex, this.items.length)
    if (to === from) return false
    const [item] = this.items.splice(from, 1)
    this.items.splice(to, 0, item)
    return true
  }

  /**
   * Tira o item `id` da fila e devolve-o, para ser enviado já ("Enviar
   * agora", T55): quem chama decide a entrega (steer/stopAndSend/directa)
   * conforme o estado da conversa. Id desconhecido devolve `undefined`.
   */
  take(id: string): QueuedSend | undefined {
    const idx = this.items.findIndex((e) => e.id === id)
    if (idx < 0) return undefined
    return this.items.splice(idx, 1)[0]
  }

  /**
   * Devolve à fila, na posição dada, uma mensagem tirada com `take` cujo
   * envio falhou (T55). Não faz nada se a sessão mudou entretanto ou se o
   * id já lá está.
   */
  restore(entry: QueuedSend, index: number): boolean {
    if (entry.sessionID !== this.sessionID) return false
    if (this.items.some((e) => e.id === entry.id)) return false
    const at = Math.max(0, Math.min(Math.trunc(index) || 0, this.items.length))
    this.items.splice(at, 0, entry)
    return true
  }

  /**
   * Tira e devolve a mensagem mais antiga em fila, para a extensão a enviar
   * quando a sessão passa a `idle`. Fila vazia devolve `undefined`.
   */
  takeNext(): QueuedSend | undefined {
    return this.items.shift()
  }

  /**
   * Esvazia a fila e levanta a pausa, mantendo a sessão fixada (parar o
   * agente, "Limpar" da fila pausada, T18).
   */
  clear(): void {
    this.items = []
    this.pausedFlag = false
  }

  /** Lista para o webview, por ordem de chegada: cópia (mexer nela não mexe na fila). */
  list(): QueuedMessage[] {
    return this.items.map(toQueuedMessage)
  }
}
