/**
 * Lógica pura do diff inline no chat (T37, sem imports de `vscode`):
 * recolher o `UiFileDiff` de uma tool de edição a partir do
 * `state.metadata` da part (forma confirmada no servidor real 1.19.6 pela
 * sonda `test/e2e/inline-diff-probe.mjs`, registada em
 * `harness/runs/T37.md`), sintetizar o patch que falta (ficheiro novo
 * escrito pela tool `write`, ou um `filediff` só com `before`/`after`),
 * truncar e contar linhas de patches já formatados, e preparar as linhas
 * de apresentação (hunks com números de linha, contexto longo recolhido
 * em linhas `… N linhas …`) para o bloco de diff do webview.
 *
 * Tolerante como o resto do núcleo: campos em falta ou de outro tipo
 * contam como ausentes e nada lança — uma forma nova do servidor nunca
 * pode rebentar com a conversão da conversa. O webview (`media/chat.js`)
 * duplica `diffDisplayRows` (JS puro sem imports), como nas tarefas
 * anteriores; as constantes de apresentação são as mesmas nos dois lados.
 */
import type { UiFileDiff } from "../protocol"
import { isCreatedFileChange, parseUnifiedPatch, type FileChange } from "./diff.ts"

/** Comprimento máximo do patch que atravessa para o webview (~20k chars). */
export const INLINE_DIFF_PATCH_MAX = 20000
/** Linhas de apresentação visíveis de uma vez no bloco de diff inline. */
export const INLINE_DIFF_MAX_VISIBLE_ROWS = 30
/** Linhas de contexto mantidas à volta de cada alteração ao recolher. */
export const INLINE_DIFF_CONTEXT_KEEP = 3
/** Tecto do produto linhas×linhas para o LCS de `unifiedPatchFromBeforeAfter`. */
const LCS_MAX_CELLS = 400_000

const EDIT_TOOLS = new Set(["edit", "write", "patch", "apply_patch", "applypatch", "multiedit"])

/** Nome normalizado de uma tool (caixa baixa, espaços/hífens a `_`), como em `toolsList.ts`. */
export function editToolKey(name: unknown): string {
  return typeof name === "string" ? name.trim().toLowerCase().replace(/[\s-]+/g, "_") : ""
}

/** A tool edita ficheiros? (`edit`/`write`/`patch`/`apply_patch`/`multiedit`.) */
export function isEditTool(name: unknown): boolean {
  return EDIT_TOOLS.has(editToolKey(name))
}

function asRecord(v: unknown): Record<string, unknown> | undefined {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined
}

/** Primeiro campo de texto não-vazio de uma lista de chaves. */
function textField(rec: Record<string, unknown> | undefined, keys: string[]): string | undefined {
  if (!rec) return undefined
  for (const key of keys) {
    const v = rec[key]
    if (typeof v === "string" && v.trim() !== "") return v.trim()
  }
  return undefined
}

/** Texto de patch tal qual (sem trim — a quebra de linha final faz parte dele); só a presença se verifica sem espaços. */
function patchText(rec: Record<string, unknown> | undefined, keys: string[]): string | undefined {
  if (!rec) return undefined
  for (const key of keys) {
    const v = rec[key]
    if (typeof v === "string" && v.trim() !== "") return v
  }
  return undefined
}

/** Campo de texto presente (pode ser `""` — relevante para `before`/`after`); outro tipo conta como ausente. */
function presentText(rec: Record<string, unknown>, key: string): string | undefined {
  const v = rec[key]
  return typeof v === "string" ? v : undefined
}

/** Contagem válida (inteiro >= 0); outro valor conta como ausente. */
function countField(rec: Record<string, unknown>, key: string): number | undefined {
  const v = rec[key]
  return typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.floor(v) : undefined
}

/** Caminho que uma part/input de tool usa para o ficheiro alvo, por ordem de preferência. */
function inputFilePath(input: Record<string, unknown> | undefined): string | undefined {
  return textField(input, ["filePath", "filepath", "path", "file", "filename"])
}

/**
 * Trunca o patch a ~20k chars cortando na última quebra de linha que
 * couber (nunca a meio de uma linha, para a apresentação não mostrar
 * texto cortado a meio de um `+`/`-`); abaixo do tecto é devolvido tal qual.
 */
