import assert from "node:assert/strict"
import { test } from "node:test"
import {
  archivedSessions,
  cleanAutoArchiveDays,
  cleanSessionMeta,
  cleanSessionRetention,
  mergeSessionMeta,
  pruneSessionMeta,
  sessionPickRows,
  sessionsToAutoArchive,
  sessionsToRetain,
  visibleSessions,
  withSessionMeta,
  type OrganizedSession,
  type SessionMeta,
} from "../../src/core/sessionOrganize.ts"
import type { SessionSummary } from "../../src/protocol.ts"

function summary(id: string, title: string, updatedAt: number): SessionSummary {
  return { id, title, updatedAt }
}

function org(id: string, updatedAt: number, meta: SessionMeta = {}): OrganizedSession {
  return {
    id,
    title: id,
    updatedAt,
    archived: meta.archived === true,
    pinned: meta.pinned === true && meta.archived !== true,
    ...(meta.group ? { group: meta.group } : {}),
  }
}

// ---------- metadados guardados ----------

test("cleanSessionMeta: guarda só booleanos verdadeiros e grupo limpo", () => {
  const meta = cleanSessionMeta({
    s1: { archived: true, pinned: true, group: "  Trabalho  " },
    s2: { archived: false, pinned: "sim", group: 42 },
    s3: "lixo",
    "": { pinned: true },
    s4: { group: "   " },
  })
  assert.deepEqual(meta, { s1: { archived: true, pinned: true, group: "Trabalho" } })
  assert.deepEqual(cleanSessionMeta(undefined), {})
  assert.deepEqual(cleanSessionMeta(null), {})
  assert.deepEqual(cleanSessionMeta("sem formato"), {})
  assert.deepEqual(cleanSessionMeta([["s1", { pinned: true }]]), {})
})

test("withSessionMeta: aplica e remove chaves; sem nada útil a entrada sai", () => {
  let meta = withSessionMeta({}, "s1", { pinned: true })
  assert.deepEqual(meta, { s1: { pinned: true } })
  meta = withSessionMeta(meta, "s1", { archived: true })
  assert.deepEqual(meta, { s1: { pinned: true, archived: true } })
  meta = withSessionMeta(meta, "s1", { pinned: false })
  assert.deepEqual(meta, { s1: { archived: true } })
  meta = withSessionMeta(meta, "s1", { archived: false })
  assert.deepEqual(meta, {})
  meta = withSessionMeta(meta, "s1", { group: " X " })
  assert.deepEqual(meta, { s1: { group: "X" } })
  // group: "" explícito remove o grupo; sem resto útil a entrada sai
  meta = withSessionMeta(meta, "s1", { group: "" })
  assert.deepEqual(meta, {})
  // id inválido não mexe em nada
  assert.deepEqual(withSessionMeta({ s1: { pinned: true } }, "", { archived: true }), {
    s1: { pinned: true },
  })
  // lixo guardado é limpo à entrada
  assert.deepEqual(
    withSessionMeta(
      { s1: { pinned: "sim", archived: true } } as unknown as Record<string, SessionMeta>,
      "s2",
      { pinned: true },
    ),
    {
      s1: { archived: true },
      s2: { pinned: true },
    },
  )
})

test("pruneSessionMeta: só ficam os ids que ainda existem no servidor", () => {
  const meta = { s1: { pinned: true }, s2: { archived: true }, s3: { group: "g" } } as Record<
    string,
    SessionMeta
  >
  assert.deepEqual(pruneSessionMeta(meta, ["s1", "s3"]), {
    s1: { pinned: true },
    s3: { group: "g" },
  })
  assert.deepEqual(pruneSessionMeta(meta, new Set<string>()), {})
  assert.deepEqual(pruneSessionMeta(undefined, ["s1"]), {})
})

// ---------- junção e ordem ----------

