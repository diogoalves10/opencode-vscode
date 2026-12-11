import assert from "node:assert/strict"
import { test } from "node:test"
import {
  DEFAULT_GRAPHIFY_PATH,
  GRAPH_DISABLED_TOOLS,
  cleanGraphEnabled,
  cleanGraphifyPath,
  commitMatchesHead,
  formatGraphAge,
  graphClusterArgs,
  graphCommandError,
  graphEnv,
  graphExtractArgs,
  graphJsonPath,
  graphMcpConfig,
  graphOutDir,
  graphPillLabel,
  graphPillTitle,
  graphReportPath,
  graphStatus,
  graphUpdateArgs,
  graphifyMcpExe,
  lastStderrLine,
  mergeGraphConfig,
  parseBuiltFromCommit,
  resolveGraphifyExe,
  shouldOfferGitignore,
} from "../../src/core/graph.ts"

// ---------- definições ----------

test("cleanGraphifyPath: apara; vazio/inválido vale undefined (procurar no PATH)", () => {
  assert.equal(cleanGraphifyPath("  D:\\venv\\Scripts\\graphify.exe  "), "D:\\venv\\Scripts\\graphify.exe")
  assert.equal(cleanGraphifyPath(""), undefined)
  assert.equal(cleanGraphifyPath("   "), undefined)
  assert.equal(cleanGraphifyPath(undefined), undefined)
  assert.equal(cleanGraphifyPath(null), undefined)
  assert.equal(cleanGraphifyPath(42), undefined)
  assert.equal(DEFAULT_GRAPHIFY_PATH, "~\\.graphify\\venv\\Scripts\\graphify.exe")
})

test("cleanGraphEnabled: só false explícito desliga", () => {
  assert.equal(cleanGraphEnabled(false), false)
  assert.equal(cleanGraphEnabled(true), true)
  assert.equal(cleanGraphEnabled(undefined), true)
  assert.equal(cleanGraphEnabled(null), true)
  assert.equal(cleanGraphEnabled(0), true)
  assert.equal(cleanGraphEnabled("false"), true)
})

test("resolveGraphifyExe: texto da definição ganha; vazio cai para 'graphify' no PATH", () => {
  assert.equal(resolveGraphifyExe("D:\\x\\graphify.exe"), "D:\\x\\graphify.exe")
  assert.equal(resolveGraphifyExe(""), "graphify")
  assert.equal(resolveGraphifyExe(undefined), "graphify")
  assert.equal(resolveGraphifyExe(null), "graphify")
})

// ---------- executável MCP ----------

test("graphifyMcpExe: ao lado do graphify.exe; no PATH fica 'graphify-mcp'", () => {
  assert.equal(
    graphifyMcpExe("C:\\Users\\example\\.graphify\\venv\\Scripts\\graphify.exe"),
    "C:\\Users\\example\\.graphify\\venv\\Scripts\\graphify-mcp.exe",
  )
  assert.equal(graphifyMcpExe("D:/venv/Scripts/graphify.EXE"), "D:/venv/Scripts\\graphify-mcp.exe")
  assert.equal(graphifyMcpExe("graphify"), "graphify-mcp")
  assert.equal(graphifyMcpExe(""), "graphify-mcp")
  assert.equal(graphifyMcpExe(undefined), "graphify-mcp")
  assert.equal(graphifyMcpExe("/usr/local/bin/graphify"), "/usr/local/bin\\graphify-mcp")
})

// ---------- caminhos (Windows, com espaços) ----------

test("graphOutDir/graphJsonPath/graphReportPath: junção com '/' mesmo com espaços e barras", () => {
  assert.equal(graphOutDir("C:\\Meu Projeto"), "C:/Meu Projeto/graphify-out")
  assert.equal(graphJsonPath("C:\\Meu Projeto"), "C:/Meu Projeto/graphify-out/graph.json")
  assert.equal(graphReportPath("D:/proj/"), "D:/proj/graphify-out/GRAPH_REPORT.md")
  assert.equal(graphJsonPath(""), "")
  assert.equal(graphJsonPath(undefined), "")
  assert.equal(graphOutDir("   "), "")
  assert.equal(graphReportPath(42), "")
})

// ---------- comandos ----------

