/**
 * Resolvedor concreto do caminho real (T32), fora de `src/core/` porque
 * toca no disco: é o `fs.realpathSync` (segue symlinks e, no Windows,
 * junctions) embrulhado na forma `RealPathResolver` que a lógica pura de
 * `src/core/paths.ts` recebe injetada. Falha a resolver — ficheiro ainda
 * não criado ou ilegível — devolve `undefined` e é o ancestral existente
 * mais próximo que manda (ver `resolveRealPath`).
 */
import * as fs from "node:fs"
import type { RealPathResolver } from "./core/paths"

export const realPathResolver: RealPathResolver = (candidate) => {
  try {
    return fs.realpathSync(candidate)
  } catch {
    return undefined
  }
}
