/**
 * Contexto implícito (T21): o ficheiro activo do editor aparece no chat como
 * chip sugerido (esbatido), que só entra na próxima mensagem quando o
 * utilizador clica nele para o activar. Uma selecção activa substitui o
 * ficheiro como sugestão. A definição `opencodeChat.implicitContext`
 * (verdadeiro por defeito) liga e desliga tudo.
 *
 * Lógica pura (sem imports de `vscode`), testável em Node: quem lê o editor
 * é a extensão (`src/context.ts`/`src/chatView.ts`), que entrega aqui só os
 * rótulos já relativos ao workspace. A sugestão é meramente apresentada —
 * nada é enviado ao servidor enquanto o utilizador não a activar, altura em
 * que a extensão a converte num chip explícito normal (`fileToPart`/
 * `selectionToPart`). Um chip explícito igual ao sugerido também suprime a
 * sugestão: não se sugere o que já está anexado.
 */
import type { ContextChip, ImplicitContextSuggestion } from "../protocol"

/**
 * Candidato vindo do editor activo, já em texto: o ficheiro (`fileLabel`,
 * caminho relativo com barras, ex.: `"src/a.ts"`) e, havendo selecção
 * activa, o seu rótulo (`selectionLabel`, ex.: `"src/a.ts#L10-20"`).
 */
export interface ImplicitContextCandidate {
  fileLabel: string
  selectionLabel?: string
}

/** Normaliza um rótulo: apara espaços e troca `\` por `/` (caminhos Windows). */
function normalizeLabel(label: string | undefined): string {
  return typeof label === "string" ? label.trim().replace(/\\/g, "/") : ""
}

/**
 * Sugestão de contexto implícito para um candidato do editor (`null` quando
 * não há nada a sugerir): desligado, sem editor/candidato ou sem ficheiro
 * válido não sugere nada; com selecção activa é ela que substitui o
 * ficheiro; sem selecção, sugere-se o ficheiro activo inteiro.
 */
export function implicitContextSuggestion(
  candidate: ImplicitContextCandidate | null | undefined,
  enabled: boolean,
): ImplicitContextSuggestion | null {
  if (!enabled || !candidate) return null
  const fileLabel = normalizeLabel(candidate.fileLabel)
  if (!fileLabel) return null
  const selectionLabel = normalizeLabel(candidate.selectionLabel)
  if (selectionLabel) return { label: selectionLabel, kind: "selection" }
  return { label: fileLabel, kind: "file" }
}

/**
 * Um chip explícito já anexado é a mesma sugestão? A correspondência é
 * exacta em tipo e rótulo — um ficheiro inteiro anexado não suprime a
 * sugestão da selecção nele feita (conteúdos diferentes), nem uma selecção
 * anexada suprime outra gama de linhas.
 */
export function hasExplicitChip(
  suggestion: ImplicitContextSuggestion | null | undefined,
  explicitChips: readonly ContextChip[],
): boolean {
  if (!suggestion) return false
  return explicitChips.some(
    (chip) => chip.kind === suggestion.kind && normalizeLabel(chip.label) === suggestion.label,
  )
}

function sameSuggestion(
  a: ImplicitContextSuggestion | null,
  b: ImplicitContextSuggestion | null,
): boolean {
  if (a === null || b === null) return a === b
  return a.kind === b.kind && a.label === b.label
}

function copySuggestion(
  suggestion: ImplicitContextSuggestion | null,
): ImplicitContextSuggestion | null {
  return suggestion ? { ...suggestion } : null
}

/** Resultado de uma actualização do `ImplicitContextTracker`. */
export interface ImplicitContextUpdate {
  /** Sugestão actual (cópia), ou `null` quando não há nada a mostrar. */
  suggestion: ImplicitContextSuggestion | null
  /** Se a sugestão mudou face à anterior — é isto que diz à extensão se tem de voltar a avisar o webview. */
  changed: boolean
}

/**
 * Estado da sugestão de contexto implícito: guarda a última sugestão
 * mostrada e diz, a cada leitura nova do editor, se ela mudou. Mover o
 * cursor dentro do mesmo ficheiro (sem selecção) ou repetir a mesma
 * selecção não muda nada — a extensão não volta a postar o mesmo chip ao
 * webview por cada evento de selecção do VS Code. Desligar a definição ou
 * fechar o editor limpa a sugestão (`null`).
 */
export class ImplicitContextTracker {
  private current: ImplicitContextSuggestion | null = null

  /** Sugestão actual (cópia), ou `null` quando não há nada a mostrar. */
  get suggestion(): ImplicitContextSuggestion | null {
    return copySuggestion(this.current)
  }

  /**
   * Recalcula a sugestão a partir do candidato actual do editor, de a
   * definição estar ligada e dos chips explícitos já anexados (um igual ao
   * sugerido suprime a sugestão). Devolve a sugestão nova e se ela mudou.
   */
  update(
    candidate: ImplicitContextCandidate | null | undefined,
    enabled: boolean,
    explicitChips: readonly ContextChip[] = [],
  ): ImplicitContextUpdate {
    const suggestion = implicitContextSuggestion(candidate, enabled)
    const next =
      suggestion && hasExplicitChip(suggestion, explicitChips) ? null : suggestion
    const changed = !sameSuggestion(this.current, next)
    this.current = copySuggestion(next)
    return { suggestion: copySuggestion(next), changed }
  }
}
