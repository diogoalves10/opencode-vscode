/**
 * Lógica pura das alterações no editor (T38, sem imports de `vscode`):
 * o mapeamento de cada hunk dos patches do working set (T20/T37) para as
 * faixas de linhas do ficheiro actual, a localização de um hunk no texto
 * actual (a mesma correspondência exacta do `reverseApply` de `diff.ts`:
 * contexto e linhas `+` presentes, por ordem, perto da posição do
 * cabeçalho), o patch de um só hunk para o "Desfazer" por bloco, e a
 * navegação entre alterações.
 *
 * Um hunk que já não bate no texto actual não aparece: é assim que as
 * decorações desaparecem quando o ficheiro é editado depois do agente.
 * O "Desfazer" por bloco (`reverseApplyEditorHunk`) usa o mesmo critério:
 * sem correspondência devolve `undefined` e nada se escreve.
 */
import {
  fileChangeKey,
  findFileChange,
  parseUnifiedPatch,
  reverseApply,
  type FileChange,
  type ParsedPatch,
  type PatchHunk,
} from "./diff.ts"
import { unifiedPatchFromBeforeAfter } from "./inlineDiff.ts"

/** Faixa de linhas 0-based no ficheiro actual; `endLine` é exclusiva. */
export interface EditorLineRange {
  startLine: number
  endLine: number
}

/**
 * Um hunk de uma alteração da sessão já localizado no ficheiro actual:
 * as linhas `+` (adicionadas/alteradas, 0-based, por ordem), as faixas
 * fundidas dessas linhas para o fundo/régua do editor, os textos das
 * linhas `-`, e a linha do ficheiro actual onde a remoção aconteceu
 * (a linha seguinte à zona removida, aparada à última linha) para a
 * marca na margem com o texto antigo no hover.
 */
export interface EditorHunk {
  /**
   * Identidade do bloco: `patchIndex:hunkIndex:fingerprint`, onde a
   * impressão digital é um hash dos tipos/textos das linhas do hunk.
   * Estável entre leituras do mesmo snapshot; é o que o "Manter"/
   * "Desfazer" por bloco e o conjunto de blocos resolvidos usam.
   */
  id: string
  fingerprint: string
  patchIndex: number
  hunkIndex: number
  /** Linhas novas do hunk no ficheiro actual (0-based, ascendentes). */
  addedLines: number[]
  /** `addedLines` fundidas em faixas consecutivas. */
  addedRanges: EditorLineRange[]
  /** Textos das linhas removidas pelo hunk, por ordem. */
  removedTexts: string[]
  /** Linha do ficheiro actual onde a remoção fica ancorada; ausente sem remoções. */
  removedAnchorLine?: number
  /** Primeira linha afectada no ficheiro actual (para CodeLens e navegação). */
  firstLine: number
}

/**
 * Alterações que mandam nas decorações do editor (T38, revisão): as do
 * working set (`session.diff`, T20) pela ordem delas, mais as que só
 * existem no metadata das tools de edição (`UiFileDiff` do T37,
 * convertidos por `fileChangeFromUiFileDiff`) e para as quais o working
 * set não tem entrada — o caso dos workspaces sem git, onde o OpenCode
 * não guarda snapshots e o `session.diff` vem vazio. O working set ganha
 * sempre que os dois conhecem o mesmo ficheiro (o casamento é o
 * tolerante de `findFileChange`: absoluto do metadata contra relativo do
 * `session.diff`); duplicados dentro da própria lista do metadata (a
 * mesma chave normalizada) ficam só com a primeira ocorrência. Quem chama
 * filtra antes as entradas do metadata já mantidas no working set: aqui
 * só se decide a precedência entre as duas fontes.
 */
export function mergeEditorFileChanges(
  workingSet: readonly FileChange[],
  metadataOnly: readonly FileChange[],
): FileChange[] {
  const out: FileChange[] = [...(workingSet ?? [])]
  const seen = new Set(out.map((c) => fileChangeKey(c.file)))
  for (const change of metadataOnly ?? []) {
    if (!change || typeof change.file !== "string" || change.file.trim() === "") continue
    if (findFileChange(out, change.file)) continue
    const key = fileChangeKey(change.file)
    if (seen.has(key)) continue
    seen.add(key)
    out.push(change)
  }
  return out
}

