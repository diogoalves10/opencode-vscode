import { execFile, execFileSync, spawn, type ChildProcess } from "node:child_process"
import { randomBytes } from "node:crypto"
import * as fs from "node:fs"
import * as net from "node:net"
import * as os from "node:os"
import * as path from "node:path"
import * as vscode from "vscode"
import type { IOpencodeServer } from "./bridgeTypes"
import { expandHome } from "./core/agentsView"
import {
  cleanGraphEnabled,
  graphJsonPath,
  graphMcpConfig,
  mergeGraphConfig,
} from "./core/graph"
import { withSubagentQuestionDeny } from "./core/questions"
import { projectSubagentAgentNames } from "./core/agents"

const HOST = "127.0.0.1"
const POLL_MS = 300
const TIMEOUT_MS = 20_000
const STDERR_LINES = 15

interface Started {
  baseUrl: string
  password: string
}

export class OpencodeServer implements IOpencodeServer {
  private proc: ChildProcess | undefined
  private started: Started | undefined
  private startedCwd: string | undefined
  private pending: Promise<Started> | undefined
  private stderrTail: string[] = []
  private readonly exitListeners = new Set<(detail: string) => void>()
  /** Processo que o próprio stop() está a terminar (saída esperada). */
  private readonly stopping = new WeakSet<ChildProcess>()

  /**
   * T67: `explicitPort` pins this server to one port (a worktree server
   * gets a free port allocated by the extension). Without it, the main
   * server keeps reading `opencodeChat.port` exactly as before.
   */
  constructor(
    private readonly output: vscode.OutputChannel,
    private readonly explicitPort?: number,
  ) {}

  /** T67: the fixed port of this server, when one was given at construction. */
  get fixedPort(): number | undefined {
    return this.explicitPort
  }

  get running(): boolean {
    return this.proc !== undefined && this.proc.exitCode === null && this.started !== undefined
  }

  onUnexpectedExit(listener: (detail: string) => void): vscode.Disposable {
    this.exitListeners.add(listener)
    return new vscode.Disposable(() => this.exitListeners.delete(listener))
  }

  async start(cwd: string): Promise<Started> {
    if (this.running && this.startedCwd === cwd && this.started) return this.started
    if (this.pending && this.startedCwd === cwd) return this.pending
    await this.stop()
    this.startedCwd = cwd
    this.pending = this.doStart(cwd).finally(() => {
      this.pending = undefined
    })
    return this.pending
  }