test("argumentos do extract/cluster/update: sempre --code-only no extract, workspace aparado", () => {
  assert.deepEqual(graphExtractArgs("C:\\Meu Projeto"), ["extract", "C:\\Meu Projeto", "--code-only"])
  assert.deepEqual(graphClusterArgs(" D:\\proj "), ["cluster-only", "D:\\proj"])
  assert.deepEqual(graphUpdateArgs("D:\\proj"), ["update", "D:\\proj"])
  assert.deepEqual(graphExtractArgs(undefined), ["extract", "", "--code-only"])
})

test("graphEnv: GRAPHIFY_BACKEND=none sempre, sobre a base dada", () => {
  assert.deepEqual(graphEnv(undefined), { GRAPHIFY_BACKEND: "none" })
  assert.deepEqual(graphEnv({ PATH: "C:\\Windows", GRAPHIFY_BACKEND: "openai" }), {
    PATH: "C:\\Windows",
    GRAPHIFY_BACKEND: "none",
  })
  assert.deepEqual(graphEnv({ A: 1 as unknown as string }), { GRAPHIFY_BACKEND: "none" })
})

// ---------- fragmento MCP ----------

test("graphMcpConfig: servidor local graphify com graph.json absoluto e PR tools desactivadas", () => {
  const cfg = graphMcpConfig({
    workspace: "C:\\Meu Projeto",
    hasGraph: true,
    enabled: true,
    graphifyPath: "C:\\Users\\example\\.graphify\\venv\\Scripts\\graphify.exe",
  })
  assert.deepEqual(cfg, {
    mcp: {
      graphify: {
        type: "local",
        command: [
          "C:\\Users\\example\\.graphify\\venv\\Scripts\\graphify-mcp.exe",
          "C:/Meu Projeto/graphify-out/graph.json",
        ],
        enabled: true,
        timeout: 30_000,
      },
    },
    tools: {
      "graphify_list_prs": false,
      "graphify_get_pr_impact": false,
      "graphify_triage_prs": false,
    },
  })
})

test("graphMcpConfig: sem workspace/grafo ou desligado devolve undefined (não paga nada)", () => {
  assert.equal(graphMcpConfig({ workspace: "C:\\p", hasGraph: false }), undefined)
  assert.equal(graphMcpConfig({ workspace: "C:\\p" }), undefined)
  assert.equal(graphMcpConfig({ workspace: "", hasGraph: true }), undefined)
  assert.equal(graphMcpConfig({ workspace: "   ", hasGraph: true }), undefined)
  assert.equal(graphMcpConfig({ workspace: "C:\\p", hasGraph: true, enabled: false }), undefined)
  assert.equal(graphMcpConfig(undefined as unknown as { workspace: string }), undefined)
})

test("graphMcpConfig: sem caminho na definição usa graphify-mcp no PATH", () => {
  const cfg = graphMcpConfig({ workspace: "C:\\p", hasGraph: true, enabled: true, graphifyPath: "" })
  assert.ok(cfg)
  assert.equal(cfg.mcp.graphify.command[0], "graphify-mcp")
  assert.deepEqual(Object.keys(cfg.tools).sort(), [...GRAPH_DISABLED_TOOLS].map((t) => `graphify_${t}`).sort())
})

test("mergeGraphConfig: junta mcp/tools sem apagar chaves alheias; sem fragmento devolve tal qual", () => {
  const existing = { mcp: { other: { type: "remote", url: "https://x" } }, tools: { bash: false }, permission: { edit: "ask" } }
  const frag = graphMcpConfig({ workspace: "C:\\p", hasGraph: true })
  assert.ok(frag)
  const merged = mergeGraphConfig(existing, frag)
  assert.ok(merged)
  assert.deepEqual(Object.keys(merged.mcp as object).sort(), ["graphify", "other"])
  assert.equal((merged.tools as Record<string, unknown>).bash, false)
  assert.equal((merged.tools as Record<string, unknown>).graphify_list_prs, false)
  assert.deepEqual(merged.permission, { edit: "ask" })
  assert.deepEqual(mergeGraphConfig(existing, undefined), existing)
  assert.equal(mergeGraphConfig(undefined, undefined), undefined)
  const fresh = mergeGraphConfig(undefined, frag)
  assert.ok(fresh)
  assert.deepEqual(Object.keys(fresh).sort(), ["mcp", "tools"])
})

