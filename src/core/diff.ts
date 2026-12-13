/**
 * Lógica pura das alterações da sessão (T20): conversão dos `FileDiff` do
 * SDK v1 (`{file, before, after, additions, deletions}`, do evento
 * `session.diff` e do endpoint `GET /session/{id}/diff`) e a lista do
 * working set mostrada na secção "Alterações".
 *
 * Atenção à forma real do servidor (confirmada pelo cenário e2e "diff" do
 * T20 no binário 1.19.6): os tipos do SDK v1 declaram `before`/`after` com
 * os conteúdos completos, mas o binário emite `{file, patch, additions,
 * deletions, status}` — `patch` é um diff unificado — nos resumos das
 * mensagens do utilizador (`summary.diffs`, o mesmo que o endpoint
 * `session.diff?messageID=…` devolve) e o evento `session.diff` chega com a
 * lista vazia. Por isso a conversão aceita as duas formas e, na de patch, o
 * conteúdo de antes reconstrói-se aplicando o patch ao contrário ao ficheiro
 * actual (`reverseApply`/`restoreBefore`): só há "antes" se todos os hunks
 * baterem exactamente no texto actual — senão o ficheiro mudou depois do
 * agente e o "Desfazer" fica desactivado. Os conteúdos/patches ficam na
 * extensão e nunca atravessam para o webview, que só recebe `UiFileChange`.
 *
 * Sem imports de `vscode`, testável em Node.
 */
import type { UiFileChange } from "../protocol"

/** Um ficheiro alterado pela sessão, já convertido, com os dois conteúdos. */
export interface FileChange {
  /**
   * Caminho tal como o servidor o devolve (relativo ao projecto ou absoluto);
   * quem resolve contra o workspace é a extensão (`chatView.ts`).
   */
  file: string
  /**
   * Conteúdo completo antes das edições da sessão (`""` num ficheiro criado)
   * na forma com `before`/`after`. Na forma de patch (a do binário real) é
   * `""` por desconhecido: o antes obtém-se com `restoreBefore` contra o
   * conteúdo actual, nunca daqui — não confundir com ficheiro criado.
   */
  before: string
  /** Conteúdo depois, na forma com `before`/`after`; `""` (desconhecido) na de patch. */
  after: string
  /**
   * Patches unificados por ordem, quando o servidor só traz `patch` (forma
   * real do binário, ver cabeçalho); lista vazia na forma com `before`/
   * `after`. Havendo vários (o ficheiro editado em mensagens diferentes), a
   * ordem é a de aplicação, e o antes reconstrói-se ao contrário.
   */
  patches: string[]
  /** Estado do servidor quando o traz (`added`/`modified`/`deleted`); omitido na outra forma. */
  status?: string
  additions: number
  deletions: number
}

function asRecord(v: unknown): Record<string, unknown> | undefined {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined
}

/** Contagem válida (inteiro >= 0); outro valor conta como ausente. */
function countField(rec: Record<string, unknown>, key: string): number | undefined {
  const v = rec[key]
  return typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.floor(v) : undefined
}

/**
 * Chave de identidade de um ficheiro alterado: caminho sem espaços à volta,
 * com `\` trocados por `/` e sem `./` inicial repetido. Não envolve `..` nem
 * resolve links: é só para casar o que o servidor devolveu com o que o
 * webview devolve quando o utilizador clica, e com a leitura seguinte do
 * mesmo `session.diff`.
 */
export function fileChangeKey(file: string): string {
  let key = typeof file === "string" ? file.trim().replace(/\\/g, "/") : ""
  while (key.startsWith("./")) key = key.slice(2)
  return key
}

/**
 * Converte um `FileDiff` cru do servidor. Sem caminho válido devolve
 * `undefined` (a alteração não se consegue mostrar nem repor). `before`/
 * `after` que não sejam texto contam como `""`: uma forma só com
 * estatísticas continua a mostrar a linha com `+`/`-`, mas o "Ver diff" e o
 * "Desfazer" dessa entrada ficam sem conteúdo antes.
 */
