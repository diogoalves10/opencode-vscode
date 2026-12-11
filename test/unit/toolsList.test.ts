import assert from "node:assert/strict"
import { test } from "node:test"
import {
  buildToolsList,
  cleanToolDescription,
  firstSentence,
  formatToolsPermissionSummary,
  isEditTool,
  permissionKeyForTool,
  toolParameterNames,
  toolPermissionEffect,
  toolPermissionEffectLabel,
  toolsListHeader,
} from "../../src/core/toolsList.ts"
import { autoReply } from "../../src/core/permissions.ts"
import type { PermissionMode, UiToolInfo } from "../../src/protocol.ts"

// Amostra com a forma declarada no SDK v1 (ToolListItem: {id, description,
// parameters}) e um esquema JSON típico em `parameters`.
const SAMPLE_TOOLS = [
  {
    id: "bash",
    description:
      "Executes a bash command in the current working directory.\n\nSecond paragraph with details.",
    parameters: {
      type: "object",
      properties: {
        command: { type: "string", description: "The command to execute" },
        description: { type: "string" },
        timeout: { type: "number" },
      },
      required: ["command"],
    },
  },
  {
    id: "edit",
    description: "Performs exact string replacements in files.",
    parameters: {
      type: "object",
      properties: {
        filePath: { type: "string" },
        oldString: { type: "string" },
        newString: { type: "string" },
      },
      required: ["filePath"],
    },
  },
  {
    id: "read",
    description: "Reads a file from the local filesystem.",
    parameters: { type: "object", properties: { filePath: { type: "string" } } },
  },
]

// ---------- firstSentence / cleanToolDescription ----------

test("firstSentence: a primeira frase, espaços colapsados", () => {
  assert.equal(firstSentence("Executes a command. More details follow."), "Executes a command.")
  assert.equal(firstSentence("  Lê   um\n\tficheiro!  Segunda frase."), "Lê um ficheiro!")
  assert.equal(firstSentence("E isto? E aquilo."), "E isto?")
  assert.equal(firstSentence("Sem terminador no texto todo"), "Sem terminador no texto todo")
})

test("firstSentence: título à cabeça e marcador de lista inicial saem", () => {
  assert.equal(firstSentence("## Ler ficheiros\nLê um ficheiro. E outra frase."), "Lê um ficheiro.")
  assert.equal(firstSentence("- Fast file matching. Returns paths."), "Fast file matching.")
})

test("firstSentence: vazio e não-string valem \"\"; frase comprida trunca", () => {
  assert.equal(firstSentence(""), "")
  assert.equal(firstSentence("   "), "")
  assert.equal(firstSentence(undefined), "")
  assert.equal(firstSentence(42), "")
  const long = firstSentence("a".repeat(200) + ". Depois disto vem outra.")
  assert.equal(long.length, 161)
  assert.ok(long.endsWith("…"))
})

test("cleanToolDescription: parágrafos ficam, espaços e brancas repetidas caem", () => {
  assert.equal(
    cleanToolDescription("  Primeira  linha.  \n\n\nSegunda   linha.\n"),
    "Primeira linha.\n\nSegunda linha.",
  )
  assert.equal(cleanToolDescription(""), "")
  assert.equal(cleanToolDescription(undefined), "")
  assert.equal(cleanToolDescription(123), "")
  const long = cleanToolDescription("a".repeat(9000))
  assert.equal(long.length, 8001)
  assert.ok(long.endsWith("…"))
})

// ---------- toolParameterNames ----------

test("toolParameterNames: chaves de properties, por ordem, sem required", () => {
  assert.deepEqual(toolParameterNames(SAMPLE_TOOLS[0].parameters), ["command", "description", "timeout"])
  assert.deepEqual(toolParameterNames(SAMPLE_TOOLS[1].parameters), ["filePath", "oldString", "newString"])
})

