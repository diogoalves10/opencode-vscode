/**
 * Geração/actualização do grafo do projeto (graphify, T45): corre o
 * `graphify` da venv por fora do `opencode serve`, em modo só-código
 * (`GRAPHIFY_BACKEND=none`, nunca texto para um LLM), e lê a fotografia
 * de `graphify-out/` para a pílula do compositor.
 *
 * - `buildGraph`: `graphify extract <ws> --code-only` e depois
 *   `graphify cluster-only <ws>` (escreve o `GRAPH_REPORT.md` com o
 *   "Built from commit"), na notificação de progresso; se
 *   `graphify-out/` não estiver no `.gitignore` (nem ignorado pelo git),
 *   oferece (pt-PT) acrescentá-lo.
 * - `updateGraph`: `graphify update <ws>` incremental, para o clique na
 *   pílula com o grafo desactualizado.
 * - `afterBuild`: reinicia o servidor partilhado, para o MCP `graphify`
 *   ser apanhado no arranque seguinte (o `server.start` só injeta a
 *   config quando o `graph.json` já existe).
 *
 * A lógica pura (comandos, commit, actualidade, rótulos, erros) vive em
 * `core/graph.ts`; aqui ficam só o processo, o `git`, o `.gitignore` e a
 * notificação. Erros em pt-PT: graphify em falta (mostra o caminho
 * esperado), extracção falhada (código + última linha do stderr).
 * Os comandos escrevem avisos no stderr: julga-se só pelo código de saída.
 */
import { execFile } from "node:child_process"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import * as vscode from "vscode"
import {
  cleanGraphifyPath,
  graphClusterArgs,
  graphCommandError,
  graphEnv,
  graphExtractArgs,
  graphJsonPath,
  graphOutDir,
  graphPillLabel,
  graphPillTitle,
  graphReportPath,
  graphStatus,
  graphUpdateArgs,
  parseBuiltFromCommit,
  resolveGraphifyExe,
  shouldOfferGitignore,
  type GraphStatus,
} from "./core/graph"
import { expandHome } from "./core/agentsView"
import type { UiGraphState } from "./protocol"

/** Tempo máximo de uma extracção/cluster/update (projectos grandes demoram minutos). */
const GRAPH_TIMEOUT_MS = 600_000

/** Resultado de uma corrida do graphify: código de saída e as saídas (para a mensagem). */
interface GraphRunResult {
  code: number | undefined
  stdout: string
  stderr: string
  enoent: boolean
}

function isEnoent(err: unknown): boolean {
  return (
    !!err &&
    typeof err === "object" &&
    "code" in err &&
    (err as NodeJS.ErrnoException).code === "ENOENT"
  )
}

/** Corre `graphify <args>` sem bloquear a UI; nunca lança — o código diz tudo. */
function runGraphify(
  exe: string,
  args: string[],
  workspace: string,
): Promise<GraphRunResult> {
  return new Promise((resolve) => {
    execFile(
      exe,
      args,
      {
        cwd: workspace,
        encoding: "utf8",
        windowsHide: true,
        timeout: GRAPH_TIMEOUT_MS,
        env: graphEnv(process.env),
        maxBuffer: 16 * 1024 * 1024,
      },
      (err, stdout, stderr) => {
        const code =
          err && typeof err === "object" && "code" in err && typeof (err as { code?: unknown }).code === "number"
            ? ((err as { code: number }).code as number)
            : err
              ? undefined
              : 0
        resolve({
          code,
          stdout: String(stdout ?? ""),
          stderr: String(stderr ?? ""),
          enoent: isEnoent(err),
        })
      },
    )
  })
}

/** `git -C <ws> <args>` → stdout aparado; `undefined` sem git/sem repositório. */
function gitOutput(workspace: string, args: string[]): Promise<string | undefined> {
  return new Promise((resolve) => {
    execFile(
      "git",
      ["-C", workspace, ...args],
      { windowsHide: true, encoding: "utf8", timeout: 30_000 },
      (err, stdout) => {
        if (err) {
          resolve(undefined)
          return
        }
        const text = String(stdout ?? "").trim()
        resolve(text || undefined)
      },
    )
  })
}

/** O HEAD actual do repositório que cobre o workspace (`git rev-parse HEAD`). */
async function gitHead(workspace: string): Promise<string | undefined> {
  return gitOutput(workspace, ["rev-parse", "HEAD"])
}

/** O commit de construção do relatório, se o `GRAPH_REPORT.md` o trouxer. */
function builtFromCommit(workspace: string): string | undefined {
  try {
    return parseBuiltFromCommit(fs.readFileSync(graphReportPath(workspace), "utf8"))
  } catch {
    return undefined
  }
}