export function toFileChange(raw: unknown): FileChange | undefined {
  const rec = asRecord(raw)
  if (!rec) return undefined
  const rawPath = typeof rec.file === "string" ? rec.file : typeof rec.path === "string" ? rec.path : ""
  const file = rawPath.trim()
  if (!file) return undefined
  // Forma real do binário 1.19.6 (ver cabeçalho): {file, patch, additions,
  // deletions, status} sem before/after. O patch não-vazio fica em `patches`
  // e o `status` é preservado; `before`/`after` não textuais contam como "".
  const patch = typeof rec.patch === "string" && rec.patch !== "" ? rec.patch : undefined
  const status = typeof rec.status === "string" && rec.status.trim() !== "" ? rec.status : undefined
  return {
    file,
    before: typeof rec.before === "string" ? rec.before : "",
    after: typeof rec.after === "string" ? rec.after : "",
    patches: patch ? [patch] : [],
    ...(status ? { status } : {}),
    additions: countField(rec, "additions") ?? 0,
    deletions: countField(rec, "deletions") ?? 0,
  }
}

// ---------- patch unificado: parse e aplicação ao contrário ----------

/** Linha de um hunk do patch unificado, já sem o prefixo ` `, `+` ou `-`. */
export interface PatchLine {
  kind: "context" | "add" | "delete"
  text: string
  /** Trouxe a seguir a linha a marca `\ No newline at end of file`. */
  noNewlineAtEnd: boolean
}

/** Um hunk (`@@ -a,b +c,d @@`) do patch. */
export interface PatchHunk {
  oldStart: number
  oldLines: number
  newStart: number
  newLines: number
  lines: PatchLine[]
}

/**
 * Patch unificado de um ficheiro já analisado. `oldFile`/`newFile` são os do
 * cabeçalho `---`/`+++`, sem o carimbo de data (`/dev/null` num ficheiro
 * criado/apagado, tal como o git os emite).
 */
export interface ParsedPatch {
  oldFile: string
  newFile: string
  hunks: PatchHunk[]
}

/** Caminho de um cabeçalho `---`/`+++`: tira um carimbo de data separado por tab. */
function patchHeaderPath(rest: string): string {
  return rest.split("\t")[0].trim()
}

/**
 * Analisa um patch unificado de um só ficheiro (a forma `patch` do servidor).
 * Devolve `undefined` se o texto não for um patch bem formado desse tipo:
 * sem hunks, cabeçalho `@@` inválido, contagens do hunk que não batem com as
 * linhas, linhas sem prefixo conhecido, marca de fim sem newline desaparecida
 * ou mal colocada, ou um segundo ficheiro (`diff --git` depois dos hunks) —
 * um `FileDiff` é por ficheiro, por isso patches de vários ficheiros não se
 * aplicam aqui. Aceita `\r\n` e `\n`; uma linha de contexto vazia pode vir
 * como `""` (sem o espaço) em vez de `" "`.
 */