  private async doStart(cwd: string): Promise<Started> {
    const cfg = vscode.workspace.getConfiguration("opencodeChat")
    const binary = cfg.get<string>("binaryPath", "opencode") || "opencode"
    // T67: an explicit port (worktree servers) wins; the main server
    // keeps reading the setting (4096) as before.
    const port = this.explicitPort ?? cfg.get<number>("port", 4096)

    if (await portInUse(port)) {
      throw new Error(
        `A porta ${port} já está em uso por outro processo. Liberta-a ou muda "opencodeChat.port" nas definições.`,
      )
    }

    const password = randomBytes(24).toString("base64url")
    const baseUrl = `http://${HOST}:${port}`
    this.stderrTail = []

    const resolved = resolveBinary(binary)
    const args = ["serve", "--port", String(port), "--hostname", HOST]
    const useShell = process.platform === "win32" && /\.(cmd|bat)$/i.test(resolved)
    // Grafo do projeto (T45): se este workspace já tem graphify-out/graph.json
    // e a definição está ligada, o servidor arranca com o MCP local `graphify`
    // (graphify-mcp.exe sobre esse ficheiro, PR tools desactivadas) juntado ao
    // OPENCODE_CONFIG_CONTENT. Sem grafo, a config vai tal como está — projectos
    // sem grafo não pagam nada. O fragmento e a fusão são puros (`core/graph.ts`).
    const graphCfg = vscode.workspace.getConfiguration("opencodeChat.graph")
    const hasGraph = fs.existsSync(graphJsonPath(cwd))
    const fragment = graphMcpConfig({
      workspace: cwd,
      hasGraph,
      enabled: cleanGraphEnabled(graphCfg.get("enabled")),
      graphifyPath: expandHome(graphCfg.get<string>("graphifyPath") ?? "", os.homedir()),
    })
    const existingConfig = parseExistingConfig(process.env.OPENCODE_CONFIG_CONTENT)
    // Subagentes sem a tool `question` (como no Claude Code): ver
    // `withSubagentQuestionDeny`. Desde o T52, os agentes do projeto com
    // `mode: subagent` nos `.opencode/agent/*.md` juntam-se à lista
    // estática (parse puro do frontmatter em `core/agents.ts`) — a lista
    // completa só se conhece depois do arranque, mas a config de arranque
    // tem de levar todos já.
    const projectSubagents = projectSubagentAgentNames(readProjectAgentFiles(cwd))
    const mergedConfig = withSubagentQuestionDeny(
      mergeGraphConfig(existingConfig, fragment),
      projectSubagents,
    )
    const configContent = JSON.stringify(mergedConfig)
    if (fragment) {
      this.output.appendLine(
        `[server] grafo graphify: MCP local ligado (${fragment.mcp.graphify.command.join(" ")})`,
      )
    }
    const proc = spawn(useShell ? `"${resolved}"` : resolved, args, {
      cwd,
      env: {
        ...process.env,
        OPENCODE_SERVER_PASSWORD: password,
        OPENCODE_CALLER: "vscode",
        ...(configContent !== undefined ? { OPENCODE_CONFIG_CONTENT: configContent } : {}),
      },
      windowsHide: true,
      shell: useShell,
    })
    this.proc = proc
    this.output.appendLine(`[server] a arrancar: ${resolved} serve --port ${port} (cwd: ${cwd})`)

    proc.stdout?.on("data", (d: Buffer) => this.output.append(d.toString()))
    proc.stderr?.on("data", (d: Buffer) => {
      const text = d.toString()
      this.output.append(text)
      this.stderrTail.push(...text.split(/\r?\n/).filter(Boolean))
      if (this.stderrTail.length > STDERR_LINES) this.stderrTail.splice(0, this.stderrTail.length - STDERR_LINES)
    })

    const exited = new Promise<never>((_, reject) => {
      proc.once("error", (err) => reject(new Error(`Falha ao executar "${binary}": ${err.message}`)))
      proc.once("exit", (code) => {
        this.output.appendLine(`[server] terminou (código ${code})`)
        if (this.proc === proc) this.proc = undefined
        const wasStarted = this.started !== undefined
        this.started = undefined
        // crash depois do arranque (não causado por stop())
        if (wasStarted && !this.stopping.has(proc)) {
          const detail = `O servidor OpenCode terminou inesperadamente (código ${code}).${this.tail()}`
          for (const l of [...this.exitListeners]) l(detail)
        }
        reject(new Error(`O servidor OpenCode terminou (código ${code}).${this.tail()}`))
      })
    })
    exited.catch(() => undefined) // evita rejeição não tratada depois do arranque

    try {
      await Promise.race([this.waitHealthy(baseUrl, password), exited])
    } catch (err) {
      await this.stop()
      throw err
    }
    this.started = { baseUrl, password }
    return this.started
  }

  private tail(): string {
    return this.stderrTail.length ? `\n${this.stderrTail.join("\n")}` : ""
  }

  private async waitHealthy(baseUrl: string, password: string): Promise<void> {
    const auth = "Basic " + Buffer.from(`opencode:${password}`).toString("base64")
    const deadline = Date.now() + TIMEOUT_MS
    while (Date.now() < deadline) {
      try {
        const res = await fetch(`${baseUrl}/global/health`, {
          headers: { Authorization: auth },
          signal: AbortSignal.timeout(2000),
        })
        if (res.ok) return
      } catch {
        // ainda não está pronto
      }
      await sleep(POLL_MS)
    }
    throw new Error(`O servidor OpenCode não respondeu em ${TIMEOUT_MS / 1000}s.${this.tail()}`)
  }

