import assert from "node:assert/strict"
import { test } from "node:test"
import {
  BUILTIN_SLASH_COMMANDS,
  filterSlashCommands,
  findModelOption,
  hasAssistantMessage,
  hasUserMessage,
  lastAssistantMessageID,
  lastUserMessageID,
  parseSlash,
  revertMessageIDOf,
  slashCommandOptions,
  slashMenuQuery,
  sliceBeforeRevert,
  toProjectSlashCommands,
  toServerMessageID,
} from "../../src/core/slash.ts"
import type { ModelOption, SlashCommandOption } from "../../src/protocol.ts"

function option(name: string, description: string, source: "builtin" | "project"): SlashCommandOption {
  return { name, description, source }
}

// ---------- parseSlash ----------

test("parseSlash: texto sem / inicial não é comando", () => {
  assert.equal(parseSlash("olá"), undefined)
  assert.equal(parseSlash(""), undefined)
  assert.equal(parseSlash("compact"), undefined)
  assert.equal(parseSlash("diz /compact"), undefined)
  assert.equal(parseSlash(" /compact"), undefined)
})

test("parseSlash: cada incorporado tem a sua espécie, sem argumentos", () => {
  const cases: Array<[string, string]> = [
    ["/new", "new"],
    ["/sessions", "sessions"],
    ["/compact", "compact"],
    ["/model", "model"],
    ["/plan", "plan"],
    ["/build", "build"],
    ["/tools", "tools"],
    ["/undo", "undo"],
    ["/redo", "redo"],
    ["/init", "init"],
  ]
  for (const [text, kind] of cases) {
    assert.deepEqual(parseSlash(text), { name: text.slice(1), args: "", kind })
  }
})

test("parseSlash: argumentos são o resto da linha, aparados nas pontas", () => {
  assert.deepEqual(parseSlash("/model  gateway/executor  "), {
    name: "model",
    args: "gateway/executor",
    kind: "model",
  })
  assert.deepEqual(parseSlash("/compact agora  por favor"), {
    name: "compact",
    args: "agora  por favor",
    kind: "compact",
  })
  assert.deepEqual(parseSlash("/rever tudo\nsegunda linha"), {
    name: "rever",
    args: "tudo\nsegunda linha",
    kind: "command",
  })
})

test("parseSlash: caixa do nome não importa para incorporados, mas fica guardada", () => {
  assert.deepEqual(parseSlash("/NEW"), { name: "NEW", args: "", kind: "new" })
  assert.deepEqual(parseSlash("/Compact x"), { name: "Compact", args: "x", kind: "compact" })
})

test("parseSlash: / sozinho é unknown; outro nome é command do projeto", () => {
  assert.deepEqual(parseSlash("/"), { name: "", args: "", kind: "unknown" })
  assert.deepEqual(parseSlash("/meu-comando faz isto"), {
    name: "meu-comando",
    args: "faz isto",
    kind: "command",
  })
})

// ---------- slashMenuQuery ----------

test("slashMenuQuery: aberto só com uma palavra começada por /", () => {
  assert.equal(slashMenuQuery("/"), "")
  assert.equal(slashMenuQuery("/ne"), "ne")
  assert.equal(slashMenuQuery("/new extra"), undefined)
  assert.equal(slashMenuQuery("/new\n"), undefined)
  assert.equal(slashMenuQuery("olá"), undefined)
  assert.equal(slashMenuQuery(""), undefined)
})

// ---------- comandos do projeto ----------

test("toProjectSlashCommands: converte a forma do SDK e ordena por nome", () => {
  const out = toProjectSlashCommands([
    { name: "rever", description: "Revê o diff", template: "revê $ARGUMENTS", agent: "build" },
    { name: "/testar", description: "Corre os testes" },
    { name: "ajuda" },
  ])
  assert.deepEqual(out, [
    option("ajuda", "Comando do projeto", "project"),
    option("rever", "Revê o diff", "project"),
    option("testar", "Corre os testes", "project"),
  ])
})

test("toProjectSlashCommands: descarta inválidos, incorporados e repetidos", () => {
  const out = toProjectSlashCommands([
    { name: "tools", description: "Do projeto" },
    { name: "new", description: "Do projeto" },
    { name: "/PLAN" },
    { name: "rever", description: "Primeira" },
    { name: "REVER", description: "Segunda" },
    { name: "" },
    { name: 42 },
    { description: "sem nome" },
    "lixo",
    null,
  ])
  assert.deepEqual(out, [option("rever", "Primeira", "project")])
})