test("mergeSessionMeta: funde com metadados, arquivada nunca está fixada", () => {
  const merged = mergeSessionMeta(
    [summary("s1", "Um", 100), summary("s2", "Dois", 200), summary("s3", "Três", 300)],
    {
      s1: { pinned: true },
      s2: { archived: true, pinned: true },
      s3: { group: "G" },
    },
  )
  assert.deepEqual(merged, [
    { id: "s1", title: "Um", updatedAt: 100, archived: false, pinned: true },
    { id: "s2", title: "Dois", updatedAt: 200, archived: true, pinned: false },
    { id: "s3", title: "Três", updatedAt: 300, archived: false, pinned: false, group: "G" },
  ])
  assert.deepEqual(mergeSessionMeta([], { s1: { pinned: true } }), [])
})

test("visibleSessions: fixadas primeiro, dentro de cada grupo a mais recente", () => {
  const list = [
    org("r1", 100),
    org("p1", 50, { pinned: true }),
    org("r2", 300),
    org("p2", 200, { pinned: true }),
    org("a1", 999, { archived: true }),
  ]
  assert.deepEqual(
    visibleSessions(list).map((s) => s.id),
    ["p2", "p1", "r2", "r1"],
  )
  assert.deepEqual(
    archivedSessions(list).map((s) => s.id),
    ["a1"],
  )
  // a entrada não é mexida
  assert.deepEqual(
    list.map((s) => s.id),
    ["r1", "p1", "r2", "p2", "a1"],
  )
})

// ---------- linhas do QuickPick ----------

const DAY = 86_400_000

test("sessionPickRows: separadores Fixadas/Recentes e item Mostrar arquivadas (N)", () => {
  const at = new Date(2026, 11, 9, 5, 4).getTime()
  const rows = sessionPickRows(
    [
      org("r1", at),
      org("p1", at - DAY, { pinned: true }),
      org("a1", at - 2 * DAY, { archived: true }),
      org("a2", at - 3 * DAY, { archived: true }),
    ],
    { activeSessionID: "r1" },
  )
  assert.deepEqual(rows, [
    { kind: "separator", label: "Fixadas" },
    {
      kind: "session",
      sessionID: "p1",
      label: "p1",
      description: "08/12/2026 05:04",
      detail: "Fixada",
    },
    { kind: "separator", label: "Recentes" },
    {
      kind: "session",
      sessionID: "r1",
      label: "r1",
      description: "09/12/2026 05:04",
      detail: "Sessão ativa",
    },
    { kind: "session", sessionID: "", label: "Mostrar arquivadas (2)", description: "" },
  ])
})

test("sessionPickRows com showArchived: secção Arquivadas depois das recentes", () => {
  const rows = sessionPickRows([org("r1", 100), org("a1", 50, { archived: true })], {
    showArchived: true,
  })
  assert.deepEqual(
    rows.map((r) => (r.kind === "separator" ? r.label : r.sessionID)),
    ["Recentes", "r1", "Arquivadas", "a1"],
  )
  // sem fixadas nem arquivadas não há separadores extra
  assert.deepEqual(sessionPickRows([org("r1", 0)]), [
    { kind: "separator", label: "Recentes" },
    { kind: "session", sessionID: "r1", label: "r1", description: "sem data" },
  ])
  assert.deepEqual(sessionPickRows([]), [])
  assert.deepEqual(sessionPickRows([org("a1", 100, { archived: true })]), [
    { kind: "session", sessionID: "", label: "Mostrar arquivadas (1)", description: "" },
  ])
})

// ---------- retenção ----------

test("cleanSessionRetention: delete só com 'delete'; o resto vale archive", () => {
  assert.equal(cleanSessionRetention("delete"), "delete")
  assert.equal(cleanSessionRetention("archive"), "archive")
  assert.equal(cleanSessionRetention(undefined), "archive")
  assert.equal(cleanSessionRetention("apagar"), "archive")
  assert.equal(cleanSessionRetention(null), "archive")
})

