/**
 * Runner dos testes de integração (T30): descarrega (ou reutiliza) um
 * VS Code em `.vscode-test/` do repositório — o `cachePath` do
 * `@vscode/test-electron`, já no `.gitignore` — e abre-o isolado:
 *
 * - a fixture é uma cópia de `test/e2e/fixture/` numa pasta temporária
 *   FORA do repositório, `<os.tmpdir()>/opencode-vscode-int/<timestamp>/workspace`,
 *   com a mesma guarda do e2e (T06c): se `git rev-parse --show-toplevel`
 *   tiver sucesso nessa pasta, aborta antes de abrir o VS Code — dentro
 *   de um repositório o OpenCode usaria a raiz do git como projeto. Só
 *   depois dessa guarda a cópia é inicializada como repositório git
 *   próprio (`git init` + um commit inicial, T38 revisão): sem git o
 *   OpenCode não guarda snapshots e o `session.diff` vem vazio, por isso
 *   o caminho realista (workspace com git, como o do utilizador) nunca
 *   era exercitado — a extensão também pinta do metadata das tools
 *   quando não há working set, mas isso cobre-se nos testes unitários;
 * - `--user-data-dir` e `--extensions-dir` temporários na mesma raiz
 *   `<timestamp>` (nada da instalação do utilizador vaza para o teste) e
 *   `--disable-extensions`, para nenhuma extensão instalada — o Copilot
 *   incluído — interferir;
 * - esta pasta do repositório como `extensionDevelopmentPath` e
 *   `test/integration/suite.js` como `extensionTestsPath` (a suite corre
 *   dentro do anfitrião de extensões do VS Code de teste);
 * - o bundle é reconstruído com `--test-commands` antes de abrir o
 *   VS Code de teste (T32: liga o `define` `__OPENCODE_TEST__` do
 *   esbuild; o build normal tem-no `false` e os comandos internos nem
 *   entram no bundle de produção) e `OPENCODE_CHAT_TEST=1` só aqui, via
 *   `extensionTestsEnv` — as duas guardas juntas fazem a extensão
 *   registar os comandos internos `opencodeChat._test.*` (ver
 *   `src/extension.ts`). No fim, em sucesso ou em falha, o bundle de
 *   produção é reposto com um build normal;
 * - porta livre dedicada do servidor, escrita nas definições da fixture
 *   (`.vscode/settings.json` de `opencodeChat.port`), para o teste não
 *   colidir com um `opencode serve` que esteja a correr na 4096.
 *
 * A suite (`suite.js`) activa a extensão, confirma os comandos do
 * `package.json` (incluindo o de commit e o inline chat), que o
 * `opencodeChat.codeAction` do T23 está registado mas fora da paleta
 * (`menus.commandPalette` com `when: "false"`), que o servidor arranca,
 * que "Responde só: ok" com o modelo de `OPENCODE_INT_MODEL` devolve texto do
 * assistente e que um edit real do modelo ao README.md da fixture
 * produz decorações e CodeLens no editor, lidas pelo comando interno
 * `opencodeChat._test.editorChanges` (T38). Por isso precisa de
 * `OPENCODE_INT_MODEL`, do proxy local a correr (se o modelo o exigir) e
 * do `opencode` no PATH, como o e2e.
 *
 * Não faz parte de `npm test` (descarrega um VS Code e gasta pedidos):
 * corre com `npm run test:integration`. Sai com 0 se passar e 1 se
 * falhar. Em sucesso apaga a pasta temporária toda; em falha deixa-a
 * (com user-data, extensões e logs do VS Code de teste) e diz onde ficou
 * — `OPENCODE_INT_KEEP=1` deixa-a sempre. Variáveis opcionais:
 * OPENCODE_INT_TIMEOUT_MS (900000 — guarda global do runner; a descarga
 * do VS Code na primeira corrida é a parte lenta), OPENCODE_INT_KEEP,
 * OPENCODE_INT_VSCODE (versão do VS Code de teste, fixada em 1.150.0 por
 * omissão — T34). OPENCODE_INT_MODEL (obrigatória, formato
 * `provider/modelo`, ex.: `opencode-go/minimax-m4`): o modelo dos passos
 * que enviam prompts reais; sem ela esses passos falham com uma mensagem
 * em pt-PT a pedir a variável (P02). O runner passa-a à suite via
 * `extensionTestsEnv`.
 */