export function parseUnifiedPatch(patch: string): ParsedPatch | undefined {
  if (typeof patch !== "string" || patch.trim() === "") return undefined
  const normalized = patch.replace(/\r\n/g, "\n")
  const rawLines = normalized.split("\n")
  // O fecho do texto não é uma linha vazia do patch.
  if (normalized.endsWith("\n")) rawLines.pop()

  let oldFile = ""
  let newFile = ""
  const hunks: PatchHunk[] = []
  let current: PatchHunk | undefined

  const finishCurrent = (): boolean => {
    if (!current) return true
    const oldCount = current.lines.filter((l) => l.kind !== "add").length
    const newCount = current.lines.filter((l) => l.kind !== "delete").length
    if (oldCount !== current.oldLines || newCount !== current.newLines) return false
    // A marca de "sem newline no fim" só faz sentido na última linha do lado
    // a que pertence: contexto é dos dois lados (última de todas), uma linha
    // `+` não pode ter `+`/contexto depois, uma `-` idem para o seu lado.
    for (let i = 0; i < current.lines.length; i++) {
      const line = current.lines[i]
      if (!line.noNewlineAtEnd) continue
      const after = current.lines.slice(i + 1)
      if (line.kind === "context" && after.length > 0) return false
      if (line.kind === "add" && after.some((l) => l.kind !== "delete")) return false
      if (line.kind === "delete" && after.some((l) => l.kind !== "add")) return false
    }
    hunks.push(current)
    current = undefined
    return true
  }

  const hunkComplete = (): boolean =>
    current !== undefined &&
    current.lines.filter((l) => l.kind !== "add").length >= current.oldLines &&
    current.lines.filter((l) => l.kind !== "delete").length >= current.newLines

  for (const raw of rawLines) {
    const hunkMatch = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(raw)
    if (hunkMatch) {
      if (!finishCurrent()) return undefined
      current = {
        oldStart: Number(hunkMatch[1]),
        oldLines: hunkMatch[2] === undefined ? 1 : Number(hunkMatch[2]),
        newStart: Number(hunkMatch[3]),
        newLines: hunkMatch[4] === undefined ? 1 : Number(hunkMatch[4]),
        lines: [],
      }
      continue
    }
    if (current && raw.startsWith("\\")) {
      if (raw !== "\\ No newline at end of file") return undefined
      const prev = current.lines[current.lines.length - 1]
      if (!prev || prev.noNewlineAtEnd) return undefined
      prev.noNewlineAtEnd = true
      continue
    }
    // Hunk completo e a seguir vem outro ficheiro: este parser é de um só
    // ficheiro (um `FileDiff`), por isso um segundo cabeçalho é inválido.
    if (
      current &&
      (raw.startsWith("diff --git ") || raw.startsWith("--- ")) &&
      hunkComplete()
    ) {
      return undefined
    }
    if (!current) {
      if (raw.startsWith("--- ")) {
        oldFile = patchHeaderPath(raw.slice(4))
      } else if (raw.startsWith("+++ ")) {
        newFile = patchHeaderPath(raw.slice(4))
      } else if (raw.startsWith("diff --git ") && hunks.length > 0) {
        return undefined
      }
      // Outro preâmbulo (index, new/deleted file mode, …) ignora-se.
      continue
    }
    if (raw.startsWith(" ")) {
      current.lines.push({ kind: "context", text: raw.slice(1), noNewlineAtEnd: false })
    } else if (raw.startsWith("+")) {
      current.lines.push({ kind: "add", text: raw.slice(1), noNewlineAtEnd: false })
    } else if (raw.startsWith("-")) {
      current.lines.push({ kind: "delete", text: raw.slice(1), noNewlineAtEnd: false })
    } else if (raw === "") {
      // Linha de contexto vazia sem o espaço inicial (alguns produtores
      // retiram os espaços à direita e ela chega assim).
      current.lines.push({ kind: "context", text: "", noNewlineAtEnd: false })
    } else {
      return undefined
    }
  }
  if (!finishCurrent()) return undefined
  if (hunks.length === 0) return undefined
  return { oldFile, newFile, hunks }
}

/** Texto partido em linhas sem terminador, com o estilo de fim de linha detectado. */
interface SplitText {
  lines: string[]
  /** O texto acaba com uma quebra de linha. */
  finalNewline: boolean
  /** `\r\n` se o texto tiver algum, senão `\n` — é o estilo do resultado. */
  eol: string
}

function splitTextLines(text: string): SplitText {
  const eol = text.includes("\r\n") ? "\r\n" : "\n"
  const normalized = text.replace(/\r\n/g, "\n")
  if (normalized === "") return { lines: [], finalNewline: false, eol }
  const finalNewline = normalized.endsWith("\n")
  const lines = normalized.split("\n")
  if (finalNewline) lines.pop()
  return { lines, finalNewline, eol }
}

/**
 * Aplica um patch unificado ao contrário a `currentText` e devolve o conteúdo
 * de antes, ou `undefined` se o patch não bater exactamente no texto actual.
 *
 * "Exactamente" quer dizer: em cada hunk, as linhas de contexto e as linhas
 * `+` estão presentes, por essa ordem e sem alterações, na posição esperada
 * — com a tolerância de deslocamento de linhas do `git apply` (procura-se a
 * correspondência completa mais perto da posição do cabeçalho `@@`, por isso
 * linhas acrescentadas/removidas antes do hunk não fazem falhar). Se alguma
 * linha do lado novo não bater em lado nenhum, o ficheiro mudou depois do
 * agente e o resultado é `undefined`: nunca se força uma correspondência
 * parcial que escreveria um "antes" errado por cima do disco.
 *
 * `\r\n` e `\n` são equivalentes ao comparar (um ficheiro CRLF casa com um
 * patch LF e vice-versa) e o resultado usa o estilo do texto actual; a marca
 * `\ No newline at end of file` é verificada contra o fim do texto actual e
 * reproduzida no resultado quando o hunk toca o fim do ficheiro. Um patch de
 * criação (`--- /dev/null`) devolve `""` se o texto actual for exactamente o
 * lado `+`; um de eliminação (`+++ /dev/null`) repõe as linhas `-` a partir
 * de `""`.
 */