test("sessionsToRetain: além do limite ficam as mais antigas não-fixadas/não-abertas", () => {
  const list = [1, 2, 3, 4, 5, 6, 7].map((n) => org("s" + n, n * 100))
  assert.deepEqual(sessionsToRetain(list, 5), ["s2", "s1"])
  assert.deepEqual(sessionsToRetain(list.slice(0, 3), 5), [])
  assert.deepEqual(sessionsToRetain([], 5), [])
})

test("sessionsToRetain: fixadas e abertas nunca são retidas e contam para o limite", () => {
  const list: OrganizedSession[] = [
    org("s1", 100),
    org("s2", 200),
    org("s3", 300, { pinned: true }),
    org("s4", 400),
    org("s5", 500),
  ]
  // limite 3: s3 (fixada) ocupa uma vaga; sobram 2 para s5/s4; retém s2/s1
  assert.deepEqual(sessionsToRetain(list, 3), ["s2", "s1"])
  // s1 aberta: fica e ocupa vaga; só sobra 1 vaga (s5), retém s4 e s2
  assert.deepEqual(sessionsToRetain(list, 3, ["s1"]), ["s4", "s2"])
  // fixadas/abertas a mais que o limite: retém todas as outras visíveis
  assert.deepEqual(sessionsToRetain(list, 1, ["s4", "s5"]), ["s2", "s1"])
})

test("sessionsToRetain: arquivadas já estão fora de vista e nunca entram", () => {
  const list = [
    org("s1", 100, { archived: true }),
    org("s2", 200),
    org("s3", 300),
  ]
  assert.deepEqual(sessionsToRetain(list, 1), ["s2"])
  assert.deepEqual(sessionsToRetain(list, 0), [])
  assert.deepEqual(sessionsToRetain(list, -1), [])
  assert.deepEqual(sessionsToRetain(list, Number.NaN), [])
})

// ---------- arquivamento automático ----------

test("cleanAutoArchiveDays: inteiro >= 0; inválido vale 0 (desligado)", () => {
  assert.equal(cleanAutoArchiveDays(30), 30)
  assert.equal(cleanAutoArchiveDays(0), 0)
  assert.equal(cleanAutoArchiveDays(1.9), 1)
  assert.equal(cleanAutoArchiveDays(-3), 0)
  assert.equal(cleanAutoArchiveDays("30"), 0)
  assert.equal(cleanAutoArchiveDays(undefined), 0)
})

test("sessionsToAutoArchive: inativas há pelo menos N dias; fixadas/abertas/arquivadas ficam", () => {
  const now = new Date(2026, 11, 11, 12, 0).getTime()
  const list: OrganizedSession[] = [
    org("velha", now - 40 * DAY),
    org("limite", now - 30 * DAY),
    org("nova", now - 1 * DAY),
    org("fixada", now - 90 * DAY, { pinned: true }),
    org("arquivada", now - 90 * DAY, { archived: true }),
    org("aberta", now - 90 * DAY),
    org("sem-data", 0),
  ]
  assert.deepEqual(sessionsToAutoArchive(list, 30, ["aberta"], now), ["velha", "limite"])
  // desligado nunca arquiva
  assert.deepEqual(sessionsToAutoArchive(list, 0, [], now), [])
  assert.deepEqual(sessionsToAutoArchive(list, -1, [], now), [])
  assert.deepEqual(sessionsToAutoArchive([], 30, [], now), [])
})

test("desarquivada à mão não volta a ser arquivada pela limpeza seguinte", () => {
  const day = 86_400_000
  const now = 100 * day
  const list = [1, 2, 3].map((n) => summary(`s${n}`, `s${n}`, n * day))
  let meta = withSessionMeta({}, "s1", { archived: true })
  meta = withSessionMeta(meta, "s1", { archived: false, restoredAt: now })
  const organized = mergeSessionMeta(list, meta)
  assert.deepEqual(sessionsToRetain(organized, 2), ["s2"])
  assert.deepEqual(sessionsToAutoArchive(organized, 30, [], now), ["s2", "s3"])
  assert.equal(withSessionMeta(meta, "s1", { archived: true }).s1.restoredAt, undefined)
})