test("toProjectSlashCommands: não-lista vale por lista vazia; descrição é limpa e truncada", () => {
  assert.deepEqual(toProjectSlashCommands(undefined), [])
  assert.deepEqual(toProjectSlashCommands({ name: "x" }), [])
  const long = toProjectSlashCommands([{ name: "x", description: "  " + "a".repeat(150) + "  " }])
  assert.equal(long[0].description.length, 121)
  assert.ok(long[0].description.endsWith("…"))
})

test("slashCommandOptions: incorporados primeiro, projeto depois, sem duplicados", () => {
  const out = slashCommandOptions([
    option("compact", "Do projeto", "project"),
    option("rever", "Revê", "project"),
    option("REVER", "Outra vez", "project"),
  ])
  assert.deepEqual(
    out.slice(0, BUILTIN_SLASH_COMMANDS.length).map((c) => c.name),
    BUILTIN_SLASH_COMMANDS.map((c) => c.name),
  )
  assert.deepEqual(out[out.length - 1], option("rever", "Revê", "project"))
  assert.equal(out.filter((c) => c.name.toLowerCase() === "compact").length, 1)
})

// ---------- filtro do menu ----------

test("filterSlashCommands: vazio mostra todos; prefixo e caixa ignorados", () => {
  const commands = slashCommandOptions([option("rever", "Revê o diff", "project")])
  assert.equal(filterSlashCommands(commands, "").length, commands.length)
  assert.deepEqual(filterSlashCommands(commands, "ne").map((c) => c.name), ["new"])
  assert.deepEqual(filterSlashCommands(commands, "SESS").map((c) => c.name), ["sessions"])
  assert.deepEqual(filterSlashCommands(commands, "/pla").map((c) => c.name), ["plan"])
})

test("filterSlashCommands: procura na descrição sem diacríticos; sem casos devolve vazio", () => {
  const commands = slashCommandOptions([option("rever", "Revê o diff", "project")])
  assert.deepEqual(filterSlashCommands(commands, "sessoes").map((c) => c.name), ["sessions"])
  assert.deepEqual(filterSlashCommands(commands, "diff").map((c) => c.name), ["rever"])
  assert.deepEqual(filterSlashCommands(commands, "zzz"), [])
})

test("parseSlash: /effort é incorporado com os argumentos (T41)", () => {
  assert.deepEqual(parseSlash("/effort"), { name: "effort", args: "", kind: "effort" })
  assert.deepEqual(parseSlash("/effort high"), { name: "effort", args: "high", kind: "effort" })
  assert.deepEqual(parseSlash("/Effort default"), { name: "Effort", args: "default", kind: "effort" })
})

test("catálogo de incorporados: /effort aparece no menu (T41)", () => {
  const effort = BUILTIN_SLASH_COMMANDS.find((c) => c.name === "effort")
  assert.deepEqual(effort, {
    name: "effort",
    description: "Escolher o esforço (variante) do modelo",
    source: "builtin",
  })
  assert.deepEqual(filterSlashCommands([...BUILTIN_SLASH_COMMANDS], "effort").map((c) => c.name), ["effort"])
})

test("catálogo de incorporados: /tools aparece no menu (T39)", () => {
  const tools = BUILTIN_SLASH_COMMANDS.find((c) => c.name === "tools")
  assert.deepEqual(tools, { name: "tools", description: "Listar as ferramentas do modelo", source: "builtin" })
  assert.deepEqual(filterSlashCommands([...BUILTIN_SLASH_COMMANDS], "tools").map((c) => c.name), ["tools"])
  assert.deepEqual(filterSlashCommands([...BUILTIN_SLASH_COMMANDS], "TOOL").map((c) => c.name), ["tools"])
})

// ---------- auxiliares do undo/redo ----------

test("lastUserMessageID: última do utilizador com id, ou undefined", () => {
  assert.equal(
    lastUserMessageID([
      { role: "user", id: "u1" },
      { role: "assistant" },
      { role: "user", id: "u2" },
      { role: "assistant" },
    ]),
    "u2",
  )
  assert.equal(lastUserMessageID([{ role: "assistant" }, { role: "user" }]), undefined)
  assert.equal(lastUserMessageID([]), undefined)
})

