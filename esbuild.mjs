// Empacota a extensão num único dist/extension.js (CommonJS).
// O @opencode-ai/sdk é só ESM: o esbuild converte-o para CJS no bundle.
import * as esbuild from "esbuild"

const watch = process.argv.includes("--watch")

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
})

if (watch) {
  await ctx.watch()
} else {
  await ctx.rebuild()
  await ctx.dispose()
}
