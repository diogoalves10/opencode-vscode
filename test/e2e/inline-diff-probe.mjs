/**
 * Sonda T37 (diffs inline no chat): corre o OpenCode real (`opencode serve`,
 * binário 1.19.6) numa pasta temporária FORA de qualquer repositório git
 * (guarda T06c/`assertNotInsideGitRepo`, copiada do server-smoke) com um
 * `git init`+commit próprio só nessa pasta — sem raiz git o projecto é
 * "global" e o snapshot/`session.diff` não existe (descoberto no cenário
 * diff do T20). Pede ao modelo de `OPENCODE_E2E_MODEL` (agente `build`) para
 * usar explicitamente a tool `write` (criar um ficheiro) e a tool `edit`
 * (mudar uma linha de um ficheiro existente), e regista a forma REAL das
 * parts dessas tools no histórico: `state.metadata` (chaves e JSON
 * truncado), `state.input`, `output`/`title`, a `metadata` da própria part,
 * parts `patch`, as fontes `session.diff` (endpoint e `summary.diffs`) e
 * que tools de edição a lista real do modelo oferece (`tool.ids`/
 * `tool.list`, T39). Não faz parte de `npm test`: custa pedidos ao modelo.
 *
 * Variáveis: OPENCODE_E2E_MODEL (obrigatória, formato `provider/modelo` —
 * sem ela a sonda falha de imediato com um erro em pt-PT, P02),
 * OPENCODE_BIN, OPENCODE_E2E_PORT (4099), OPENCODE_E2E_TIMEOUT_MS (240000).
 * Sai com 0 se pelo menos uma part de tool de edição foi observada.
 */
import { execFile, execFileSync, spawn } from "node:child_process"
import { randomBytes } from "node:crypto"
import * as fs from "node:fs"
import * as net from "node:net"
import * as os from "node:os"
import * as path from "node:path"
import { createOpencodeClient } from "@opencode-ai/sdk"

const HOST = "127.0.0.1"
const PORT = Number(process.env.OPENCODE_E2E_PORT || 4099)
const TIMEOUT_MS = Number(process.env.OPENCODE_E2E_TIMEOUT_MS || 240_000)
const MODEL = (process.env.OPENCODE_E2E_MODEL || "").trim()
if (!MODEL) {
  console.error(
    "[probe] Falta o modelo da sonda: define OPENCODE_E2E_MODEL no formato provider/modelo " +
      "(ex.: opencode-go/minimax-m4). Sem essa variável a sonda não sabe que provider/modelo usar.",
  )
  process.exit(1)
}
const BINARY = process.env.OPENCODE_BIN || "opencode"
const workRoot = path.join(os.tmpdir(), "opencode-vscode-e2e")

function log(msg) {
  console.log(`[probe] ${msg}`)
}
function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms))
}
function trunc(v, n) {
  const s = typeof v === "string" ? v : JSON.stringify(v) ?? ""
  return s.length > n ? s.slice(0, n) + `…(${s.length} chars)` : s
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
    return
  }
  throw new Error(`A pasta de trabalho está dentro de um repositório git (${toplevel}): ${workDir}`)
}

function resolveBinary(binary) {
  if (process.platform !== "win32") return binary
  let found = binary
  if (!/[\\/]/.test(binary)) {
    try {
      const out = execFileSync("where.exe", [binary], { encoding: "utf8", windowsHide: true })
      const hits = out.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)
      found =
        hits.find((h) => /\.exe$/i.test(h)) ??
        hits.find((h) => /\.(cmd|bat)$/i.test(h)) ??
        hits[0] ??
        binary
      // Shim do npm sem extensão: preferir o .exe irmão quando existir.
      if (!/\.[a-z0-9]+$/i.test(found) && fs.existsSync(`${found}.exe`)) found = `${found}.exe`
    } catch {
      return binary
    }
  }
  if (/\.exe$/i.test(found)) {
    const real = path.join(path.dirname(found), "node_modules", "opencode-ai", "bin", "opencode.exe")
    return fs.existsSync(real) ? real : found
  }
  return found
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
  return new Promise((resolve) => {
    execFile("taskkill", ["/pid", String(pid), "/T", "/F"], { windowsHide: true }, (err) => {
      if (err) proc.kill()
      resolve()
    })
  })
}

async function stopServer(proc) {
  if (!proc || proc.exitCode !== null || proc.pid === undefined) return
  const done = new Promise((resolve) => {
    proc.once("exit", () => resolve())
    setTimeout(resolve, 5000)
  })
  try {
    await killTree(proc.pid, proc)
    await done
  } catch {
    // best-effort
  }
}