test("toolParameterNames: mapa directo, lista e JSON em string", () => {
  assert.deepEqual(toolParameterNames({ command: { type: "string" }, description: { type: "string" } }), [
    "command",
    "description",
  ])
  assert.deepEqual(toolParameterNames(["command", "timeout"]), ["command", "timeout"])
  assert.deepEqual(toolParameterNames([{ name: "command" }, { name: "timeout" }]), ["command", "timeout"])
  assert.deepEqual(
    toolParameterNames('{"type":"object","properties":{"command":{"type":"string"}}}'),
    ["command"],
  )
})

test("toolParameterNames: formas inúteis valem lista vazia", () => {
  assert.deepEqual(toolParameterNames(undefined), [])
  assert.deepEqual(toolParameterNames(null), [])
  assert.deepEqual(toolParameterNames({ type: "object" }), [])
  assert.deepEqual(toolParameterNames({ type: "object", additionalProperties: false }), [])
  assert.deepEqual(toolParameterNames("não é JSON"), [])
  assert.deepEqual(toolParameterNames(42), [])
  assert.deepEqual(toolParameterNames([]), [])
})

// ---------- permissões por tool ----------

test("permissionKeyForTool/isEditTool: só edit/bash/webfetch têm chave; o resto nunca pede", () => {
  for (const tool of ["edit", "write", "patch", "apply_patch", "applypatch", "multiedit"]) {
    assert.equal(isEditTool(tool), true, tool)
    assert.equal(permissionKeyForTool(tool), "edit", tool)
  }
  assert.equal(isEditTool("bash"), false)
  assert.equal(isEditTool(""), false)
  assert.equal(isEditTool(undefined), false)
  assert.equal(permissionKeyForTool("bash"), "bash")
  assert.equal(permissionKeyForTool(" Bash "), "bash")
  assert.equal(permissionKeyForTool(" WebFetch "), "webfetch")
  for (const tool of ["read", "glob", "grep", "list", "todowrite", "task", "skill", "question", "websearch", "invalid"]) {
    assert.equal(permissionKeyForTool(tool), undefined, tool)
  }
  assert.equal(permissionKeyForTool(""), undefined)
  assert.equal(permissionKeyForTool(undefined), undefined)
  assert.equal(permissionKeyForTool(42), undefined)
})

// Config do servidor com as três chaves a perguntar (o cenário --permissions
// do e2e arranca o servidor assim, com OPENCODE_CONFIG_CONTENT).
const ASK_ALL = { permission: { edit: "ask", bash: "ask", webfetch: "ask" } }

test("toolPermissionEffect: tools sem chave são sempre livres, com ou sem config", () => {
  for (const tool of ["read", "glob", "grep", "list", "todowrite", "task", "skill", "question"]) {
    assert.equal(toolPermissionEffect(tool, "ask", "build"), "free", tool)
    assert.equal(toolPermissionEffect(tool, "acceptEdits", "build", ASK_ALL), "free", tool)
    assert.equal(toolPermissionEffect(tool, "plan", "plan", ASK_ALL), "free", tool)
  }
})

test("toolPermissionEffect: sem config vale a omissão confirmada (allow; plan nega edit)", () => {
  // Sonda real --tools: config.get() sem `permission`, agentes resolvidos com
  // `*` = allow no build e edit = deny no plan; cenário base sem pedido.
  assert.equal(toolPermissionEffect("edit", "ask", "build"), "free")
  assert.equal(toolPermissionEffect("edit", "acceptEdits", "build"), "free")
  assert.equal(toolPermissionEffect("bash", "ask", "build"), "free")
  assert.equal(toolPermissionEffect("webfetch", "ask", "build"), "free")
  assert.equal(toolPermissionEffect("edit", "plan", "plan"), "deny")
  assert.equal(toolPermissionEffect("write", "ask", "plan"), "deny")
  assert.equal(toolPermissionEffect("bash", "plan", "plan"), "free")
  assert.equal(toolPermissionEffect("edit", "plan", "build"), "deny")
  assert.equal(toolPermissionEffect("edit", "whatever", "whatever"), "free")
})

