/**
 * Servidor do agent-traces atrás do botão "Agentes" (T44): garante que a
 * página local está de pé e abre-a no Simple Browser do VS Code.
 *
 * O agent-traces vive noutro repo (`opencodeChat.tracesPath`, predefinido
 * `~\Desktop\dev\agent-traces`) e serve em `127.0.0.1:<porta>`
 * (`opencodeChat.tracesPort`, predefinido 4310): `node src/server/main.ts
 * --port <n> --dir <workspace>`, UI em `/` com `?dir=&session=`, saúde em
 * `GET /api/projects` (200 JSON array). Se já responder, usa-se como está;
 * senão arranca-se escondido (com `npm run build` antes só se faltar o
 * `public/app.js`, que é git-ignored) e espera-se até 30 s. Só se para no
 * `deactivate` o servidor que esta extensão arrancou — um servidor já de pé
 * (ex.: `scripts/start.ps1`) nunca é tocado.
 *
 * A montagem do URL e a limpeza das definições vivem em `core/agentsView.ts`;
 * aqui ficam só o processo, o HTTP e o `simpleBrowser.api.open`.
 */
import { execFile, spawn, type ChildProcess } from "node:child_process"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import * as vscode from "vscode"
import {
  agentsViewUrl,
  cleanTracesPath,
  expandHome,
  cleanTracesPort,
  tracesHealthUrl,
} from "./core/agentsView"

const HEALTH_TIMEOUT_MS = 30_000
const POLL_MS = 300
const BUILD_TIMEOUT_MS = 120_000
const HEALTH_REQUEST_TIMEOUT_MS = 2000

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/** Corre um comando e resolve com o stdout; rejeita com a saída visível no erro. */
function runCommand(
  command: string,
  args: string[],
  options: { cwd: string; timeoutMs: number },
): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      command,
      args,
      { cwd: options.cwd, encoding: "utf8", windowsHide: true, timeout: options.timeoutMs },
      (err, stdout, stderr) => {
        if (err) {
          const detail = `${String(stdout ?? "")}${String(stderr ?? "")}`.trim()
          reject(new Error(detail || err.message))
          return
        }
        resolve(String(stdout ?? ""))
      },
    )
  })
}

/**
 * Gestor do servidor do agent-traces: um processo no máximo, arrancado só
 * quando a porta não responde. `dispose` (no `deactivate`) para apenas o
 * processo arrancado por aqui; o resto da vida é gerida pelo utilizador.
 */
export class TracesServer implements vscode.Disposable {
  private proc: ChildProcess | undefined
  private startedPort: number | undefined
  private starting: Promise<void> | undefined
  private stderrTail: string[] = []

  constructor(private readonly output: vscode.OutputChannel) {}

  /** Configuração actual (porta/pasta) com a limpeza pura do núcleo. */
  private settings(): { port: number; tracesPath: string } {
    const cfg = vscode.workspace.getConfiguration("opencodeChat")
    return {
      port: cleanTracesPort(cfg.get<number>("tracesPort")),
      tracesPath: expandHome(cleanTracesPath(cfg.get<string>("tracesPath")), os.homedir()),
    }
  }

  /** `GET /api/projects` responde 200? (a saúde do agent-traces, T44). */
  private async healthy(port: number): Promise<boolean> {
    try {
      const res = await fetch(tracesHealthUrl(port), {
        signal: AbortSignal.timeout(HEALTH_REQUEST_TIMEOUT_MS),
      })
      return res.ok
    } catch {
      return false
    }
  }

  /**
   * Garante o servidor na porta configurada: se já responder, não toca em
   * nada; senão arranca-o (uma vez, mesmo com cliques seguidos) e espera até
   * 30 s pela saúde. Erros em pt-PT: pasta em falta, `node` em falta, tempo
   * esgotado — quem chama mostra-os.
   */
  async ensure(port = this.settings().port): Promise<void> {
    if (await this.healthy(port)) return
    if (this.proc && this.startedPort === port && this.proc.exitCode === null) {
      await this.waitHealthy(port)
      return
    }
    if (this.starting) {
      await this.starting
      if (await this.healthy(port)) return
    }
    this.starting = this.doStart(port).finally(() => {
      this.starting = undefined
    })
    await this.starting
  }