/** A pasta `graphify-out/` está listada (ou coberta) pelo `.gitignore` do workspace? */
function gitignoreCoversGraphOut(workspace: string): boolean {
  try {
    const text = fs.readFileSync(path.join(workspace, ".gitignore"), "utf8")
    for (const raw of text.split(/\r?\n/)) {
      const line = raw.trim()
      if (!line || line.startsWith("#")) continue
      const entry = line.replace(/^\/+/, "").replace(/\/+$/, "")
      if (entry === "graphify-out" || entry === "graphify-out/**" || entry === "*") return true
    }
  } catch {
    /* sem .gitignore legível: não cobre */
  }
  return false
}

/** Fotografia do grafo em disco: estado, rótulos e dados para a pílula. */
export interface GraphSnapshot {
  status: GraphStatus
  state: UiGraphState
}

/**
 * Lê `graphify-out/graph.json` (existência + hora) e o commit do
 * `GRAPH_REPORT.md`, compara com o `HEAD` e monta o `UiGraphState` com
 * os rótulos puros (`graphPillLabel`/`graphPillTitle`).
 */
export async function readGraphSnapshot(workspace: string | undefined): Promise<GraphSnapshot> {
  const now = Date.now()
  if (!workspace || workspace.trim() === "") {
    return {
      status: "missing",
      state: { status: "missing", label: "Grafo: não gerado", title: "Grafo do projeto não gerado. Gerar o grafo", now },
    }
  }
  const jsonPath = graphJsonPath(workspace)
  let hasGraph = false
  let builtAt: number | undefined
  try {
    const st = fs.statSync(jsonPath)
    hasGraph = true
    builtAt = Math.floor(st.mtimeMs)
  } catch {
    hasGraph = false
  }
  const built = hasGraph ? builtFromCommit(workspace) : undefined
  const head = hasGraph ? await gitHead(workspace) : undefined
  const status = graphStatus({ hasGraph, builtFromCommit: built, head })
  const label = graphPillLabel({ hasGraph, builtFromCommit: built, head, graphMtime: builtAt, now })
  const title = graphPillTitle({ hasGraph, builtFromCommit: built, head, graphMtime: builtAt, now })
  return {
    status,
    state: {
      status,
      label,
      title,
      ...(builtAt !== undefined ? { builtAt } : {}),
      now,
    },
  }
}

/** Erro em pt-PT para mostrar depois de uma corrida falhada. */
function failureMessage(exe: string, res: GraphRunResult): string {
  return graphCommandError({ code: res.code, enoent: res.enoent, exe, stderr: res.stderr, stdout: res.stdout })
}

/**
 * Oferece acrescentar `graphify-out/` ao `.gitignore` quando ele ainda
 * não está ignorado (nem listado, nem coberto pelo `git check-ignore`).
 * Só pergunta havendo repo git ou `.gitignore` (`shouldOfferGitignore`).
 */
async function offerGitignore(workspace: string, output: vscode.OutputChannel): Promise<void> {
  const hasGitignore = fs.existsSync(path.join(workspace, ".gitignore"))
  let alreadyIgnored = gitignoreCoversGraphOut(workspace)
  if (!alreadyIgnored) {
    const check = await gitOutput(workspace, ["check-ignore", "-q", "graphify-out/graph.json"])
    // `check-ignore -q` sai 0 quando ignorado; o gitOutput devolve undefined
    // tanto nesse caso como sem git — distingue-se pela existência do repo.
    const toplevel = await gitOutput(workspace, ["rev-parse", "--show-toplevel"])
    alreadyIgnored = toplevel !== undefined && check === undefined && (await gitIgnored(workspace))
  }
  const gitAvailable = (await gitOutput(workspace, ["rev-parse", "--show-toplevel"])) !== undefined
  if (!shouldOfferGitignore({ hasGitignore, alreadyIgnored, gitAvailable })) return
  const pick = await vscode.window.showInformationMessage(
    'Adicionar "graphify-out/" ao .gitignore deste projeto?',
    { modal: true },
    "Adicionar",
  )
  if (pick !== "Adicionar") return
  const gitignore = path.join(workspace, ".gitignore")
  try {
    const current = fs.existsSync(gitignore) ? fs.readFileSync(gitignore, "utf8") : ""
    const needsNewline = current !== "" && !current.endsWith("\n")
    fs.appendFileSync(gitignore, `${needsNewline ? "\n" : ""}graphify-out/\n`, "utf8")
    output.appendLine("[graph] graphify-out/ acrescentado ao .gitignore")
  } catch (err) {
    output.appendLine(
      `[graph] não foi possível escrever o .gitignore: ${err instanceof Error ? err.message : String(err)}`,
    )
  }
}