test("hasUserMessage: só ids de mensagens do utilizador da lista (T17)", () => {
  const msgs = [
    { role: "user", id: "msg_u1" },
    { role: "assistant" },
    { role: "user", id: "msg_u2" },
    { role: "assistant", id: "msg_a1" },
    { role: "user" },
  ]
  assert.equal(hasUserMessage(msgs, "msg_u1"), true)
  assert.equal(hasUserMessage(msgs, "msg_u2"), true)
  // id do assistente, id desconhecido (ex.: o UUID provisório do envio ao
  // vivo), id vazio e lista vazia não são pontos de retorno válidos.
  assert.equal(hasUserMessage(msgs, "msg_a1"), false)
  assert.equal(hasUserMessage(msgs, "00000000-0000-1000-0000-000000000001"), false)
  assert.equal(hasUserMessage(msgs, ""), false)
  assert.equal(hasUserMessage([], "msg_u1"), false)
})

test("revertMessageIDOf: lê Session.revert.messageID, tolerante ao resto (T17)", () => {
  assert.equal(
    revertMessageIDOf({ id: "ses_1", revert: { messageID: "msg_u2", snapshot: "abc" } }),
    "msg_u2",
  )
  assert.equal(revertMessageIDOf({ id: "ses_1" }), undefined)
  assert.equal(revertMessageIDOf({ revert: {} }), undefined)
  assert.equal(revertMessageIDOf({ revert: { messageID: "" } }), undefined)
  assert.equal(revertMessageIDOf({ revert: { messageID: 42 } }), undefined)
  assert.equal(revertMessageIDOf({ revert: "msg_u2" }), undefined)
  assert.equal(revertMessageIDOf(null), undefined)
  assert.equal(revertMessageIDOf(undefined), undefined)
  assert.equal(revertMessageIDOf("ses_1"), undefined)
})

test("sliceBeforeRevert: corta na mensagem revertida, sem mexer na entrada", () => {
  const msgs = [{ id: "u1" }, { id: "a1" }, { id: "u2" }, { id: "a2" }]
  assert.deepEqual(sliceBeforeRevert(msgs, "u2", (m) => m.id).map((m) => m.id), ["u1", "a1"])
  assert.deepEqual(sliceBeforeRevert(msgs, undefined, (m) => m.id), msgs)
  assert.deepEqual(sliceBeforeRevert(msgs, "inexistente", (m) => m.id), msgs)
  assert.equal(msgs.length, 4)
})

// ---------- /model <texto> ----------

const MODELS: ModelOption[] = [
  { label: "executor · proxy", modelID: "gateway/executor" },
  { label: "Muse Ember · proxy", modelID: "gateway/muse-ember" },
  { label: "mini · Go", modelID: "opencode-go/minimax-m4" },
]

test("findModelOption: exato por modelID e por rótulo, depois inclusão", () => {
  assert.equal(findModelOption(MODELS, "gateway/muse-ember")?.modelID, "gateway/muse-ember")
  assert.equal(findModelOption(MODELS, "Mini · go")?.modelID, "opencode-go/minimax-m4")
  assert.equal(findModelOption(MODELS, "ember")?.modelID, "gateway/muse-ember")
  assert.equal(findModelOption(MODELS, "minimax")?.modelID, "opencode-go/minimax-m4")
})

test("toServerMessageID: formato msg_ + 26 alfanuméricos, a partir do UUID sem traços", () => {
  // Um UUID (exemplo fictício) convertido para o formato do servidor.
  const id = toServerMessageID("00000000-0000-1000-0000-000000000001")
  assert.equal(id, "msg_00000000000010000000000000")
  assert.match(id, /^msg_[0-9a-zA-Z]{26}$/)
  assert.equal(toServerMessageID("0000000000001000000000000001"), id)
  assert.notEqual(
    toServerMessageID("11111111-2222-3333-4444-555555555555"),
    toServerMessageID("99999999-8888-7777-6666-555555555555"),
  )
})

test("findModelOption: sem correspondência (ou texto vazio) devolve undefined", () => {
  assert.equal(findModelOption(MODELS, "nao-existe"), undefined)
  assert.equal(findModelOption(MODELS, "  "), undefined)
  assert.equal(findModelOption([], "x"), undefined)
})