  private async doStart(port: number): Promise<void> {
    const { tracesPath } = this.settings()
    const mainTs = path.join(tracesPath, "src", "server", "main.ts")
    if (!fs.existsSync(tracesPath) || !fs.existsSync(mainTs)) {
      throw new Error(
        `Pasta do agent-traces não encontrada: ${tracesPath}. Abre o projeto agent-traces ou corrige "opencodeChat.tracesPath" nas definições.`,
      )
    }
    // `public/app.js` é git-ignored: sem ele a página não carrega. Só se
    // compila quando falta (passo do T44, igual ao `scripts/start.ps1` do
    // agent-traces sem a compilação incondicional dele).
    const appJs = path.join(tracesPath, "public", "app.js")
    if (!fs.existsSync(appJs)) {
      this.output.appendLine("[traces] a compilar a UI do agent-traces (npm run build)…")
      try {
        await runCommand("npm", ["run", "build"], { cwd: tracesPath, timeoutMs: BUILD_TIMEOUT_MS })
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err)
        throw new Error(
          `Não foi possível compilar a página do agent-traces (npm run build): ${detail}`.slice(0, 800),
        )
      }
    }
    const workspaceDir =
      this.workspaceDir() ??
      (() => {
        throw new Error("Abre uma pasta do projeto primeiro para ver os agentes.")
      })()
    this.stderrTail = []
    const args = [mainTs, "--port", String(port), "--dir", workspaceDir]
    this.output.appendLine(`[traces] a arrancar: node ${args.join(" ")} (cwd: ${tracesPath})`)
    let proc: ChildProcess
    try {
      proc = spawn("node", args, { cwd: tracesPath, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] })
    } catch (err) {
      throw new Error(`Não foi possível executar o node: ${err instanceof Error ? err.message : String(err)}`)
    }
    this.proc = proc
    this.startedPort = port
    proc.stdout?.on("data", (d: Buffer) => this.output.append(d.toString()))
    proc.stderr?.on("data", (d: Buffer) => {
      const text = d.toString()
      this.output.append(text)
      this.stderrTail.push(...text.split(/\r?\n/).filter(Boolean))
      if (this.stderrTail.length > 15) this.stderrTail.splice(0, this.stderrTail.length - 15)
    })
    const exited = new Promise<never>((_, reject) => {
      proc.once("error", (err) => {
        if (err && "code" in err && (err as NodeJS.ErrnoException).code === "ENOENT") {
          reject(new Error("O executável `node` não foi encontrado. Instala o Node.js e tenta outra vez."))
        } else {
          reject(new Error(`Falha ao executar o node: ${err instanceof Error ? err.message : String(err)}`))
        }
      })
      proc.once("exit", (code) => {
        this.output.appendLine(`[traces] terminou (código ${code})`)
        if (this.proc === proc) {
          this.proc = undefined
          this.startedPort = undefined
        }
        reject(
          new Error(`O servidor do agent-traces terminou (código ${code}).${this.tail()}`),
        )
      })
    })
    exited.catch(() => undefined)
    try {
      await Promise.race([this.waitHealthy(port), exited])
    } catch (err) {
      await this.stopStarted(proc)
      throw err
    }
  }

  private workspaceDir(): string | undefined {
    return vscode.workspace.workspaceFolders?.[0]?.uri.fsPath
  }

  private tail(): string {
    return this.stderrTail.length ? `\n${this.stderrTail.join("\n")}` : ""
  }

  private async waitHealthy(port: number): Promise<void> {
    const deadline = Date.now() + HEALTH_TIMEOUT_MS
    while (Date.now() < deadline) {
      if (await this.healthy(port)) return
      await sleep(POLL_MS)
    }
    throw new Error(
      `O servidor do agent-traces não respondeu em ${HEALTH_TIMEOUT_MS / 1000}s em 127.0.0.1:${port}.${this.tail()}`,
    )
  }

  /** Para só o processo arrancado daqui (árvore no Windows, como o `opencode serve`). */
  private async stopStarted(proc: ChildProcess): Promise<void> {
    if (this.proc === proc) {
      this.proc = undefined
      this.startedPort = undefined
    }
    if (proc.exitCode !== null || proc.pid === undefined) return
    let timer: NodeJS.Timeout | undefined
    const done = new Promise<void>((resolve) => {
      proc.once("exit", () => resolve())
      timer = setTimeout(resolve, 5000)
    })
    try {
      if (process.platform === "win32") {
        await new Promise<void>((resolve) => {
          execFile("taskkill", ["/pid", String(proc.pid), "/T", "/F"], { windowsHide: true }, (err) => {
            if (err) proc.kill()
            resolve()
          })
        })
      } else {
        proc.kill("SIGTERM")
      }
      await done
    } finally {
      clearTimeout(timer)
    }
  }

  /** Para o servidor arrancado por esta extensão (no `deactivate`); o que já corria fica de pé. */
  async stop(): Promise<void> {
    const proc = this.proc
    if (!proc) return
    await this.stopStarted(proc)
  }

  dispose(): void {
    void this.stop()
  }

  /**
   * Abre a página do agent-traces no Simple Browser, ao lado do editor.
   * Garante primeiro o servidor (`ensure`); `sessionID` ausente abre a
   * página sem sessão escolhida. Sempre `127.0.0.1`; em setups remotos o
   * `vscode.env.asExternalUri` resolve o URL para o Simple Browser (T44).
   */
  async showAgents(sessionID?: string): Promise<void> {
    const { port } = this.settings()
    const dir = this.workspaceDir()
    const url = agentsViewUrl({ port, dir, sessionID })
    if (!url) {
      void vscode.window.showInformationMessage("Abre uma pasta do projeto primeiro.")
      return
    }
    await this.ensure(port)
    const uri = vscode.Uri.parse(url)
    const external = await vscode.env.asExternalUri(uri)
    const preserveFocus = vscode.window.activeTextEditor !== undefined
    // `simpleBrowser.api.open` (não `simpleBrowser.show`): no VS Code com o
    // Browser integrado, `show` passa o argumento tal e qual a
    // `workbench.action.browser.open`, que não aceita um Uri e abre um
    // separador vazio; `api.open` converte o Uri com `toString(true)`.
    await vscode.commands.executeCommand(
      "simpleBrowser.api.open",
      external,
      preserveFocus ? { viewColumn: vscode.ViewColumn.Beside, preserveFocus: true } : { viewColumn: vscode.ViewColumn.Beside },
    )
  }
}