export function truncatePatch(patch: string): string {
  if (patch.length <= INLINE_DIFF_PATCH_MAX) return patch
  const cut = patch.slice(0, INLINE_DIFF_PATCH_MAX)
  const nl = cut.lastIndexOf("\n")
  return nl > 0 ? cut.slice(0, nl + 1) : cut
}

/**
 * Conta as linhas `+`/`-` de um patch unificado, só dentro dos hunks
 * (fora deles só há preâmbulo/cabeçalhos; `+++`/`---` nunca contam).
 * Tolerante a texto truncado: o que houver até ao fim conta.
 */
export function countPatchLines(patch: unknown): { additions: number; deletions: number } {
  let additions = 0
  let deletions = 0
  if (typeof patch !== "string" || patch === "") return { additions, deletions }
  let inHunk = false
  let oldRemain = 0
  let newRemain = 0
  for (const raw of patch.replace(/\r\n/g, "\n").split("\n")) {
    const m = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(raw)
    if (m) {
      inHunk = true
      oldRemain = m[2] === undefined ? 1 : Number(m[2])
      newRemain = m[4] === undefined ? 1 : Number(m[4])
      continue
    }
    if (!inHunk) continue
    if (oldRemain <= 0 && newRemain <= 0) {
      inHunk = false
      continue
    }
    if (raw.startsWith("+")) {
      additions++
      newRemain--
    } else if (raw.startsWith("-")) {
      deletions++
      oldRemain--
    } else if (raw.startsWith(" ") || raw === "") {
      oldRemain--
      newRemain--
    }
    // Linha desconhecida dentro do hunk (ex.: truncagem estranha): ignora-se.
  }
  return { additions, deletions }
}

/** O cabeçalho `---` do patch marca `/dev/null` (ficheiro criado)? */
function patchOldIsDevNull(patch: string): boolean {
  for (const raw of patch.replace(/\r\n/g, "\n").split("\n")) {
    if (raw.startsWith("--- ")) return raw.slice(4).split("\t")[0].trim() === "/dev/null"
    if (raw.startsWith("@@")) break
  }
  return false
}

// ---------- geração de patch unificado (before/after e ficheiro novo) ----------

interface SplitText {
  lines: string[]
  finalNewline: boolean
}

function splitText(text: string): SplitText {
  const normalized = text.replace(/\r\n/g, "\n")
  if (normalized === "") return { lines: [], finalNewline: false }
  const finalNewline = normalized.endsWith("\n")
  const lines = normalized.split("\n")
  if (finalNewline) lines.pop()
  return { lines, finalNewline }
}

interface DiffOp {
  kind: "context" | "add" | "delete"
  text: string
  /** Última linha do lado antigo sem newline no fim do ficheiro. */
  oldNoNewline: boolean
  /** Última linha do lado novo sem newline no fim do ficheiro. */
  newNoNewline: boolean
}

/** Operações de um diff por LCS das linhas; `undefined` acima do tecto de células. */
function diffOps(before: SplitText, after: SplitText): DiffOp[] | undefined {
  const n = before.lines.length
  const m = after.lines.length
  if ((n + 1) * (m + 1) > LCS_MAX_CELLS) return undefined
  // dp[i][j] = comprimento da subsequência comum de before[i:] e after[j:].
  const dp: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0))
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i][j] =
        before.lines[i] === after.lines[j]
          ? dp[i + 1][j + 1] + 1
          : Math.max(dp[i + 1][j], dp[i][j + 1])
    }
  }
  const ops: DiffOp[] = []
  let i = 0
  let j = 0
  while (i < n && j < m) {
    if (before.lines[i] === after.lines[j]) {
      ops.push({
        kind: "context",
        text: before.lines[i],
        oldNoNewline: i === n - 1 && !before.finalNewline,
        newNoNewline: j === m - 1 && !after.finalNewline,
      })
      i++
      j++
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      ops.push({ kind: "delete", text: before.lines[i], oldNoNewline: i === n - 1 && !before.finalNewline, newNoNewline: false })
      i++
    } else {
      ops.push({ kind: "add", text: after.lines[j], oldNoNewline: false, newNoNewline: j === m - 1 && !after.finalNewline })
      j++
    }
  }
  while (i < n) {
    ops.push({ kind: "delete", text: before.lines[i], oldNoNewline: i === n - 1 && !before.finalNewline, newNoNewline: false })
    i++
  }
  while (j < m) {
    ops.push({ kind: "add", text: after.lines[j], oldNoNewline: false, newNoNewline: j === m - 1 && !after.finalNewline })
    j++
  }
  return ops
}