test("catálogo de incorporados: /copy, /export e /bookmarks (T50)", () => {
  for (const name of ["copy", "export", "bookmarks"]) {
    assert.equal(parseSlash(`/${name}`)?.kind, name)
    assert.ok(BUILTIN_SLASH_COMMANDS.some((c) => c.name === name && c.source === "builtin"))
  }
  assert.deepEqual(BUILTIN_SLASH_COMMANDS.find((c) => c.name === "copy"), {
    name: "copy",
    description: "Copiar a última resposta",
    source: "builtin",
  })
})

test("lastAssistantMessageID / hasAssistantMessage: alvo do /copy e do Marcar (T50)", () => {
  const msgs = [
    { role: "user", id: "msg_u1" },
    { role: "assistant", parts: [{ messageID: "msg_a1" }] },
    { role: "assistant", parts: [] },
    { role: "assistant", parts: [{ messageID: "msg_a2" }] },
  ]
  assert.equal(lastAssistantMessageID(msgs), "msg_a2")
  assert.equal(lastAssistantMessageID([]), undefined)
  assert.equal(hasAssistantMessage(msgs, "msg_a1"), true)
  assert.equal(hasAssistantMessage(msgs, "msg_u1"), false)
  assert.equal(hasAssistantMessage(msgs, ""), false)
})

test("catálogo de incorporados: /skills aparece no menu e é incorporado", () => {
  const skills = BUILTIN_SLASH_COMMANDS.find((c) => c.name === "skills")
  assert.deepEqual(skills, { name: "skills", description: "Listar as skills carregadas", source: "builtin" })
  assert.equal(parseSlash("/skills")?.kind, "skills")
  assert.equal(parseSlash("/SKILLS extra")?.kind, "skills")
})

test("fork/rename (T47): incorporados com descrições pt-PT no catálogo", () => {
  assert.deepEqual(BUILTIN_SLASH_COMMANDS.find((c) => c.name === "fork"), {
    name: "fork",
    description: "Ramificar a sessão",
    source: "builtin",
  })
  assert.deepEqual(BUILTIN_SLASH_COMMANDS.find((c) => c.name === "rename"), {
    name: "rename",
    description: "Mudar o nome da sessão",
    source: "builtin",
  })
})

test("parseSlash: /fork tem espécie fork, com e sem argumentos (título opcional)", () => {
  assert.deepEqual(parseSlash("/fork"), { name: "fork", args: "", kind: "fork" })
  assert.deepEqual(parseSlash("/fork  Ramo novo  "), { name: "fork", args: "Ramo novo", kind: "fork" })
  assert.deepEqual(parseSlash("/FORK título com espaços"), {
    name: "FORK",
    args: "título com espaços",
    kind: "fork",
  })
})

test("parseSlash: /rename tem espécie rename, com e sem argumentos", () => {
  assert.deepEqual(parseSlash("/rename"), { name: "rename", args: "", kind: "rename" })
  assert.deepEqual(parseSlash("/rename  Nome novo  "), { name: "rename", args: "Nome novo", kind: "rename" })
})

test("parseSlash: /btw é incorporado com a pergunta nos argumentos (T59)", () => {
  assert.deepEqual(parseSlash("/btw"), { name: "btw", args: "", kind: "btw" })
  assert.deepEqual(parseSlash("/btw porque falhou o teste?"), {
    name: "btw",
    args: "porque falhou o teste?",
    kind: "btw",
  })
  assert.deepEqual(parseSlash("/BTW pergunta\nsegunda linha"), {
    name: "BTW",
    args: "pergunta\nsegunda linha",
    kind: "btw",
  })
  assert.deepEqual(BUILTIN_SLASH_COMMANDS.find((c) => c.name === "btw"), {
    name: "btw",
    description: "Pergunta lateral sem entrar na conversa",
    source: "builtin",
  })
})

test("toProjectSlashCommands: fork/rename do projeto não colidem com os incorporados", () => {
  const project = toProjectSlashCommands([
    { name: "fork", description: "do projeto" },
    { name: "rename", description: "do projeto" },
    { name: "outro", description: "do projeto" },
  ])
  assert.deepEqual(
    project.map((c) => c.name),
    ["outro"],
  )
})