export function reverseApply(currentText: string, patch: string | ParsedPatch): string | undefined {
  if (typeof currentText !== "string") return undefined
  const parsed = typeof patch === "string" ? parseUnifiedPatch(patch) : patch
  if (!parsed || parsed.hunks.length === 0) return undefined

  // Hunks por ordem e sem sobreposição no lado novo (o lado de onde se lê):
  // um patch fora de ordem não se aplica de forma fiável.
  let prevNewEnd = 0
  for (const hunk of parsed.hunks) {
    if (hunk.newLines > 0 && hunk.newStart < 1) return undefined
    if (hunk.oldLines > 0 && hunk.oldStart < 1) return undefined
    const pos = hunk.newLines === 0 ? hunk.newStart : hunk.newStart - 1
    if (pos < prevNewEnd) return undefined
    prevNewEnd = pos + hunk.newLines
  }

  const split = splitTextLines(currentText)
  let lines = [...split.lines]
  let finalNewline = split.finalNewline
  const eol = split.eol

  // De trás para a frente: inverter um hunk posterior não mexe nas posições
  // dos anteriores, por isso cada hunk procura a sua posição no texto que
  // ainda está (quase) no estado actual.
  for (let h = parsed.hunks.length - 1; h >= 0; h--) {
    const hunk = parsed.hunks[h]
    const newSide = hunk.lines.filter((l) => l.kind !== "delete")
    const oldSide = hunk.lines.filter((l) => l.kind !== "add")
    if (newSide.length !== hunk.newLines || oldSide.length !== hunk.oldLines) return undefined
    const expected = hunk.newLines === 0 ? hunk.newStart : hunk.newStart - 1
    const maxPos = lines.length - newSide.length
    if (maxPos < 0) return undefined
    // Candidatos por distância à posição esperada (a do `git apply`): primeiro
    // a posição exacta, depois as vizinhas. Gerar a lista a partir das
    // posições válidas evita procurar sem fim com um `@@` disparatado.
    const candidates: number[] = []
    for (let pos = 0; pos <= maxPos; pos++) candidates.push(pos)
    candidates.sort((a, b) => Math.abs(a - expected) - Math.abs(b - expected) || a - b)
    let found = -1
    for (const pos of candidates) {
      let ok = true
      for (let i = 0; i < newSide.length; i++) {
        const entry = newSide[i]
        const idx = pos + i
        if (lines[idx] !== entry.text) {
          ok = false
          break
        }
        // Fim de ficheiro: a marca "sem newline" tem de bater com o texto
        // actual na última linha — com marca o texto não acaba em newline,
        // sem marca acaba. Marca fora da última linha nunca bate.
        if (idx === lines.length - 1) {
          if (entry.noNewlineAtEnd === finalNewline) {
            ok = false
            break
          }
        } else if (entry.noNewlineAtEnd) {
          ok = false
          break
        }
      }
      if (ok) {
        found = pos
        break
      }
    }
    if (found < 0) return undefined
    const touchesEof = found + newSide.length === lines.length
    lines.splice(found, newSide.length, ...oldSide.map((l) => l.text))
    if (touchesEof) {
      // O lado antigo passa a ser o fim do ficheiro: a sua última linha manda
      // na newline final (sem linhas antigas — criação — o ficheiro era vazio).
      finalNewline = oldSide.length > 0 ? !oldSide[oldSide.length - 1].noNewlineAtEnd : false
    }
  }
  if (lines.length === 0) return ""
  return lines.join(eol) + (finalNewline ? eol : "")
}

/**
 * O conteúdo de antes de uma alteração, contra o texto actual do ficheiro:
 * na forma de patch aplica os patches ao contrário por ordem inversa (o
 * último a agir é o primeiro a desfazer); na forma com `before` devolve-o
 * tal qual. Sem texto actual só há reconstrucção para um ficheiro que a
 * sessão apagou (trata-se como `""`); nos outros casos — conflito incluído —
 * devolve `undefined`.
 */
