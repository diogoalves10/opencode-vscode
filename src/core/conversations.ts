/**
 * Propriedade das conversas (T42): quem (sidebar ou separador) é dono de
 * cada sessão do servidor, para onde vai cada evento da bridge e o que um
 * separador restaurado pelo serializador volta a ligar. Lógica pura (sem
 * imports de `vscode`), testável em Node: a parte VS Code fica fina —
 * `ChatRuntime` guarda um registo destes e pergunta-lhe.
 *
 * Invariantes:
 * - uma sessão tem no máximo um dono, e um dono tem no máximo uma sessão
 *   de cada vez (dupla propriedade é recusada, nunca silenciosa);
 * - mover uma sessão da sidebar para um separador transfere a propriedade
 *   sem passar por um estado em que as duas conversas a reclamam;
 * - fechar um controlador liberta a sessão, sem a apagar no servidor.
 */

/** Estado persistido de um separador, vindo do `setState` do webview (T42). */
export interface PanelState {
  /** Sessão a que o separador estava ligado quando foi serializado. */
  sessionID?: string
  /** Modelo guardado pelo webview (já vive no estado dele; só viaja aqui). */
  model?: string
  /** Agente guardado pelo webview (idem). */
  agent?: string
}

/** Forma mínima de um evento da bridge para efeitos de encaminhamento. */
export interface RoutableEvent {
  kind: string
  sessionID?: string
  /** Pedidos de permissão novos trazem a sessão dentro do pedido. */
  request?: { sessionID: string }
  /** `permission.replied` pode não trazer sessão (forma atual do servidor). */
  permissionID?: string
  /** Resolução de uma pergunta (`question.replied`/`rejected`). */
  questionID?: string
}

/** Fotografia de um controlador para o encaminhamento puro de eventos. */
export interface ConversationSnapshot {
  id: string
  sessionID?: string
  busy: boolean
  /** Permissões pendentes conhecidas deste controlador (ids). */
  pendingPermissionIDs?: readonly string[]
  /** Perguntas pendentes conhecidas deste controlador (ids). */
  pendingQuestionIDs?: readonly string[]
}

function clean(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined
}

/**
 * Valida o estado que o serializador recebe de um separador: tolerante a
 * tudo o resto (estado ausente, de outra versão, com lixo) — o que não for
 * texto não vazio cai fora e o separador arranca com uma sessão nova.
 */
export function parsePanelState(state: unknown): PanelState {
  if (!state || typeof state !== "object") return {}
  const rec = state as Record<string, unknown>
  const sessionID = clean(rec.sessionID)
  const model = clean(rec.model)
  const agent = clean(rec.agent)
  return {
    ...(sessionID ? { sessionID } : {}),
    ...(model ? { model } : {}),
    ...(agent ? { agent } : {}),
  }
}

/**
 * Título do separador (T42): `OpenCode: <título da sessão>`; sem título
 * conhecido vale a sessão genérica, e sem sessão nenhuma a conversa nova —
 * nunca um id cru de sessão à frente do utilizador.
 */
export function panelTitle(sessionTitle?: string, sessionID?: string): string {
  const title = clean(sessionTitle)
  if (title) return `OpenCode: ${title}`
  return clean(sessionID) ? "OpenCode: sessão" : "OpenCode: nova conversa"
}

/** Registo de propriedade controlador ↔ sessão (ver o cabeçalho do módulo). */
export class ConversationRegistry {
  private readonly byController = new Map<string, string>()
  private readonly bySession = new Map<string, string>()

  /** Regista um controlador novo; `false` se o id já existe (nada muda). */
  register(id: string): boolean {
    const cid = clean(id)
    if (!cid || this.byController.has(cid)) return false
    this.byController.set(cid, "")
    return true
  }

  has(id: string): boolean {
    return this.byController.has(id)
  }

  /** Ids por ordem de registo (a sidebar regista-se primeiro). */
  ids(): string[] {
    return [...this.byController.keys()]
  }

  get size(): number {
    return this.byController.size
  }

  /** Sessão actual do controlador; `undefined` se ainda não tem nenhuma. */
  sessionOf(id: string): string | undefined {
    const sid = this.byController.get(id)
    return sid ? sid : undefined
  }

  /** Controlador dono de uma sessão; `undefined` se ninguém a reclama. */
  ownerOf(sessionID: string): string | undefined {
    const sid = clean(sessionID)
    return sid ? this.bySession.get(sid) : undefined
  }

