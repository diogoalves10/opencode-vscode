import assert from "node:assert/strict"
import { test } from "node:test"
import { displayLocation, skillOrigin, toSkillsList } from "../../src/core/skills.ts"

const DIR = "C:\\dev\\proj"
const HOME = "C:\\Users\\example"

test("skillOrigin: incorporada, projeto e global", () => {
  assert.equal(skillOrigin("<built-in>", DIR), "builtin")
  assert.equal(skillOrigin("C:\\dev\\proj\\.opencode\\skills\\a\\SKILL.md", DIR), "project")
  assert.equal(skillOrigin("c:/DEV/proj/.claude/skills/a/SKILL.md", DIR), "project")
  assert.equal(skillOrigin("C:\\dev\\proj-outro\\SKILL.md", DIR), "global")
  assert.equal(skillOrigin("C:\\Users\\example\\.claude\\skills\\a\\SKILL.md", DIR), "global")
})

test("displayLocation: relativo ao projeto, ~ para a pasta pessoal", () => {
  assert.equal(displayLocation("<built-in>", DIR, HOME), "incorporada")
  assert.equal(displayLocation("C:\\dev\\proj\\.claude\\skills\\a\\SKILL.md", DIR, HOME), ".claude/skills/a/SKILL.md")
  assert.equal(displayLocation("C:\\Users\\example\\.claude\\skills\\b\\SKILL.md", DIR, HOME), "~/.claude/skills/b/SKILL.md")
  assert.equal(displayLocation("D:\\x\\SKILL.md", DIR, HOME), "D:/x/SKILL.md")
})

test("toSkillsList: converte, ordena por origem e nome, sem o conteúdo", () => {
  const list = toSkillsList(
    [
      { name: "zeta", description: "Z", location: "C:\\Users\\example\\.claude\\skills\\zeta\\SKILL.md", content: "corpo" },
      { name: "customize-opencode", description: "Config", location: "<built-in>", content: "x" },
      { name: "alfa", description: "  A\n  linha  ", location: "C:\\Users\\example\\.config\\opencode\\skills\\alfa\\SKILL.md" },
      { name: "local", description: "L", location: "C:\\dev\\proj\\.opencode\\skills\\local\\SKILL.md" },
    ],
    DIR,
    HOME,
  )
  assert.deepEqual(
    list.skills.map((s) => [s.name, s.origin]),
    [
      ["local", "project"],
      ["alfa", "global"],
      ["zeta", "global"],
      ["customize-opencode", "builtin"],
    ],
  )
  assert.equal(list.skills[1].description, "A linha")
  assert.ok(!("content" in list.skills[0]))
})

test("toSkillsList: ignora itens inválidos e nomes repetidos", () => {
  const list = toSkillsList(
    [null, 1, { description: "sem nome" }, { name: "" }, { name: "a", location: "<built-in>" }, { name: "a", location: "x" }],
    DIR,
  )
  assert.deepEqual(list.skills, [{ name: "a", description: "", origin: "builtin", location: "incorporada" }])
  assert.deepEqual(toSkillsList({ nope: true }, DIR), { skills: [] })
  assert.deepEqual(toSkillsList(undefined, DIR), { skills: [] })
})

test("toSkillsList: descrição longa é cortada", () => {
  const long = "x".repeat(500)
  const [s] = toSkillsList([{ name: "a", description: long, location: "<built-in>" }], DIR).skills
  assert.equal(s.description.length, 401)
  assert.ok(s.description.endsWith("…"))
})