test("toolPermissionEffect: ask na config pergunta, excepto edit em acceptEdits que é automática", () => {
  assert.equal(toolPermissionEffect("edit", "acceptEdits", "build", ASK_ALL), "auto")
  assert.equal(toolPermissionEffect("write", "acceptEdits", "build", ASK_ALL), "auto")
  assert.equal(toolPermissionEffect("apply_patch", "acceptEdits", "build", ASK_ALL), "auto")
  assert.equal(toolPermissionEffect("bash", "acceptEdits", "build", ASK_ALL), "ask")
  assert.equal(toolPermissionEffect("webfetch", "acceptEdits", "build", ASK_ALL), "ask")
  assert.equal(toolPermissionEffect("edit", "ask", "build", ASK_ALL), "ask")
  assert.equal(toolPermissionEffect("edit", "plan", "build", ASK_ALL), "ask")
})

test("toolPermissionEffect: allow/deny na config mandam, qualquer que seja o modo", () => {
  const cfg = { permission: { edit: "allow", bash: "deny", webfetch: "allow" } }
  assert.equal(toolPermissionEffect("edit", "acceptEdits", "build", cfg), "free")
  assert.equal(toolPermissionEffect("bash", "ask", "build", cfg), "deny")
  assert.equal(toolPermissionEffect("bash", "acceptEdits", "build", cfg), "deny")
  assert.equal(toolPermissionEffect("webfetch", "plan", "plan", cfg), "free")
  assert.equal(toolPermissionEffect("edit", "ask", "build", { permission: { edit: "deny" } }), "deny")
})

test("toolPermissionEffect: agente plan nega edit por omissão, salvo se a config disser outra coisa", () => {
  assert.equal(toolPermissionEffect("edit", "acceptEdits", "plan"), "deny")
  assert.equal(toolPermissionEffect("apply_patch", "ask", "plan"), "deny")
  assert.equal(toolPermissionEffect(" Edit ", "whatever", "plan"), "deny")
  // A config do servidor diz outra coisa: passa a mandar a config.
  assert.equal(toolPermissionEffect("edit", "ask", "plan", { permission: { edit: "allow" } }), "free")
  assert.equal(toolPermissionEffect("edit", "ask", "plan", { permission: { edit: "ask" } }), "ask")
  assert.equal(
    toolPermissionEffect("write", "plan", "plan", { agent: { plan: { permission: { edit: "allow" } } } }),
    "free",
  )
})

test("toolPermissionEffect: config.agent.<agente> ganha à global; valores estranhos caem para o nível seguinte", () => {
  const cfg = {
    permission: { edit: "deny", bash: "allow", webfetch: "ask" },
    agent: { build: { permission: { edit: "allow", bash: "deny" } } },
  }
  assert.equal(toolPermissionEffect("edit", "ask", "build", cfg), "free")
  assert.equal(toolPermissionEffect("bash", "ask", "build", cfg), "deny")
  assert.equal(toolPermissionEffect("webfetch", "ask", "build", cfg), "ask")
  // Sem config do agente build, o plan lê a global (e a sua própria config).
  assert.equal(toolPermissionEffect("edit", "ask", "plan", cfg), "deny")
  assert.equal(toolPermissionEffect("bash", "ask", "plan", cfg), "free")
  // Valor inválido no agente não apaga a global; texto com caixa/espaços vale.
  const messy = {
    permission: { edit: "deny", bash: "ask" },
    agent: { build: { permission: { edit: "o que isto é", bash: " DENY " } } },
  }
  assert.equal(toolPermissionEffect("edit", "ask", "build", messy), "deny")
  assert.equal(toolPermissionEffect("bash", "ask", "build", messy), "deny")
  assert.equal(toolPermissionEffect("edit", "ask", "build", { permission: { edit: 42 } }), "free")
  assert.equal(toolPermissionEffect("edit", "ask", "build", "lixo"), "free")
  assert.equal(toolPermissionEffect("edit", "ask", "build", null), "free")
})

