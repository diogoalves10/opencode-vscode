/**
 * Lógica pura do `/skills` (sem imports de `vscode`, testável em Node):
 * converte a resposta de `GET /skill` do servidor OpenCode 1.19.6
 * (`[{name, description, location, content}]`, rota fora do SDK v1) na lista
 * que o webview mostra. O `content` (corpo do SKILL.md) nunca sai daqui.
 */
import type { UiSkillInfo, UiSkillOrigin, UiSkillsList } from "../protocol"

const DESCRIPTION_MAX = 400
const BUILTIN_LOCATION = "<built-in>"

function asRecord(v: unknown): Record<string, unknown> | undefined {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined
}

/** Barras normalizadas e sem barra final; em Windows a comparação ignora a caixa. */
function normPath(p: string): string {
  return p.replace(/\\/g, "/").replace(/\/+$/, "")
}

function isInside(file: string, folder: string): boolean {
  if (!folder) return false
  const f = normPath(file).toLowerCase()
  const d = normPath(folder).toLowerCase()
  return f === d || f.startsWith(d + "/")
}

/**
 * Origem da skill: `builtin` (incorporada no OpenCode), `project` (dentro da
 * pasta do projeto) ou `global` (resto: `~/.config/opencode`, `~/.claude`,
 * `~/.agents`, …).
 */
export function skillOrigin(location: string, directory: string): UiSkillOrigin {
  if (location === BUILTIN_LOCATION) return "builtin"
  return isInside(location, directory) ? "project" : "global"
}

/**
 * Caminho a mostrar: relativo ao projeto quando está dentro dele, com `~`
 * no lugar da pasta pessoal quando conhecida, senão o caminho com `/`.
 */
export function displayLocation(location: string, directory: string, home = ""): string {
  if (location === BUILTIN_LOCATION) return "incorporada"
  const loc = normPath(location)
  if (isInside(location, directory)) return loc.slice(normPath(directory).length + 1) || loc
  if (home && isInside(location, home)) return "~" + loc.slice(normPath(home).length)
  return loc
}

/** Descrição numa linha, limitada; vazia se não for texto. */
function cleanDescription(v: unknown): string {
  if (typeof v !== "string") return ""
  const s = v.trim().replace(/\s+/g, " ")
  return s.length > DESCRIPTION_MAX ? s.slice(0, DESCRIPTION_MAX) + "…" : s
}

const ORIGIN_ORDER: Record<UiSkillOrigin, number> = { project: 0, global: 1, builtin: 2 }

/**
 * Converte a resposta de `GET /skill`: descarta itens sem `name`, repete
 * nomes só uma vez (o primeiro ganha, como no servidor), ordena por origem
 * (projeto, global, incorporada) e depois pelo nome. Entrada que não seja
 * uma lista vale por lista vazia.
 */
export function toSkillsList(raw: unknown, directory: string, home = ""): UiSkillsList {
  const skills: UiSkillInfo[] = []
  const seen = new Set<string>()
  if (Array.isArray(raw)) {
    for (const item of raw) {
      const rec = asRecord(item)
      const name = rec && typeof rec.name === "string" ? rec.name.trim() : ""
      if (!rec || !name || seen.has(name)) continue
      seen.add(name)
      const location = typeof rec.location === "string" ? rec.location : ""
      skills.push({
        name,
        description: cleanDescription(rec.description),
        origin: skillOrigin(location, directory),
        location: displayLocation(location, directory, home),
      })
    }
  }
  skills.sort((a, b) => ORIGIN_ORDER[a.origin] - ORIGIN_ORDER[b.origin] || a.name.localeCompare(b.name, "pt-PT"))
  return { skills }
}
