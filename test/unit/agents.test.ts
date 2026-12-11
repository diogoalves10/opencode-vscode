import assert from "node:assert/strict"
import { test } from "node:test"
import {
  agentFileTemplate,
  agentModeFromFrontmatter,
  agentModeOf,
  cleanAgentFileName,
  defaultAgentName,
  isKnownPrimaryAgent,
  normalizeAgentName,
  permissionSummaryForAgent,
  projectSubagentAgentNames,
  resolveActiveAgent,
  toUiAgentsList,
} from "../../src/core/agents.ts"
import type { UiAgentInfo } from "../../src/protocol.ts"

function primaryOf(names: string[]): UiAgentInfo[] {
  return names.map((name) => ({ name, mode: "all" as const, description: "" }))
}

// ---------- nomes ----------

test("normalizeAgentName/dafaultAgentName: texto aparado; vazio/não-texto cai para build", () => {
  assert.equal(normalizeAgentName(" revisor "), "revisor")
  assert.equal(normalizeAgentName("build"), "build")
  assert.equal(normalizeAgentName(""), undefined)
  assert.equal(normalizeAgentName("   "), undefined)
  assert.equal(normalizeAgentName(undefined), undefined)
  assert.equal(normalizeAgentName(42), undefined)
  assert.equal(defaultAgentName("revisor"), "revisor")
  assert.equal(defaultAgentName(""), "build")
  assert.equal(defaultAgentName(undefined), "build")
})

test("agentModeOf: primary/subagent/all reconhecidos, o resto conta como all", () => {
  assert.equal(agentModeOf("primary"), "primary")
  assert.equal(agentModeOf("subagent"), "subagent")
  assert.equal(agentModeOf("all"), "all")
  assert.equal(agentModeOf("outro"), "all")
  assert.equal(agentModeOf(undefined), "all")
})

// ---------- conversão da lista do servidor ----------

test("toUiAgentsList: filtra primários, ordena build/plan depois alfabético e converte o modelo", () => {
  const list = toUiAgentsList([
    { name: "general", mode: "subagent", description: "Ajuda geral" },
    { name: "revisor", mode: "primary", description: "Revê código", model: { providerID: "gateway", modelID: "muse-ember" } },
    { name: "plan", mode: "primary", description: "Só planeia" },
    { name: "build", mode: "primary", description: "O predefinido" },
    { name: "ajudante", mode: "subagent" },
    { name: "docs", mode: "all", description: "Escreve docs" },
  ])
  assert.deepEqual(
    list.agents.map((a) => a.name),
    ["build", "plan", "docs", "general", "revisor", "ajudante"].sort((a, b) => {
      const rank = (n: string) => (n === "build" ? 0 : n === "plan" ? 1 : 2)
      return rank(a) - rank(b) || a.localeCompare(b, "pt-PT")
    }),
  )
  assert.deepEqual(
    list.primary.map((a) => a.name),
    ["build", "plan", "docs", "revisor"],
  )
  const revisor = list.agents.find((a) => a.name === "revisor")
  assert.equal(revisor?.modelID, "gateway/muse-ember")
  assert.equal(list.agents.find((a) => a.name === "build")?.modelID, undefined)
})

test("toUiAgentsList: sem nome duplicado, sem entradas estranhas, descrição de uma linha", () => {
  const list = toUiAgentsList([
    null,
    "texto",
    { name: "build", mode: "primary", description: "  uma\n  linha\tcom   espaços  " },
    { name: "build", mode: "primary", description: "repetido" },
    { name: "" },
    { name: "   " },
    {},
  ])
  assert.deepEqual(list.agents.map((a) => a.name), ["build"])
  assert.equal(list.agents[0].description, "uma linha com espaços")
})

test("toUiAgentsList: disable tira da pílula mas fica na lista completa; builtIn só quando true", () => {
  const list = toUiAgentsList([
    { name: "build", mode: "primary", builtIn: true },
    { name: "velho", mode: "all", disable: true },
    { name: "novo", mode: "primary", builtIn: false },
  ])
  assert.deepEqual(list.primary.map((a) => a.name), ["build", "novo"])
  assert.deepEqual(list.agents.map((a) => a.name), ["build", "novo", "velho"])
  assert.equal(list.agents.find((a) => a.name === "build")?.builtIn, true)
  assert.equal(list.agents.find((a) => a.name === "novo")?.builtIn, undefined)
})

test("toUiAgentsList: os agentes internos (hidden) não aparecem", () => {
  const list = toUiAgentsList([
    { name: "build", mode: "primary" },
    { name: "compaction", mode: "primary", hidden: true },
  ])
  assert.deepEqual(list.agents.map((a) => a.name), ["build"])
  assert.deepEqual(list.primary.map((a) => a.name), ["build"])
})

test("toUiAgentsList: entrada que não é lista vale por listas vazias", () => {
  assert.deepEqual(toUiAgentsList(undefined), { agents: [], primary: [] })
  assert.deepEqual(toUiAgentsList({ name: "build" }), { agents: [], primary: [] })
})

// ---------- resumo de permissões ----------

test("permissionSummaryForAgent: lista de regras resolvidas do servidor (última ganha)", () => {
  const summary = permissionSummaryForAgent({
    name: "revisor",
    permission: [
      { permission: "*", pattern: "*", action: "allow" },
      { permission: "edit", pattern: "*", action: "deny" },
      { permission: "bash", pattern: "*", action: "ask" },
      { permission: "external_directory", pattern: "*", action: "allow" },
    ],
  })
  assert.equal(summary, "edit nega · bash pergunta · webfetch livre")
})

