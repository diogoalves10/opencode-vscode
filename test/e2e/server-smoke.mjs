/**
 * Teste e2e (T06): sobe o OpenCode de verdade (`opencode serve`) sobre uma
 * cópia da fixture, pede a `gateway/muse-ember` (agente `build`) para criar
 * `hello.txt`, aprova as permissões com `once` e verifica no fim que o
 * ficheiro existe e que houve pelo menos uma part `tool`.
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
import * as path from "node:path"
import { fileURLToPath } from "node:url"
import { createOpencodeClient } from "@opencode-ai/sdk"
import { errText, toPermissionRequest, toUiPart } from "../../src/core/events.ts"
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

const here = path.dirname(fileURLToPath(import.meta.url))
const fixtureDir = path.join(here, "fixture")
const workRoot = path.join(here, ".work")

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
  fs.cpSync(fixtureDir, workDir, { recursive: true })
  log(`fixture copiada para ${workDir}`)
  return workDir
}

/** Arranca `opencode serve` na pasta dada e resolve quando /global/health responde (como src/server.ts). */
async function startServer(workDir) {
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
    env: { ...process.env, OPENCODE_SERVER_PASSWORD: password },
    windowsHide: true,
    shell: useShell,
  })
  log(`a arrancar: ${resolved} serve --port ${PORT} (cwd: ${workDir})`)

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

async function run() {
  const workDir = prepareWorkDir()
  const { proc, baseUrl, auth } = await startServer(workDir)
  currentProc = proc

  const client = createOpencodeClient({ baseUrl, headers: { Authorization: auth } })
  const query = { directory: workDir }

  // Estado visto nos eventos já convertidos por src/core/events.ts.
  let sessionID
  const roles = new Map() // messageID -> role, para descartar parts do utilizador (como na bridge)
  const toolParts = new Map() // partID -> nome da tool (UiPart.type === "tool")
  const replied = new Set() // permissionIDs já respondidos, para não responder duas vezes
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

  async function replyPermission(request) {
    if (replied.has(request.id)) return
    replied.add(request.id)
    log(`permissão ${request.type} (${request.id}): ${request.detail ?? request.title} -> once`)
    const res = await client.postSessionIdPermissionsPermissionId({
      path: { id: request.sessionID, permissionID: request.id },
      query,
      body: { response: "once" },
    })
    if (res.error) throw new Error(`Não foi possível responder à permissão: ${errText(res.error)}`)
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
          case "permission.updated":
            // Aprovamos tudo o que chegar, mas só as permissões desta sessão.
            if (!sessionID || ev.properties.sessionID === sessionID) {
              await replyPermission(toPermissionRequest(ev.properties)).catch((e) => fail(e))
            }
            break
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
    const created = await client.session.create({ body: { title: "e2e smoke (T06)" }, query })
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
  if (problems.length) throw new Error(problems.join("\n  - "))

  log(`hello.txt existe com o texto esperado: ${JSON.stringify(content.trim().slice(0, 200))}`)
  log(`${toolParts.size} part(s) tool observada(s): ${[...new Set(toolParts.values())].join(", ")}`)
  log(`PASS — pasta de trabalho em ${workDir}`)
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

try {
  await run()
} catch (err) {
  console.error(`[e2e] FAIL: ${errText(err)}`)
  process.exitCode = 1
} finally {
  await stopServer(currentProc)
}