  async stop(): Promise<void> {
    const proc = this.proc
    this.proc = undefined
    this.started = undefined
    this.startedCwd = undefined
    if (!proc || proc.exitCode !== null || proc.pid === undefined) return
    this.stopping.add(proc)
    let timer: NodeJS.Timeout | undefined
    const done = new Promise<void>((resolve) => {
      proc.once("exit", () => resolve())
      timer = setTimeout(resolve, 5000) // não bloquear para sempre
    })
    try {
      await killTree(proc.pid, proc)
      await done
    } finally {
      clearTimeout(timer)
    }
  }

  dispose(): void {
    void this.stop()
  }
}

function killTree(pid: number, proc: ChildProcess): Promise<void> {
  if (process.platform !== "win32") {
    proc.kill("SIGTERM")
    return Promise.resolve()
  }
  // com .cmd há um cmd.exe pelo meio; é preciso matar a árvore toda
  return new Promise((resolve) => {
    execFile("taskkill", ["/pid", String(pid), "/T", "/F"], { windowsHide: true }, (err) => {
      if (err) proc.kill()
      resolve()
    })
  })
}

/** Resolve o executável: no Windows evita shell, preferindo o .exe real do pacote npm. */
function resolveBinary(binary: string): string {
  if (process.platform !== "win32") return binary
  let found = binary
  if (!/[\\/]/.test(binary)) {
    try {
      const out = execFileSync("where.exe", [binary], { encoding: "utf8", windowsHide: true })
      const hits = out.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)
      found = hits.find((h) => /\.exe$/i.test(h)) ?? hits[0] ?? binary
    } catch {
      return binary
    }
  }
  if (/\.exe$/i.test(found)) return found
  // shim do npm: usar o opencode.exe real se existir
  const real = path.join(path.dirname(found), "node_modules", "opencode-ai", "bin", "opencode.exe")
  return fs.existsSync(real) ? real : found
}

function portInUse(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const sock = net.connect({ port, host: HOST })
    sock.once("connect", () => {
      sock.destroy()
      resolve(true)
    })
    sock.once("error", () => resolve(false))
  })
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms))
}

/**
 * Ficheiros `.opencode/agent/*.md` do projeto já lidos `{nome, conteudo}`,
 * para a lista de subagentes da config de arranque (T52). Sem pasta de
 * agentes (ou com erros de leitura) vale lista vazia: a lista estática do
 * núcleo continua a valer, e quem chama nunca falha por causa disto.
 */
function readProjectAgentFiles(cwd: string): { name: string; content: string }[] {
  const dir = path.join(cwd, ".opencode", "agent")
  let entries: string[]
  try {
    entries = fs.readdirSync(dir)
  } catch {
    return []
  }
  const out: { name: string; content: string }[] = []
  for (const entry of entries) {
    if (!/\.md$/i.test(entry)) continue
    try {
      out.push({
        name: entry.replace(/\.md$/i, ""),
        content: fs.readFileSync(path.join(dir, entry), "utf8"),
      })
    } catch {
      // ficheiro ilegível: fica de fora, a lista estática continua a valer
    }
  }
  return out
}

/**
 * `OPENCODE_CONFIG_CONTENT` já presente no ambiente (JSON), como registo;
 * ausente ou inválido vale `undefined` (o arranque fica como estava).
 */
function parseExistingConfig(raw: string | undefined): Record<string, unknown> | undefined {
  if (!raw || raw.trim() === "") return undefined
  try {
    const parsed: unknown = JSON.parse(raw)
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined
  } catch {
    return undefined
  }
}
