/**
 * Teste e2e (T06/T06b): sobe o OpenCode de verdade (`opencode serve`) sobre
 * uma cópia da fixture, pede a `gateway/muse-ember` (agente `build`) para
 * criar `hello.txt`, aprova as permissões com `once` e verifica no fim que
 * o ficheiro existe e que houve pelo menos uma part `tool`.
 *
 * Dois cenários sequenciais, cada um com servidor, sessão e pasta de
 * trabalho própria (o servidor do primeiro é parado antes do segundo
 * arrancar). Desde T06c essa pasta é `<os.tmpdir()>/opencode-vscode-e2e/<timestamp>/`,
 * fora de qualquer repositório: dentro do git, o OpenCode usa a raiz do repo
 * como projeto e um `session.unrevert` (incidente T11) repôs um snapshot do
 * repositório inteiro. Por isso `prepareWorkDir` aborta — antes de arrancar
 * o servidor — se `git rev-parse --show-toplevel` tiver sucesso na pasta de
 * trabalho:
 *   1. base (T06) — config por omissão; aprova qualquer permissão que chegue,
 *      mas não exige nenhuma;
 *   2. permissões (T06b) — arranca com `OPENCODE_CONFIG_CONTENT` a obrigar
 *      `edit`/`bash` a `"ask"` e exige ver o pedido de permissão (`permission.updated`
 *      no SDK 1.19.6, `permission.asked` no binário instalado — ver abaixo),
 *      responder `once` com sucesso, ver o `permission.replied` correspondente
 *      e o ficheiro criado. Em T06 este caminho nunca foi exercitado porque o
 *      servidor não pediu permissões.
 * Pára no primeiro cenário que falhar. Sem argumentos corre os dois;
 * `--permissions` corre só o segundo.
 *
 * A variável `OPENCODE_CONFIG_CONTENT` existe no OpenCode 1.19.6: é o próprio
 * SDK (`@opencode-ai/sdk/dist/server.js`) que a passa ao `opencode serve` com
 * `JSON.stringify(config)`, e o formato `{permission:{edit,bash}}` com
 * `"ask"|"allow"|"deny"` é o tipo `Config.permission` em `types.gen.d.ts`.
 * Por isso basta a variável de ambiente — não é preciso `opencode.json`.
 *
 * Os eventos de permissão têm duas formas consoante o servidor: o SDK 1.19.6
 * declara `permission.updated`/`permission.replied` (`{permissionID,response}`),
 * mas o binário aqui instalado emite `permission.asked`/`permission.replied`
 * (`{requestID,reply}`, forma lida nos tipos v2 do pacote do SDK, só para
 * leitura — a extensão continua a usar só o SDK v1). Este script aceita as
 * duas e responde pelo endpoint correspondente de cada uma.
 *
 * Não faz parte de `npm test` (custa pedidos e precisa do proxy a correr):
 * corre com `npm run test:e2e`. Sai com 0 se passar e 1 se falhar.
 *
 * A conversão dos eventos usa `src/core/events.ts` (a mesma da extensão),
 * importado diretamente: o Node 24 corre `.ts` sem compilar e esse módulo
 * só tem imports de tipo. O arranque do servidor espelha
 * `src/server.ts` (binário real no Windows, Basic auth, `/global/health`,
 * matar a árvore de processos).
 *
 * Variáveis opcionais: OPENCODE_BIN (binário), OPENCODE_E2E_PORT (4097),
 * OPENCODE_E2E_MODEL (gateway/muse-ember), OPENCODE_E2E_AGENT (build),
 * OPENCODE_E2E_TIMEOUT_MS (180000).
 */
import { execFile, execFileSync, spawn } from "node:child_process"
import { randomBytes } from "node:crypto"
import * as fs from "node:fs"
import * as net from "node:net"
import * as os from "node:os"
import * as path from "node:path"
import { fileURLToPath } from "node:url"
import { createOpencodeClient } from "@opencode-ai/sdk"
import {
  errText,
  permissionReplied as normalizePermissionReplied,
  safeJson,
  toPermissionRequest,
  toPermissionRequestAny,
  toUiPart,
  truncate,
} from "../../src/core/events.ts"
import { parseModelID } from "../../src/core/model.ts"