export function restoreBefore(change: FileChange, currentText?: string): string | undefined {
  const patches = change.patches ?? []
  if (patches.length === 0) return change.before
  let text = currentText
  if (text === undefined) {
    const deletedBySession =
      change.status === "deleted" ||
      patches.some((p) => parseUnifiedPatch(p)?.newFile === "/dev/null")
    if (!deletedBySession) return undefined
    text = ""
  }
  for (let i = patches.length - 1; i >= 0; i--) {
    const reversed = reverseApply(text, patches[i])
    if (reversed === undefined) return undefined
    text = reversed
  }
  return text
}

/**
 * Ficheiro criado pela sessão: `status` do servidor, patch a partir de
 * `/dev/null`, ou (forma com `before`/`after`) antes vazio com conteúdo
 * depois e só adições. Na forma de patch `before`/`after` vêm vazios por
 * desconhecidos, por isso é o `status`/cabeçalho que decide.
 */
export function isCreatedFileChange(change: FileChange): boolean {
  if (change.status === "added") return true
  if ((change.patches ?? []).some((p) => parseUnifiedPatch(p)?.oldFile === "/dev/null")) return true
  return change.before === "" && change.after !== "" && change.deletions === 0
}

/**
 * Junta as alterações de várias leituras por mensagem (uma por turno do
 * agente) numa só por ficheiro: patches concatenados pela ordem em que foram
 * aplicados, contagens somadas e `status: "added"` a sobreviver a edições
 * seguintes (`modified`), porque o ficheiro continua a ter nascido nesta
 * sessão. Na forma com `before`/`after` fica o primeiro `before` e o último
 * `after`. A ordem dos ficheiros é a da primeira aparição.
 */
export function mergeFileChanges(changes: readonly FileChange[]): FileChange[] {
  const order: string[] = []
  const groups = new Map<string, FileChange[]>()
  for (const change of changes) {
    const key = fileChangeKey(change.file)
    const group = groups.get(key)
    if (group) {
      group.push(change)
    } else {
      groups.set(key, [change])
      order.push(key)
    }
  }
  return order.map((key) => {
    const group = groups.get(key) as FileChange[]
    const patches = group.flatMap((c) => c.patches ?? [])
    let status: string | undefined
    for (const c of group) {
      if (!c.status) continue
      status = status === "added" && c.status === "modified" ? "added" : c.status
    }
    if (!status && patches.some((p) => parseUnifiedPatch(p)?.oldFile === "/dev/null")) status = "added"
    const last = group[group.length - 1]
    return {
      file: last.file,
      before: patches.length > 0 ? "" : group[0].before,
      after: patches.length > 0 ? "" : last.after,
      patches,
      ...(status ? { status } : {}),
      additions: group.reduce((sum, c) => sum + c.additions, 0),
      deletions: group.reduce((sum, c) => sum + c.deletions, 0),
    }
  })
}

/**
 * Converte a lista de `FileDiff` do evento `session.diff` / do endpoint
 * `session.diff`. Entrada que não seja uma lista vale por lista vazia;
 * itens sem caminho válido caem sem rebentar com o resto; caminhos repetidos
 * ficam com a última ocorrência, na posição dela (como `toUiTodos`).
 */
export function toFileChanges(raw: unknown): FileChange[] {
  if (!Array.isArray(raw)) return []
  const byKey = new Map<string, FileChange>()
  for (const item of raw) {
    const change = toFileChange(item)
    if (!change) continue
    const key = fileChangeKey(change.file)
    byKey.delete(key)
    byKey.set(key, change)
  }
  return [...byKey.values()]
}

/**
 * Versão para o webview: caminho e contagens, sem conteúdos nem patches.
 * `undoDisabled` só aparece quando é `true` — a extensão marca-o quando o
 * patch já não bate no ficheiro actual ("o ficheiro mudou depois do agente").
 * `isNew` (T37) só aparece quando a sessão criou o ficheiro.
 */
export function toUiFileChange(change: FileChange, undoDisabled = false): UiFileChange {
  const ui: UiFileChange = { file: change.file, additions: change.additions, deletions: change.deletions }
  if (undoDisabled) ui.undoDisabled = true
  if (isCreatedFileChange(change)) ui.isNew = true
  return ui
}