/** Impressão digital curta de um hunk (FNV-1a sobre as suas linhas). */
function hunkFingerprint(hunk: PatchHunk): string {
  let hash = 0x811c9dc5
  const mix = (s: string): void => {
    for (let i = 0; i < s.length; i++) {
      hash ^= s.charCodeAt(i)
      hash = Math.imul(hash, 0x01000193) >>> 0
    }
    hash ^= 0xff
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  mix(`${hunk.oldStart},${hunk.oldLines}+${hunk.newStart},${hunk.newLines}`)
  for (const line of hunk.lines) {
    mix(line.kind)
    mix(line.noNewlineAtEnd ? "\\" : "")
    mix(line.text)
  }
  return hash.toString(16).padStart(8, "0")
}

function hunkId(patchIndex: number, hunkIndex: number, hunk: PatchHunk): string {
  return `${patchIndex}:${hunkIndex}:${hunkFingerprint(hunk)}`
}

/** Texto partido em linhas sem terminador (o mesmo corte de `diff.ts`). */
function splitCurrentLines(text: string): { lines: string[]; finalNewline: boolean } {
  const normalized = text.replace(/\r\n/g, "\n")
  if (normalized === "") return { lines: [], finalNewline: false }
  const finalNewline = normalized.endsWith("\n")
  const lines = normalized.split("\n")
  if (finalNewline) lines.pop()
  return { lines, finalNewline }
}

/**
 * Posição (0-based) onde o lado novo do hunk bate no texto actual, ou
 * `-1` quando o hunk já não bate (o ficheiro mudou depois do agente).
 * A procura é a do `reverseApply`: candidatos por distância à posição
 * do cabeçalho `@@`, correspondência exacta das linhas de contexto e
 * `+`, e a marca "sem newline no fim" validada contra o fim do texto.
 * Um hunk só de remoções e sem contexto (lado novo vazio) casa na
 * posição do cabeçalho, como no `reverseApply`.
 */
function findNewSidePosition(
  lines: readonly string[],
  finalNewline: boolean,
  hunk: PatchHunk,
): number {
  const newSide = hunk.lines.filter((l) => l.kind !== "delete")
  const expected = hunk.newLines === 0 ? hunk.newStart : hunk.newStart - 1
  const maxPos = lines.length - newSide.length
  if (maxPos < 0) return -1
  const candidates: number[] = []
  for (let pos = 0; pos <= maxPos; pos++) candidates.push(pos)
  candidates.sort((a, b) => Math.abs(a - expected) - Math.abs(b - expected) || a - b)
  for (const pos of candidates) {
    let ok = true
    for (let i = 0; i < newSide.length; i++) {
      const entry = newSide[i]
      const idx = pos + i
      if (lines[idx] !== entry.text) {
        ok = false
        break
      }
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
    if (ok) return pos
  }
  return -1
}

function mergeConsecutive(lines: readonly number[]): EditorLineRange[] {
  const ranges: EditorLineRange[] = []
  for (const line of lines) {
    const last = ranges[ranges.length - 1]
    if (last && line === last.endLine) last.endLine = line + 1
    else ranges.push({ startLine: line, endLine: line + 1 })
  }
  return ranges
}

/** Patches de trabalho de uma alteração: os do servidor, ou um sintetizado da forma com `before`/`after`. */
function workingPatches(change: FileChange): string[] {
  const patches = (change.patches ?? []).filter((p) => typeof p === "string" && p !== "")
  if (patches.length > 0) return patches
  const before = typeof change.before === "string" ? change.before : ""
  const after = typeof change.after === "string" ? change.after : ""
  if (before === "" && after === "") return []
  const synthesized = unifiedPatchFromBeforeAfter(change.file, before, after, {
    oldIsDevNull: before === "" && after !== "",
  })
  return synthesized ? [synthesized] : []
}

/**
 * Blocos alterados de um ficheiro, já nas linhas do texto actual, por
 * ordem de patch/hunk. Só entram os hunks que batem exactamente no
 * texto: os que o ficheiro já não tem (editado depois do agente, ou um
 * hunk intermédio de uma sequência de patches que outro patch já
 * substituiu) caem fora, e uma linha `+` reclamada por dois hunks fica
 * só no primeiro. `excludeIds` tira os blocos já resolvidos
 * (mantidos/desfeitos por bloco no editor).
 */
export function editorHunksForChange(
  change: FileChange,
  currentText: string,
  opts?: { excludeIds?: ReadonlySet<string> },
): EditorHunk[] {
  if (!change || typeof change.file !== "string" || change.file.trim() === "") return []
  if (typeof currentText !== "string") return []
  const { lines, finalNewline } = splitCurrentLines(currentText)
  const exclude = opts?.excludeIds ?? new Set<string>()
  const claimedAdded = new Set<number>()
  const claimedRemoved = new Set<string>()
  const out: EditorHunk[] = []

  const patches = workingPatches(change)
  for (let p = 0; p < patches.length; p++) {
    const parsed = parseUnifiedPatch(patches[p])
    if (!parsed) continue
    for (let h = 0; h < parsed.hunks.length; h++) {
      const hunk = parsed.hunks[h]
      const id = hunkId(p, h, hunk)
      if (exclude.has(id)) continue
      const hasChange = hunk.lines.some((l) => l.kind !== "context")
      if (!hasChange) continue
      const pos = findNewSidePosition(lines, finalNewline, hunk)
      if (pos < 0) continue

      let newPos = pos
      const addedLines: number[] = []
      const removedTexts: string[] = []
      let removedAnchor: number | undefined
      for (const line of hunk.lines) {
        if (line.kind === "add") {
          addedLines.push(newPos)
          newPos++
        } else if (line.kind === "delete") {
          removedTexts.push(line.text)
          removedAnchor = newPos
        } else {
          newPos++
        }
      }

      // Sobreposição entre patches sequenciais: o que um bloco anterior
      // já reclamou não volta a aparecer noutro bloco.
      const freshAdded = addedLines.filter((l) => !claimedAdded.has(l))
      const freshRemoved: Array<{ text: string; anchor: number }> = []
      if (removedTexts.length > 0 && removedAnchor !== undefined) {
        const anchor = lines.length === 0 ? 0 : Math.min(removedAnchor, lines.length - 1)
        for (const text of removedTexts) {
          const key = `${anchor}:${text}`
          if (claimedRemoved.has(key)) continue
          claimedRemoved.add(key)
          freshRemoved.push({ text, anchor })
        }
      }
      if (freshAdded.length === 0 && freshRemoved.length === 0) continue
      for (const l of freshAdded) claimedAdded.add(l)

      const anchorLine = freshRemoved.length > 0 ? freshRemoved[0].anchor : undefined
      const firstLine = Math.min(
        freshAdded[0] ?? anchorLine ?? pos,
        anchorLine ?? Number.POSITIVE_INFINITY,
      )
      out.push({
        id,
        fingerprint: hunkFingerprint(hunk),
        patchIndex: p,
        hunkIndex: h,
        addedLines: freshAdded,
        addedRanges: mergeConsecutive(freshAdded),
        removedTexts: freshRemoved.map((e) => e.text),
        ...(anchorLine !== undefined ? { removedAnchorLine: anchorLine } : {}),
        firstLine,
      })
    }
  }
  return out
}

/** Procura um hunk pelos patch/hunk do seu id (a impressão digital tem de bater). */
function locateHunk(
  change: FileChange,
  hunkIdValue: string,
): { parsed: ParsedPatch; hunkIndex: number } | undefined {
  const m = /^(\d+):(\d+):([0-9a-f]+)$/.exec(typeof hunkIdValue === "string" ? hunkIdValue : "")
  if (!m) return undefined
  const patchIndex = Number(m[1])
  const patches = workingPatches(change)
  const patchText = patches[patchIndex]
  if (patchText === undefined) return undefined
  const parsed = parseUnifiedPatch(patchText)
  if (!parsed) return undefined
  const hunkIndex = Number(m[2])
  const hunk = parsed.hunks[hunkIndex]
  if (!hunk || hunkFingerprint(hunk) !== m[3]) return undefined
  return { parsed, hunkIndex }
}

/** Texto de um patch unificado com os hunks dados (cabeçalhos do patch original). */
function patchTextForHunks(parsed: ParsedPatch, indexes: readonly number[]): string | undefined {
  const hunks = indexes
    .map((i) => parsed.hunks[i])
    .filter((h): h is PatchHunk => h !== undefined)
  if (hunks.length === 0) return undefined
  const out: string[] = []
  if (parsed.oldFile !== "") out.push(`--- ${parsed.oldFile}`)
  if (parsed.newFile !== "") out.push(`+++ ${parsed.newFile}`)
  for (const hunk of hunks) {
    out.push(`@@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@`)
    for (const line of hunk.lines) {
      out.push((line.kind === "add" ? "+" : line.kind === "delete" ? "-" : " ") + line.text)
      if (line.noNewlineAtEnd) out.push("\\ No newline at end of file")
    }
  }
  return out.join("\n") + "\n"
}

/** Patch unificado só com o hunk `hunkIndex` de `patch`; `undefined` se não existir. */
export function singleHunkPatchText(patch: string, hunkIndex: number): string | undefined {
  const parsed = typeof patch === "string" ? parseUnifiedPatch(patch) : undefined
  if (!parsed || !Number.isInteger(hunkIndex) || hunkIndex < 0) return undefined
  return patchTextForHunks(parsed, [hunkIndex])
}

/** O mesmo patch sem o hunk `hunkIndex`; `undefined` quando não resta nenhum hunk. */
export function patchWithoutHunk(patch: string, hunkIndex: number): string | undefined {
  const parsed = typeof patch === "string" ? parseUnifiedPatch(patch) : undefined
  if (
    !parsed ||
    !Number.isInteger(hunkIndex) ||
    hunkIndex < 0 ||
    hunkIndex >= parsed.hunks.length
  ) {
    return undefined
  }
  return patchTextForHunks(
    parsed,
    parsed.hunks.map((_, i) => i).filter((i) => i !== hunkIndex),
  )
}

/**
 * "Desfazer" de um bloco só (T38): o texto actual com esse hunk revertido
 * (`reverseApply` de um patch de um hunk só), ou `undefined` quando o
 * hunk já não bate no texto actual — nesse caso nada se deve escrever.
 */
export function reverseApplyEditorHunk(
  currentText: string,
  change: FileChange,
  hunkIdValue: string,
): string | undefined {
  if (typeof currentText !== "string") return undefined
  const located = locateHunk(change, hunkIdValue)
  if (!located) return undefined
  const single = patchTextForHunks(located.parsed, [located.hunkIndex])
  if (!single) return undefined
  return reverseApply(currentText, single)
}

/**
 * A alteração menos um bloco já desfeito: os patches passam a só os
 * blocos restantes (contagens recalculadas), de modo a que o "Desfazer"
 * do ficheiro inteiro e o "Ver diff" continuem a funcionar sobre o que
 * resta. `undefined` quando não resta bloco nenhum (a entrada sai do
 * working set, como no "Desfazer" do ficheiro).
 */
export function fileChangeWithoutEditorHunk(
  change: FileChange,
  hunkIdValue: string,
): FileChange | undefined {
  const located = locateHunk(change, hunkIdValue)
  if (!located) return undefined
  const m = /^(\d+):/.exec(hunkIdValue)
  if (!m) return undefined
  const targetPatch = Number(m[1])
  const patches = workingPatches(change)
  const nextPatches: string[] = []
  for (let p = 0; p < patches.length; p++) {
    if (p !== targetPatch) {
      nextPatches.push(patches[p])
      continue
    }
    const without = patchWithoutHunk(patches[p], located.hunkIndex)
    if (without) nextPatches.push(without)
  }
  if (nextPatches.length === 0) return undefined
  let additions = 0
  let deletions = 0
  let created = false
  for (const patch of nextPatches) {
    const parsed = parseUnifiedPatch(patch)
    if (!parsed) continue
    if (parsed.oldFile === "/dev/null") created = true
    for (const hunk of parsed.hunks) {
      for (const line of hunk.lines) {
        if (line.kind === "add") additions++
        else if (line.kind === "delete") deletions++
      }
    }
  }
  return {
    file: change.file,
    before: "",
    after: "",
    patches: nextPatches,
    ...(change.status ? { status: change.status } : created ? { status: "added" } : {}),
    additions,
    deletions,
  }
}

/**
 * Linha do próximo bloco alterado a partir de `currentLine` (navegação
 * `nextChange`/`previousChange`): o primeiro `firstLine` estritamente
 * depois (ou antes) do cursor, com volta ao outro extremo; `undefined`
 * quando não há blocos.
 */
export function nextEditorChangeLine(
  hunks: readonly EditorHunk[],
  currentLine: number,
  direction: 1 | -1,
): number | undefined {
  if (!Array.isArray(hunks) || hunks.length === 0) return undefined
  const lines = [...new Set(hunks.map((h) => h.firstLine))].sort((a, b) => a - b)
  if (direction === 1) {
    return lines.find((l) => l > currentLine) ?? lines[0]
  }
  const before = [...lines].reverse().find((l) => l < currentLine)
  return before ?? lines[lines.length - 1]
}
