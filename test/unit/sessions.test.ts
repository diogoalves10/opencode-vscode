import assert from "node:assert/strict"
import { test } from "node:test"
import {
  cleanMaxSessions,
  cleanRenameTitle,
  DEFAULT_MAX_SESSIONS,
  formatSessionDate,
  forkTitle,
  sessionListItems,
  sessionsToPrune,
  sortSessions,
  toSessionSummaries,
  toSessionSummary,
} from "../../src/core/sessions.ts"
import type { SessionSummary } from "../../src/protocol.ts"

function summary(id: string, title: string, updatedAt: number): SessionSummary {
  return { id, title, updatedAt }
}

// ---------- conversão (SDK v1) ----------

test("toSessionSummary: usa id, título e time.updated", () => {
  const s = toSessionSummary({ id: "s1", title: "Olá mundo", time: { created: 100, updated: 200 } })
  assert.deepEqual(s, { id: "s1", title: "Olá mundo", updatedAt: 200 })
})

test("toSessionSummary: sem updated usa created; sem datas usa 0", () => {
  assert.equal(toSessionSummary({ id: "s1", time: { created: 123 } })?.updatedAt, 123)
  assert.equal(toSessionSummary({ id: "s1", time: { updated: "amanhã", created: null } })?.updatedAt, 0)
  assert.equal(toSessionSummary({ id: "s1" })?.updatedAt, 0)
})

test("toSessionSummary: título em falta ou vazio vira 'Sem título'", () => {
  assert.equal(toSessionSummary({ id: "s1" })?.title, "Sem título")
  assert.equal(toSessionSummary({ id: "s1", title: "   " })?.title, "Sem título")
  assert.equal(toSessionSummary({ id: "s1", title: 42 })?.title, "Sem título")
})

test("toSessionSummary: título é limpo (espaços e quebras) e truncado", () => {
  assert.equal(toSessionSummary({ id: "s1", title: "  uma\n  linha\t aqui " })?.title, "uma linha aqui")
  const long = toSessionSummary({ id: "s1", title: "x".repeat(200) })
  assert.ok(long)
  assert.ok(long.title.endsWith("…"))
  assert.equal(long.title.length, 121)
})

test("toSessionSummary: sem id válido devolve undefined", () => {
  assert.equal(toSessionSummary({ title: "sem id" }), undefined)
  assert.equal(toSessionSummary({ id: "" }), undefined)
  assert.equal(toSessionSummary({ id: 7 }), undefined)
  assert.equal(toSessionSummary(null), undefined)
  assert.equal(toSessionSummary("s1"), undefined)
  assert.equal(toSessionSummary([{ id: "s1" }]), undefined)
})

test("toSessionSummaries: filtra filhas e inválidas e ordena por actividade", () => {
  const list = toSessionSummaries([
    { id: "antiga", title: "Antiga", time: { updated: 100 } },
    { id: "filha", title: "Subagente", parentID: "antiga", time: { updated: 999 } },
    { title: "sem id", time: { updated: 500 } },
    { id: "recente", title: "Recente", time: { created: 50, updated: 300 } },
    "lixo",
    null,
  ])
  assert.deepEqual(
    list.map((s) => s.id),
    ["recente", "antiga"],
  )
})

test("toSessionSummaries: não-lista vale por lista vazia", () => {
  assert.deepEqual(toSessionSummaries(undefined), [])
  assert.deepEqual(toSessionSummaries({ id: "s1" }), [])
  assert.deepEqual(toSessionSummaries([]), [])
})

// ---------- ordenação ----------

test("sortSessions: mais recente primeiro, sem mexer na lista de entrada", () => {
  const input = [summary("s1", "Um", 100), summary("s2", "Dois", 300), summary("s3", "Três", 200)]
  const sorted = sortSessions(input)
  assert.deepEqual(
    sorted.map((s) => s.id),
    ["s2", "s3", "s1"],
  )
  assert.deepEqual(
    input.map((s) => s.id),
    ["s1", "s2", "s3"],
  )
})

test("sortSessions: desempata pelo título e depois pelo id", () => {
  const sorted = sortSessions([
    summary("s2", "Beta", 100),
    summary("s1", "Alfa", 100),
    summary("s3", "Alfa", 100),
    summary("s0", "Alfa", 100),
  ])
  assert.deepEqual(
    sorted.map((s) => s.id),
    ["s0", "s1", "s3", "s2"],
  )
})

test("sortSessions: datas inválidas contam como 0 (fim da lista)", () => {
  const sorted = sortSessions([summary("s1", "Sem data", Number.NaN), summary("s2", "Com data", 10)])
  assert.deepEqual(
    sorted.map((s) => s.id),
    ["s2", "s1"],
  )
  assert.deepEqual(sortSessions([]), [])
})

// ---------- formatação ----------

test("formatSessionDate: dd/mm/yyyy hh:mm com zeros à esquerda", () => {
  const at = new Date(2026, 11, 9, 5, 4).getTime()
  assert.equal(formatSessionDate(at), "09/12/2026 05:04")
  const at2 = new Date(2026, 0, 2, 23, 59).getTime()
  assert.equal(formatSessionDate(at2), "02/01/2026 23:59")
})