import { execFileSync } from "node:child_process"
import * as fs from "node:fs"
import * as net from "node:net"
import * as os from "node:os"
import * as path from "node:path"
import { fileURLToPath } from "node:url"
import { runTests } from "@vscode/test-electron"

const here = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(here, "..", "..")
const fixtureDir = path.join(repoRoot, "test", "e2e", "fixture")
// OPENCODE_INT_SUITE escolhe outra suite desta pasta (ex.: questions-suite.js, T46).
const suitePath = path.join(here, path.basename(process.env.OPENCODE_INT_SUITE || "suite.js"))
const cachePath = path.join(repoRoot, ".vscode-test")
const TIMEOUT_MS = Number(process.env.OPENCODE_INT_TIMEOUT_MS || 900_000)

const stamp = new Date().toISOString().replace(/[:.]/g, "-")
const intRoot = path.join(os.tmpdir(), "opencode-vscode-int", stamp)
const workspaceDir = path.join(intRoot, "workspace")
const userDataDir = path.join(intRoot, "user-data")
const extensionsDir = path.join(intRoot, "extensions")

function log(msg) {
  console.log(`[integration] ${msg}`)
}

/** Guarda T06c: aborta se a pasta de trabalho estiver dentro de um repositório git. */
function assertNotInsideGitRepo(workDir) {
  let toplevel
  try {
    toplevel = execFileSync("git", ["rev-parse", "--show-toplevel"], {
      cwd: workDir,
      encoding: "utf8",
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    }).trim()
  } catch {
    return // fora de um repositório (ou sem git): o rev-parse falhou, pode continuar
  }
  throw new Error(
    `A pasta da fixture de integração está dentro de um repositório git (${toplevel}): ${workDir}. ` +
      `O OpenCode usa a raiz do git como projeto e pode repor/apagar ficheiros do repositório ` +
      `(incidente T06c/T11). Define TMPDIR (no Windows: TEMP/TMP, é o que os.tmpdir() lê) para uma pasta fora de qualquer repositório e volta a correr.`,
  )
}

/** Uma porta livre agora (o servidor da extensão a ocupa logo a seguir). */
function findFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer()
    srv.once("error", reject)
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address()
      srv.close((err) => (err ? reject(err) : resolve(port)))
    })
  })
}

async function prepareFixture() {
  if (!fs.existsSync(fixtureDir)) throw new Error(`Fixture em falta: ${fixtureDir}`)
  if (!fs.existsSync(suitePath)) throw new Error(`Suite em falta: ${suitePath}`)
  fs.mkdirSync(workspaceDir, { recursive: true })
  // Antes de copiar a fixture e de abrir o VS Code (T06c).
  try {
    assertNotInsideGitRepo(workspaceDir)
  } catch (err) {
    fs.rmSync(intRoot, { recursive: true, force: true })
    throw err
  }
  fs.cpSync(fixtureDir, workspaceDir, { recursive: true })
  const port = await findFreePort()
  const vscodeDir = path.join(workspaceDir, ".vscode")
  fs.mkdirSync(vscodeDir, { recursive: true })
  fs.writeFileSync(
    path.join(vscodeDir, "settings.json"),
    `${JSON.stringify({ "opencodeChat.port": port }, null, 2)}\n`,
    "utf8",
  )
  fs.mkdirSync(userDataDir, { recursive: true })
  fs.mkdirSync(extensionsDir, { recursive: true })
  // T38 (revisão): repositório git próprio na cópia, já fora de qualquer
  // repositório (guarda T06c acima) e já com as definições da fixture
  // escritas — um commit inicial para o workspace começar limpo, como o
  // cenário `--diff` do e2e. Sem isto o OpenCode não tem snapshots, o
  // `session.diff` vem vazio e as decorações só podiam vir do metadata.
  const git = (args) =>
    execFileSync("git", args, { cwd: workspaceDir, windowsHide: true, stdio: "ignore" })
  git(["init"])
  git(["add", "-A"])
  git([
    "-c",
    "user.name=test",
    "-c",
    "user.email=test@example.invalid",
    "-c",
    "commit.gpgsign=false",
    "commit",
    "-m",
    "fixture",
  ])
  log(`fixture em ${workspaceDir} (opencodeChat.port=${port}, git inicializado)`)
  return port
}

