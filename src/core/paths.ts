/**
 * Lógica pura de caminhos e referências a ficheiros (sem imports de `vscode`).
 */
import * as path from "node:path"

/**
 * Erro de "não encontrado" de um sistema de ficheiros: é o `code` do
 * `FileSystemError.FileNotFound` do VS Code (`"FileNotFound"`) ou o
 * `ENOENT` do `fs` do Node, as duas formas do mesmo caso. Qualquer outro
 * erro (permissões, indisponibilidade, …) não é isto — quem lê um ficheiro
 * tem de abortar nesses casos em vez de o tratar como inexistente (T33,
 * `fileSnapshot` em `chatView.ts`).
 */
export function isFileNotFoundError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false
  const code = (err as { code?: unknown }).code
  return code === "FileNotFound" || code === "ENOENT"
}

/** Forma mínima de um documento aberto para a guarda de documento sujo (T33). */
export interface OpenDocumentLike {
  uri: { scheme: string; fsPath: string }
  isDirty: boolean
}

/**
 * Há um documento aberto sujo (alterações não guardadas) do ficheiro
 * `targetFsPath`? Só documentos `file:` contam — `untitled:` e outros
 * esquemas nunca são o ficheiro em disco. A comparação de caminhos é
 * normalizada pela plataforma (no Windows `\` e `/` são equivalentes e a
 * caixa é ignorada), como no `isInsideFolders` abaixo. É a guarda
 * do "Aplicar ao ficheiro" (T24) extraída para o "Desfazer" a repetir
 * antes e depois da confirmação modal (T33): escrever por cima do disco
 * com o buffer sujo faria um guardar posterior repor o conteúdo errado.
 */
export function hasDirtyDocument(
  documents: readonly OpenDocumentLike[],
  targetFsPath: string,
  platform: string,
): boolean {
  if (!Array.isArray(documents) || typeof targetFsPath !== "string" || targetFsPath === "") return false
  const p = platform === "win32" ? path.win32 : path.posix
  const norm = (s: string): string => {
    const normalized = p.normalize(s)
    return platform === "win32" ? normalized.toLowerCase() : normalized
  }
  const target = norm(targetFsPath)
  return documents.some(
    (doc) => !!doc && doc.uri?.scheme === "file" && doc.isDirty === true && norm(doc.uri.fsPath) === target,
  )
}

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
 * Resolvedor de caminho real (symlinks/junctions), injetado pela extensão:
 * devolve o caminho real de `candidate` quando ele existe, ou `undefined`
 * quando não dá para resolver (ficheiro novo, erro de leitura…). A lógica
 * pura não toca no disco — quem injeta é `src/fsPaths.ts`, com
 * `fs.realpathSync`; nos testes injeta-se um mapa ou o `fs` real.
 */
export type RealPathResolver = (candidate: string) => string | undefined

/**
 * Caminho real de `candidate`, à mão: normaliza-o (`..` lexical fora) e,
 * com resolvedor, sobe do candidato até à raiz até um ancestral resolver;
 * a esse junta-se o resto do caminho (para ficheiros ainda não criados o
 * ancestral existente mais próximo é quem manda — um symlink na pasta
 * intermédia continua a ser seguido). Sem resolvedor, ou sem ancestral
 * que resolva, fica a forma normalizada, para a comparação lexical de
 * `isInsideFolders` decidir como antes.
 *
 * `platform` é `process.platform` na extensão; nos testes permite
 * exercitar as regras do Windows (`"win32"`) em qualquer sistema operativo.
 */
export function resolveRealPath(
  candidate: string,
  platform: string,
  resolver?: RealPathResolver,
): string {
  const p = platform === "win32" ? path.win32 : path.posix
  const normalized = p.normalize(candidate)
  if (!resolver) return normalized
  let current = normalized
  for (;;) {
    const real = resolver(current)
    if (real !== undefined) {
      const resolved = p.normalize(real)
      const rest = p.relative(current, normalized)
      return rest === "" ? resolved : p.join(resolved, rest)
    }
    const parent = p.dirname(current)
    if (parent === current) return normalized
    current = parent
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
 * Com `resolver` (T32), alvo e pastas são primeiro levados ao caminho
 * real (`resolveRealPath`): um symlink/junction dentro do workspace a
 * apontar para fora deixa de passar na guarda, e uma pasta do workspace
 * ela própria ligada por junction continua a reconhecer os seus
 * ficheiros. Sem resolvedor, a comparação é só lexical, como em T02.
 *
 * `platform` é `process.platform` na extensão; nos testes permite exercitar
 * as regras do Windows (`"win32"`) em qualquer sistema operativo.
 */
export function isInsideFolders(
  target: string,
  folders: readonly string[],
  platform: string,
  resolver?: RealPathResolver,
): boolean {
  const p = platform === "win32" ? path.win32 : path.posix
  const norm = (s: string): string => (platform === "win32" ? s.toLowerCase() : s)
  const resolvedTarget = norm(resolveRealPath(target, platform, resolver))
  return folders.some((folder) => {
    const resolvedFolder = norm(resolveRealPath(folder, platform, resolver))
    const rel = p.relative(resolvedFolder, resolvedTarget)
    const escapes = rel === ".." || rel.startsWith(".." + p.sep)
    return !escapes && !p.isAbsolute(rel)
  })
}