// ---------- commit de construção ----------

test("parseBuiltFromCommit: linha do Graph Freshness, com/sem crases; ausência vale undefined", () => {
  const report = [
    "# Graph Report - proj",
    "",
    "## Graph Freshness",
    "- Built from commit: `92d6342c`",
    "- Run `git rev-parse HEAD` and compare",
  ].join("\n")
  assert.equal(parseBuiltFromCommit(report), "92d6342c")
  assert.equal(parseBuiltFromCommit("- Built from commit: abcdef12\n"), "abcdef12")
  assert.equal(parseBuiltFromCommit("- Built from commit: `ABCDEF12`"), "abcdef12")
  assert.equal(parseBuiltFromCommit("# Graph Report\n- 430 nodes · 946 edges\n"), undefined)
  assert.equal(parseBuiltFromCommit(""), undefined)
  assert.equal(parseBuiltFromCommit(undefined), undefined)
  assert.equal(parseBuiltFromCommit(42), undefined)
  // A linha de instrução não é confundida com a de construção.
  assert.equal(parseBuiltFromCommit("- Run `git rev-parse HEAD` and compare to check if the graph is stale."), undefined)
})

test("commitMatchesHead: prefixo do HEAD, ignorando caixa/espaços; vazio nunca casa", () => {
  assert.equal(commitMatchesHead("92d6342c", "92d6342cdeadbeef"), true)
  assert.equal(commitMatchesHead("92D6342C", " 92d6342cdeadbeef "), true)
  assert.equal(commitMatchesHead("92d6342c", "92d6342c"), true)
  assert.equal(commitMatchesHead("92d6342c", "abcdef1234567890"), false)
  // Um hash do relatório mais comprido que o HEAD não é prefixo dele.
  assert.equal(commitMatchesHead("92d6342cdeadbeef", "92d6342c"), false)
  assert.equal(commitMatchesHead("", "92d6342c"), false)
  assert.equal(commitMatchesHead("92d6342c", ""), false)
  assert.equal(commitMatchesHead(undefined, "92d6342c"), false)
  assert.equal(commitMatchesHead("92d6342c", undefined), false)
})

test("graphStatus: missing sem grafo; stale quando o commit não bate; fresh nos restantes casos", () => {
  assert.equal(graphStatus({ hasGraph: false }), "missing")
  assert.equal(graphStatus({}), "missing")
  assert.equal(
    graphStatus({ hasGraph: true, builtFromCommit: "92d6342c", head: "92d6342cdeadbeef" }),
    "fresh",
  )
  assert.equal(
    graphStatus({ hasGraph: true, builtFromCommit: "92d6342c", head: "abcdef1234567890" }),
    "stale",
  )
  assert.equal(graphStatus({ hasGraph: true }), "fresh")
  // Sem git (HEAD desconhecido) não se diz desactualizado: a hora manda no rótulo.
  assert.equal(graphStatus({ hasGraph: true, builtFromCommit: "92d6342c", head: undefined }), "fresh")
  assert.equal(graphStatus({ hasGraph: true, builtFromCommit: undefined, head: "abc" }), "fresh")
  assert.equal(graphStatus({ hasGraph: "yes" }), "missing")
})

// ---------- idade e rótulos da pílula ----------

test("formatGraphAge: agora/min/h/d em pt-PT; sem data válida vale ''", () => {
  const now = 1_700_000_000_000
  assert.equal(formatGraphAge(now - 30_000, now), "agora")
  assert.equal(formatGraphAge(now - 5 * 60_000, now), "há 5 min")
  assert.equal(formatGraphAge(now - 60_000, now), "há 1 min")
  assert.equal(formatGraphAge(now - 2 * 3_600_000, now), "há 2 h")
  assert.equal(formatGraphAge(now - 3 * 86_400_000, now), "há 3 d")
  assert.equal(formatGraphAge(now - 86_400_000, now), "há 1 d")
  // Relógio atrás da data: "agora".
  assert.equal(formatGraphAge(now + 60_000, now), "agora")
  assert.equal(formatGraphAge(undefined, now), "")
  assert.equal(formatGraphAge(0, now), "")
  assert.equal(formatGraphAge("ontem", now), "")
  assert.equal(formatGraphAge(Number.NaN, now), "")
})