/**
 * Procura uma alteração pelo caminho que outra fonte conhece (T37: o
 * `file` absoluto do metadata de uma tool, ou um caminho relativizado na
 * vista): exacta pela chave normalizada, depois sem distinguir caixa e,
 * por fim, sufixo único com fronteira de `/` nos dois sentidos (absoluto
 * contra relativo e vice-versa). Ambíguo ou sem correspondência devolve
 * `undefined` — nunca escolhe um ficheiro à sorte para Manter/Desfazer.
 */
export function findFileChange(changes: readonly FileChange[], file: string): FileChange | undefined {
  const target = fileChangeKey(typeof file === "string" ? file : "")
  if (!target) return undefined
  for (const change of changes) {
    if (fileChangeKey(change.file) === target) return change
  }
  const lower = target.toLowerCase()
  const byLower = changes.filter((c) => fileChangeKey(c.file).toLowerCase() === lower)
  if (byLower.length === 1) return byLower[0]
  if (byLower.length > 1) return undefined
  const suffix = changes.filter((c) => {
    const key = fileChangeKey(c.file).toLowerCase()
    return lower.endsWith("/" + key) || key.endsWith("/" + lower)
  })
  return suffix.length === 1 ? suffix[0] : undefined
}

/** Lista para o webview, pela ordem do servidor. */
export function toUiFileChanges(changes: readonly FileChange[]): UiFileChange[] {
  return changes.map((change) => toUiFileChange(change))
}

/**
 * Acção de "Desfazer" sobre uma alteração: repôr o conteúdo de antes no
 * disco, ou apagar o ficheiro quando ele foi criado pela sessão (ver
 * `isCreatedFileChange`). Na forma com `before`/`after` o servidor não
 * distingue um ficheiro criado de um que já existia vazio: nesse caso raro
 * o "Desfazer" apaga em vez de esvaziar.
 */
export function undoActionFor(change: FileChange): "write-before" | "delete-file" {
  return isCreatedFileChange(change) ? "delete-file" : "write-before"
}

/** Impressão digital de uma alteração, para o "Manter" saber se ela mudou. */
function fingerprint(change: FileChange): string {
  return [
    change.before,
    change.after,
    (change.patches ?? []).join("\u0001"),
    change.status ?? "",
    change.additions,
    change.deletions,
  ].join("\u0000")
}

/**
 * Working set da sessão activa: as alterações que o servidor anunciou
 * (`session.diff`/endpoint), menos as que o utilizador "Manteve". Um ficheiro
 * mantido (`keep`) sai da lista e só volta se uma leitura seguinte do
 * `session.diff` o trouxer diferente do que foi mantido (edição nova do
 * agente); a mesma alteração repetida pelo servidor continua fora.
 * `Desfazer` remove a entrada de vez: o conteúdo de antes já voltou ao disco
 * e uma leitura seguinte com esse mesmo `before`/`after` não a devia
 * ressuscitar (o diff do servidor passa a estar vazio/esgotado para ela).
 */
export class WorkingSet {
  /** Sessão dona da lista; `undefined` enquanto nenhuma é conhecida. */
  private sessionID: string | undefined
  /** Ficheiro (por `fileChangeKey`) -> alteração actual, pela ordem do servidor. */
  private readonly byKey = new Map<string, FileChange>()
  /** Ficheiro mantido -> impressão digital do que foi mantido. */
  private readonly kept = new Map<string, string>()

  /**
   * Fixa a sessão activa. Mudar para outra sessão (ou para nenhuma) descarta
   * a lista e os mantidos da anterior; repetir a mesma sessão não mexe em
   * nada. É o mesmo contrato de `PendingPermissions.setSession`.
   */
  setSession(sessionID: string | undefined): void {
    if (sessionID === this.sessionID) return
    this.sessionID = sessionID
    this.byKey.clear()
    this.kept.clear()
  }

  /**
   * Substitui a lista pela fotografia mais recente do `session.diff` desta
   * sessão e devolve a lista visível para o webview (sem os mantidos que não
   * mudaram). Uma fotografia de outra sessão é ignorada: devolve a lista
   * actual e não mexe em nada.
   */
  replace(sessionID: string, files: readonly FileChange[]): UiFileChange[] {
    if (this.sessionID === undefined) this.sessionID = sessionID
    if (sessionID !== this.sessionID) return this.list()
    this.byKey.clear()
    // Mantidos de ficheiros que já não vêm na fotografia caem também: se o
    // ficheiro voltar, é uma alteração nova, não a que foi mantida.
    const present = new Set<string>()
    for (const change of files) {
      const key = fileChangeKey(change.file)
      present.add(key)
      this.byKey.delete(key)
      this.byKey.set(key, change)
    }
    for (const key of [...this.kept.keys()]) {
      if (!present.has(key)) this.kept.delete(key)
    }
    return this.list()
  }