  /** Destino de um evento dessa sessão: o mesmo que `ownerOf`. */
  controllerForSession(sessionID: string): string | undefined {
    return this.ownerOf(sessionID)
  }

  /**
   * Dá uma sessão a um controlador. Recusa (`false`, nada muda) se outro
   * controlador já é dono dela — duas conversas a pintar a mesma sessão
   * duplicariam bolhas e disputariam permissões. Reclamar a mesma sessão
   * outra vez é um no-op com sucesso; reclamar outra liberta a anterior.
   */
  claim(id: string, sessionID: string): boolean {
    const cid = clean(id)
    const sid = clean(sessionID)
    if (!cid || !sid || !this.byController.has(cid)) return false
    const owner = this.bySession.get(sid)
    if (owner !== undefined && owner !== cid) return false
    this.releaseSessionOf(cid)
    this.byController.set(cid, sid)
    this.bySession.set(sid, cid)
    return true
  }

  /** Liberta a sessão do controlador (fica registado, sem sessão). */
  release(id: string): string | undefined {
    if (!this.byController.has(id)) return undefined
    return this.releaseSessionOf(id)
  }

  /**
   * Move a propriedade de uma sessão para outro controlador (T42: o botão
   * da sidebar que leva a conversa para um separador). Atómico: sai do
   * dono anterior e entra no novo sem cliente intermédio; a sessão que o
   * destino tinha antes fica liberta. Devolve o dono anterior, ou
   * `undefined` se ninguém a tinha ou se o destino não existe — nesse
   * último caso a propriedade não muda (o chamador confirma pelo registo).
   */
  transfer(sessionID: string, toID: string): string | undefined {
    const sid = clean(sessionID)
    const cid = clean(toID)
    if (!sid || !cid || !this.byController.has(cid)) return undefined
    const from = this.bySession.get(sid)
    if (from === cid) return from
    if (from !== undefined) this.releaseSessionOf(from)
    this.releaseSessionOf(cid)
    this.byController.set(cid, sid)
    this.bySession.set(sid, cid)
    return from
  }

  /** Remove o controlador e liberta a sua sessão; devolve-a, se havia. */
  unregister(id: string): string | undefined {
    if (!this.byController.has(id)) return undefined
    const sid = this.releaseSessionOf(id)
    this.byController.delete(id)
    return sid
  }

  private releaseSessionOf(id: string): string | undefined {
    const sid = this.byController.get(id)
    if (!sid) return undefined
    this.byController.set(id, "")
    if (this.bySession.get(sid) === id) this.bySession.delete(sid)
    return sid
  }
}

/** Sessão de um evento da bridge, na forma que `onEvent` sempre usou. */
export function eventSessionID(ev: RoutableEvent): string | undefined {
  return ev.kind === "permission" || ev.kind === "question" ? ev.request?.sessionID : ev.sessionID
}

/**
 * Controladores que devem receber um evento (T42). Com sessão, só o dono
 * dela — um evento da sessão A nunca pinta no separador B. Sem sessão
 * (um `permission.replied` na forma atual, ou um erro genérico), a regra
 * antiga de um controlador só: quem tem o pedido pendente (`permissionID`)
 * ou, na falta dele, quem está ocupado. Sessão de ninguém: ninguém recebe.
 */
export function routeEvent(
  ev: RoutableEvent,
  controllers: readonly ConversationSnapshot[],
): string[] {
  const sid = eventSessionID(ev)
  if (sid !== undefined) {
    const owners = controllers.filter((c) => c.sessionID === sid).map((c) => c.id)
    // Resolução de um pedido de um subagente (sessão filha sem dono): vai a
    // quem o tem pendente, como as resoluções sem sessão.
    if (owners.length > 0 || (ev.kind !== "permissionResolved" && ev.kind !== "questionResolved")) return owners
  }
  if (ev.kind === "permissionResolved" && ev.permissionID) {
    const holders = controllers
      .filter((c) => (c.pendingPermissionIDs ?? []).includes(ev.permissionID as string))
      .map((c) => c.id)
    if (holders.length > 0) return holders
  }
  if (ev.kind === "questionResolved") {
    // Uma pergunta resolvida só interessa a quem a tem aberta.
    const id = ev.questionID
    return id ? controllers.filter((c) => (c.pendingQuestionIDs ?? []).includes(id)).map((c) => c.id) : []
  }
  return controllers.filter((c) => c.busy).map((c) => c.id)
}