test("graphPillLabel: não gerado / desatualizado / há 2 h", () => {
  const now = 1_700_000_000_000
  assert.equal(graphPillLabel({ hasGraph: false }), "Grafo: não gerado")
  assert.equal(graphPillLabel({}), "Grafo: não gerado")
  assert.equal(
    graphPillLabel({ hasGraph: true, builtFromCommit: "92d6342c", head: "abcdef1234" }),
    "Grafo: desatualizado",
  )
  assert.equal(
    graphPillLabel({
      hasGraph: true,
      builtFromCommit: "92d6342c",
      head: "92d6342cdeadbeef",
      graphMtime: now - 2 * 3_600_000,
      now,
    }),
    "Grafo: há 2 h",
  )
  // Sem git: fresco, a idade vem da hora do ficheiro.
  assert.equal(
    graphPillLabel({ hasGraph: true, graphMtime: now - 5 * 60_000, now }),
    "Grafo: há 5 min",
  )
  assert.equal(graphPillLabel({ hasGraph: true }), "Grafo")
})

test("graphPillTitle: rótulo mais a acção (gerar/actualizar/ver)", () => {
  assert.equal(graphPillTitle({ hasGraph: false }), "Grafo do projeto não gerado. Gerar o grafo")
  assert.equal(
    graphPillTitle({ hasGraph: true, builtFromCommit: "92d6342c", head: "abcdef1234" }),
    "Grafo do projeto desatualizado. Atualizar o grafo",
  )
  assert.equal(graphPillTitle({ hasGraph: true }), "Grafo. Grafo do projeto")
})

// ---------- erros ----------

test("lastStderrLine: última linha não vazia", () => {
  assert.equal(lastStderrLine("a\nb\n\n"), "b")
  assert.equal(lastStderrLine("  só isto  "), "só isto")
  assert.equal(lastStderrLine(""), "")
  assert.equal(lastStderrLine("   \n \n"), "")
  assert.equal(lastStderrLine(undefined), "")
  assert.equal(lastStderrLine(42), "")
})

test("graphCommandError ENOENT: caminho esperado e dica da definição", () => {
  const msg = graphCommandError({ enoent: true, exe: DEFAULT_GRAPHIFY_PATH })
  assert.ok(msg.includes(DEFAULT_GRAPHIFY_PATH))
  assert.ok(msg.includes("opencodeChat.graph.graphifyPath"))
  const viaPath = graphCommandError({ enoent: true, exe: "" })
  assert.ok(viaPath.includes(DEFAULT_GRAPHIFY_PATH))
  const custom = graphCommandError({ enoent: true, exe: "D:\\x\\graphify.exe" })
  assert.ok(custom.includes("D:\\x\\graphify.exe"))
})

test("graphCommandError: código de saída + última linha do stderr", () => {
  assert.equal(
    graphCommandError({ code: 3, stderr: "aviso\nerro: pasta inválida\n", exe: "graphify" }),
    "A extracção do grafo falhou (código 3). erro: pasta inválida",
  )
  assert.equal(
    graphCommandError({ code: 1, stdout: "saída\nfalha final\n" }),
    "A extracção do grafo falhou (código 1). falha final",
  )
  assert.equal(graphCommandError({ code: 2 }), "A extracção do grafo falhou (código 2).")
  assert.ok(graphCommandError({}).startsWith("A extracção do grafo falhou."))
})

test("shouldOfferGitignore: só com .gitignore ou git, e nunca se já ignorado", () => {
  assert.equal(shouldOfferGitignore({ hasGitignore: true }), true)
  assert.equal(shouldOfferGitignore({ gitAvailable: true }), true)
  assert.equal(shouldOfferGitignore({ hasGitignore: true, alreadyIgnored: true }), false)
  assert.equal(shouldOfferGitignore({ gitAvailable: true, alreadyIgnored: true }), false)
  assert.equal(shouldOfferGitignore({}), false)
  assert.equal(shouldOfferGitignore({ hasGitignore: false, gitAvailable: false }), false)
})
