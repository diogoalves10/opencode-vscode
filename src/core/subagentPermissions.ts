/**
 * Permissões de subagentes (sem imports de `vscode`, testável em Node).
 *
 * Um subagente (tool `task`) corre numa sessão filha. Os pedidos de
 * permissão dele chegam com o id da filha, que nenhuma conversa possui: sem
 * isto eram descartados e o subagente ficava parado para sempre à espera.
 *
 * - `SessionAncestry` guarda filha -> pai, para chegar à sessão raiz (a da
 *   conversa) e saber se uma sessão descende de outra.
 * - `InheritedGrants` guarda, por sessão raiz, os "Permitir sempre" dados
 *   nessa conversa (no pai ou num subagente). Um pedido de um subagente que
 *   caiba num desses padrões é aprovado sem perguntar: os subagentes herdam
 *   as permissões do pai.
 */

/** Profundidade máxima ao subir na árvore de sessões (protege contra ciclos). */
export const MAX_ANCESTRY_DEPTH = 8

export class SessionAncestry {
  private readonly parentOf = new Map<string, string>()

  /** Regista que `child` é filha de `parent`. Ignora ids vazios e auto-ligações. */
  link(child: string, parent: string): void {
    if (!child || !parent || child === parent) return
    this.parentOf.set(child, parent)
  }

  /** Pai conhecido, ou `undefined`. */
  parent(sessionID: string): string | undefined {
    return this.parentOf.get(sessionID)
  }

  /** Cadeia de antepassados conhecidos, do pai para cima (sem a própria sessão). */
  ancestors(sessionID: string): string[] {
    const out: string[] = []
    const seen = new Set<string>([sessionID])
    let current = this.parentOf.get(sessionID)
    while (current !== undefined && !seen.has(current) && out.length < MAX_ANCESTRY_DEPTH) {
      out.push(current)
      seen.add(current)
      current = this.parentOf.get(current)
    }
    return out
  }

  /** `true` se `ancestor` está acima de `sessionID` na árvore conhecida. */
  isDescendantOf(sessionID: string, ancestor: string | undefined): boolean {
    if (!ancestor || !sessionID || sessionID === ancestor) return false
    return this.ancestors(sessionID).includes(ancestor)
  }
}

/**
 * Padrão do OpenCode contra um valor: `*` vale qualquer sequência (incluindo
 * separadores) e `?` um carácter, como o `Wildcard.match` do servidor.
 * Barras normalizadas para `/` e sem diferença de caixa (caminhos do Windows).
 */
export function wildcardMatch(pattern: string, value: string): boolean {
  if (typeof pattern !== "string" || typeof value !== "string") return false
  const norm = (s: string): string => s.replace(/\\/g, "/").toLowerCase()
  const source = norm(pattern)
    .split("")
    .map((ch) => (ch === "*" ? ".*" : ch === "?" ? "." : ch.replace(/[.+^${}()|[\]\\]/g, "\\$&")))
    .join("")
  return new RegExp("^" + source + "$", "s").test(norm(value))
}

interface Grant {
  type: string
  /** Padrões aprovados; lista vazia = o tipo inteiro (pedido sem padrões). */
  patterns: string[]
}

export class InheritedGrants {
  private readonly byRoot = new Map<string, Grant[]>()

  /** Guarda um "Permitir sempre" dado na conversa da sessão raiz `root`. */
  grant(root: string, type: string, patterns: readonly string[] = []): void {
    const t = cleanType(type)
    if (!root || !t) return
    const list = this.byRoot.get(root) ?? []
    list.push({ type: t, patterns: cleanPatterns(patterns) })
    this.byRoot.set(root, list)
  }

  /**
   * `true` se um pedido (`type` + `patterns`) cabe num "sempre" já dado em
   * `root`: mesmo tipo e cada padrão do pedido apanhado por um padrão
   * aprovado. Um "sempre" sem padrões cobre o tipo inteiro; um pedido sem
   * padrões só cabe num "sempre" sem padrões.
   */
  matches(root: string | undefined, type: string, patterns: readonly string[] = []): boolean {
    if (!root) return false
    const t = cleanType(type)
    const asked = cleanPatterns(patterns)
    for (const g of this.byRoot.get(root) ?? []) {
      if (g.type !== t) continue
      if (g.patterns.length === 0) return true
      if (asked.length === 0) continue
      if (asked.every((p) => g.patterns.some((gp) => wildcardMatch(gp, p)))) return true
    }
    return false
  }

  /** Esquece os "sempre" de uma conversa (sessão apagada). */
  clear(root: string): void {
    this.byRoot.delete(root)
  }
}

function cleanType(type: unknown): string {
  return typeof type === "string" ? type.trim().toLowerCase() : ""
}

function cleanPatterns(patterns: readonly unknown[] | undefined): string[] {
  if (!Array.isArray(patterns)) return []
  return patterns.filter((p): p is string => typeof p === "string" && p.trim() !== "").map((p) => p.trim())
}