/**
 * Patch unificado de um hunk único (ou vários, com 3 linhas de contexto)
 * entre dois conteúdos, para mostrar quando o servidor só traz
 * `before`/`after` (forma declarada no tipo SDK, não emitida pelo binário)
 * e para sintetizar a criação de um ficheiro pela tool `write`.
 * `undefined` quando não há alterações ou o ficheiro é grande demais para
 * o LCS — nesse caso é o `session.diff` (T20) quem tem de dar o patch.
 * Os cabeçalhos levam o caminho tal qual; `oldIsDevNull` emite `--- /dev/null`.
 */
export function unifiedPatchFromBeforeAfter(
  file: string,
  before: string,
  after: string,
  opts?: { oldIsDevNull?: boolean },
): string | undefined {
  if (typeof file !== "string" || file.trim() === "") return undefined
  const b = splitText(typeof before === "string" ? before : "")
  const a = splitText(typeof after === "string" ? after : "")
  const ops = diffOps(b, a)
  if (!ops || !ops.some((op) => op.kind !== "context")) return undefined

  // Janelas de contexto (±3) à volta das alterações, fundidas quando se tocam.
  const windows: Array<{ start: number; end: number }> = []
  for (let idx = 0; idx < ops.length; idx++) {
    if (ops[idx].kind === "context") continue
    const start = Math.max(0, idx - INLINE_DIFF_CONTEXT_KEEP)
    const end = Math.min(ops.length, idx + INLINE_DIFF_CONTEXT_KEEP + 1)
    const last = windows[windows.length - 1]
    if (last && start <= last.end) last.end = Math.max(last.end, end)
    else windows.push({ start, end })
  }

  const out: string[] = [opts?.oldIsDevNull ? "--- /dev/null" : `--- ${file}`, `+++ ${file}`]
  let oldBefore = 0 // linhas do lado antigo antes da janela actual
  let cursor = 0
  for (const w of windows) {
    while (cursor < w.start) {
      if (ops[cursor].kind !== "add") oldBefore++
      cursor++
    }
    const slice = ops.slice(w.start, w.end)
    const oldLines = slice.filter((op) => op.kind !== "add").length
    const newLines = slice.filter((op) => op.kind !== "delete").length
    const oldStart = oldLines === 0 ? oldBefore : oldBefore + 1
    // Início no lado novo: linhas novas antes da janela (0 quando o lado
    // novo do hunk é vazio, como manda o formato unificado).
    let newBefore = 0
    for (let k = 0; k < w.start; k++) if (ops[k].kind !== "delete") newBefore++
    out.push(`@@ -${oldStart},${oldLines} +${newLines === 0 ? newBefore : newBefore + 1},${newLines} @@`)
    for (const op of slice) {
      out.push((op.kind === "add" ? "+" : op.kind === "delete" ? "-" : " ") + op.text)
      if (op.oldNoNewline || op.newNoNewline) out.push("\\ No newline at end of file")
      if (op.kind !== "add") oldBefore++
    }
    cursor = w.end
  }
  return out.join("\n") + "\n"
}

// ---------- UiFileDiff a partir do metadata da tool ----------

/**
 * Diff inline de uma tool de edição a partir do `state.metadata` e do
 * `input` da part (formas observadas no servidor real 1.19.6; ver o
 * cabeçalho). Prioridade: `filediff` (objeto, com `patch`/`diff` ou com
 * `before`/`after`), depois `metadata.diff` (string), depois a síntese
 * para `write` de ficheiro novo (`exists:false` + `content` completo).
 * Sem caminho conhecido, sem patch sintetizável ou tool alheia devolve
 * `undefined` — quem chama cai então para o `session.diff` (T20).
 */