  /** Alterações visíveis (com conteúdo), por ordem do servidor. */
  visible(): FileChange[] {
    return [...this.byKey.entries()]
      .filter(([key, change]) => this.kept.get(key) !== fingerprint(change))
      .map(([, change]) => change)
  }

  /** Todas as alterações correntes (incluindo as mantidas): a base de entrega de um pedido inline (T60). */
  all(): FileChange[] {
    return [...this.byKey.values()]
  }

  /** Lista visível para o webview: substitui a anterior, como `todos`. */
  list(): UiFileChange[] {
    return toUiFileChanges(this.visible())
  }

  /**
   * Alteração actual de um ficheiro — incluindo uma mantida, para o
   * documento virtual do "Ver diff" continuar a ter conteúdo se já estiver
   * aberto. A procura é pela chave normalizada e, sem correspondência
   * exacta, sem distinguir caixa (caminhos do Windows devolvidos pelo
   * webview podem divergir só na caixa).
   */
  get(file: string): FileChange | undefined {
    const key = fileChangeKey(file)
    const exact = this.byKey.get(key)
    if (exact) return exact
    const lower = key.toLowerCase()
    for (const [k, change] of this.byKey) {
      if (k.toLowerCase() === lower) return change
    }
    return undefined
  }

  /**
   * Como `get`, mas tolerante a absoluto/relativo e a sufixo único
   * (`findFileChange`): é a procura dos botões do diff inline (T37), cujo
   * `file` pode vir absoluto do metadata da tool enquanto a lista traz o
   * caminho relativo do `session.diff` (ou ao contrário).
   */
  find(file: string): FileChange | undefined {
    return findFileChange([...this.byKey.values()], file)
  }

  /** A alteração está visível na lista (não foi mantida nem desfeita)? */
  isVisible(file: string): boolean {
    const change = this.get(file)
    if (!change) return false
    return this.kept.get(fileChangeKey(change.file)) !== fingerprint(change)
  }

  /**
   * "Manter": tira o ficheiro da lista sem tocar no disco. Devolve a nova
   * lista visível, ou `undefined` se o ficheiro não estava visível (já
   * mantido, desfeito ou desconhecido) — nesse caso nada muda.
   */
  keep(file: string): UiFileChange[] | undefined {
    if (!this.isVisible(file)) return undefined
    const change = this.get(file) as FileChange
    this.kept.set(fileChangeKey(change.file), fingerprint(change))
    return this.list()
  }

  /**
   * Substitui a alteração guardada de um ficheiro (T38: depois de um
   * "Desfazer" por bloco no editor, a entrada passa a só os blocos que
   * restam), ou a remove quando `next` é `undefined` (não restou bloco
   * nenhum). Devolve se o ficheiro estava na lista. Um ficheiro mantido
   * continua mantido com a impressão digital nova: foi isso que o
   * utilizador aceitou ao desfazer só um bloco.
   */
  update(file: string, next: FileChange | undefined): boolean {
    const change = this.get(file)
    if (!change) return false
    const key = fileChangeKey(change.file)
    if (next === undefined) {
      this.byKey.delete(key)
      this.kept.delete(key)
      return true
    }
    const wasKept = this.kept.has(key)
    this.byKey.set(key, next)
    if (wasKept) this.kept.set(key, fingerprint(next))
    return true
  }

  /**
   * Esquece um ficheiro depois de "Desfazer" (o conteúdo de antes já foi
   * reposto no disco pela extensão). Devolve a nova lista visível, ou
   * `undefined` se o ficheiro não estava na lista.
   */
  forget(file: string): UiFileChange[] | undefined {
    const change = this.get(file)
    if (!change) return undefined
    const key = fileChangeKey(change.file)
    const wasVisible = this.kept.get(key) !== fingerprint(change)
    this.byKey.delete(key)
    this.kept.delete(key)
    return wasVisible ? this.list() : undefined
  }
}