test("permissionSummaryForAgent: sem lista, a cascata do /tools (plan nega edit)", () => {
  assert.equal(permissionSummaryForAgent({ name: "plan" }), "edit nega · bash livre · webfetch livre")
  assert.equal(permissionSummaryForAgent({ name: "build" }), "edit livre · bash livre · webfetch livre")
  const withConfig = permissionSummaryForAgent(
    { name: "revisor" },
    { agent: { revisor: { permission: { edit: "deny", bash: "ask" } } } },
  )
  assert.equal(withConfig, "edit nega · bash pergunta · webfetch livre")
})

// ---------- agente activo ----------

test("resolveActiveAgent: guardado válido ganha; inválido cai para o predefinido/build", () => {
  const primary = primaryOf(["build", "plan", "revisor"])
  assert.equal(resolveActiveAgent({ saved: "revisor", defaultAgent: "build", primary }), "revisor")
  assert.equal(resolveActiveAgent({ saved: "inexistente", defaultAgent: "revisor", primary }), "revisor")
  assert.equal(resolveActiveAgent({ saved: "inexistente", defaultAgent: "tambem-nao", primary }), "build")
  assert.equal(resolveActiveAgent({ saved: "", defaultAgent: "", primary }), "build")
})

test("resolveActiveAgent: sem lista conhecida vale o guardado/predefinido como antes", () => {
  assert.equal(resolveActiveAgent({ saved: "revisor", defaultAgent: "build", primary: [] }), "revisor")
  assert.equal(resolveActiveAgent({ saved: "", defaultAgent: "plan", primary: [] }), "plan")
  assert.equal(resolveActiveAgent({ primary: [] }), "build")
})

test("isKnownPrimaryAgent: lista conhecida manda; vazia aceita qualquer nome utilizável", () => {
  const primary = primaryOf(["build", "revisor"])
  assert.equal(isKnownPrimaryAgent("revisor", primary), true)
  assert.equal(isKnownPrimaryAgent("general", primary), false)
  assert.equal(isKnownPrimaryAgent("", primary), false)
  assert.equal(isKnownPrimaryAgent("qualquer", []), true)
  assert.equal(isKnownPrimaryAgent("", []), false)
})

// ---------- ficheiros do projecto ----------

test("cleanAgentFileName: sem barras nem quebras, sem .md, limitado", () => {
  assert.equal(cleanAgentFileName(" revisor "), "revisor")
  assert.equal(cleanAgentFileName("revisor.md"), "revisor")
  assert.equal(cleanAgentFileName("a/b"), undefined)
  assert.equal(cleanAgentFileName("a\\b"), undefined)
  assert.equal(cleanAgentFileName(""), undefined)
  assert.equal(cleanAgentFileName(undefined), undefined)
  assert.equal(cleanAgentFileName("x".repeat(100))?.length, 64)
})

test("agentFileTemplate: frontmatter com description/mode/tools e modelo quando indicado", () => {
  const without = agentFileTemplate("revisor")
  assert.match(without, /^---\n/)
  assert.match(without, /mode: primary/)
  assert.match(without, /tools:\n  write: true\n  edit: true/)
  assert.match(without, /---\n\nEscreve aqui/)
  assert.doesNotMatch(without, /^model:/m)
  const withModel = agentFileTemplate("revisor", " gateway/muse-ember ")
  assert.match(withModel, /model: gateway\/muse-ember/)
  assert.equal(agentModeFromFrontmatter(withModel), "primary")
})

test("agentModeFromFrontmatter: modo de topo; sem frontmatter/forma estranha vale undefined", () => {
  assert.equal(agentModeFromFrontmatter("---\nmode: subagent\n---\ncorpo\n"), "subagent")
  assert.equal(agentModeFromFrontmatter("---\ndescription: x\nmode: \"primary\"\ntools:\n  write: true\n---\n"), "primary")
  assert.equal(agentModeFromFrontmatter("sem frontmatter\nmode: subagent\n"), undefined)
  assert.equal(agentModeFromFrontmatter("---\ndescription: x\n---\nmode: subagent\n"), undefined)
  assert.equal(agentModeFromFrontmatter("---\nmode: outro\n---\n"), undefined)
  assert.equal(agentModeFromFrontmatter(undefined), undefined)
  assert.equal(agentModeFromFrontmatter("---\nmode:\n  subagent\n---\n"), undefined)
})

test("projectSubagentAgentNames: só os ficheiros com mode subagent, sem duplicados", () => {
  const names = projectSubagentAgentNames([
    { name: "ajudante", content: "---\nmode: subagent\n---\n" },
    { name: "revisor", content: "---\nmode: primary\n---\n" },
    { name: "herdado", content: "---\ndescription: x\n---\n" },
    { name: "ajudante", content: "---\nmode: subagent\n---\n" },
    { name: "", content: "---\nmode: subagent\n---\n" },
    { name: "quebrado" },
  ])
  assert.deepEqual(names, ["ajudante"])
  assert.deepEqual(projectSubagentAgentNames(undefined), [])
  assert.deepEqual(projectSubagentAgentNames(null), [])
})