export function toolFileDiff(tool: unknown, metadata: unknown, input: unknown): UiFileDiff | undefined {
  const name = editToolKey(tool)
  if (!EDIT_TOOLS.has(name)) return undefined
  const meta = asRecord(metadata)
  const inp = asRecord(input)
  const inputFile = inputFilePath(inp)
  const metaFile = textField(meta, ["filepath", "filePath", "file", "path"])

  // `filediff`/`fileDiff` directo, ou o primeiro de uma lista `diffs`.
  let fd = asRecord(meta?.filediff) ?? asRecord(meta?.fileDiff)
  if (!fd && Array.isArray(meta?.diffs)) {
    for (const item of meta.diffs) {
      fd = asRecord(item)
      if (fd) break
    }
  }
  if (fd) {
    const file = textField(fd, ["file", "path"]) ?? inputFile ?? metaFile
    if (!file) return undefined
    let patch = patchText(fd, ["patch", "diff"])
    const before = presentText(fd, "before")
    const after = presentText(fd, "after")
    if (!patch && before !== undefined && after !== undefined) {
      patch = unifiedPatchFromBeforeAfter(file, before, after, {
        oldIsDevNull: before === "" && after !== "",
      })
    }
    if (!patch) return undefined
    const counted = countPatchLines(patch)
    const additions = countField(fd, "additions") ?? counted.additions
    const deletions = countField(fd, "deletions") ?? counted.deletions
    const isNew =
      textField(fd, ["status"]) === "added" ||
      patchOldIsDevNull(patch) ||
      (before === "" && deletions === 0 && additions > 0)
    return { file, patch: truncatePatch(patch), additions, deletions, isNew }
  }

  const diffText = patchText(meta, ["diff"])
  if (diffText) {
    const file = inputFile ?? metaFile
    if (!file) return undefined
    const counted = countPatchLines(diffText)
    return {
      file,
      patch: truncatePatch(diffText),
      additions: counted.additions,
      deletions: counted.deletions,
      isNew: patchOldIsDevNull(diffText),
    }
  }

  // `write` de ficheiro novo: o servidor não traz diff, mas o conteúdo
  // completo vai no input e o antes é vazio por definição (`exists:false`).
  if (name === "write" && meta?.exists === false && typeof inp?.content === "string") {
    const file = inputFile ?? metaFile
    if (!file) return undefined
    const content = inp.content
    if (content === "") {
      return { file, patch: `--- /dev/null\n+++ ${file}\n@@ -0,0 +0,0 @@\n`, additions: 0, deletions: 0, isNew: true }
    }
    const patch = unifiedPatchFromBeforeAfter(file, "", content, { oldIsDevNull: true })
    if (!patch) return undefined
    const counted = countPatchLines(patch)
    return { file, patch: truncatePatch(patch), additions: counted.additions, deletions: 0, isNew: true }
  }
  return undefined
}

/**
 * `UiFileDiff` de uma alteração do working set (T20) — a reserva quando a
 * tool não traz diff no metadata: junta os patches por ordem de aplicação
 * (vários hunks/secções, que a apresentação sabe ler) e, na forma legada
 * com `before`/`after`, sintetiza o patch. Sem patch nem conteúdos úteis
 * devolve `undefined`.
 */
export function fileDiffFromFileChange(change: FileChange): UiFileDiff | undefined {
  if (!change || typeof change.file !== "string" || change.file.trim() === "") return undefined
  let patch = (change.patches ?? []).filter((p) => typeof p === "string" && p !== "").join("\n")
  if (!patch) {
    const before = typeof change.before === "string" ? change.before : ""
    const after = typeof change.after === "string" ? change.after : ""
    if (before === "" && after === "") return undefined
    patch =
      unifiedPatchFromBeforeAfter(change.file, before, after, {
        oldIsDevNull: before === "" && after !== "",
      }) ?? ""
    if (!patch) return undefined
  }
  const additions =
    typeof change.additions === "number" && Number.isFinite(change.additions) && change.additions >= 0
      ? Math.floor(change.additions)
      : countPatchLines(patch).additions
  const deletions =
    typeof change.deletions === "number" && Number.isFinite(change.deletions) && change.deletions >= 0
      ? Math.floor(change.deletions)
      : countPatchLines(patch).deletions
  return { file: change.file, patch: truncatePatch(patch), additions, deletions, isNew: isCreatedFileChange(change) }
}