const HOST = "127.0.0.1"
const PORT = Number(process.env.OPENCODE_E2E_PORT || 4097)
const TIMEOUT_MS = Number(process.env.OPENCODE_E2E_TIMEOUT_MS || 180_000)
const HEALTH_TIMEOUT_MS = 30_000
const STDERR_LINES = 15
const MODEL = process.env.OPENCODE_E2E_MODEL || "gateway/muse-ember"
const AGENT = process.env.OPENCODE_E2E_AGENT || "build"
const PROMPT = "Cria o ficheiro hello.txt com o texto ola"
const BINARY = process.env.OPENCODE_BIN || "opencode"
// Confirmado no SDK 1.19.6: `OPENCODE_CONFIG_CONTENT` é a config em JSON que
// `dist/server.js` passa por env ao `opencode serve`, e `permission.edit`/
// `permission.bash` aceitam "ask" (tipo `Config` em `types.gen.d.ts`).
const PERMISSIONS_CONFIG_CONTENT = JSON.stringify({ permission: { edit: "ask", bash: "ask" } })

const here = path.dirname(fileURLToPath(import.meta.url))
const fixtureDir = path.join(here, "fixture")
// T06c: fora do repositório, sempre. Dentro do git o OpenCode usa a raiz do
// repo como projeto — ver a guarda em prepareWorkDir/assertNotInsideGitRepo.
const workRoot = path.join(os.tmpdir(), "opencode-vscode-e2e")

function log(msg) {
  console.log(`[e2e] ${msg}`)
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms))
}