/**
 * (Re)constrói `dist/extension.js` com o esbuild da raiz (T32): com
 * `testCommands` liga os comandos `_test.*` no bundle (só para esta
 * corrida); sem ele repõe o bundle de produção. Falha com a saída do
 * esbuild à vista, para o relatório mostrar a causa.
 */
function buildExtension(testCommands) {
  const args = [path.join(repoRoot, "esbuild.mjs")]
  if (testCommands) args.push("--test-commands")
  log(`a construir o bundle ${testCommands ? "de integração (--test-commands)" : "de produção"}…`)
  execFileSync(process.execPath, args, { cwd: repoRoot, stdio: "inherit", windowsHide: true })
}

/** Repõe o bundle de produção no fim; falhar aqui não mascara o resultado da corrida. */
function restoreProductionBuild() {
  try {
    buildExtension(false)
  } catch (err) {
    log(`aviso: não consegui repor o bundle de produção: ${err instanceof Error ? err.message : String(err)}`)
  }
}

/** Apaga a pasta temporária sem falhar o teste se algo ficar bloqueado (Windows). */
function removeBestEffort(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 300 })
  } catch (err) {
    log(`aviso: não consegui apagar ${dir}: ${err instanceof Error ? err.message : String(err)}`)
  }
}

let watchdog
try {
  const port = await prepareFixture()
  // Bundle de integração (T32): sem isto `__OPENCODE_TEST__` é `false`
  // e os comandos `_test.*` nem são registados, com ou sem a variável.
  buildExtension(true)
  log(`a arrancar o VS Code de teste (cachePath=${cachePath})…`)
  watchdog = setTimeout(() => {
    console.error(
      `[integration] FAIL: timeout global de ${TIMEOUT_MS / 1000}s — a desligar sem esperar pelo VS Code de teste.`,
    )
    process.exit(1)
  }, TIMEOUT_MS)

  await runTests({
    cachePath,
    // Versão do VS Code fixada (T34): OPENCODE_INT_VSCODE ou 1.150.0 por omissão.
    version: process.env.OPENCODE_INT_VSCODE || "1.150.0",
    reuseMachineInstall: false,
    extensionDevelopmentPath: repoRoot,
    extensionTestsPath: suitePath,
    extensionTestsEnv: {
      OPENCODE_CHAT_TEST: "1",
      OPENCODE_INT_WORKSPACE: workspaceDir,
      OPENCODE_INT_PORT: String(port),
      // P02: o modelo dos prompts reais vem do ambiente do pai; sem ele a
      // suite falha esses passos com uma mensagem em pt-PT (ver suite.js).
      OPENCODE_INT_MODEL: (process.env.OPENCODE_INT_MODEL || "").trim(),
      // T46: pasta para as capturas da janela de teste (opcional).
      OPENCODE_INT_SHOTS: (process.env.OPENCODE_INT_SHOTS || "").trim(),
      // Corre só os passos da suite cujo nome contém um destes textos, separados por vírgulas (opcional).
      OPENCODE_INT_STEP: (process.env.OPENCODE_INT_STEP || "").trim(),
    },
    launchArgs: [
      workspaceDir,
      "--disable-extensions",
      `--user-data-dir=${userDataDir}`,
      `--extensions-dir=${extensionsDir}`,
    ],
  })
  clearTimeout(watchdog)
  restoreProductionBuild()
  log("PASS — testes de integração concluídos")
  if (process.env.OPENCODE_INT_KEEP === "1") {
    log(`pasta temporária mantida (OPENCODE_INT_KEEP=1): ${intRoot}`)
  } else {
    removeBestEffort(intRoot)
  }
} catch (err) {
  clearTimeout(watchdog)
  // Também em falha se repõe o bundle de produção (T32) — um timeout do
  // watchdog sai por `process.exit` e deixa o bundle de integração em
  // disco; o próximo `npm run build` o repõe.
  restoreProductionBuild()
  console.error(`[integration] FAIL: ${err instanceof Error ? err.message : String(err)}`)
  console.error(`[integration] pasta temporária mantida para diagnóstico: ${intRoot}`)
  process.exitCode = 1
}