/** `git check-ignore -q graphify-out/graph.json` sai 0 quando está ignorado. */
function gitIgnored(workspace: string): Promise<boolean> {
  return new Promise((resolve) => {
    execFile(
      "git",
      ["-C", workspace, "check-ignore", "-q", "graphify-out/graph.json"],
      { windowsHide: true, timeout: 30_000 },
      (err) => resolve(!err),
    )
  })
}

/**
 * Gestor da geração do grafo (T45): uma corrida de cada vez (build ou
 * update), com o reinício do servidor no fim. Vive na runtime, como o
 * `TracesServer`; quem chama (controller/comando) trata dos erros e
 * repinta a pílula.
 */
export class GraphBuilder implements vscode.Disposable {
  private running: Promise<void> | undefined

  constructor(
    private readonly output: vscode.OutputChannel,
    /** Reinicia o servidor partilhado (para o MCP ser apanhado). */
    private readonly restartServer: () => Promise<void>,
  ) {}

  /** Executável configurado (`opencodeChat.graph.graphifyPath` limpo, ou o PATH). */
  private exe(): string {
    const cfg = vscode.workspace.getConfiguration("opencodeChat.graph")
    return resolveGraphifyExe(expandSetting(cleanGraphifyPath(cfg.get<string>("graphifyPath"))))
  }

  dispose(): void {
    /* as corridas são processos filhos do execFile; nada para largar aqui */
  }

  /**
   * Gera o grafo do zero: extract `--code-only` + cluster-only, reinicia o
   * servidor e oferece o `.gitignore`. `update = true` corre só o
   * incremental (`graphify update`) — o clique na pílula com grafo
   * desactualizado. Erros lançam com a mensagem pt-PT pronta a mostrar.
   *
   * `onProgress` avisa a conversa dona: `true` liga "A gerar…" na pílula,
   * `false` desliga-a (a fotografia nova chega depois pelo chamador).
   */
  async buildOrUpdate(
    workspace: string,
    options: { update?: boolean; onProgress?: (building: boolean) => void },
  ): Promise<void> {
    if (this.running) {
      await this.running
      return
    }
    const run = this.doBuildOrUpdate(workspace, options)
    this.running = run
    try {
      await run
    } finally {
      if (this.running === run) this.running = undefined
    }
  }

  private async doBuildOrUpdate(
    workspace: string,
    options: { update?: boolean; onProgress?: (building: boolean) => void },
  ): Promise<void> {
    const exe = this.exe()
    const update = options.update === true
    options.onProgress?.(true)
    try {
      await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: update ? "OpenCode: a atualizar o grafo do projeto…" : "OpenCode: a gerar o grafo do projeto…",
          cancellable: false,
        },
        async () => {
          if (update) {
            const res = await runGraphify(exe, graphUpdateArgs(workspace), workspace)
            this.output.appendLine(`[graph] update: código ${res.code}${res.enoent ? " (ENOENT)" : ""}`)
            if (res.enoent || res.code !== 0) throw new Error(failureMessage(exe, res))
            return
          }
          const extract = await runGraphify(exe, graphExtractArgs(workspace), workspace)
          this.output.appendLine(`[graph] extract: código ${extract.code}${extract.enoent ? " (ENOENT)" : ""}`)
          if (extract.enoent || extract.code !== 0) throw new Error(failureMessage(exe, extract))
          const cluster = await runGraphify(exe, graphClusterArgs(workspace), workspace)
          this.output.appendLine(`[graph] cluster-only: código ${cluster.code}${cluster.enoent ? " (ENOENT)" : ""}`)
          if (cluster.enoent || cluster.code !== 0) throw new Error(failureMessage(exe, cluster))
        },
      )
    } finally {
      options.onProgress?.(false)
    }
    // O servidor só apanha o MCP quando arranca com o graph.json presente.
    await this.restartServer()
    if (!update) await offerGitignore(workspace, this.output)
  }
}

/** Pasta `graphify-out/` do workspace (para mensagens/logs). */
export function graphOutDirFor(workspace: string): string {
  return graphOutDir(workspace)
}

/** `~` inicial da definição para a pasta pessoal; vazio continua vazio (PATH). */
function expandSetting(value: string | undefined): string | undefined {
  return value === undefined ? undefined : expandHome(value, os.homedir())
}