test("formatSessionDate: desconhecida ou inválida vira 'sem data'", () => {
  assert.equal(formatSessionDate(0), "sem data")
  assert.equal(formatSessionDate(-1), "sem data")
  assert.equal(formatSessionDate(Number.NaN), "sem data")
  assert.equal(formatSessionDate(Number.POSITIVE_INFINITY), "sem data")
})

test("sessionListItems: ordena, formata a data e marca só a sessão activa", () => {
  const items = sessionListItems(
    [
      summary("s1", "  Título   com espaços ", new Date(2026, 11, 9, 5, 4).getTime()),
      summary("s2", "Outra", 0),
    ],
    "s2",
  )
  assert.deepEqual(items, [
    { sessionID: "s1", label: "Título com espaços", description: "09/12/2026 05:04" },
    { sessionID: "s2", label: "Outra", description: "sem data", detail: "Sessão ativa" },
  ])
})

test("sessionListItems: sem sessão activa nenhum item tem detail; título vazio tem fallback", () => {
  const items = sessionListItems([summary("s1", "", 100)])
  assert.equal(items.length, 1)
  assert.equal(items[0].label, "Sem título")
  assert.equal("detail" in items[0], false)
  assert.deepEqual(sessionListItems([]), [])
})

// ---------- limite de sessões ----------

test("sessionsToPrune: mantém as 5 mais recentes e apaga o resto", () => {
  const list = [1, 2, 3, 4, 5, 6, 7].map((n) => summary("s" + n, "t" + n, n * 100))
  assert.deepEqual(sessionsToPrune(list, 5), ["s2", "s1"])
})

test("sessionsToPrune: até ao limite não apaga nada", () => {
  const list = [1, 2, 3].map((n) => summary("s" + n, "t" + n, n))
  assert.deepEqual(sessionsToPrune(list, 5), [])
  assert.deepEqual(sessionsToPrune([], 5), [])
})

test("sessionsToPrune: protegidas nunca são apagadas e contam para o limite", () => {
  const list = [1, 2, 3, 4, 5, 6, 7].map((n) => summary("s" + n, "t" + n, n * 100))
  // s1 (a mais antiga) está aberta: fica, e só sobram 4 vagas para as recentes.
  assert.deepEqual(sessionsToPrune(list, 5, ["s1"]), ["s3", "s2"])
  // Protegidas a mais que o limite: apaga todas as outras.
  assert.deepEqual(sessionsToPrune(list.slice(0, 3), 1, ["s1", "s2"]), ["s3"])
})

test("sessionsToPrune: limite 0, negativo ou inválido não apaga nada", () => {
  const list = [1, 2, 3].map((n) => summary("s" + n, "t" + n, n))
  assert.deepEqual(sessionsToPrune(list, 0), [])
  assert.deepEqual(sessionsToPrune(list, -1), [])
  assert.deepEqual(sessionsToPrune(list, Number.NaN), [])
})

test("cleanMaxSessions: inteiro >= 0; inválido vale 5", () => {
  assert.equal(cleanMaxSessions(5), 5)
  assert.equal(cleanMaxSessions(0), 0)
  assert.equal(cleanMaxSessions(3.7), 3)
  assert.equal(cleanMaxSessions(-2), DEFAULT_MAX_SESSIONS)
  assert.equal(cleanMaxSessions("5"), DEFAULT_MAX_SESSIONS)
  assert.equal(cleanMaxSessions(undefined), DEFAULT_MAX_SESSIONS)
})

// ---------- fork / rename (T47) ----------

test("forkTitle: acrescenta (ramo) ao título limpo", () => {
  assert.equal(forkTitle("A minha sessão"), "A minha sessão (ramo)")
  assert.equal(forkTitle("  espaços   a mais  "), "espaços a mais (ramo)")
})

test("forkTitle: sem título conhecido usa Sem título (ramo)", () => {
  assert.equal(forkTitle(undefined), "Sem título (ramo)")
  assert.equal(forkTitle(""), "Sem título (ramo)")
  assert.equal(forkTitle("   "), "Sem título (ramo)")
})

test("cleanRenameTitle: uma linha, aparada, com o limite habitual", () => {
  assert.equal(cleanRenameTitle("  Nome   novo  "), "Nome novo")
  assert.equal(cleanRenameTitle("linha\nquebrada\ttab"), "linha quebrada tab")
  const long = cleanRenameTitle("x".repeat(200))
  assert.ok(long)
  assert.ok(long.endsWith("…"))
  assert.equal(long.length, 121)
})

test("cleanRenameTitle: vazio ou não-texto vale undefined", () => {
  assert.equal(cleanRenameTitle(""), undefined)
  assert.equal(cleanRenameTitle("   "), undefined)
  assert.equal(cleanRenameTitle(undefined), undefined)
  assert.equal(cleanRenameTitle(null), undefined)
  assert.equal(cleanRenameTitle(42), undefined)
})
