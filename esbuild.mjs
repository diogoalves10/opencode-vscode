// Empacota a extensão num único dist/extension.js (CommonJS).
// O @opencode-ai/sdk é só ESM: o esbuild converte-o para CJS no bundle.
//
// `--test-commands` (T32): só o build da integração o usa (o runner em
// test/integration/run.mjs fá-lo antes de abrir o VS Code de teste).
// Liga o `define` __OPENCODE_TEST__; no build normal é `false` e o ramo
// dos comandos internos `opencodeChat._test.*` de src/extension.ts nem
// entra no bundle de produção.
import * as esbuild from "esbuild"

const watch = process.argv.includes("--watch")
const testCommands = process.argv.includes("--test-commands")

const ctx = await esbuild.context({
  entryPoints: ["src/extension.ts"],
  bundle: true,
  outfile: "dist/extension.js",
  format: "cjs",
  platform: "node",
  target: "node20",
  external: ["vscode"],
  sourcemap: true,
  logLevel: "info",
  define: {
    __OPENCODE_TEST__: JSON.stringify(testCommands),
  },
})

if (watch) {
  await ctx.watch()
} else {
  await ctx.rebuild()
  await ctx.dispose()
}