test("toolPermissionEffect: bash com mapa por comando é pattern (depende do comando)", () => {
  const mapped = { permission: { bash: { "*": "ask", "git status *": "allow", "git push *": "deny" } } }
  assert.equal(toolPermissionEffect("bash", "ask", "build", mapped), "pattern")
  assert.equal(toolPermissionEffect("bash", "acceptEdits", "build", mapped), "pattern")
  assert.equal(toolPermissionEffect("bash", "plan", "plan", mapped), "pattern")
  // O mapa do agente ganha à string global, e a string do agente ganha ao mapa global.
  const agentMap = { permission: { bash: "ask" }, agent: { build: { permission: { bash: { "*": "allow" } } } } }
  assert.equal(toolPermissionEffect("bash", "ask", "build", agentMap), "pattern")
  const agentString = {
    permission: { bash: { "*": "ask" } },
    agent: { build: { permission: { bash: "allow" } } },
  }
  assert.equal(toolPermissionEffect("bash", "ask", "build", agentString), "free")
  // Um objecto noutra chave não é um mapa válido: cai para a omissão.
  assert.equal(toolPermissionEffect("edit", "ask", "build", { permission: { edit: { "*": "deny" } } }), "free")
})

test("toolPermissionEffect: equivale a autoReply com tudo a perguntar (T14)", () => {
  const gated = ["edit", "write", "patch", "bash", "webfetch"]
  const ungated = ["read", "glob", "task", "skill"]
  const modes: PermissionMode[] = ["ask", "acceptEdits"]
  for (const mode of modes) {
    for (const tool of gated) {
      const auto = autoReply(mode, permissionKeyForTool(tool) ?? "") !== undefined
      assert.equal(toolPermissionEffect(tool, mode, "build", ASK_ALL) === "auto", auto, `${mode}/${tool}`)
    }
    for (const tool of ungated) {
      assert.equal(autoReply(mode, permissionKeyForTool(tool) ?? "") !== undefined, false, tool)
      assert.equal(toolPermissionEffect(tool, mode, "build", ASK_ALL), "free", `${mode}/${tool}`)
    }
  }
})

test("toolPermissionEffectLabel: rótulos em pt-PT e reserva pergunta", () => {
  assert.equal(toolPermissionEffectLabel("free"), "livre")
  assert.equal(toolPermissionEffectLabel("auto"), "automática")
  assert.equal(toolPermissionEffectLabel("ask"), "pergunta")
  assert.equal(toolPermissionEffectLabel("deny"), "negada")
  assert.equal(toolPermissionEffectLabel("pattern"), "depende do comando")
  assert.equal(toolPermissionEffectLabel("outro"), "pergunta")
  assert.equal(toolPermissionEffectLabel(undefined), "pergunta")
})

// ---------- cabeçalho e resumo ----------

test("toolsListHeader: Tools · modelo · N, sem contar a pseudo-tool invalid", () => {
  const list = buildToolsList({ modelID: "gateway/muse-ember", agent: "build", mode: "ask", tools: SAMPLE_TOOLS })
  assert.equal(toolsListHeader(list), "Tools · gateway/muse-ember · 3")
  assert.equal(toolsListHeader({ modelID: "", tools: [{}] }), "Tools · 1")
  assert.equal(toolsListHeader({ modelID: "gateway/executor", tools: [{ name: "invalid" }, { name: "read" }] }), "Tools · gateway/executor · 1")
  assert.equal(toolsListHeader(null), "Tools · 0")
})

function info(name: string, permission: UiToolInfo["permission"]): UiToolInfo {
  return { name, summary: "", description: "", parameters: [], permission }
}

