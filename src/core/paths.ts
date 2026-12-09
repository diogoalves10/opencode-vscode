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
 * Aceita também o sufixo estilo compilador `"src/a.ts:42"` e
 * `"src/a.ts:10-20"` (a coluna de `"src/a.ts:42:5"` é ignorada); o `:` da
 * drive Windows (`"C:\\proj\\a.ts:7"`) não é confundido com a linha porque
 * só conta um `:` final seguido de dígitos.
 */
export function parseFileRef(raw: string): FileRef {
  const withoutAt = raw.trim().replace(/^@/, "")
  const match = /^(.*?)(?:#L(\d+)?(?:-(\d+))?.*)?$/.exec(withoutAt)
  let filePath = match?.[1] ?? withoutAt
  let startLine = match?.[2] !== undefined ? Number(match[2]) : undefined
  let endLine = match?.[3] !== undefined ? Number(match[3]) : undefined
  if (startLine === undefined && !filePath.includes("://")) {
    // `.+?` preguiçoso: em ":42:5" a linha é o primeiro :dígitos, a coluna é o resto.
    const colon = /^(.+?):(\d+)(?:-(\d+))?(?::(\d+))?$/.exec(filePath)
    // Um único carácter antes do `:` seria uma drive (`C:42`), não um ficheiro.
    if (colon && !/^[A-Za-z]$/.test(colon[1])) {
      filePath = colon[1]
      startLine = Number(colon[2])
      endLine = colon[3] !== undefined ? Number(colon[3]) : undefined
    }
  }
  return {
    path: filePath,
    ...(startLine !== undefined ? { startLine } : {}),
    ...(endLine !== undefined ? { endLine } : {}),
  }
}

/**
 * Diz se `target` está dentro de alguma pasta de `folders` — a lógica que
 * estava em `openFile`: `path.relative` sem subir com `..` nem saltar de
 * disco (relativo absoluto = fora). Só `..` sozinho ou `../…` (ou `..\…` no
 * Windows) contam como fuga: uma pasta chamada `..foo` está dentro.
 * No Windows a comparação é case-insensitive, como antes (`norm` aplicava
 * `toLowerCase`).
 *
 * `platform` é `process.platform` na extensão; nos testes permite exercitar
 * as regras do Windows (`"win32"`) em qualquer sistema operativo.
 */
export function isInsideFolders(target: string, folders: readonly string[], platform: string): boolean {
  const p = platform === "win32" ? path.win32 : path.posix
  const norm = (s: string): string => (platform === "win32" ? s.toLowerCase() : s)
  return folders.some((folder) => {
    const rel = p.relative(norm(folder), norm(target))
    const escapes = rel === ".." || rel.startsWith(".." + p.sep)
    return !escapes && !p.isAbsolute(rel)
  })
}