/** Resolve o executável como em src/server.ts: no Windows prefere o .exe real ao shim .cmd do npm. */
function resolveBinary(binary) {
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

function portInUse(port) {
  return new Promise((resolve) => {
    const sock = net.connect({ port, host: HOST })
    sock.once("connect", () => {
      sock.destroy()
      resolve(true)
    })
    sock.once("error", () => resolve(false))
  })
}

function killTree(pid, proc) {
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

async function stopServer(proc) {
  if (!proc || proc.exitCode !== null || proc.pid === undefined) return
  let timer
  const done = new Promise((resolve) => {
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

/** Espera (best-effort) que a porta fique livre, para o cenário seguinte a reusar. */
async function waitForPortFree(port) {
  const deadline = Date.now() + 10_000
  while (Date.now() < deadline) {
    if (!(await portInUse(port))) return
    await sleep(300)
  }
  log(`aviso: a porta ${port} ainda está em uso depois de parar o servidor`)
}

/** Guarda T06c: aborta se a pasta de trabalho estiver dentro de um repositório git. */
function assertNotInsideGitRepo(workDir) {
  let toplevel
  try {
    toplevel = execFileSync("git", ["rev-parse", "--show-toplevel"], {
      cwd: workDir,
      encoding: "utf8",
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    }).trim()
  } catch {
    return // fora de um repositório (ou sem git): o rev-parse falhou, pode continuar
  }
  throw new Error(
    `A pasta de trabalho e2e está dentro de um repositório git (${toplevel}): ${workDir}. ` +
      `O OpenCode usa a raiz do git como projeto e pode repor/apagar ficheiros do repositório ` +
      `(incidente T06c/T11). Define TMPDIR (no Windows: TEMP/TMP, é o que os.tmpdir() lê) para uma pasta fora de qualquer repositório e volta a correr.`,
  )
}

function prepareWorkDir() {
  if (!fs.existsSync(fixtureDir)) throw new Error(`Fixture em falta: ${fixtureDir}`)
  // Um hello.txt na fixture tornaria a verificação um falso positivo.
  if (fs.existsSync(path.join(fixtureDir, "hello.txt"))) {
    throw new Error("A fixture não deve conter hello.txt: é o agente que o tem de criar.")
  }
  fs.mkdirSync(workRoot, { recursive: true })
  const stamp = new Date().toISOString().replace(/[:.]/g, "-")
  let workDir = path.join(workRoot, stamp)
  for (let n = 2; fs.existsSync(workDir); n++) workDir = path.join(workRoot, `${stamp}-${n}`)
  fs.mkdirSync(workDir, { recursive: true })
  try {
    // Antes de copiar a fixture e de arrancar o servidor (T06c).
    assertNotInsideGitRepo(workDir)
  } catch (err) {
    fs.rmSync(workDir, { recursive: true, force: true })
    throw err
  }
  fs.cpSync(fixtureDir, workDir, { recursive: true })
  log(`fixture copiada para ${workDir}`)
  return workDir
}

/** Arranca `opencode serve` na pasta dada e resolve quando /global/health responde (como src/server.ts). */
async function startServer(workDir, configContent) {
  if (await portInUse(PORT)) {
    throw new Error(`A porta ${PORT} já está em uso por outro processo. Liberta-a ou define OPENCODE_E2E_PORT.`)
  }
  const password = randomBytes(24).toString("base64url")
  const baseUrl = `http://${HOST}:${PORT}`
  const auth = "Basic " + Buffer.from(`opencode:${password}`).toString("base64")
  const stderrTail = []

  const resolved = resolveBinary(BINARY)
  const args = ["serve", "--port", String(PORT), "--hostname", HOST]
  const useShell = process.platform === "win32" && /\.(cmd|bat)$/i.test(resolved)
  const proc = spawn(useShell ? `"${resolved}"` : resolved, args, {
    cwd: workDir,
    env: {
      ...process.env,
      OPENCODE_SERVER_PASSWORD: password,
      ...(configContent ? { OPENCODE_CONFIG_CONTENT: configContent } : {}),
    },
    windowsHide: true,
    shell: useShell,
  })
  log(`a arrancar: ${resolved} serve --port ${PORT} (cwd: ${workDir})`)
  if (configContent) log(`OPENCODE_CONFIG_CONTENT: ${configContent}`)

  proc.stdout?.on("data", (d) => process.stdout.write(`[server] ${d}`))
  proc.stderr?.on("data", (d) => {
    const text = d.toString()
    process.stderr.write(`[server] ${text}`)
    stderrTail.push(...text.split(/\r?\n/).filter(Boolean))
    if (stderrTail.length > STDERR_LINES) stderrTail.splice(0, stderrTail.length - STDERR_LINES)
  })

  const tail = () => (stderrTail.length ? `\n${stderrTail.join("\n")}` : "")
  const exited = new Promise((_, reject) => {
    proc.once("error", (err) => reject(new Error(`Falha ao executar "${BINARY}": ${err.message}`)))
    proc.once("exit", (code) => {
      log(`servidor terminou (código ${code})`)
      reject(new Error(`O servidor OpenCode terminou (código ${code}).${tail()}`))
    })
  })
  exited.catch(() => undefined) // evita rejeição não tratada depois do arranque

  let healthCancelled = false
  const waitHealthy = (async () => {
    const deadline = Date.now() + HEALTH_TIMEOUT_MS
    while (!healthCancelled && Date.now() < deadline) {
      try {
        const res = await fetch(`${baseUrl}/global/health`, {
          headers: { Authorization: auth },
          signal: AbortSignal.timeout(2000),
        })
        if (res.ok) return
      } catch {
        // ainda não está pronto
      }
      await sleep(300)
    }
    throw new Error(`O servidor OpenCode não respondeu em ${HEALTH_TIMEOUT_MS / 1000}s.${tail()}`)
  })()

  try {
    await Promise.race([waitHealthy, exited])
  } catch (err) {
    healthCancelled = true // o loop de health não deve continuar em segundo plano
    await stopServer(proc)
    throw err
  }
  log(`servidor pronto em ${baseUrl}`)
  return { proc, baseUrl, auth }
}

let currentProc
let currentAbort

async function runScenario(scenario) {
  log(`=== cenário ${scenario.name} ===`)
  const workDir = prepareWorkDir()
  const { proc, baseUrl, auth } = await startServer(workDir, scenario.configContent)
  currentProc = proc

  const client = createOpencodeClient({ baseUrl, headers: { Authorization: auth } })
  const query = { directory: workDir }

  // Estado visto nos eventos já convertidos por src/core/events.ts.
  let sessionID
  const roles = new Map() // messageID -> role, para descartar parts do utilizador (como na bridge)
  const toolParts = new Map() // partID -> nome da tool (UiPart.type === "tool")
  const replied = new Set() // permissionIDs já respondidos, para não responder duas vezes
  const permissionAsked = new Set() // IDs com permission.updated/permission.asked nesta sessão
  const permissionAnswered = new Set() // permissionIDs respondidos com "once" sem erro
  const permissionReplied = new Map() // permissionID/requestID -> response/reply, de permission.replied
  const seenEventTypes = new Set() // tipos de evento já anunciados no log (diagnóstico)
  let eventError

  let settleIdle
  let rejectIdle
  const idlePromise = new Promise((resolve, reject) => {
    settleIdle = resolve
    rejectIdle = reject
  })
  idlePromise.catch(() => undefined) // é aguardado depois do prompt; evitar rejeição não tratada até lá
  const fail = (err) => {
    rejectIdle(err instanceof Error ? err : new Error(String(err)))
  }

  // transport "updated": endpoint v1 do SDK. transport "asked": endpoint atual
  // POST /permission/{requestID}/reply {reply} (confirmado nos tipos do pacote).
  async function replyPermission(request, transport = "updated") {
    if (replied.has(request.id)) return
    replied.add(request.id)
    log(`permissão ${request.type} (${request.id}): ${request.detail ?? request.title} -> once`)
    if (transport === "asked") {
      const url = `${baseUrl}/permission/${encodeURIComponent(request.id)}/reply?directory=${encodeURIComponent(workDir)}`
      const res = await fetch(url, {
        method: "POST",
        headers: { Authorization: auth, "Content-Type": "application/json" },
        body: JSON.stringify({ reply: "once" }),
      })
      if (!res.ok) {
        throw new Error(
          `Não foi possível responder à permissão (HTTP ${res.status}): ${truncate(await res.text().catch(() => ""), 200)}`,
        )
      }
    } else {
      const res = await client.postSessionIdPermissionsPermissionId({
        path: { id: request.sessionID, permissionID: request.id },
        query,
        body: { response: "once" },
      })
      if (res.error) throw new Error(`Não foi possível responder à permissão: ${errText(res.error)}`)
    }
    permissionAnswered.add(request.id)
    log(`permissão ${request.id} aceite com once`)
  }

  // Liga ao SSE antes do prompt, para não perder permission.updated nem session.idle.
  const abortCtl = new AbortController()
  currentAbort = abortCtl
  const { stream } = await client.event.subscribe({
    query,
    signal: abortCtl.signal,
    sseMaxRetryAttempts: 1,
    onSseError: (e) => log(`SSE: ${errText(e)}`),
  })
  const eventsDone = (async () => {
    for await (const ev of stream) {
      try {
        if (!seenEventTypes.has(ev.type)) {
          seenEventTypes.add(ev.type)
          log(`evento: ${ev.type}`)
        }
        // Eventos de permissão com outro nome não cairiam em nenhum `case`:
        // mostrar as properties ajuda a perceber a forma/como responder.
        if (
          ev.type.includes("permission") &&
          ev.type !== "permission.updated" &&
          ev.type !== "permission.replied" &&
          !seenEventTypes.has(`${ev.type}#detail`)
        ) {
          seenEventTypes.add(`${ev.type}#detail`)
          log(`detalhe ${ev.type}: ${truncate(safeJson(ev.properties), 500)}`)
        }
        switch (ev.type) {
          case "message.updated": {
            const info = ev.properties.info
            roles.set(info.id, info.role)
            if (info.role === "assistant" && info.error) {
              eventError ??= errText(info.error)
              log(`erro na mensagem do assistente: ${eventError}`)
            }
            break
          }
          case "message.part.updated": {
            const { part, delta } = ev.properties
            if (roles.get(part.messageID) === "user") break // parts do utilizador voltam pelo SSE: descartar
            const ui = toUiPart(part, delta)
            if (ui && ui !== "delta" && ui.type === "tool") {
              if (!toolParts.has(ui.id)) log(`tool: ${ui.tool} (${ui.status})${ui.title ? ` — ${ui.title}` : ""}`)
              toolParts.set(ui.id, ui.tool)
            }
            break
          }
          case "permission.updated": {
            // Aprovamos tudo o que chegar, mas só as permissões desta sessão.
            const request = toPermissionRequest(ev.properties)
            const ours = !sessionID || ev.properties.sessionID === sessionID
            if (ours && sessionID) permissionAsked.add(request.id)
            if (ours) {
              log(`permission.updated: ${request.type} (${request.id}) — ${request.detail ?? request.title}`)
              await replyPermission(request).catch((e) => fail(e))
            }
            break
          }
          case "permission.asked": {
            // Forma do binário instalado: {id, sessionID, permission, patterns, metadata, always, tool?}.
            // A conversão é a da extensão (T07): toPermissionRequestAny produz o PermissionRequest.
            const p = ev.properties
            const request = toPermissionRequestAny(p)
            const ours = !sessionID || request.sessionID === sessionID
            if (ours && sessionID) permissionAsked.add(request.id)
            if (ours) {
              log(`permission.asked: ${request.type} (${request.id}) — ${request.detail ?? request.title}`)
              await replyPermission(request, "asked").catch((e) => fail(e))
            }
            break
          }
          case "permission.replied": {
            const p = ev.properties
            const replied = normalizePermissionReplied(p)
            if (replied.sessionID === sessionID) {
              const response = p.response ?? p.reply
              if (replied.permissionID) {
                permissionReplied.set(replied.permissionID, response)
                log(`permission.replied: ${replied.permissionID} (${response})`)
              }
            }
            break
          }
          case "session.idle":
            if (ev.properties.sessionID === sessionID) {
              log("session.idle recebido")
              settleIdle()
            }
            break
          case "session.error": {
            const msg = errText(ev.properties.error)
            eventError ??= msg
            log(`session.error: ${msg}`)
            fail(new Error(`session.error: ${msg}`))
            break
          }
          case "session.status": {
            const st = ev.properties.status
            if (st.type === "retry") log(`a repetir (tentativa ${st.attempt}): ${st.message}`)
            break
          }
          default:
            break // message.part.delta e outros: não interessam à verificação
        }
      } catch (e) {
        if (!abortCtl.signal.aborted) log(`a tratar evento ${ev.type}: ${errText(e)}`)
      }
    }
  })()
  eventsDone.catch((e) => {
    if (!abortCtl.signal.aborted) fail(e)
  })

  try {
    const created = await client.session.create({ body: { title: scenario.title }, query })
    if (created.error || !created.data) {
      throw new Error(`Não foi possível criar a sessão: ${errText(created.error)}`)
    }
    sessionID = created.data.id
    log(`sessão criada: ${sessionID}`)

    const { providerID, modelID } = parseModelID(MODEL, "opencode-go")
    log(`a enviar prompt com ${providerID}/${modelID} (agente ${AGENT}): ${PROMPT}`)
    const sent = await client.session.promptAsync({
      path: { id: sessionID },
      query,
      body: {
        model: { providerID, modelID },
        agent: AGENT,
        parts: [{ type: "text", text: PROMPT }],
      },
    })
    if (sent.error) throw new Error(`Não foi possível enviar a mensagem: ${errText(sent.error)}`)

    log(`a aguardar session.idle (timeout ${TIMEOUT_MS / 1000}s)…`)
    let timer
    try {
      await Promise.race([
        idlePromise,
        new Promise((_, reject) => {
          timer = setTimeout(
            () => reject(new Error(`session.idle não chegou em ${TIMEOUT_MS / 1000}s.`)),
            TIMEOUT_MS,
          )
        }),
      ])
    } finally {
      clearTimeout(timer)
    }
  } finally {
    abortCtl.abort()
    await Promise.race([eventsDone.catch(() => undefined), sleep(3000)])
  }

  // Verificação (passo 5 do plano).
  const problems = []
  if (eventError) problems.push(`erro durante a sessão: ${eventError}`)

  const helloPath = path.join(workDir, "hello.txt")
  let content
  if (!fs.existsSync(helloPath)) {
    problems.push(`hello.txt não existe em ${workDir}`)
  } else {
    content = fs.readFileSync(helloPath, "utf8")
    const normalized = content.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase()
    if (!normalized.includes("ola")) problems.push(`hello.txt não contém "ola": ${JSON.stringify(content.slice(0, 200))}`)
  }

  if (toolParts.size === 0) problems.push("nenhuma part tool observada nos eventos convertidos")

  if (scenario.requirePermission) {
    if (permissionAsked.size === 0) {
      problems.push(
        "nenhum permission.updated/permission.asked observado: a config com edit/bash \"ask\" não fez efeito (OPENCODE_CONFIG_CONTENT)?",
      )
    }
    if (permissionAnswered.size === 0) {
      problems.push("nenhuma permissão foi respondida com \"once\" com sucesso")
    }
    if (permissionReplied.size === 0) {
      problems.push("nenhum permission.replied observado para esta sessão")
    } else if (![...permissionReplied.keys()].some((id) => permissionAnswered.has(id))) {
      problems.push("permission.replied não corresponde a nenhuma permissão respondida com \"once\"")
    }
  }

  if (problems.length) throw new Error(problems.join("\n  - "))

  log(`hello.txt existe com o texto esperado: ${JSON.stringify(content.trim().slice(0, 200))}`)
  log(`${toolParts.size} part(s) tool observada(s): ${[...new Set(toolParts.values())].join(", ")}`)
  if (scenario.requirePermission) {
    log(
      `permissões: ${permissionAsked.size} pedido(s) (permission.updated/asked), ${permissionAnswered.size} respondida(s) com once, ${permissionReplied.size} permission.replied (${[...permissionReplied.entries()].map(([id, r]) => `${id}=${r}`).join(", ")})`,
    )
  }
  log(`PASS — cenário ${scenario.name} · pasta de trabalho em ${workDir}`)

  // Parar já no sucesso: o cenário seguinte (se houver) volta a usar a mesma
  // porta. Em erro, quem pára é o `finally` no fim do ficheiro.
  await stopServer(proc)
  if (currentProc === proc) currentProc = undefined
  await waitForPortFree(PORT)
}

// Sem isto, Ctrl+C deixaria o `opencode serve` órfão a correr na porta.
for (const [signal, code] of [
  ["SIGINT", 130],
  ["SIGTERM", 143],
]) {
  process.once(signal, () => {
    log(`${signal} recebido: a parar o servidor…`)
    currentAbort?.abort()
    void stopServer(currentProc).finally(() => process.exit(code))
  })
}

const SCENARIOS = [
  { name: "base (T06)", title: "e2e smoke (T06)", requirePermission: false },
  {
    name: "permissões (T06b)",
    title: "e2e permissions (T06b)",
    requirePermission: true,
    configContent: PERMISSIONS_CONFIG_CONTENT,
  },
]

try {
  const args = process.argv.slice(2)
  const unknown = args.filter((a) => a !== "--permissions")
  if (unknown.length) {
    throw new Error(
      `argumento(s) desconhecido(s): ${unknown.join(", ")} — uso: node test/e2e/server-smoke.mjs [--permissions]`,
    )
  }
  const scenarios = args.includes("--permissions") ? SCENARIOS.filter((s) => s.requirePermission) : SCENARIOS
  for (const scenario of scenarios) await runScenario(scenario)
  log(`PASS — ${scenarios.length} cenário(s) concluído(s)`)
} catch (err) {
  console.error(`[e2e] FAIL: ${errText(err)}`)
  process.exitCode = 1
} finally {
  await stopServer(currentProc)
}