/**
 * Inverso de `fileDiffFromFileChange` (T38, revisão): um `UiFileDiff` do
 * metadata da tool (`state.metadata.filediff`/`diff`, já convertido pela
 * bridge) como `FileChange` de forma patch — para as decorações/CodeLens
 * do editor funcionarem também quando o working set não tem entrada do
 * ficheiro (workspace sem git, onde o OpenCode não guarda snapshots e o
 * `session.diff` vem vazio). O patch vai tal qual (já truncado pela
 * bridge): se não for analisável ou já não bater no ficheiro actual, os
 * hunks simplesmente não aparecem e o "Desfazer" recusa sem escrever —
 * as mesmas guardas do T20. Sem caminho ou sem patch devolve `undefined`.
 */
export function fileChangeFromUiFileDiff(diff: UiFileDiff | undefined | null): FileChange | undefined {
  if (!diff || typeof diff !== "object") return undefined
  const file = typeof diff.file === "string" ? diff.file.trim() : ""
  const patch = typeof diff.patch === "string" && diff.patch.trim() !== "" ? diff.patch : ""
  if (!file || !patch || !parseUnifiedPatch(patch)) return undefined
  const counted = countPatchLines(patch)
  const additions =
    typeof diff.additions === "number" && Number.isFinite(diff.additions) && diff.additions >= 0
      ? Math.floor(diff.additions)
      : counted.additions
  const deletions =
    typeof diff.deletions === "number" && Number.isFinite(diff.deletions) && diff.deletions >= 0
      ? Math.floor(diff.deletions)
      : counted.deletions
  const isNew = diff.isNew === true || patchOldIsDevNull(patch)
  return {
    file,
    before: "",
    after: "",
    patches: [patch],
    ...(isNew ? { status: "added" } : {}),
    additions,
    deletions,
  }
}

// ---------- apresentação: linhas do diff com contexto recolhido ----------

/** Linha de apresentação do bloco de diff inline. */
export interface DiffDisplayRow {
  kind: "context" | "add" | "delete" | "gap"
  /** Texto da linha já sem o prefixo ` `/`+`/`-` (vazio nas linhas `gap`). */
  text: string
  /** Número de linha no ficheiro antigo (contexto/`-`); ausente nos outros. */
  oldNo?: number
  /** Número de linha no ficheiro novo (contexto/`+`); ausente nos outros. */
  newNo?: number
  /** Linhas de contexto escondidas (só nas linhas `gap`: `… N linhas …`). */
  gapCount?: number
}

interface RawRow extends DiffDisplayRow {
  hunk: number
}

/**
 * Linhas de apresentação de um patch unificado (com ou sem o preâmbulo
 * `Index:`/`===` do servidor, com uma ou várias secções `---`/`+++`),
 * tolerante a truncagem: hunks com os números de linha antigo/novo por
 * linha e o contexto longo recolhido — antes da primeira alteração de um
 * hunk ficam as últimas 3 linhas, depois da última as primeiras 3, e
 * entre alterações 3 de cada lado, com uma linha `gap` (`… N linhas …`)
 * onde se esconde o resto. Texto que não seja patch devolve lista vazia.
 */