async function main() {
  if (await portInUse(PORT)) throw new Error(`Porta ${PORT} em uso; define OPENCODE_E2E_PORT.`)
  fs.mkdirSync(workRoot, { recursive: true })
  const stamp = new Date().toISOString().replace(/[:.]/g, "-")
  const workDir = path.join(workRoot, `inline-diff-${stamp}`)
  fs.mkdirSync(workDir, { recursive: true })
  assertNotInsideGitRepo(workDir)
  const seed = "linha-um\nlinha-dois\nlinha-tres\nlinha-quatro\nlinha-cinco\nlinha-seis\nlinha-sete\nlinha-oito\n"
  fs.writeFileSync(path.join(workDir, "existente.txt"), seed, "utf8")
  execFileSync("git", ["init"], { cwd: workDir, windowsHide: true, stdio: "ignore" })
  execFileSync("git", ["add", "-A"], { cwd: workDir, windowsHide: true, stdio: "ignore" })
  execFileSync(
    "git",
    ["-c", "user.email=e2e@opencode-vscode.local", "-c", "user.name=e2e", "-c", "commit.gpgsign=false", "commit", "-m", "seed"],
    { cwd: workDir, windowsHide: true, stdio: "ignore" },
  )
  log(`pasta de trabalho ${workDir}`)

  const password = randomBytes(24).toString("base64url")
  const baseUrl = `http://${HOST}:${PORT}`
  const auth = "Basic " + Buffer.from(`opencode:${password}`).toString("base64")
  const resolved = resolveBinary(BINARY)
  const useShell = process.platform === "win32" && /\.(cmd|bat)$/i.test(resolved)
  const proc = spawn(useShell ? `"${resolved}"` : resolved, ["serve", "--port", String(PORT), "--hostname", HOST], {
    cwd: workDir,
    env: { ...process.env, OPENCODE_SERVER_PASSWORD: password },
    windowsHide: true,
    shell: useShell,
  })
  let procExit = false
  let spawnError
  proc.once("error", (err) => {
    spawnError = err
    log(`erro ao arrancar o servidor: ${err.message}`)
  })
  proc.once("exit", (code) => {
    procExit = true
    log(`servidor terminou (código ${code})`)
  })
  try {
    const deadline = Date.now() + 30_000
    let healthy = false
    while (Date.now() < deadline && !healthy) {
      try {
        const res = await fetch(`${baseUrl}/global/health`, { headers: { Authorization: auth }, signal: AbortSignal.timeout(2000) })
        healthy = res.ok
        if (res.ok) log(`health: ${trunc(await res.text(), 300)}`)
      } catch {
        await sleep(300)
      }
    }
    if (!healthy)
      throw new Error(`servidor não respondeu em /global/health${spawnError ? ` (spawn: ${spawnError.message}; binário: ${resolved})` : ""}`)

    const client = createOpencodeClient({ baseUrl, headers: { Authorization: auth } })
    const query = { directory: workDir }

    try {
      const ids = await client.tool.ids({ query })
      log(`tool.ids: ${ids.error ? "erro" : trunc(ids.data, 500)}`)
    } catch (e) {
      log(`tool.ids falhou: ${e.message}`)
    }
    const slash = MODEL.indexOf("/")
    const providerID = slash > 0 ? MODEL.slice(0, slash) : "opencode-go"
    const modelID = slash > 0 ? MODEL.slice(slash + 1) : MODEL
    try {
      const list = await client.tool.list({ query: { ...query, provider: providerID, model: modelID } })
      const names = !list.error && list.data ? list.data.map((t) => t.id) : []
      log(`tool.list (${MODEL}): ${list.error ? "erro" : names.join(", ")}`)
    } catch (e) {
      log(`tool.list falhou: ${e.message}`)
    }

    const created = await client.session.create({ body: { title: "sonda T37" }, query })
    if (created.error || !created.data) throw new Error("não criou sessão")
    const sessionID = created.data.id
    log(`sessão ${sessionID}`)

    const abortCtl = new AbortController()
    const { stream } = await client.event.subscribe({ query, signal: abortCtl.signal, sseMaxRetryAttempts: 1 })
    let resolveIdle
    const idleP = new Promise((r) => (resolveIdle = r))
    const replied = new Set()
    const eventsDone = (async () => {
      for await (const ev of stream) {
        if (ev.type === "session.idle" && ev.properties.sessionID === sessionID) resolveIdle()
        if (ev.type === "permission.asked") {
          const p = ev.properties
          if (!replied.has(p.id)) {
            replied.add(p.id)
            log(`permission.asked ${p.id}: aprovar once`)
            const res = await fetch(`${baseUrl}/permission/${encodeURIComponent(p.id)}/reply?directory=${encodeURIComponent(workDir)}`, {
              method: "POST",
              headers: { Authorization: auth, "Content-Type": "application/json" },
              body: JSON.stringify({ reply: "once" }),
            }).catch((e) => ({ ok: false, status: String(e) }))
            log(`resposta à permissão: HTTP ${res.status}`)
          }
        } else if (ev.type === "permission.updated") {
          const p = ev.properties
          if (!replied.has(p.id)) {
            replied.add(p.id)
            log(`permission.updated ${p.id}: aprovar once`)
            await client
              .postSessionIdPermissionsPermissionId({ path: { id: p.sessionID, permissionID: p.id }, query, body: { response: "once" } })
              .catch(() => undefined)
          }
        }
      }
    })()
    eventsDone.catch(() => undefined)

    const prompt =
      "Faz exatamente duas alterações, pela ordem indicada, e mais nada:\n" +
      "1) Usa a ferramenta write para criar o ficheiro novo.txt com o texto: ficheiro novo da sonda\n" +
      "2) Usa a ferramenta edit para mudar a linha 'linha-tres' do ficheiro existente.txt para 'linha-TRES-editada'.\n" +
      "Não uses bash nem outras ferramentas para estas alterações."
    log(`prompt: ${providerID}/${modelID} agente build`)
    const sent = await client.session.promptAsync({
      path: { id: sessionID },
      query,
      body: { model: { providerID, modelID }, agent: "build", parts: [{ type: "text", text: prompt }] },
    })
    if (sent.error) throw new Error("promptAsync falhou")
    await Promise.race([idleP, sleep(TIMEOUT_MS).then(() => { throw new Error(`timeout ${TIMEOUT_MS}ms sem session.idle`) })])
    log("session.idle recebido")
    abortCtl.abort()

    const msgs = await client.session.messages({ path: { id: sessionID }, query })
    if (msgs.error || !msgs.data) throw new Error("session.messages falhou")
    const EDIT_TOOLS = new Set(["edit", "write", "patch", "apply_patch", "applypatch", "multiedit"])
    let editParts = 0
    for (const m of msgs.data) {
      for (const p of m.parts ?? []) {
        if (p.type === "patch") log(`PART patch: ${trunc(p, 800)}`)
        if (p.type !== "tool") continue
        const st = p.state ?? {}
        const isEdit = EDIT_TOOLS.has(p.tool)
        if (isEdit) editParts++
        log(`--- PART tool=${p.tool} status=${st.status} id=${p.id}`)
        log(`  state keys: ${Object.keys(st).join(", ")}`)
        if (st.title !== undefined) log(`  title: ${trunc(st.title, 300)}`)
        if (st.input !== undefined) log(`  input: ${trunc(st.input, 600)}`)
        if (st.output !== undefined) log(`  output: ${trunc(st.output, 800)}`)
        if (st.error !== undefined) log(`  error: ${trunc(st.error, 300)}`)
        const metaKeys = st.metadata && typeof st.metadata === "object" ? Object.keys(st.metadata).join(", ") : String(st.metadata)
        log(`  state.metadata keys: ${metaKeys || "(vazio)"}`)
        if (st.metadata !== undefined) log(`  state.metadata: ${trunc(st.metadata, 1500)}`)
        const partKeys = p.metadata && typeof p.metadata === "object" ? Object.keys(p.metadata).join(", ") : String(p.metadata)
        log(`  part.metadata keys: ${partKeys || "(vazio)"}`)
        if (p.metadata !== undefined) log(`  part.metadata: ${trunc(p.metadata, 800)}`)
      }
    }
    const resumo = await client.session.get({ path: { id: sessionID }, query }).catch(() => undefined)
    log(`session.summary: ${trunc(resumo?.data?.summary ?? null, 800)}`)
    const diffRes = await client.session.diff({ path: { id: sessionID }, query })
    log(`session.diff (sem messageID): ${diffRes.error ? "erro" : trunc(diffRes.data, 1200)}`)
    for (const m of msgs.data) {
      const diffs = m.info?.summary?.diffs
      if (Array.isArray(diffs) && diffs.length) log(`summary.diffs (${m.info.role} ${m.info.id}): ${trunc(diffs, 1200)}`)
    }
    log(`existente.txt depois: ${trunc(fs.readFileSync(path.join(workDir, "existente.txt"), "utf8"), 300)}`)
    const novoExists = fs.existsSync(path.join(workDir, "novo.txt"))
    log(`novo.txt existe: ${novoExists}${novoExists ? " conteúdo: " + trunc(fs.readFileSync(path.join(workDir, "novo.txt"), "utf8"), 200) : ""}`)
    log(`PROBE_DONE editParts=${editParts}`)
    if (editParts === 0) process.exitCode = 1
    if (procExit) process.exitCode = 1
  } finally {
    await stopServer(proc)
  }
}

main().catch((e) => {
  console.error(`[probe] ERRO: ${e.message}`)
  process.exitCode = 1
})
