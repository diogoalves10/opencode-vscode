/**
 * Chat inline (T22): `Ctrl+I` no editor abre uma caixa, a instrução é
 * enviada com a seleção (ou o ficheiro inteiro, sem seleção) como contexto
 * pelo agente `build` e, no fim da volta, abre-se o diff desse ficheiro
 * reutilizando o "Ver diff" do T20 (`viewFileDiff` na extensão).
 *
 * Lógica pura (sem imports de `vscode`), testável em Node: quem lê o editor
 * e mostra a caixa é a extensão (`src/extension.ts`/`src/chatView.ts`), que
 * entrega aqui só o texto digitado e os candidatos de caminho do ficheiro
 * (caminho relativo ao workspace, já sem o sufixo `#L..`, e caminho
 * absoluto). Resta a decisão de
 * quando abrir o diff: a fotografia do `session.diff` só é a do fim da
 * volta depois de a sessão passar a `idle` (é nesse `idle` que a bridge
 * pede a leitura agregada dos diffs) — por isso a espera (`InlineDiffWaiter`)
 * só se resolve na primeira fotografia que chegar a seguir ao `idle`, e
 * resolve-se sempre: sem alteração nesse ficheiro, mais vale não abrir
 * nada do que abrir o diff de uma volta seguinte que calhe a mexer nele.
 */
import type { FileChange } from "./diff"
import type { AgentName } from "../protocol"

/** Pedido já validado do chat inline: texto aparado, agente fixo e tipo de contexto. */
export interface InlineChatRequest {
  text: string
  agent: AgentName
  contextKind: "selection" | "file"
}

/**
 * Valida a instrução digitada na caixa do `Ctrl+I`: vazia ou só espaços
 * não envia nada (`undefined`); o resto vai aparado, com o agente `build`
 * (a tarefa é editar, como no Copilot inline) e o tipo de contexto que o
 * editor tinha no momento — seleção activa ou ficheiro inteiro.
 */
export function prepareInlineChat(
  instruction: unknown,
  hasSelection: boolean,
): InlineChatRequest | undefined {
  if (typeof instruction !== "string") return undefined
  const text = instruction.trim()
  if (text === "") return undefined
  return { text, agent: "build", contextKind: hasSelection ? "selection" : "file" }
}

/**
 * Chave de casamento de um caminho: a mesma normalização de `fileChangeKey`
 * em `src/core/diff.ts` (apara, troca `\` por `/`, tira o `./` inicial),
 * mais minúsculas para casar no Windows. Duplicada de propósito: os módulos
 * `core/` só se importam entre si com tipos, porque os testes correm os
 * `.ts` directamente em Node e um import de runtime entre módulos exigia
 * extensão explícita — a normalização de quem chama (tirar `#L..`/`:linha`
 * com `parseFileRef`) fica na extensão, que já a importa.
 */
function fileKey(file: string): string {
  let key = file.trim().replace(/\\/g, "/")
  while (key.startsWith("./")) key = key.slice(2)
  return key.toLowerCase()
}

/** Parece um caminho absoluto já normalizado (`c:/proj/a.ts` ou `/proj/a.ts`)? */
function isAbsoluteKey(key: string): boolean {
  return key.startsWith("/") || /^[a-z]:\//.test(key)
}

/**
 * O ficheiro alterado que corresponde ao alvo do inline chat, ou
 * `undefined` quando nenhum casa (a volta não mexeu nesse ficheiro — nada
 * a abrir). Os candidatos são caminhos já sem sufixo de linhas (o relativo
 * do chip, do qual a extensão tira o `#L10-20` da seleção, e o absoluto do
 * editor); o servidor pode devolver qualquer um dos dois. Casamento exacto primeiro;
 * sem ele, sufixo com fronteira de pasta só quando um dos lados é absoluto
 * (relativo contra relativo com prefixo diferente são ficheiros
 * diferentes) e só se apontar a um único ficheiro — ambíguo não abre nada.
 * Devolve o `file` tal como o servidor o deu, pronto para o `viewFileDiff`
 * do T20 (que procura pela chave normalizada desse caminho).
 */