export function diffDisplayRows(patch: unknown): DiffDisplayRow[] {
  if (typeof patch !== "string" || patch.trim() === "") return []
  const raw: RawRow[] = []
  let hunk = -1
  let inHunk = false
  let oldNo = 0
  let newNo = 0
  let oldRemain = 0
  let newRemain = 0
  for (const line of patch.replace(/\r\n/g, "\n").split("\n")) {
    const m = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line)
    if (m) {
      hunk++
      inHunk = true
      oldNo = Number(m[1])
      newNo = Number(m[3])
      oldRemain = m[2] === undefined ? 1 : Number(m[2])
      newRemain = m[4] === undefined ? 1 : Number(m[4])
      continue
    }
    if (inHunk && oldRemain <= 0 && newRemain <= 0) inHunk = false
    if (!inHunk || line.startsWith("\\")) continue
    if (line.startsWith(" ")) {
      raw.push({ kind: "context", text: line.slice(1), oldNo, newNo, hunk })
      oldNo++
      newNo++
      oldRemain--
      newRemain--
    } else if (line.startsWith("+")) {
      raw.push({ kind: "add", text: line.slice(1), newNo, hunk })
      newNo++
      newRemain--
    } else if (line.startsWith("-")) {
      raw.push({ kind: "delete", text: line.slice(1), oldNo, hunk })
      oldNo++
      oldRemain--
    } else if (line === "") {
      // Linha de contexto vazia sem o espaço inicial (como em `diff.ts`).
      raw.push({ kind: "context", text: "", oldNo, newNo, hunk })
      oldNo++
      newNo++
      oldRemain--
      newRemain--
    }
    // Outra linha dentro do hunk: ignora-se (tolerância a truncagem).
  }

  const out: DiffDisplayRow[] = []
  const pushGap = (n: number) => out.push({ kind: "gap", text: "", gapCount: n })
  const pushRow = (r: RawRow) => {
    const { hunk: _hunk, ...row } = r
    out.push(row)
  }
  let i = 0
  while (i < raw.length) {
    // Grupo do mesmo hunk.
    let j = i
    while (j < raw.length && raw[j].hunk === raw[i].hunk) j++
    const rows = raw.slice(i, j)
    i = j
    const firstChange = rows.findIndex((r) => r.kind !== "context")
    if (firstChange < 0) {
      // Hunk só de contexto (não devia acontecer): cabeçalho e 3 linhas.
      for (const r of rows.slice(0, INLINE_DIFF_CONTEXT_KEEP)) pushRow(r)
      if (rows.length > INLINE_DIFF_CONTEXT_KEEP) pushGap(rows.length - INLINE_DIFF_CONTEXT_KEEP)
      continue
    }
    let lastChange = rows.length - 1
    while (rows[lastChange].kind === "context") lastChange--
    // Contexto inicial: as últimas 3 linhas, com gap antes se couber mais.
    const head = rows.slice(0, firstChange)
    if (head.length > INLINE_DIFF_CONTEXT_KEEP) {
      pushGap(head.length - INLINE_DIFF_CONTEXT_KEEP)
      for (const r of head.slice(-INLINE_DIFF_CONTEXT_KEEP)) pushRow(r)
    } else {
      for (const r of head) pushRow(r)
    }
    // Alterações e contexto entre elas (3 de cada lado quando é longo).
    let k = firstChange
    while (k <= lastChange) {
      if (rows[k].kind !== "context") {
        pushRow(rows[k])
        k++
        continue
      }
      let t = k
      while (t <= lastChange && rows[t].kind === "context") t++
      const run = rows.slice(k, t)
      const keep = INLINE_DIFF_CONTEXT_KEEP * 2
      if (run.length > keep) {
        for (const r of run.slice(0, INLINE_DIFF_CONTEXT_KEEP)) pushRow(r)
        pushGap(run.length - keep)
        for (const r of run.slice(-INLINE_DIFF_CONTEXT_KEEP)) pushRow(r)
      } else {
        for (const r of run) pushRow(r)
      }
      k = t
    }
    // Contexto final: as primeiras 3 linhas, com gap depois se couber mais.
    const tail = rows.slice(lastChange + 1)
    if (tail.length > INLINE_DIFF_CONTEXT_KEEP) {
      for (const r of tail.slice(0, INLINE_DIFF_CONTEXT_KEEP)) pushRow(r)
      pushGap(tail.length - INLINE_DIFF_CONTEXT_KEEP)
    } else {
      for (const r of tail) pushRow(r)
    }
  }
  return out
}

// ---------- caminho para mostrar ----------

/**
 * Caminho de apresentação de um ficheiro: se estiver dentro de uma das
 * pastas dadas, devolve o resto relativo a ela; nos outros casos devolve
 * o caminho normalizado (barras para `/`, sem espaços à volta nem barra
 * final). Serve para o `file` absoluto do metadata aparecer no chat como
 * o caminho relativo que o `session.diff` usa — e, assim, casar com a
 * entrada do working set nos botões Manter/Desfazer/Ver diff.
 */
export function relativeDisplayPath(
  file: string,
  folders: readonly string[],
  caseInsensitive: boolean,
): string {
  const norm = (s: string) => s.trim().replace(/\\/g, "/").replace(/\/+$/, "")
  const f = norm(typeof file === "string" ? file : "")
  for (const folderRaw of folders ?? []) {
    const folder = norm(typeof folderRaw === "string" ? folderRaw : "")
    if (!folder) continue
    const a = caseInsensitive ? f.toLowerCase() : f
    const b = caseInsensitive ? folder.toLowerCase() : folder
    if (a.startsWith(b + "/")) return f.slice(folder.length + 1)
  }
  return f
}
