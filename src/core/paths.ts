/**
 * Lógica pura de caminhos e referências a ficheiros (sem imports de `vscode`).
 */
import * as path from "node:path"

/** Referência a um ficheiro, já sem o `@` inicial e com as linhas do sufixo `#L..`. */
export interface FileRef {
  path: string
  startLine?: number
  endLine?: number
}

/**
 * Converte uma referência como `"@src/a.ts#L10-20"` em caminho e linhas.
 * Aceita `"#L10"` (só a linha de início) e, tal como a lógica original de
 * `openFile`, remove qualquer resto depois de `#L` mesmo sem números
 * (ex.: `"src/a.ts#Lfoo"` fica `"src/a.ts"`, sem linhas).
 */
export function parseFileRef(raw: string): FileRef {
  const withoutAt = raw.trim().replace(/^@/, "")
  const match = /^(.*?)(?:#L(\d+)?(?:-(\d+))?.*)?$/.exec(withoutAt)
  const filePath = match?.[1] ?? withoutAt
  const startLine = match?.[2] !== undefined ? Number(match[2]) : undefined
  const endLine = match?.[3] !== undefined ? Number(match[3]) : undefined
  return {
    path: filePath,
    ...(startLine !== undefined ? { startLine } : {}),
    ...(endLine !== undefined ? { endLine } : {}),
  }
}

/**
 * Diz se `target` está dentro de alguma pasta de `folders` — a lógica que
 * estava em `openFile`: `path.relative` sem subir com `..` nem saltar de
 * disco (relativo absoluto = fora). No Windows a comparação é
 * case-insensitive, como antes (`norm` aplicava `toLowerCase`).
 *
 * `platform` é `process.platform` na extensão; nos testes permite exercitar
 * as regras do Windows (`"win32"`) em qualquer sistema operativo.
 */
export function isInsideFolders(target: string, folders: readonly string[], platform: string): boolean {
  const p = platform === "win32" ? path.win32 : path.posix
  const norm = (s: string): string => (platform === "win32" ? s.toLowerCase() : s)
  return folders.some((folder) => {
    const rel = p.relative(norm(folder), norm(target))
    return !rel.startsWith("..") && !p.isAbsolute(rel)
  })
}