test("formatToolsPermissionSummary: livres pela contagem, os outros grupos pelo nome, só os não vazios", () => {
  // Exemplo da revisão T39: Livres: 8 · Perguntam: bash, webfetch · Automáticas: edit, write
  const tools = [
    info("read", "free"),
    info("glob", "free"),
    info("grep", "free"),
    info("list", "free"),
    info("todowrite", "free"),
    info("task", "free"),
    info("skill", "free"),
    info("question", "free"),
    info("bash", "ask"),
    info("webfetch", "ask"),
    info("edit", "auto"),
    info("write", "auto"),
  ]
  assert.equal(formatToolsPermissionSummary(tools), "Livres: 8 · Perguntam: bash, webfetch · Automáticas: edit, write")
  assert.equal(formatToolsPermissionSummary([info("bash", "ask")]), "Perguntam: bash")
  assert.equal(formatToolsPermissionSummary([info("bash", "pattern")]), "Depende do comando: bash")
  assert.equal(
    formatToolsPermissionSummary([info("edit", "deny"), info("read", "free"), info("bash", "pattern")]),
    "Livres: 1 · Negadas: edit · Depende do comando: bash",
  )
  // A pseudo-tool interna sai do resumo mesmo se vier na lista.
  assert.equal(formatToolsPermissionSummary([info("invalid", "ask"), info("read", "free")]), "Livres: 1")
})

test("formatToolsPermissionSummary: vazia ou só com lixo diz que não há ferramentas", () => {
  assert.equal(formatToolsPermissionSummary([]), "Nenhuma ferramenta disponível para este modelo.")
  assert.equal(formatToolsPermissionSummary(undefined), "Nenhuma ferramenta disponível para este modelo.")
  assert.equal(
    formatToolsPermissionSummary([{ name: "", permission: "ask" }]),
    "Nenhuma ferramenta disponível para este modelo.",
  )
})

// ---------- buildToolsList ----------

test("buildToolsList: converte a lista do servidor com resumo, parâmetros e permissão da config", () => {
  const list = buildToolsList({
    modelID: "gateway/muse-ember",
    agent: "build",
    mode: "acceptEdits",
    tools: SAMPLE_TOOLS,
    config: ASK_ALL,
  })
  assert.equal(list.modelID, "gateway/muse-ember")
  assert.equal(list.agent, "build")
  assert.equal(list.mode, "acceptEdits")
  assert.deepEqual(list.tools.map((t) => t.name), ["bash", "edit", "read"])
  assert.equal(list.tools[0].summary, "Executes a bash command in the current working directory.")
  assert.ok(list.tools[0].description.includes("Second paragraph"))
  assert.deepEqual(list.tools[0].parameters, ["command", "description", "timeout"])
  assert.equal(list.tools[1].permission, "auto")
  assert.equal(list.tools[0].permission, "ask")
  assert.equal(list.tools[2].permission, "free")
  assert.equal(list.summary, "Livres: 1 · Perguntam: bash · Automáticas: edit")
})

test("buildToolsList: sem config valem as omissões do servidor (tudo livre no build)", () => {
  const list = buildToolsList({ modelID: "gateway/muse-ember", agent: "build", mode: "acceptEdits", tools: SAMPLE_TOOLS })
  assert.deepEqual(list.tools.map((t) => t.permission), ["free", "free", "free"])
  assert.equal(list.summary, "Livres: 3")
})

test("buildToolsList: plan nega as de edição por omissão e o resumo diz isso", () => {
  const list = buildToolsList({ modelID: "gateway/muse-ember", agent: "plan", mode: "plan", tools: SAMPLE_TOOLS })
  assert.equal(list.tools[1].permission, "deny")
  assert.equal(list.tools[0].permission, "free")
  assert.equal(list.tools[2].permission, "free")
  assert.equal(list.summary, "Livres: 2 · Negadas: edit")
})