export function inlineDiffFile(
  changes: readonly FileChange[],
  candidates: readonly string[],
): string | undefined {
  const targets = [...new Set(candidates.map(fileKey).filter((t) => t !== ""))]
  if (targets.length === 0 || changes.length === 0) return undefined
  for (const change of changes) {
    if (targets.includes(fileKey(change.file))) return change.file
  }
  const suffixMatches = changes.filter((change) => {
    const key = fileKey(change.file)
    return targets.some(
      (t) =>
        (isAbsoluteKey(key) || isAbsoluteKey(t)) &&
        (key.endsWith("/" + t) || t.endsWith("/" + key)),
    )
  })
  return suffixMatches.length === 1 ? suffixMatches[0].file : undefined
}

/** Decisão de uma espera resolvida: o ficheiro a abrir, ou `undefined` quando a volta não o alterou. */
export interface InlineDiffDecision {
  file: string | undefined
}

interface PendingInlineDiff {
  id: number
  sessionID: string
  candidates: string[]
  /** A volta já acabou (a sessão passou a `idle`): a próxima fotografia é a do fim. */
  idleSeen: boolean
}

/**
 * Esperas do "abrir o diff no fim" dos envios inline (T22), por ordem de
 * entrega: cada envio entregue (directo ou drenado da fila, T18) regista a
 * sua e o `idle` marca a mais antiga ainda por marcar — as voltas acabam
 * por ordem, mesmo com mensagens em fila. Uma fotografia do `session.diff`
 * só resolve a espera mais antiga que já viu `idle`; fotografias a meio da
 * volta não resolvem nem descartam nada. Resolver é sempre definitivo: com
 * ou sem alteração no ficheiro, a espera sai da lista para nunca abrir o
 * diff de uma volta posterior por engano. Um erro que cancela a volta
 * (quota/`session.error`) descarta a espera mais antiga da sessão
 * (`dropOldest`), e trocar de sessão ou perder a ligação limpa tudo
 * (`clear`, chamado pela extensão com as restantes limpezas de sessão).
 */
export class InlineDiffWaiter {
  private nextID = 1
  private pending: PendingInlineDiff[] = []

  /** Quantas esperas estão registadas. */
  get size(): number {
    return this.pending.length
  }

  /**
   * Regista a espera de um envio inline já entregue e devolve o id para a
   * poder cancelar se a entrega falhar. Sem sessão ou sem candidato de
   * caminho válido não regista nada (`undefined`).
   */
  start(sessionID: string, candidates: readonly string[]): number | undefined {
    if (!sessionID) return undefined
    const usable = candidates.filter((c) => typeof c === "string" && fileKey(c) !== "")
    if (usable.length === 0) return undefined
    const id = this.nextID++
    this.pending.push({ id, sessionID, candidates: [...usable], idleSeen: false })
    return id
  }

  /** Cancela a espera de um envio (a entrega falhou antes de o servidor aceitar). */
  cancel(id: number): boolean {
    const idx = this.pending.findIndex((p) => p.id === id)
    if (idx < 0) return false
    this.pending.splice(idx, 1)
    return true
  }

  /** Descarta todas as esperas (mudança de sessão, perda da ligação). */
  clear(): void {
    this.pending = []
  }

  /** Marca a volta mais antiga da sessão como terminada (chegou o `idle`). */
  onIdle(sessionID: string): boolean {
    const waiter = this.pending.find((p) => p.sessionID === sessionID && !p.idleSeen)
    if (!waiter) return false
    waiter.idleSeen = true
    return true
  }

  /** Descarta a espera mais antiga da sessão sem a resolver (volta cancelada por erro). */
  dropOldest(sessionID: string): boolean {
    const idx = this.pending.findIndex((p) => p.sessionID === sessionID)
    if (idx < 0) return false
    this.pending.splice(idx, 1)
    return true
  }

  /**
   * Resolve a espera mais antiga da sessão que já viu `idle` com a
   * fotografia recebida: devolve-a tirada da lista (com o ficheiro a abrir,
   * ou `undefined` se a volta não alterou o alvo). Sem espera terminada
   * para esta sessão devolve `undefined` e não toca em nada.
   */
  takeOnDiff(
    sessionID: string,
    changes: readonly FileChange[],
  ): InlineDiffDecision | undefined {
    const idx = this.pending.findIndex((p) => p.sessionID === sessionID && p.idleSeen)
    if (idx < 0) return undefined
    const [waiter] = this.pending.splice(idx, 1)
    return { file: inlineDiffFile(changes, waiter.candidates) }
  }
}