test("buildToolsList: bash com mapa na config aparece como depende do comando", () => {
  const list = buildToolsList({
    modelID: "gateway/muse-ember",
    agent: "build",
    mode: "ask",
    tools: SAMPLE_TOOLS,
    config: { permission: { bash: { "*": "ask", "ls *": "allow" } } },
  })
  assert.equal(list.tools[0].permission, "pattern")
  assert.equal(list.summary, "Livres: 2 · Depende do comando: bash")
})

test("buildToolsList: descarta inválidos e repetidos, aceita name em vez de id", () => {
  const list = buildToolsList({
    modelID: "gateway/executor",
    tools: [
      { id: "read", description: "Lê.", parameters: {} },
      { id: "read", description: "Repetida." },
      { name: "glob", description: "Procura ficheiros." },
      { description: "sem nome" },
      { id: 42 },
      "lixo",
      null,
    ],
  })
  assert.deepEqual(list.tools.map((t) => t.name), ["read", "glob"])
  assert.equal(list.tools[0].summary, "Lê.")
  assert.equal(list.agent, "build")
  assert.equal(list.mode, "ask")
})

test("buildToolsList: sem lista válida cai para os ids, sem descrição nem parâmetros", () => {
  const list = buildToolsList({
    modelID: "gateway/executor",
    agent: "build",
    mode: "acceptEdits",
    tools: [],
    ids: ["bash", "edit", "bash", "", 42],
    config: ASK_ALL,
  })
  assert.deepEqual(list.tools.map((t) => t.name), ["bash", "edit"])
  assert.equal(list.tools[0].description, "")
  assert.equal(list.tools[0].summary, "")
  assert.deepEqual(list.tools[0].parameters, [])
  assert.equal(list.tools[1].permission, "auto")
  assert.equal(list.tools[0].permission, "ask")
  const semIds = buildToolsList({ modelID: "gateway/executor", tools: "lixo", ids: "lixo" })
  assert.deepEqual(semIds.tools, [])
  assert.equal(semIds.summary, "Nenhuma ferramenta disponível para este modelo.")
})

test("buildToolsList: a pseudo-tool invalid sai da lista, da reserva e da contagem N", () => {
  const withInvalid = [
    { id: "invalid", description: "Do not use", parameters: { properties: { tool: {} } } },
    ...SAMPLE_TOOLS,
  ]
  const list = buildToolsList({ modelID: "gateway/muse-ember", agent: "build", mode: "ask", tools: withInvalid })
  assert.deepEqual(list.tools.map((t) => t.name), ["bash", "edit", "read"])
  assert.equal(toolsListHeader(list), "Tools · gateway/muse-ember · 3")
  // Só invalid na lista: cai para os ids, também sem a invalid.
  const fallback = buildToolsList({
    modelID: "gateway/executor",
    tools: [{ id: "invalid", description: "Do not use" }],
    ids: ["invalid", "read", " Invalid "],
  })
  assert.deepEqual(fallback.tools.map((t) => t.name), ["read"])
  assert.equal(toolsListHeader(fallback), "Tools · gateway/executor · 1")
})

test("buildToolsList: modelo/agente/modo estranhos são tolerados", () => {
  const list = buildToolsList({ modelID: 42, agent: "estranho", mode: "estranho", tools: SAMPLE_TOOLS })
  assert.equal(list.modelID, "")
  // Desde o T52 qualquer agente primário é válido (texto livre): "estranho"
  // passa tal e qual; só vazio/não-texto cai para build.
  assert.equal(list.agent, "estranho")
  assert.equal(buildToolsList({ agent: "", tools: SAMPLE_TOOLS }).agent, "build")
  assert.equal(buildToolsList({ agent: 42, tools: SAMPLE_TOOLS }).agent, "build")
  assert.equal(list.mode, "ask")
  assert.equal(toolsListHeader(list), "Tools · 3")
})
