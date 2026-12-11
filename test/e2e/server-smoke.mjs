/**
 * Teste e2e (T06/T06b): sobe o OpenCode de verdade (`opencode serve`) sobre
 * uma cópia da fixture, pede ao modelo de `OPENCODE_E2E_MODEL` (agente
 * `build`) para criar `hello.txt`, aprova as permissões com `once` e
 * verifica no fim que o ficheiro existe e que houve pelo menos uma
 * part `tool`. Sem `OPENCODE_E2E_MODEL` (formato `provider/modelo`) os
 * cenários que enviam prompts falham de imediato com uma mensagem em
 * pt-PT a pedir a variável (P02); o cenário `--tools` não envia prompts
 * e corre sem modelo.
 *
 * Oito cenários sequenciais, cada um com servidor, sessão e pasta de
 * trabalho própria (o servidor de um cenário é parado antes do seguinte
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
 *      servidor não pediu permissões;
 *   3. acceptEdits (T14) — mesma config `edit`/`bash` a `"ask"` do T06b, mas
 *      as respostas vêm da regra da extensão, `autoReply("acceptEdits", type)`
 *      de `src/core/permissions.ts`: o pedido `edit` é respondido com
 *      `"always"` pela regra; um pedido `bash` (se chegar) NÃO é auto-aprovado
 *      pela regra — o e2e regista isso e responde `"reject"`; no fim, `a.txt`
 *      tem de existir;
 *   4. slash (T11) — exercita no servidor real os endpoints dos slash
 *      commands da bridge, com os mesmos argumentos de `src/opencodeClient.ts`
 *      e a conversão de `src/core/slash.ts`, numa sessão nova com
 *      modelo de `OPENCODE_E2E_MODEL`: a) `GET /command` sem erro; b) dois prompts
 *      ("Responde só: um"/"dois"), cada um até `session.idle`, verificando
 *      (T17) que o `message.updated` com `role === "user"` chega DEPOIS do
 *      prompt já com o id real (`msg_…`) — é esse id, capturado ao vivo e
 *      não lido do histórico, que os passos c)/d) usam); c) `/undo`
 *      (`session.revert` desse id capturado ao vivo; `session.get`
 *      mostra `revert.messageID` e o histórico cortado com `sliceBeforeRevert`
 *      tem 1 só mensagem do utilizador); d) `/redo` (`session.unrevert`; o
 *      revert desaparece e a mensagem volta ao histórico cortado); e) `/compact` (`session.summarize` com o modelo
 *      em uso, até idle, sem erro); f) `/init` (`session.init` com
 *      `messageID = toServerMessageID(randomUUID())`, como o chatView —
 *      um UUID puro é rejeitado pelo servidor; cria o `AGENTS.md`);
 *   5. subagentes (T16) — prompt que manda usar obrigatoriamente a tool
 *      `task` para delegar a leitura do `README.md` num subagente; no fim
 *      exige uma part `task` na sessão pai, pelo menos uma sessão filha em
 *      `session.children` e um snapshot do `SubagentTracker` da extensão
 *      (`src/core/subagents.ts`, alimentado como na bridge) com título,
 *      estado `completed` e >= 1 tool usada pela filha. Neste cenário
 *      aprovam-se também as permissões que a filha pedir;
 *   6. diff (T20) — prompt que cria `diff-novo.txt` e acrescenta uma linha
 *      ao `README.md` da fixture. Confirma no servidor real a forma de
 *      `session.diff` descoberta para a 1.19.6: evento e endpoint sem
 *      `messageID` vazios; os dados úteis `{file, patch, additions,
 *      deletions, status}` (patch unificado, sem `before`/`after`) vêm dos
 *      resumos das mensagens do utilizador (`summary.diffs`, o mesmo que
 *      `session.diff?messageID=…` devolve) — as mesmas fontes que a bridge
 *      usa em `getDiff`. Valida que o agregado traz os dois ficheiros, que
 *      `reverseApply(conteúdo atual, patch)` devolve exactamente o original
 *      da fixture para o README editado e `""` para o criado, a conversão e
 *      o `WorkingSet` de `src/core/diff.ts`, e simula o "Desfazer" da
 *      extensão (repor o antes reconstruído / apagar o criado) — nunca
 *      `session.revert`. Desde a T37 valida ainda os diffs inline por
 *      tool: as parts `edit`/`write` concluídas do histórico, convertidas
 *      com o `toUiPart` da extensão, têm de trazer `UiFileDiff` do
 *      `state.metadata` real (edit: `filediff`/`diff`; write de ficheiro
 *      novo: síntese do núcleo), com patch unificado analisável e
 *      contagens a bater com as linhas do patch (basta ≥1 part dessas;
 *      o prompt nomeia as ferramentas para o modelo as usar);
 *   7. commit (T25) — gera a mensagem de commit a partir de um diff pequeno
 *      em stage (uma linha acrescentada ao `README.md`, `git add`), como a
 *      extensão: `pickCommitDiff` + `buildCommitPrompt` de
 *      `src/core/commit.ts` (diff dentro do prompt, agente `plan` — sem
 *      ferramentas que mexam em ficheiros — modelo
 *      `OPENCODE_E2E_COMMIT_MODEL` (senão `OPENCODE_E2E_MODEL`); o
 *      plano dizia `gateway/trivial`, mas o trivial é Go e está sem quota,
 *      por isso a extensão tem `opencodeChat.commitModel` próprio).
 *      Espera a resposta por polling ao histórico, limpa-a com
 *      `cleanCommitMessage`, apaga a sessão temporária no fim (sem
 *      verificar senão pela lista e por `session.get`) e confirma que o
 *      ficheiro ficou igual ao que estava em stage.
 *   8. tools (T39) — sonda no servidor real os dois endpoints do `/tools`:
 *      `tool.ids()` (`GET /experimental/tool/ids`) e `tool.list({provider,
 *      model})` (`GET /experimental/tool`) com o modelo do cenário; regista
 *      a forma real (contagens, chaves de cada item, uma amostra truncada,
 *      a forma de `parameters` da tool `bash`, as diferenças entre os ids
 *      e a lista, e o `config.permission` real (`config.get()`, com o
 *      `config.agent.<agente>.permission` de build/plan, mais as regras
 *      resolvidas de `app.agents` só em log)) e valida a conversão da
 *      extensão (`buildToolsList` de `src/core/toolsList.ts`, alimentada com
 *      essa config real) nos modos `acceptEdits`/`build` e `plan`/`plan`,
 *      conferindo cada efeito com `expectedToolEffect` — calculado aqui, da
 *      config crua, sem reutilizar o núcleo — e que a pseudo-tool interna
 *      `invalid` sai da lista e da contagem do cabeçalho. Sem config forçada
 *      o servidor real não traz `permission` (omissão confirmada: `allow`,
 *      excepto `edit` negada no agente plan). Não envia nenhum prompt
 *      (não custa pedidos ao modelo).
 * Cenário effort (T41): sonda no servidor real a variante de esforço —
 * lê `config.providers` e escolhe um modelo com `variants` (o provider de
 * `OPENCODE_E2E_MODEL` primeiro, senão o primeiro candidato;
 * `OPENCODE_E2E_EFFORT_MODEL` força um `provider/modelo`), envia um prompt
 * mínimo com `variant`
 * válida e regista o que as mensagens guardadas dizem dela; depois envia
 * uma variante inválida de propósito e regista a reacção do servidor.
 * Regista ainda, do `GET /doc`, se os esquemas de
 * `POST /session/{id}/message` e de `POST /session/{id}/command`
 * declaram `variant`. Dois prompts minúsculos, com o agente `plan`.
 * Pára no primeiro cenário que falhar. Sem argumentos corre os nove;
 * `--permissions` corre só o segundo, `--accept-edits` só o terceiro,
 * `--slash` só o quarto, `--subagents` só o quinto, `--diff` só o sexto,
 * `--commit` só o sétimo, `--tools` só o oitavo, `--effort` só o nono.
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
 * A conversão dos eventos usa `src/core/events.ts` (a mesma da extensão), o
 * cenário slash usa `src/core/slash.ts` e o acceptEdits usa a regra
 * `autoReply` de `src/core/permissions.ts`, importados diretamente: o Node 24
 * corre `.ts` sem compilar e esses módulos só têm imports de tipo; o cenário
 * tools importa ainda `buildToolsList` de `src/core/toolsList.ts`. O arranque
 * do servidor espelha
 * `src/server.ts` (binário real no Windows, Basic auth, `/global/health`,
 * matar a árvore de processos).
 *
 * Variáveis: OPENCODE_E2E_MODEL (obrigatória, formato `provider/modelo`,
 * ex.: `opencode-go/minimax-m4` — sem ela os cenários que enviam prompts
 * falham com um erro em pt-PT; o `--tools` corre sem ela),
 * OPENCODE_BIN (binário, opcional), OPENCODE_E2E_PORT (4097),
 * OPENCODE_E2E_AGENT (build),
 * OPENCODE_E2E_COMMIT_MODEL (modelo do cenário commit; por omissão
 * `OPENCODE_E2E_MODEL`),
 * OPENCODE_E2E_EFFORT_MODEL (força o modelo do cenário effort),
 * OPENCODE_E2E_GRAPHIFY (caminho do graphify.exe do cenário graph;
 * predefinido: a venv em ~/.graphify/venv), OPENCODE_E2E_TIMEOUT_MS (180000).
 */
import { execFile, execFileSync, spawn } from "node:child_process"
import { randomBytes, randomUUID } from "node:crypto"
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
import {
  mergeFileChanges,
  parseUnifiedPatch,
  restoreBefore,
  reverseApply,
  toFileChanges,
  undoActionFor,
  WorkingSet,
} from "../../src/core/diff.ts"
import { countPatchLines, isEditTool } from "../../src/core/inlineDiff.ts"
import {
  assistantTextFromHistory,
  buildCommitPrompt,
  cleanCommitMessage,
  pickCommitDiff,
} from "../../src/core/commit.ts"
import { parseModelID } from "../../src/core/model.ts"
import { autoReply } from "../../src/core/permissions.ts"
import {
  isTaskTool,
  SubagentTracker,
  taskChildSessionID,
  toUiSubagentTools,
} from "../../src/core/subagents.ts"
import {
  lastUserMessageID,
  sliceBeforeRevert,
  toProjectSlashCommands,
  toServerMessageID,
} from "../../src/core/slash.ts"
import { buildToolsList, toolsListHeader } from "../../src/core/toolsList.ts"
import {
  graphClusterArgs,
  graphEnv,
  graphExtractArgs,
  graphJsonPath,
  graphMcpConfig,
  graphifyMcpExe,
} from "../../src/core/graph.ts"

const HOST = "127.0.0.1"
const PORT = Number(process.env.OPENCODE_E2E_PORT || 4097)
const TIMEOUT_MS = Number(process.env.OPENCODE_E2E_TIMEOUT_MS || 180_000)
const HEALTH_TIMEOUT_MS = 30_000
const STDERR_LINES = 15
const MODEL = (process.env.OPENCODE_E2E_MODEL || "").trim()
/**
 * Modelo obrigatório por variável de ambiente (P02): sem modelo configurado
 * não há provider a usar — mensagem clara em pt-PT em vez de um alias
 * privado embutido no código. `OPENCODE_E2E_MODEL` (formato
 * `provider/modelo`) serve os cenários que enviam prompts; a resolução é
 * preguiçosa (`requiredModel` só é chamada quando o cenário precisa dela)
 * para o `--tools` continuar a correr sem modelo nenhum.
 */
function requiredModel(value, envName, hint) {
  const v = (value || "").trim()
  if (v) return v
  throw new Error(
    `Falta o modelo do teste e2e: define ${envName} no formato provider/modelo (ex.: ${hint}). ` +
      `Sem essa variável o teste não sabe que provider/modelo usar.`,
  )
}
// T25: o modelo da sessão temporária do commit, configurável como a
// definição `opencodeChat.commitModel` da extensão. Sem variável, o cenário
// commit usa OPENCODE_E2E_MODEL; sem nenhuma das duas falha com a mensagem
// acima (P02). O plano dizia `gateway/trivial`, mas o trivial é Go e está
// sem quota.
const COMMIT_MODEL = (process.env.OPENCODE_E2E_COMMIT_MODEL || "").trim() || MODEL
const COMMIT_STAGED_LINE = "Linha adicionada para a mensagem de commit do e2e."
const AGENT = process.env.OPENCODE_E2E_AGENT || "build"
const PROMPT = "Cria o ficheiro hello.txt com o texto ola"
const ACCEPT_EDITS_PROMPT = "Cria o ficheiro a.txt com o texto x e depois corre o comando: echo ok"
const DIFF_PROMPT =
  "Usa a ferramenta write para criar o ficheiro diff-novo.txt com o texto linha-nova e a ferramenta edit para acrescentar a linha linha-editada ao fim do ficheiro README.md. Não uses bash nem outras ferramentas para estas alterações. Não alteres mais nada."
const SUBAGENTS_PROMPT =
  "Usa obrigatoriamente a ferramenta task para delegar num subagente (subagent_type general) a tarefa de ler o ficheiro README.md da pasta atual com a ferramenta read e dizer o título que lá está escrito. Não cries nenhum ficheiro."
const BINARY = process.env.OPENCODE_BIN || "opencode"
// T45: o graphify da venv própria (o mesmo caminho predefinido da extensão).
const GRAPHIFY =
  process.env.OPENCODE_E2E_GRAPHIFY ||
  path.join(os.homedir(), ".graphify", "venv", "Scripts", process.platform === "win32" ? "graphify.exe" : "graphify")
// Confirmado no SDK 1.19.6: `OPENCODE_CONFIG_CONTENT` é a config em JSON que
// `dist/server.js` passa por env ao `opencode serve`, e `permission.edit`/
// `permission.bash` aceitam "ask" (tipo `Config` em `types.gen.d.ts`).
const PERMISSIONS_CONFIG_CONTENT = JSON.stringify({ permission: { edit: "ask", bash: "ask" } })

/**
 * Classificação esperada de uma tool (T39, revisão) calculada AQUI, a partir
 * da config CRUA que o servidor real devolveu (`config.get()`), de propósito
 * sem reutilizar `src/core/toolsList.ts`: se o núcleo ler mal a config,
 * mapear mal uma tool ou esconder mal a pseudo-tool `invalid`, a verificação
 * do cenário `--tools` apanha-o contra estes valores.
 * Regras (SDK v1 `Config.permission`): mapa tool -> chave `edit` (edit/write/
 * patch/apply_patch/multiedit), `bash`, `webfetch`, resto sem chave; o
 * `config.agent.<agente>.permission` do agente em uso ganha ao global;
 * valor inválido cai para o nível seguinte; sem valor, a omissão confirmada
 * no servidor real 1.19.6 (sonda `--tools`: `config.get()` sem `permission`,
 * agentes resolvidos com `*` = allow no build e edit = deny no plan, e o
 * cenário base a criar ficheiros sem pedidos) é `allow`, excepto a `edit`
 * no contexto plan, que é `deny`. Por cima: `ask` da chave `edit` em modo
 * `acceptEdits` é `auto`; mapa por comando da `bash` é `pattern`.
 */
function expectedToolEffect(name, mode, agent, config) {
  const normalized = typeof name === "string" ? name.trim().toLowerCase().replace(/[\s-]+/g, "_") : ""
  const editTools = new Set(["edit", "write", "patch", "apply_patch", "applypatch", "multiedit"])
  const key = editTools.has(normalized) ? "edit" : normalized === "bash" || normalized === "webfetch" ? normalized : undefined
  if (!key) return "free"
  const isPlan = agent === "plan" || mode === "plan"
  const lookupAgent = isPlan ? "plan" : agent
  const records = [config?.agent?.[lookupAgent]?.permission, config?.permission]
  for (const rec of records) {
    if (!rec || typeof rec !== "object" || Array.isArray(rec)) continue
    if (!Object.prototype.hasOwnProperty.call(rec, key)) continue
    const raw = rec[key]
    if (typeof raw === "string") {
      const v = raw.trim().toLowerCase()
      if (v === "allow") return "free"
      if (v === "deny") return "deny"
      if (v === "ask") return mode === "acceptEdits" && key === "edit" ? "auto" : "ask"
      continue
    }
    if (key === "bash" && raw && typeof raw === "object" && !Array.isArray(raw)) return "pattern"
  }
  return key === "edit" && isPlan ? "deny" : "free"
}

const here = path.dirname(fileURLToPath(import.meta.url))
const fixtureDir = path.join(here, "fixture")
// T06c: fora do repositório, sempre. Dentro do git o OpenCode usa a raiz do
// repo como projeto — ver a guarda em prepareWorkDir/assertNotInsideGitRepo.
const workRoot = path.join(os.tmpdir(), "opencode-vscode-e2e")

function log(msg) {
  console.log(`[e2e] ${msg}`)
}

/** A resposta do modelo diz o número `count` (como palavra isolada)? (cenário graph, T45) */
function resultsHasCount(text, count) {
  if (typeof count !== "number" || !Number.isFinite(count)) return false
  const escaped = String(count).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
  return new RegExp(`(?<![0-9])${escaped}(?![0-9])`).test(String(text ?? ""))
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
  // Um hello.txt/a.txt na fixture tornaria a verificação um falso positivo.
  for (const name of ["hello.txt", "a.txt", "diff-novo.txt"]) {
    if (fs.existsSync(path.join(fixtureDir, name))) {
      throw new Error(`A fixture não deve conter ${name}: é o agente que o tem de criar.`)
    }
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
  // O cenário graph (T45) não cria o hello.txt do cenário base: a sua
  // verificação é a sonda do grafo, não o ficheiro. Fica fora das
  // verificações genéricas de fim (hello.txt / parts tool).
  const skipGenericChecks = scenario.graph === true
  const workDir = prepareWorkDir()
  if (scenario.diff || scenario.commit) {
    // A pasta de trabalho está fora de qualquer repositório (T06c), mas o
    // snapshot/diff do OpenCode só existe para projectos com raiz git: fora
    // de um repo o projecto é "global" e o session.diff vem sempre vazio
    // (confirmado na 1.ª corrida deste cenário: evento e endpoint a []). Um
    // `git init` novo nesta pasta temporária (já fora do repo real e
    // verificada por prepareWorkDir) dá-lhe projecto próprio, como a pasta
    // aberta no VS Code do utilizador.
    execFileSync("git", ["init"], { cwd: workDir, windowsHide: true, stdio: "ignore" })
    execFileSync("git", ["add", "-A"], { cwd: workDir, windowsHide: true, stdio: "ignore" })
    execFileSync(
      "git",
      ["-c", "user.email=e2e@opencode-vscode.local", "-c", "user.name=e2e", "-c", "commit.gpgsign=false", "commit", "-m", "fixture"],
      { cwd: workDir, windowsHide: true, stdio: "ignore" },
    )
    log(`diff: repositório git criado na pasta temporária (${workDir}) para o snapshot existir`)
    if (scenario.commit) {
      // Diff pequeno em stage para a mensagem de commit (T25): uma linha
      // nova no README, só ela em stage — o cenário lê `git diff --cached`
      // como a extensão.
      fs.appendFileSync(path.join(workDir, "README.md"), `\n${COMMIT_STAGED_LINE}\n`, "utf8")
      execFileSync("git", ["add", "README.md"], { cwd: workDir, windowsHide: true, stdio: "ignore" })
      log(`commit: alteração em stage (${COMMIT_STAGED_LINE})`)
    }
  }
  if (scenario.graph) {
    // Grafo real na pasta de trabalho temporária (T45), exactamente como
    // a extensão o gera: dois ficheiros de código importados + a fixture,
    // extract --code-only + cluster-only com GRAPHIFY_BACKEND=none. O
    // servidor arranca depois, já com o graph.json presente.
    fs.writeFileSync(
      path.join(workDir, "a.ts"),
      "export function foo(x: number): number { return x + 1 }\n",
      "utf8",
    )
    fs.writeFileSync(
      path.join(workDir, "b.ts"),
      'import { foo } from "./a"\nexport const y = foo(2)\n',
      "utf8",
    )
    const runGraphify = (args, label) => {
      log(`graph: a correr ${GRAPHIFY} ${args.join(" ")} (cwd: ${workDir})`)
      try {
        execFileSync(GRAPHIFY, args, {
          cwd: workDir,
          encoding: "utf8",
          windowsHide: true,
          timeout: 180_000,
          env: graphEnv(process.env),
          stdio: ["ignore", "pipe", "pipe"],
        })
      } catch (err) {
        const tail = String(err.stderr || err.stdout || "").trim().split(/\r?\n/).filter(Boolean).pop() || ""
        throw new Error(
          `graph: ${label} falhou (código ${err.status ?? "?"}${err.code === "ENOENT" ? ", executável em falta" : ""}): ${tail}`,
        )
      }
    }
    runGraphify(graphExtractArgs(workDir), "extract")
    runGraphify(graphClusterArgs(workDir), "cluster-only")
    if (!fs.existsSync(graphJsonPath(workDir))) {
      throw new Error(`graph: extract/cluster-only não escreveram ${graphJsonPath(workDir)}`)
    }
    log(`graph: grafo construído em ${graphJsonPath(workDir)}`)
  }
  const configContent = scenario.configContent
    ? scenario.configContent
    : scenario.graph
      ? JSON.stringify(
          graphMcpConfig({
            workspace: workDir,
            hasGraph: fs.existsSync(graphJsonPath(workDir)),
            enabled: true,
            graphifyPath: GRAPHIFY,
          }),
        )
      : undefined
  if (scenario.graph) log(`graph: OPENCODE_CONFIG_CONTENT=${configContent}`)
  const { proc, baseUrl, auth } = await startServer(workDir, configContent)
  currentProc = proc

  const client = createOpencodeClient({ baseUrl, headers: { Authorization: auth } })
  const query = { directory: workDir }

  // Estado visto nos eventos já convertidos por src/core/events.ts.
  let sessionID
  let toolsResults // resultados da sonda tools (T39), para a verificação e o resumo
  let slashResults // resultados do cenário slash (T11), para a verificação e o resumo
  // Cenário diff (T20): entradas cruas dos eventos session.diff desta
  // sessão, por ordem, e o resultado validado no fim do prompt.
  const diffEvents = []
  const diffEventProps = []
  let diffResults
  // Cenário commit (T25): sessão temporária própria, resultado da geração e da limpeza.
  let commitResults
  let effortResults // resultados da sonda de effort (T41), para a verificação e o resumo
  let graphResults // resultados do cenário graph (T45), para a verificação e o resumo
  // Cenário subagentes (T16): o tracker da extensão, alimentado como na bridge.
  const subagents = new SubagentTracker()
  let taskPartID // part tool `task` da sessão pai, quando aparece
  let taskMetaLogged = false // diagnóstico uma vez dos metadados/input da task
  let subagentSnapshot // snapshot final do tracker, para a verificação e o resumo
  let subagentChildrenCount = 0 // nº de filhas que `session.children` devolveu
  const roles = new Map() // messageID -> role, para descartar parts do utilizador (como na bridge)
  // Checkpoint ao vivo (T17): ids reais das mensagens do utilizador desta
  // sessão, na ordem em que o `message.updated` (role "user") os anuncia —
  // a mesma primeira-vez-por-id que a bridge emite como `userMessage`.
  const liveUserMessages = []
  const seenLiveUserMessages = new Set()
  const toolParts = new Map() // partID -> nome da tool (UiPart.type === "tool")
  const replied = new Set() // permissionIDs já respondidos, para não responder duas vezes
  const permissionAsked = new Set() // IDs com permission.updated/permission.asked nesta sessão
  const permissionAnswered = new Set() // permissionIDs respondidos com "once" sem erro
  const permissionReplied = new Map() // permissionID/requestID -> response/reply, de permission.replied
  // Cenário acceptEdits (T14): o rasto da regra vs. do e2e, por pedido.
  const editAlwaysAnswered = new Set() // edit respondidos com "always" pela regra, sem erro
  const autoApprovedNonEdit = new Set() // tipos NÃO edit que a regra teria auto-aprovado (tem de ficar vazio)
  const bashNotAutoApproved = new Set() // bash em que autoReply deu undefined e o e2e respondeu "reject"
  const seenEventTypes = new Set() // tipos de evento já anunciados no log (diagnóstico)
  let eventError

  // Esperas por session.idle reutilizáveis (o cenário slash faz seis, uma por
  // ação): cada ação arma um waiter ANTES de despoletar a geração, para o
  // evento não escapar entre o pedido e a espera. Um `fail` rejeita os
  // waiters atuais e fica guardado para os seguintes.
  let idleWaiters = []
  let idleFailure
  function armIdle() {
    if (idleFailure) {
      const p = Promise.reject(idleFailure)
      p.catch(() => undefined)
      return p
    }
    let resolveWaiter
    let rejectWaiter
    const p = new Promise((resolve, reject) => {
      resolveWaiter = resolve
      rejectWaiter = reject
    })
    p.catch(() => undefined) // tratado ao aguardar; evita rejeição não tratada entretanto
    idleWaiters.push({ resolve: resolveWaiter, reject: rejectWaiter })
    return p
  }
  function settleIdle() {
    const waiters = idleWaiters
    idleWaiters = []
    for (const w of waiters) w.resolve()
  }
  const fail = (err) => {
    const e = err instanceof Error ? err : new Error(String(err))
    idleFailure ??= e
    const waiters = idleWaiters
    idleWaiters = []
    for (const w of waiters) w.reject(e)
  }
  async function awaitIdle(idleP, label, timeoutMs = TIMEOUT_MS) {
    let timer
    try {
      await Promise.race([
        idleP,
        new Promise((_, reject) => {
          timer = setTimeout(
            () => reject(new Error(`${label}: session.idle não chegou em ${timeoutMs / 1000}s.`)),
            timeoutMs,
          )
        }),
      ])
    } finally {
      clearTimeout(timer)
    }
    log(`${label}: idle recebido`)
  }
  // Para summarize/init, cujo endpoint pode responder já depois de a geração
  // acabar (o idle passou durante a chamada) ou nem emitir session.idle:
  // espera o evento OU o estado idle em session.status, o que chegar primeiro.
  async function waitSettled(idleP, label, timeoutMs = TIMEOUT_MS) {
    const viaEvent = idleP.then(() => "evento session.idle")
    const viaStatus = (async () => {
      await sleep(1000) // graça: dar tempo a que a geração arranque antes de ler o estado
      const deadline = Date.now() + timeoutMs
      while (Date.now() < deadline) {
        const res = await client.session.status({ query })
        if (!res.error && res.data) {
          const st = res.data[sessionID]
          if (!st || st.type === "idle") return "estado idle (session.status)"
        }
        await sleep(500)
      }
      throw new Error(`${label}: a sessão não chegou a idle em ${timeoutMs / 1000}s.`)
    })()
    const via = await Promise.race([viaEvent, viaStatus])
    log(`${label}: idle por ${via}`)
  }

  // transport "updated": endpoint v1 do SDK. transport "asked": endpoint atual
  // POST /permission/{requestID}/reply {reply} (confirmado nos tipos do pacote).
  // `response` é "once" nos cenários base/T06b; no acceptEdits (T14) vem da
  // regra ("always") ou é o "reject" registado do e2e para o que a regra não aprova.
  async function replyPermission(request, transport = "updated", response = "once") {
    if (replied.has(request.id)) return
    replied.add(request.id)
    log(`permissão ${request.type} (${request.id}): ${request.detail ?? request.title} -> ${response}`)
    if (transport === "asked") {
      const url = `${baseUrl}/permission/${encodeURIComponent(request.id)}/reply?directory=${encodeURIComponent(workDir)}`
      const res = await fetch(url, {
        method: "POST",
        headers: { Authorization: auth, "Content-Type": "application/json" },
        body: JSON.stringify({ reply: response }),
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
        body: { response },
      })
      if (res.error) throw new Error(`Não foi possível responder à permissão: ${errText(res.error)}`)
    }
    // permissionAnswered continua a significar "once" (verificação do T06b).
    if (response === "once") permissionAnswered.add(request.id)
    log(`permissão ${request.id} respondida com ${response}`)
  }

  /**
   * Cenário acceptEdits (T14): a resposta vem da regra da extensão,
   * `autoReply("acceptEdits", request.type)` de `src/core/permissions.ts`.
   * Regra `always` (só `edit`) → responde `always` e regista como auto-aprovado
   * pela regra. Regra `undefined` (o `bash`, em particular) → NÃO auto-aprova:
   * regista e o e2e responde `reject`, para a sessão não ficar presa à espera.
   */
  async function replyAcceptEdits(request, transport = "updated") {
    const normalizedType = typeof request.type === "string" ? request.type.trim().toLowerCase() : ""
    const rule = autoReply("acceptEdits", request.type)
    if (rule) {
      log(`acceptEdits: autoReply("acceptEdits", ${JSON.stringify(request.type)}) = ${rule} — a responder pela regra`)
      await replyPermission(request, transport, rule)
      if (normalizedType === "edit") editAlwaysAnswered.add(request.id)
      else autoApprovedNonEdit.add(`${normalizedType || "?"} (${request.id})`)
      return
    }
    log(
      `acceptEdits: autoReply("acceptEdits", ${JSON.stringify(request.type)}) = undefined — NÃO auto-aprovado pela regra; o e2e responde "reject"`,
    )
    await replyPermission(request, transport, "reject")
    if (normalizedType === "bash") bashNotAutoApproved.add(request.id)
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
            // (T17) Só a primeira vez por id e só desta sessão: é o id real
            // `msg_…` que a extensão associa ao provisório da bolha ao vivo.
            if (
              info.role === "user" &&
              info.sessionID === sessionID &&
              !seenLiveUserMessages.has(info.id)
            ) {
              seenLiveUserMessages.add(info.id)
              liveUserMessages.push(info.id)
              log(`message.updated do utilizador (ao vivo): ${info.id}`)
            }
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
              // Subagentes (T16): a task da sessão pai entra no tracker da
              // extensão (com a pista do input/metadados, como na bridge);
              // as tools de uma filha conhecida juntam-se às tools dela.
              if (scenario.subagents && isTaskTool(ui.tool) && part.sessionID === sessionID) {
                taskPartID = ui.id
                const hint = taskChildSessionID(part.state?.input, part.metadata)
                if (!taskMetaLogged) {
                  taskMetaLogged = true
                  log(
                    `task: pista da filha = ${hint ?? "(nenhuma)"}; metadata=${truncate(safeJson(part.metadata ?? null), 300)}; input=${truncate(safeJson(part.state?.input ?? null), 300)}`,
                  )
                }
                subagents.observeTaskPart(ui, sessionID, hint)
              } else if (scenario.subagents && subagents.isChildSession(part.sessionID)) {
                subagents.observeChildPart(part.sessionID, ui)
              }
            }
            break
          }
          case "session.created":
          case "session.updated": {
            // Filha a nascer (T16): registar no tracker como na bridge.
            if (scenario.subagents) subagents.observeSession(ev.properties.info)
            break
          }
          case "permission.updated": {
            // Aprovamos tudo o que chegar, mas só as permissões desta sessão.
            const request = toPermissionRequest(ev.properties)
            // No cenário subagentes aprovam-se também as da filha: servidor e sessão dedicados.
            const ours = scenario.subagents || !sessionID || ev.properties.sessionID === sessionID
            if (ours && sessionID) permissionAsked.add(request.id)
            if (ours) {
              log(`permission.updated: ${request.type} (${request.id}) — ${request.detail ?? request.title}`)
              if (scenario.acceptEdits) await replyAcceptEdits(request).catch((e) => fail(e))
              else await replyPermission(request).catch((e) => fail(e))
            }
            break
          }
          case "permission.asked": {
            // Forma do binário instalado: {id, sessionID, permission, patterns, metadata, always, tool?}.
            // A conversão é a da extensão (T07): toPermissionRequestAny produz o PermissionRequest.
            const p = ev.properties
            const request = toPermissionRequestAny(p)
            const ours = scenario.subagents || !sessionID || request.sessionID === sessionID
            if (ours && sessionID) permissionAsked.add(request.id)
            if (ours) {
              log(`permission.asked: ${request.type} (${request.id}) — ${request.detail ?? request.title}`)
              if (scenario.acceptEdits) await replyAcceptEdits(request, "asked").catch((e) => fail(e))
              else await replyPermission(request, "asked").catch((e) => fail(e))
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
          case "session.diff": {
            // Forma do servidor real (T20): {sessionID, diff: [...]}, mas no
            // binário 1.19.6 a lista chega vazia — os diffs úteis vêm dos
            // resumos das mensagens do utilizador / de
            // `session.diff?messageID=…`. Guardar as entradas cruas para a
            // verificação as comparar com a mesma conversão da extensão
            // (toFileChanges de src/core/diff.ts).
            const p = ev.properties
            const arr = p.diff ?? p.files
            diffEvents.push(Array.isArray(arr) ? arr : [])
            diffEventProps.push(p)
            if (p.sessionID === sessionID) {
              const converted = toFileChanges(arr)
              log(
                `session.diff: ${converted.length} ficheiro(s): ${converted
                  .map((f) => `${f.file} (+${f.additions}/-${f.deletions}, patches ${f.patches.length}, status ${f.status ?? "-"})`)
                  .join("; ")}`,
              )
              if (converted[0]) {
                log(`session.diff: primeira entrada convertida (truncada): ${truncate(safeJson(converted[0]), 500)}`)
              }
            }
            break
          }
          case "session.idle":
            if (ev.properties.sessionID === sessionID) {
              log("session.idle recebido")
              settleIdle()
            } else if (scenario.subagents && subagents.isChildSession(ev.properties.sessionID)) {
              subagents.setChildStatus(ev.properties.sessionID, "idle")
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
            if (scenario.subagents && subagents.isChildSession(ev.properties.sessionID)) {
              subagents.setChildStatus(ev.properties.sessionID, st.type)
            }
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

  /**
   * Cenário slash (T11): exercita no servidor real os endpoints que a bridge
   * usa para `/compact`, `/undo`, `/redo`, `/init` e a lista de comandos do
   * projeto (`src/opencodeClient.ts`), com a conversão de `src/core/slash.ts`.
   * Cada passo lança com a mensagem do servidor se ele responder com erro.
   */
  async function runSlashSteps(providerID, modelID) {
    const results = {}
    const fetchMessages = async (label) => {
      const res = await client.session.messages({ path: { id: sessionID }, query })
      if (res.error || !res.data) {
        throw new Error(`${label}: não foi possível ler as mensagens: ${errText(res.error)}`)
      }
      return res.data
    }
    // Forma do histórico convertido da bridge (a do utilizador tem `id`, a do
    // assistente não) para usar lastUserMessageID como o `/undo` da extensão.
    const asHistory = (raw) =>
      raw.map((m) => (m.info.role === "user" ? { role: "user", id: m.info.id } : { role: "assistant" }))
    const userCount = (raw) => raw.filter((m) => m.info.role === "user").length
    const fetchSession = async (label) => {
      const res = await client.session.get({ path: { id: sessionID }, query })
      if (res.error || !res.data) throw new Error(`${label}: session.get falhou: ${errText(res.error)}`)
      return res.data
    }

    // a) GET /command: client.command.list + toProjectSlashCommands, como listCommands.
    const listed = await client.command.list({ query })
    if (listed.error || !listed.data) {
      throw new Error(`slash a) GET /command falhou: ${errText(listed.error)}`)
    }
    const project = toProjectSlashCommands(listed.data)
    results.commandList = { raw: listed.data.length, project: project.map((c) => c.name) }
    log(
      `slash a) GET /command: ${listed.data.length} comando(s) crus, ${project.length} do projeto (${project.map((c) => c.name).join(", ") || "nenhum"})`,
    )

    // b) Dois prompts seguidos, cada um até idle (promptAsync como na bridge).
    for (const text of ["Responde só: um", "Responde só: dois"]) {
      const idleP = armIdle()
      const sent = await client.session.promptAsync({
        path: { id: sessionID },
        query,
        body: {
          model: { providerID, modelID },
          agent: AGENT,
          parts: [{ type: "text", text }],
        },
      })
      if (sent.error) throw new Error(`slash b) prompt "${text}" falhou: ${errText(sent.error)}`)
      await awaitIdle(idleP, `slash b) prompt "${text}"`)
    }
    const before = await fetchMessages("slash b/c)")
    results.beforeUndo = { total: before.length, user: userCount(before) }
    log(`slash b) histórico: ${before.length} mensagens (${results.beforeUndo.user} do utilizador)`)

    // b2) Checkpoint ao vivo (T17): depois de cada prompt, o servidor tem de
    //     ter anunciado a mensagem do utilizador em `message.updated` já com
    //     o id real `msg_…` — é esse id (capturado ao vivo, como a bridge
    //     emite em `userMessage`) que os passos c)/d) passam ao revert, em
    //     vez do id lido do histórico. Tem de coincidir com a última mensagem
    //     do utilizador do histórico e estar lá contida.
    const historyUserIDs = before.filter((m) => m.info.role === "user").map((m) => m.info.id)
    const historyTargetID = lastUserMessageID(asHistory(before))
    if (!historyTargetID) throw new Error("slash b2) nenhuma mensagem do utilizador no histórico.")
    if (liveUserMessages.length === 0) {
      throw new Error(
        "slash b2) nenhum message.updated com role=user chegou depois dos prompts: sem id ao vivo não há checkpoint para a bolha enviada ao vivo.",
      )
    }
    for (const id of liveUserMessages) {
      if (!/^msg_/.test(id)) {
        throw new Error(`slash b2) o message.updated do utilizador devia trazer um id msg_…, trouxe ${id}.`)
      }
      if (!historyUserIDs.includes(id)) {
        throw new Error(`slash b2) o id ao vivo ${id} não está no histórico do utilizador (${historyUserIDs.join(", ")}).`)
      }
    }
    const liveTargetID = liveUserMessages[liveUserMessages.length - 1]
    if (liveTargetID !== historyTargetID) {
      throw new Error(
        `slash b2) a última mensagem ao vivo devia ser a última do utilizador do histórico (${historyTargetID}), é ${liveTargetID}.`,
      )
    }
    results.checkpoint = { liveUserMessageIDs: [...liveUserMessages], targetID: liveTargetID }
    log(
      `slash b2) checkpoint ao vivo: message.updated role=user trouxe ${liveUserMessages.join(", ")} (último = ${liveTargetID}, o mesmo do histórico)`,
    )

    // c) /undo: session.revert do id capturado AO VIVO em b2 (bridge.revertSession);
    //    session.get mostra revert.messageID e o corte (sliceBeforeRevert, como
    //    bridge.history) deixa 1 só mensagem do utilizador.
    const targetID = liveTargetID
    const rev = await client.session.revert({
      path: { id: sessionID },
      query,
      body: { messageID: targetID },
    })
    if (rev.error) throw new Error(`slash c) session.revert(${targetID}) falhou: ${errText(rev.error)}`)
    const revertID = (await fetchSession("slash c)")).revert?.messageID
    if (revertID !== targetID) {
      throw new Error(
        `slash c) revert.messageID devia ser ${targetID}, é ${revertID ?? "(sem revert na sessão)"}`,
      )
    }
    const rawAfter = await fetchMessages("slash c)")
    const visible = sliceBeforeRevert(rawAfter, revertID, (m) => m.info.id)
    results.undo = {
      targetID,
      rawTotal: rawAfter.length,
      rawUser: userCount(rawAfter),
      visibleTotal: visible.length,
      visibleUser: userCount(visible),
    }
    log(
      `slash c) revert de ${targetID} confirmado em session.get; mensagens cruas ${rawAfter.length} (${results.undo.rawUser} do utilizador) -> cortado ${visible.length} (${results.undo.visibleUser} do utilizador)`,
    )
    if (results.undo.visibleUser !== 1) {
      throw new Error(
        `slash c) o histórico cortado devia ter 1 mensagem do utilizador, tem ${results.undo.visibleUser}.`,
      )
    }

    // d) /redo: session.unrevert (sem corpo, como na bridge); o revert desaparece.
    const unrev = await client.session.unrevert({ path: { id: sessionID }, query })
    if (unrev.error) throw new Error(`slash d) session.unrevert falhou: ${errText(unrev.error)}`)
    const restoredRevert = (await fetchSession("slash d)")).revert?.messageID
    if (restoredRevert) {
      throw new Error(`slash d) o revert devia ter desaparecido, mas revert.messageID é ${restoredRevert}.`)
    }
    const rawRestored = await fetchMessages("slash d)")
    results.redo = { total: rawRestored.length, user: userCount(rawRestored) }
    log(
      `slash d) unrevert ok, revert desaparecido; histórico ${rawRestored.length} mensagens (${results.redo.user} do utilizador)`,
    )
    // (T17) O unrevert repõe a mensagem revertida a partir do id ao vivo:
    // sem revert na sessão, o histórico visível volta a ter as 2 mensagens
    // do utilizador de antes do undo, incluindo esse id.
    const restoredUserIDs = rawRestored.filter((m) => m.info.role === "user").map((m) => m.info.id)
    if (results.redo.user !== results.beforeUndo.user || !restoredUserIDs.includes(targetID)) {
      throw new Error(
        `slash d) o unrevert devia repor ${results.beforeUndo.user} mensagens do utilizador incluindo ${targetID}; histórico tem ${results.redo.user} (${restoredUserIDs.join(", ")}).`,
      )
    }
    results.redo.checkpointRestored = true
    log(`slash d) checkpoint reposto: ${targetID} voltou ao histórico (${restoredUserIDs.join(", ")})`)

    // e) /compact: session.summarize com o modelo em uso (bridge.summarizeSession) até idle.
    const compactIdle = armIdle()
    const sum = await client.session.summarize({
      path: { id: sessionID },
      query,
      body: { providerID, modelID },
    })
    if (sum.error) throw new Error(`slash e) session.summarize falhou: ${errText(sum.error)}`)
    await waitSettled(compactIdle, "slash e) /compact (summarize)")

    // f) /init: session.init com os mesmos argumentos da bridge
    //    (o chatView passa toServerMessageID(randomUUID()); um UUID puro é
    //    rejeitado: 'Expected a string starting with "msg"').
    const initIdle = armIdle()
    const messageID = toServerMessageID(randomUUID())
    const init = await client.session.init({
      path: { id: sessionID },
      query,
      body: { providerID, modelID, messageID },
    })
    if (init.error) {
      throw new Error(`slash f) session.init (messageID=${messageID}) falhou: ${errText(init.error)}`)
    }
    await waitSettled(initIdle, "slash f) /init")
    results.initMessageID = messageID
    log(`slash f) session.init ok (messageID=${messageID})`)
    return results
  }

  /**
   * Cenário tools (T39): sonda no servidor real os dois endpoints que o
   * `/tools` usa — `tool.ids()` (GET /experimental/tool/ids) e
   * `tool.list({provider, model})` (GET /experimental/tool) — e regista a
   * forma real das respostas antes de validar a conversão da extensão
   * (`buildToolsList`). Não envia prompt nenhum: `tool.list` só constrói as
   * ferramentas do provider/modelo, por isso não custa pedidos ao modelo.
   * Os erros dos endpoints ficam nos resultados (a verificação falha com
   * eles), para a sonda deixar sempre a forma observada no log.
   */
  async function runToolsSteps(providerID, modelID) {
    const results = {}
    const modelLabel = `${providerID}/${modelID}`
    log(`tools: a sondar tool.ids e tool.list para ${modelLabel} (${AGENT})`)
    log(`tools: cliente expõe tool.ids=${typeof client.tool?.ids}, tool.list=${typeof client.tool?.list}`)

    const idsRes = await client.tool.ids({ query })
    results.idsError = idsRes.error ? errText(idsRes.error) : undefined
    const ids = !idsRes.error && Array.isArray(idsRes.data) ? idsRes.data : []
    results.idsTipo = Array.isArray(idsRes.data) ? "array" : typeof idsRes.data
    results.idsCount = ids.length
    results.ids = ids.filter((x) => typeof x === "string")
    if (results.idsError) log(`tools: tool.ids falhou: ${results.idsError}`)
    else log(`tools: tool.ids devolveu ${ids.length} id(s): ${results.ids.join(", ") || "(nenhum)"}`)

    const listRes = await client.tool.list({ query: { ...query, provider: providerID, model: modelID } })
    results.listError = listRes.error ? errText(listRes.error) : undefined
    const rawList = !listRes.error && Array.isArray(listRes.data) ? listRes.data : []
    results.listCount = rawList.length
    const nameOf = (item) =>
      item && typeof item === "object" ? (typeof item.id === "string" ? item.id : item.name) : undefined
    results.listNames = rawList.map(nameOf).filter((n) => typeof n === "string" && n !== "")
    results.itemKeys = rawList[0] && typeof rawList[0] === "object" ? Object.keys(rawList[0]) : []
    if (results.listError) {
      log(`tools: tool.list(${modelLabel}) falhou: ${results.listError}`)
    } else {
      log(`tools: tool.list(${modelLabel}) devolveu ${rawList.length} item(ns); chaves do 1.º: ${results.itemKeys.join(", ") || "(nenhuma)"}`)
      for (const item of rawList.slice(0, 3)) {
        log(`tools: item ${nameOf(item) ?? "?"} (truncado): ${truncate(safeJson(item), 700)}`)
      }
    }
    const descLengths = rawList
      .filter((i) => i && typeof i.description === "string")
      .map((i) => i.description.length)
    results.withDescription = descLengths.length
    results.maxDescriptionLength = descLengths.length ? Math.max(...descLengths) : 0
    log(
      `tools: descrições em ${results.withDescription}/${rawList.length} item(ns) (máx. ${results.maxDescriptionLength} caracteres)`,
    )
    const bashRaw = rawList.find((i) => nameOf(i) === "bash")
    results.bashParametersTipo = bashRaw ? (Array.isArray(bashRaw.parameters) ? "array" : typeof bashRaw.parameters) : "sem bash"
    results.bashParametersKeys =
      bashRaw && bashRaw.parameters && typeof bashRaw.parameters === "object" && !Array.isArray(bashRaw.parameters)
        ? Object.keys(bashRaw.parameters)
        : []
    results.bashProperties =
      bashRaw?.parameters && typeof bashRaw.parameters === "object" && !Array.isArray(bashRaw.parameters)
        ? Object.keys(bashRaw.parameters.properties ?? {})
        : []
    if (bashRaw) {
      log(
        `tools: bash parameters (${results.bashParametersTipo}): chaves=${results.bashParametersKeys.join(", ") || "(nenhuma)"}; properties=${results.bashProperties.join(", ") || "(nenhuma)"}; amostra=${truncate(safeJson(bashRaw.parameters), 500)}`,
      )
    }
    const listSet = new Set(results.listNames)
    const idsSet = new Set(results.ids)
    results.soNosIds = results.ids.filter((n) => !listSet.has(n))
    results.soNaLista = results.listNames.filter((n) => !idsSet.has(n))
    log(`tools: só nos ids (${results.soNosIds.length}): ${results.soNosIds.join(", ") || "(nenhum)"}`)
    log(`tools: só na lista (${results.soNaLista.length}): ${results.soNaLista.join(", ") || "(nenhum)"}`)

    // A lista depende do modelo? Sonda um segundo provider/modelo conhecido
    // (só counts/nomes, sem o validar): se `tool.list` ignorar o modelo, os
    // dois conjuntos são iguais e é a lista dos ids que manda.
    const other = parseModelID("opencode-go/minimax-m4", "opencode-go")
    const otherRes = await client.tool.list({
      query: { ...query, provider: other.providerID, model: other.modelID },
    })
    results.otherError = otherRes.error ? errText(otherRes.error) : undefined
    const otherNames =
      !otherRes.error && Array.isArray(otherRes.data)
        ? otherRes.data.map(nameOf).filter((n) => typeof n === "string" && n !== "")
        : []
    results.otherCount = otherNames.length
    results.otherDifferent = otherNames.filter((n) => !listSet.has(n)).length + results.listNames.filter((n) => !otherNames.includes(n)).length
    if (results.otherError) {
      log(`tools: tool.list(opencode-go/minimax-m4) falhou: ${results.otherError}`)
    } else {
      log(
        `tools: tool.list(opencode-go/minimax-m4) devolveu ${otherNames.length} item(ns); diferenças face a ${results.listNames.length}: ${results.otherDifferent}`,
      )
    }

    // A config REAL do servidor (T39, revisão): `config.get()` (SDK v1
    // `Config`) traz o `permission` global e o `config.agent.<nome>.permission`
    // por agente que a classificação usa. Sem servidor com config forçada,
    // os dois vêm em falta (`permission` ausente, `agent` vazio na sonda) —
    // é esse facto, mais as regras resolvidas dos agentes abaixo, que fixa a
    // omissão usada por `expectedToolEffect` (allow; edit negada no plan).
    try {
      const cfgRes = await client.config.get({ query })
      results.configError = cfgRes.error ? errText(cfgRes.error) : undefined
      results.configData = !cfgRes.error && cfgRes.data ? cfgRes.data : null
      results.configPermission = results.configData?.permission ?? null
      results.configAgentBuildPermission = results.configData?.agent?.build?.permission ?? null
      results.configAgentPlanPermission = results.configData?.agent?.plan?.permission ?? null
      if (results.configError) log(`tools: config.get falhou: ${results.configError}`)
      else {
        log(`tools: config.get ok (chaves: ${results.configData ? Object.keys(results.configData).join(", ") : "(sem dados)"})`)
        log(`tools: config.permission=${truncate(safeJson(results.configPermission), 600)}`)
        log(`tools: config.agent.build.permission=${truncate(safeJson(results.configAgentBuildPermission), 600)}`)
        log(`tools: config.agent.plan.permission=${truncate(safeJson(results.configAgentPlanPermission), 600)}`)
      }
    } catch (e) {
      results.configError = errText(e)
      results.configData = null
      log(`tools: config.get lançou: ${results.configError}`)
    }
    // Evidência da omissão nos agentes resolvidos (`app.agents`, só log): no
    // binário instalado `permission` vem como lista de regras
    // `{permission, pattern, action}` (a forma declarada no SDK v1 é um
    // objecto — a sonda aceita as duas e filtra o que interessa às chaves).
    try {
      const agentsRes = await client.app.agents({ query })
      const agents = !agentsRes.error && Array.isArray(agentsRes.data) ? agentsRes.data : []
      results.agentsError = agentsRes.error ? errText(agentsRes.error) : undefined
      results.resolvedAgentPermission = {}
      for (const agentName of ["build", "plan"]) {
        const found = agents.find((a) => a && a.name === agentName)
        const raw = found?.permission
        const relevant = Array.isArray(raw)
          ? raw.filter((r) => r && ["*", "edit", "bash", "webfetch"].includes(r.permission))
          : raw && typeof raw === "object"
            ? raw
            : null
        results.resolvedAgentPermission[agentName] = relevant
        log(
          `tools: agente resolvido ${agentName}: permission(edit/bash/webfetch/*)=${truncate(safeJson(relevant), 600)}`,
        )
      }
      if (results.agentsError) log(`tools: app.agents falhou: ${results.agentsError}`)
    } catch (e) {
      results.agentsError = errText(e)
      log(`tools: app.agents lançou: ${results.agentsError}`)
    }

    // Conversão da extensão nos dois contextos que importam (T39/T14), com a
    // config crua do servidor real que se acabou de ler.
    const built = buildToolsList({
      modelID: modelLabel,
      agent: "build",
      mode: "acceptEdits",
      tools: rawList,
      ids: results.ids,
      config: results.configData,
    })
    const builtPlan = buildToolsList({
      modelID: modelLabel,
      agent: "plan",
      mode: "plan",
      tools: rawList,
      ids: results.ids,
      config: results.configData,
    })
    results.header = toolsListHeader(built)
    results.summary = built.summary
    results.planSummary = builtPlan.summary
    results.builtNames = built.tools.map((t) => t.name)
    results.withParameters = built.tools.filter((t) => t.parameters.length > 0).map((t) => t.name)
    results.withDescriptionSummary = built.tools.filter((t) => t.description && t.summary).length
    results.descriptionSemResumo = built.tools.filter((t) => t.description && !t.summary).map((t) => t.name)
    const effectOf = (listBuilt, name) => listBuilt.tools.find((t) => t.name === name)?.permission
    const paramsOf = (name) => built.tools.find((t) => t.name === name)?.parameters ?? []
    results.bashParameters = paramsOf("bash")
    results.editAcceptEdits = effectOf(built, "edit")
    results.editPlan = effectOf(builtPlan, "edit")
    results.effectsAcceptEdits = Object.fromEntries(built.tools.map((t) => [t.name, t.permission]))
    results.effectsPlan = Object.fromEntries(builtPlan.tools.map((t) => [t.name, t.permission]))
    results.planNames = builtPlan.tools.map((t) => t.name)
    for (const t of built.tools) {
      log(`tools: ${t.name} — ${truncate(t.summary || "(sem descrição)", 160)} [parâmetros: ${t.parameters.join(", ") || "(nenhum)"}; ${t.permission}]`)
    }
    log(`tools: cabeçalho=${JSON.stringify(results.header)}; resumo acceptEdits/build=${JSON.stringify(results.summary)}`)
    log(`tools: resumo plan/plan=${JSON.stringify(results.planSummary)}`)
    return results
  }

  /**
   * Cenário commit (T25): gera a mensagem a partir do diff em stage como a
   * extensão — sessão temporária nova com o agente `plan` (sem ferramentas
   * que mexam em ficheiros), diff dentro do prompt
   * (`buildCommitPrompt`), modelo `COMMIT_MODEL`
   * (`OPENCODE_E2E_COMMIT_MODEL`, senão `OPENCODE_E2E_MODEL`, como
   * `opencodeChat.commitModel`) — espera a resposta por polling ao
   * histórico (`session.status` idle + texto do assistente, como o
   * `waitForCommitText` do chatView), limpa-a com `cleanCommitMessage`,
   * apaga a sessão temporária no fim (finally, como na extensão) e
   * verifica que ela já não existe (`session.list` sem o id e
   * `session.get` com erro) e que o README ficou como estava em stage.
   */
  async function runCommitSteps() {
    const results = {}
    const { providerID: commitProviderID, modelID: commitModelID } = parseModelID(
      requiredModel(COMMIT_MODEL, "OPENCODE_E2E_COMMIT_MODEL (ou OPENCODE_E2E_MODEL)", "opencode-go/minimax-m4"),
      "opencode-go",
    )
    const gitOut = (args) =>
      execFileSync("git", ["-C", workDir, ...args], { encoding: "utf8", windowsHide: true })
    const cached = gitOut(["diff", "--cached"])
    let total = ""
    if (!cached.trim()) {
      try {
        total = gitOut(["diff", "HEAD"])
      } catch {
        total = gitOut(["diff"])
      }
    }
    const diff = pickCommitDiff(cached, total)
    if (!diff.trim()) {
      throw new Error("commit: diff vazio (a linha devia estar em stage).")
    }
    results.diffChars = diff.length
    results.staged = cached.trim() !== ""
    const readmePath = path.join(workDir, "README.md")
    const readmeBefore = fs.readFileSync(readmePath, "utf8")
    const promptText = buildCommitPrompt(diff)
    log(
      `commit: modelo ${commitProviderID}/${commitModelID} (agente plan), diff de ${diff.length} caracteres (${results.staged ? "em stage" : "total"}), prompt de ${promptText.length} caracteres`,
    )

    const createdTemp = await client.session.create({
      body: { title: "Mensagem de commit (e2e T25)" },
      query,
    })
    if (createdTemp.error || !createdTemp.data) {
      throw new Error(`commit: criar a sessão temporária falhou: ${errText(createdTemp.error)}`)
    }
    const tempID = createdTemp.data.id
    results.tempSessionID = tempID
    log(`commit: sessão temporária criada: ${tempID}`)
    const toolPartsBefore = toolParts.size
    try {
      const sent = await client.session.promptAsync({
        path: { id: tempID },
        query,
        body: {
          model: { providerID: commitProviderID, modelID: commitModelID },
          agent: "plan",
          parts: [{ type: "text", text: promptText }],
        },
      })
      if (sent.error) throw new Error(`commit: prompt falhou: ${errText(sent.error)}`)
      // Polling como o `waitForCommitText` da extensão: idle com texto =
      // resposta final; idle vazio depois de ter visto busy (3 leituras) =
      // volta vazia/com erro, desiste sem esperar o timeout todo.
      let rawText = ""
      let seenBusy = false
      let emptyIdlePolls = 0
      const started = Date.now()
      while (Date.now() - started < TIMEOUT_MS) {
        const stRes = await client.session.status({ query })
        const st = !stRes.error && stRes.data ? stRes.data[tempID] : undefined
        if (st && st.type !== "idle") {
          seenBusy = true
          emptyIdlePolls = 0
        } else {
          const msgs = await client.session.messages({ path: { id: tempID }, query })
          if (!msgs.error && msgs.data) {
            rawText = assistantTextFromHistory(
              msgs.data.map((m) => ({ role: m.info.role, parts: m.parts })),
            )
          }
          if (rawText.trim() !== "") break
          if (seenBusy) {
            emptyIdlePolls++
            if (emptyIdlePolls >= 3) break
          }
        }
        await sleep(1000)
      }
      results.rawText = rawText
      results.cleaned = cleanCommitMessage(rawText)
      results.toolParts = [...toolParts.entries()].slice(toolPartsBefore).map(([, tool]) => tool)
      log(`commit: resposta crua (truncada): ${truncate(rawText, 300)}`)
      log(`commit: mensagem limpa: ${truncate(results.cleaned, 300)}`)
      log(`commit: parts tool durante a geração: ${results.toolParts.join(", ") || "(nenhuma)"}`)
    } finally {
      // Apagar a temporária é parte do cenário (T25): corre sempre, e o
      // resultado fica registado para a verificação confirmar pela lista
      // e por session.get, não só por este delete não ter dado erro.
      const del = await client.session.delete({ path: { id: tempID }, query })
      results.deleteError = del.error ? errText(del.error) : undefined
      if (del.error) log(`commit: session.delete falhou: ${results.deleteError}`)
    }
    const listed = await client.session.list({ query })
    results.stillListed =
      !listed.error && listed.data ? listed.data.some((s) => s.id === tempID) : undefined
    const got = await client.session.get({ path: { id: tempID }, query })
    results.getAfterDelete = got.error ? "erro" : got.data ? "ok" : "sem dados"
    results.fileUnchanged = fs.readFileSync(readmePath, "utf8") === readmeBefore
    log(
      `commit: temporária apagada? deleteError=${results.deleteError ?? "(nenhum)"}; ainda na lista: ${results.stillListed}; session.get depois: ${results.getAfterDelete}; README igual ao em stage: ${results.fileUnchanged}`,
    )
    return results
  }

  /**
   * Cenário effort (T41): sonda a `variant` de esforço no servidor real.
   * Lê `config.providers`, escolhe um modelo com `variants` (o provider de
   * `OPENCODE_E2E_MODEL` primeiro, senão o primeiro candidato;
   * `OPENCODE_E2E_EFFORT_MODEL` força um), envia um prompt mínimo com a
   * variante válida e regista o que as
   * mensagens guardadas dizem dela; depois, com uma variante inválida de
   * propósito, regista como o servidor reage. Regista ainda os esquemas
   * do `GET /doc`. Os erros dos passos ficam nos resultados (a verificação
   * falha com eles), para a sonda deixar sempre o observado no log.
   */
  async function runEffortSteps() {
    const results = {}
    const INVALID = "variante-invalida-t41"

    // Sonda ao /doc: os esquemas de message/command declaram `variant`?
    try {
      const res = await fetch(`${baseUrl}/doc`, { headers: { Authorization: auth } })
      results.docStatus = res.status
      const doc = await res.json()
      const resolveSchema = (schema) => {
        let s = schema
        for (let i = 0; i < 5 && s && typeof s === "object" && typeof s.$ref === "string"; i++) {
          s = doc.components?.schemas?.[s.$ref.split("/").pop()]
        }
        return s && typeof s === "object" ? s : undefined
      }
      const propsOf = (keys) => {
        for (const key of keys) {
          const op = doc.paths?.[key]?.post
          const schema = resolveSchema(op?.requestBody?.content?.["application/json"]?.schema)
          if (schema?.properties) return Object.keys(schema.properties)
        }
        return undefined
      }
      results.docMessageProps = propsOf(["/session/{sessionID}/message", "/session/{id}/message"])
      results.docCommandProps = propsOf(["/session/{sessionID}/command", "/session/{id}/command"])
      results.docMessageVariant = results.docMessageProps ? results.docMessageProps.includes("variant") : undefined
      results.docCommandVariant = results.docCommandProps ? results.docCommandProps.includes("variant") : undefined
    } catch (err) {
      results.docError = errText(err)
    }
    log(
      `effort: /doc ${results.docStatus ?? "(sem resposta)"}` +
        (results.docError
          ? ` falhou (${results.docError})`
          : `; message declara variant=${String(results.docMessageVariant)} (${(results.docMessageProps ?? []).join(", ")}), command declara variant=${String(results.docCommandVariant)} (${(results.docCommandProps ?? []).join(", ")})`),
    )

    // Candidatos: modelos com variantes em config.providers.
    const provRes = await client.config.providers({ query })
    results.providersError = provRes.error ? errText(provRes.error) : undefined
    const providersRaw =
      !provRes.error && provRes.data
        ? Array.isArray(provRes.data.providers)
          ? provRes.data.providers
          : Array.isArray(provRes.data)
            ? provRes.data
            : []
        : []
    const candidates = []
    for (const provider of providersRaw) {
      if (!provider || typeof provider !== "object") continue
      const pid = typeof provider.id === "string" ? provider.id : undefined
      const entries = Array.isArray(provider.models)
        ? provider.models.map((m) => [m && typeof m === "object" ? m.id : undefined, m])
        : provider.models && typeof provider.models === "object"
          ? Object.entries(provider.models)
          : []
      for (const [mid, model] of entries) {
        const v = model && typeof model === "object" ? model.variants : undefined
        const variants =
          v && typeof v === "object" && !Array.isArray(v) ? Object.keys(v).filter((k) => k.trim()) : []
        if (variants.length && pid && typeof mid === "string" && mid) {
          candidates.push({ providerID: pid, modelID: mid, variants })
        }
      }
    }
    results.candidates = candidates.map((c) => `${c.providerID}/${c.modelID}: ${c.variants.join(",")}`)
    log(
      `effort: config.providers com ${candidates.length} modelo(s) com variantes: ${results.candidates.join("; ") || "(nenhum)"}`,
    )
    if (results.providersError) log(`effort: config.providers falhou: ${results.providersError}`)

    const forced = (process.env.OPENCODE_E2E_EFFORT_MODEL || "").trim()
    let candidate
    if (forced) {
      const fp = parseModelID(forced, "opencode-go")
      candidate = candidates.find((c) => c.providerID === fp.providerID && c.modelID === fp.modelID)
      if (!candidate) log(`effort: modelo forçado ${forced} sem variantes em config.providers`)
    }
    // Sem modelo forçado, qualquer provider serve: prefere-se o configurado
    // em OPENCODE_E2E_MODEL (se tiver variantes), depois o primeiro candidato.
    const preferredProvider = MODEL && MODEL.includes("/") ? MODEL.slice(0, MODEL.indexOf("/")) : ""
    candidate ??=
      (preferredProvider ? candidates.find((c) => c.providerID === preferredProvider) : undefined) ??
      candidates[0]
    if (!candidate) {
      results.candidate = undefined
      return results
    }
    results.candidate = `${candidate.providerID}/${candidate.modelID}`
    results.variants = candidate.variants
    results.chosenVariant = candidate.variants.includes("high") ? "high" : candidate.variants[0]
    const model = { providerID: candidate.providerID, modelID: candidate.modelID }
    log(`effort: modelo escolhido ${results.candidate}; variante válida: ${results.chosenVariant}`)

    // Prompt válido: um pedido mínimo ao agente plan, com a variante.
    const idleValid = armIdle()
    try {
      const sent = await client.session.prompt({
        path: { id: sessionID },
        query,
        body: {
          model,
          agent: "plan",
          variant: results.chosenVariant,
          parts: [{ type: "text", text: "Responde apenas: ok. Não uses ferramentas." }],
        },
      })
      if (sent.error) results.validSendError = errText(sent.error)
      else {
        try {
          await waitSettled(idleValid, "effort (prompt válido)")
        } catch (err) {
          results.validSendError = `sem idle depois do prompt: ${errText(err)}`
        }
      }
    } catch (err) {
      results.validSendError = errText(err)
    }
    if (results.validSendError) log(`effort: prompt válido falhou: ${results.validSendError}`)

    // O que as mensagens guardadas dizem da variante.
    try {
      const msgs = await client.session.messages({ path: { id: sessionID }, query })
      const list = !msgs.error && Array.isArray(msgs.data) ? msgs.data : []
      const pick = (info) => {
        const out = {}
        for (const k of ["variant", "reasoningEffort", "effort"]) {
          if (info && typeof info === "object" && info[k] !== undefined) out[k] = info[k]
        }
        return out
      }
      let lastUser
      let lastAssistant
      for (const m of list) {
        if (m?.info?.role === "user") lastUser = m
        if (m?.info?.role === "assistant") lastAssistant = m
      }
      results.userInfoVariant = pick(lastUser?.info)
      results.assistantInfoVariant = pick(lastAssistant?.info)
      results.userInfoKeys =
        lastUser?.info && typeof lastUser.info === "object" ? Object.keys(lastUser.info) : []
      results.assistantInfoKeys =
        lastAssistant?.info && typeof lastAssistant.info === "object" ? Object.keys(lastAssistant.info) : []
      const stepKeys = new Set()
      for (const p of lastAssistant?.parts ?? []) {
        if (p?.type === "step-finish") for (const k of Object.keys(p)) stepKeys.add(k)
      }
      results.stepFinishKeys = [...stepKeys]
      results.validAssistantText = (lastAssistant?.parts ?? [])
        .filter((p) => p?.type === "text" && typeof p.text === "string")
        .map((p) => p.text)
        .join("")
      log(`effort: depois do válido — texto do assistente: ${truncate(results.validAssistantText ?? "", 120)}`)
      log(
        `effort: info do utilizador (chaves ${results.userInfoKeys.join(", ")}): ${truncate(safeJson(results.userInfoVariant), 200)}; info do assistente (chaves ${results.assistantInfoKeys.join(", ")}): ${truncate(safeJson(results.assistantInfoVariant), 200)}; chaves dos step-finish: ${results.stepFinishKeys.join(", ") || "(nenhuma)"}`,
      )
    } catch (err) {
      results.messagesError = errText(err)
      log(`effort: session.messages falhou: ${results.messagesError}`)
    }

    // Prompt inválido, de propósito: regista-se a reacção sem deixar o erro
    // envenenar a verificação — o handler põe o session.error/info.error em
    // `eventError` e chama `fail()` (idleFailure), por isso limpa-se antes
    // de armar a espera e outra vez no fim, já com o desfecho registado.
    eventError = undefined
    idleFailure = undefined
    const idleInvalid = armIdle()
    try {
      const sent = await client.session.prompt({
        path: { id: sessionID },
        query,
        body: {
          model,
          agent: "plan",
          variant: INVALID,
          parts: [{ type: "text", text: "Responde apenas: ok. Não uses ferramentas." }],
        },
      })
      results.invalidOutcome = sent.error
        ? `erro síncrono: ${errText(sent.error)}`
        : "aceite sem erro síncrono"
      try {
        await waitSettled(idleInvalid, "effort (prompt inválido)", 60_000)
        results.invalidOutcome += "; a sessão chegou a idle"
      } catch (err) {
        results.invalidOutcome += `; sem idle: ${errText(err)}`
      }
    } catch (err) {
      results.invalidOutcome = `exceção: ${errText(err)}`
    }
    log(`effort: variante inválida (${INVALID}): ${results.invalidOutcome}`)
    await sleep(2000) // dar tempo ao session.error de chegar antes de limpar
    eventError = undefined
    idleFailure = undefined
    return results
  }

  // Cenário graph (T45): o grafo já foi construído na pasta de trabalho
  // (runScenario) e o servidor arrancou com o MCP; aqui só se pergunta
  // ao modelo o que é que ele vê e se a ferramenta responde. O prompt
  // principal usa promptAsync + idle como os outros cenários; a
  // enumeração é um segundo prompt síncrono (sem idle armado).
  async function runGraphSteps(providerID, modelID) {
    const results = {}
    const graphPath = graphJsonPath(workDir)
    try {
      const graph = JSON.parse(fs.readFileSync(graphPath, "utf8"))
      results.nodes = Array.isArray(graph.nodes) ? graph.nodes.length : 0
      results.edges = Array.isArray(graph.links) ? graph.links.length : 0
    } catch (err) {
      results.graphReadError = errText(err)
    }
    log(`graph: graph.json com ${results.nodes ?? "?"} nós e ${results.edges ?? "?"} arestas (${graphPath})`)

    // Estado do MCP (GET /mcp, o mesmo endpoint do SDK v1 Mcp.status).
    try {
      const mcpRes = await fetch(`${baseUrl}/mcp?directory=${encodeURIComponent(workDir)}`, { headers: { Authorization: auth } })
      results.mcpStatusCode = mcpRes.status
      const mcpBody = await mcpRes.json().catch(() => null)
      results.mcpStatus = mcpBody?.graphify?.status ?? null
      results.mcpBody = mcpBody
    } catch (err) {
      results.mcpError = errText(err)
    }
    log(`graph: GET /mcp -> ${results.mcpStatusCode ?? "?"} (${results.mcpStatus ?? results.mcpError ?? "?"})`)

    const sendSync = async (parts, label) => {
      const before = (await client.session.messages({ path: { id: sessionID }, query })).data?.length ?? 0
      const res = await client.session.prompt({
        path: { id: sessionID },
        query,
        body: { model: { providerID, modelID }, agent: AGENT, parts },
      })
      if (res.error || !res.data) throw new Error(`graph (${label}): prompt falhou: ${errText(res.error)}`)
      const text = (res.data.parts ?? [])
        .filter((p) => p.type === "text")
        .map((p) => p.text)
        .join("")
      const tools = (res.data.parts ?? []).filter((p) => p.type === "tool").map((p) => `${p.tool}(${p.state?.status ?? "?"})`)
      // O prompt síncrono devolve a volta; o histórico confirma o mesmo.
      void before
      return { text, tools, parts: res.data.parts ?? [] }
    }

    try {
      const enumerated = await sendSync(
        [{ type: "text", text: "Lista TODAS as ferramentas que tens disponíveis cujo nome comece por graphify_. Escreve só os nomes exactos, um por linha, sem explicações." }],
        "enumerar",
      )
      results.enumeratedNames = enumerated.text
        .split(/\r?\n/)
        .map((l) => l.trim().replace(/[`*>\-]/g, "").trim())
        .filter((l) => /^graphify_[a-z_]+$/i.test(l))
      log(`graph: ferramentas graphify_* enumeradas pelo modelo (${results.enumeratedNames.length}): ${results.enumeratedNames.join(", ") || "(nenhuma)"}`)
    } catch (err) {
      results.enumerateError = errText(err)
      log(`graph: enumeração falhou: ${results.enumerateError}`)
    }

    try {
      const idleP = armIdle()
      const sent = await client.session.promptAsync({
        path: { id: sessionID },
        query,
        body: {
          model: { providerID, modelID },
          agent: AGENT,
          parts: [{ type: "text", text: "Usa a ferramenta graphify_graph_stats para obter as estatísticas do grafo do projeto e responde-me com o número de nós e de arestas que ela devolver. Se não tiveres essa ferramenta, responde só: SEM-FERRAMENTA." }],
        },
      })
      if (sent.error) throw new Error(`graph: enviar graph_stats falhou: ${errText(sent.error)}`)
      await awaitIdle(idleP, "graph: graph_stats")
      // O idle pode chegar a meio da volta (narração antes da tool) e o
      // histórico pode demorar a assentar: espera (até 60 s) até haver,
      // depois do último user, a tool graphify_graph_stats NO HISTÓRICO
      // (não pendente) e texto do assistente DEPOIS dela — essa é a
      // resposta final que diz os números.
      let hist = await client.session.messages({ path: { id: sessionID }, query })
      const turnDone = (h) => {
        const msgs = h.data ?? []
        let last = -1
        msgs.forEach((m, i) => {
          if (m.info.role === "user") last = i
        })
        const turn = msgs.slice(last + 1).filter((m) => m.info.role === "assistant")
        const parts = turn.flatMap((m) => m.parts)
        const toolAt = parts.findIndex(
          (p) => p.type === "tool" && p.tool === "graphify_graph_stats" && p.state?.status !== "pending" && p.state?.status !== "running",
        )
        if (toolAt < 0) return false
        return parts
          .slice(toolAt + 1)
          .some((p) => p.type === "text" && String(p.text ?? "").trim() !== "")
      }
      const turnDeadline = Date.now() + 60_000
      while (!turnDone(hist) && Date.now() < turnDeadline) {
        await sleep(700)
        hist = await client.session.messages({ path: { id: sessionID }, query })
      }
      const toolNames = []
      // A volta do graph_stats é a última mensagem do utilizador em diante:
      // o histórico inteiro inclui a enumeração anterior (os nomes das
      // tools), que não é a resposta.
      const messages = hist.data ?? []
      let lastUser = -1
      messages.forEach((m, i) => {
        if (m.info.role === "user") lastUser = i
      })
      let answerText = ""
      for (const m of messages.slice(lastUser + 1)) {
        if (m.info.role !== "assistant") continue
        for (const p of m.parts) {
          if (p.type === "tool") toolNames.push(p.tool)
          if (p.type === "text") answerText += p.text
        }
      }
      results.toolNames = toolNames
      results.answerText = answerText
      results.turnParts = messages
        .slice(lastUser + 1)
        .flatMap((m) => (m.info.role === "assistant" ? m.parts : []))
        .map((p) => (p.type === "tool" ? `tool:${p.tool}` : p.type))
      log(`graph: tools usadas na volta: ${toolNames.join(", ") || "(nenhuma visível)"}; partes da volta: ${(results.turnParts ?? []).join(", ") || "?"}; resposta: ${truncate(answerText, 300)}`)
    } catch (err) {
      results.callError = errText(err)
      log(`graph: chamada graph_stats falhou: ${results.callError}`)
      idleFailure = undefined
      settleIdle()
    }
    return results
  }

  try {
    const created = await client.session.create({ body: { title: scenario.title }, query })
    if (created.error || !created.data) {
      throw new Error(`Não foi possível criar a sessão: ${errText(created.error)}`)
    }
    sessionID = created.data.id
    log(`sessão criada: ${sessionID}`)

    const { providerID, modelID } = parseModelID(
      requiredModel(MODEL, "OPENCODE_E2E_MODEL", "opencode-go/minimax-m4"),
      "opencode-go",
    )
    if (scenario.slash) {
      slashResults = await runSlashSteps(providerID, modelID)
    } else if (scenario.tools) {
      toolsResults = await runToolsSteps(providerID, modelID)
    } else if (scenario.commit) {
      commitResults = await runCommitSteps()
    } else if (scenario.effort) {
      effortResults = await runEffortSteps()
    } else if (scenario.graph) {
      graphResults = await runGraphSteps(providerID, modelID)
    } else {
      const promptText = scenario.diff
        ? DIFF_PROMPT
        : scenario.subagents
          ? SUBAGENTS_PROMPT
          : scenario.acceptEdits
            ? ACCEPT_EDITS_PROMPT
            : PROMPT
      log(`a enviar prompt com ${providerID}/${modelID} (agente ${AGENT}): ${promptText}`)
      const idleP = armIdle()
      const sent = await client.session.promptAsync({
        path: { id: sessionID },
        query,
        body: {
          model: { providerID, modelID },
          agent: AGENT,
          parts: [{ type: "text", text: promptText }],
        },
      })
      if (sent.error) throw new Error(`Não foi possível enviar a mensagem: ${errText(sent.error)}`)

      log(`a aguardar session.idle (timeout ${TIMEOUT_MS / 1000}s)…`)
      await awaitIdle(idleP, "prompt principal")

      if (scenario.subagents) {
        // Fotografia final como na bridge (`loadSubagents`): filhas da
        // sessão pai, estado de cada uma e tools usadas no histórico dela.
        const children = await client.session.children({ path: { id: sessionID }, query })
        if (children.error || !children.data) {
          throw new Error(`subagentes: session.children falhou: ${errText(children.error)}`)
        }
        subagentChildrenCount = children.data.length
        log(
          `subagentes: session.children devolveu ${children.data.length} filha(s): ${children.data.map((c) => `${c.id} (${c.title})`).join(", ") || "(nenhuma)"}`,
        )
        subagents.setChildren(sessionID, children.data)
        const statusRes = await client.session.status({ query })
        for (const child of children.data) {
          const rawStatus = !statusRes.error && statusRes.data ? statusRes.data[child.id]?.type : undefined
          if (rawStatus !== undefined) subagents.setChildStatus(child.id, rawStatus)
          const msgs = await client.session.messages({ path: { id: child.id }, query })
          if (msgs.error || !msgs.data) {
            throw new Error(`subagentes: mensagens da filha ${child.id} falharam: ${errText(msgs.error)}`)
          }
          const parts = []
          for (const m of msgs.data) {
            if (m.info.role !== "assistant") continue
            for (const p of m.parts) {
              const ui = toUiPart(p)
              if (ui && ui !== "delta") parts.push(ui)
            }
          }
          subagents.setChildTools(child.id, toUiSubagentTools(parts))
        }
        subagentSnapshot = taskPartID ? subagents.snapshotFor(taskPartID) : undefined
        log(
          `subagentes: snapshot do tracker = ${truncate(safeJson(subagentSnapshot ?? null), 500)}`,
        )
      }

      if (scenario.diff) {
        // Forma real do session.diff (T20, descoberta no binário 1.19.6):
        // o evento `session.diff` e o endpoint sem `messageID` chegam
        // vazios; os diffs úteis `{file, patch, additions, deletions,
        // status}` estão nos resumos das mensagens do utilizador
        // (`summary.diffs`, histórico), o mesmo conteúdo que
        // `session.diff?messageID=<msg do utilizador>` devolve. É esta a
        // cadeia que a bridge usa em `getDiff` (src/opencodeClient.ts):
        // endpoint sem messageID, senão resumos agregados, senão endpoint
        // por messageID. Aqui lêem-se as três fontes com o cliente cru, nas
        // mesmas chamadas, e valida-se o agregado com o núcleo da extensão.
        const eventDeadline = Date.now() + 5000
        while (diffEvents.length === 0 && Date.now() < eventDeadline) await sleep(250)
        const lastEventRaw = diffEvents[diffEvents.length - 1] ?? []
        const eventFiles = toFileChanges(lastEventRaw)
        log(
          `diff: evento session.diff x${diffEvents.length}; última lista com ${lastEventRaw.length} entrada(s)`,
        )
        if (diffEventProps[0]) {
          log(`diff: properties cruas do 1.º evento session.diff: ${truncate(safeJson(diffEventProps[0]), 300)}`)
        }
        const res = await client.session.diff({ path: { id: sessionID }, query })
        const rawEndpoint = !res.error && res.data ? res.data : []
        log(
          `diff: endpoint session.diff sem messageID: ${res.error ? "erro " + errText(res.error) : `${rawEndpoint.length} entrada(s)`}; campos da primeira: ${rawEndpoint[0] ? Object.keys(rawEndpoint[0]).join(", ") : "(nenhuma)"}`,
        )
        if (rawEndpoint[0]) {
          log(`diff: primeira entrada crua do endpoint (truncada): ${truncate(safeJson(rawEndpoint[0]), 500)}`)
        }
        const firstUserID = liveUserMessages[0]
        let rawWithMsg = []
        if (firstUserID) {
          const comMsg = await client.session.diff({
            path: { id: sessionID },
            query: { ...query, messageID: firstUserID },
          })
          rawWithMsg = !comMsg.error && comMsg.data ? comMsg.data : []
          log(
            `diff: endpoint com messageID=${firstUserID}: ${comMsg.error ? "erro " + errText(comMsg.error) : `${rawWithMsg.length} entrada(s); primeira: ${truncate(safeJson(rawWithMsg[0] ?? null), 500)}`}`,
          )
        }
        const rawSummaries = []
        const msgsRes = await client.session.messages({ path: { id: sessionID }, query })
        if (!msgsRes.error && msgsRes.data) {
          for (const m of msgsRes.data) {
            const diffs = m.info.summary?.diffs
            if (Array.isArray(diffs)) rawSummaries.push(...diffs)
          }
        }
        log(`diff: summary.diffs do histórico com ${rawSummaries.length} entrada(s)`)
        // T37: diffs inline por tool — as parts edit/write concluídas do
        // histórico, convertidas com o `toUiPart` da extensão, têm de
        // trazer `UiFileDiff` do `state.metadata` real (edit: `filediff`/
        // `diff`; write de ficheiro novo: síntese do núcleo) com patch
        // analisável e contagens a bater com as linhas do patch.
        const inlineDiffs = []
        if (!msgsRes.error && msgsRes.data) {
          for (const m of msgsRes.data) {
            if (m.info?.role !== "assistant") continue
            for (const p of m.parts ?? []) {
              if (p.type !== "tool" || p.state?.status !== "completed" || !isEditTool(p.tool)) continue
              const ui = toUiPart(p)
              const d = ui && typeof ui === "object" && ui.type === "tool" ? ui.diff : undefined
              const counted = d ? countPatchLines(d.patch) : undefined
              inlineDiffs.push({
                tool: p.tool,
                partId: p.id,
                file: d?.file ?? null,
                additions: d?.additions ?? null,
                deletions: d?.deletions ?? null,
                isNew: d?.isNew ?? null,
                hasDiff: !!d,
                patchParses: d ? parseUnifiedPatch(d.patch) !== undefined : false,
                countsMatch:
                  d && counted ? counted.additions === d.additions && counted.deletions === d.deletions : false,
              })
            }
          }
        }
        const inlineDesc =
          inlineDiffs
            .map((x) => `${x.tool} ${x.file ?? "?"} +${x.additions}/-${x.deletions} parses=${x.patchParses} counts=${x.countsMatch} isNew=${x.isNew}`)
            .join("; ") || "(nenhuma)"
        log(
          `diff-inline (T37): ${inlineDiffs.length} part(s) edit/write concluída(s); com UiFileDiff do metadata: ${inlineDiffs.filter((x) => x.hasDiff).length}; ${inlineDesc}`,
        )
        let files = toFileChanges(rawEndpoint)
        let diffSource = "endpoint session.diff sem messageID"
        if (files.length === 0) {
          files = mergeFileChanges(toFileChanges(rawSummaries))
          diffSource = "summary.diffs das mensagens do utilizador"
        }
        if (files.length === 0) {
          files = mergeFileChanges(toFileChanges(rawWithMsg))
          diffSource = "endpoint session.diff?messageID=…"
        }
        log(
          `diff: agregado (${diffSource}) com ${files.length} ficheiro(s): ${files.map((f) => `${f.file} +${f.additions}/-${f.deletions} patches=${f.patches.length} status=${f.status ?? "-"}`).join("; ")}`,
        )
        const ws = new WorkingSet()
        const ui = ws.replace(sessionID, files)
        const byBasename = (name) =>
          files.find((f) => {
            const normalized = f.file.replace(/\\/g, "/").toLowerCase()
            return normalized === name || normalized.endsWith("/" + name)
          })
        const readme = byBasename("readme.md")
        const novo = byBasename("diff-novo.txt")
        // Reconstrução do "antes" contra o conteúdo actual em disco, antes
        // de qualquer simulação mexer nos ficheiros: reverseApply do patch
        // tem de devolver exactamente o original da fixture no README
        // editado e "" no ficheiro criado.
        const originalReadme = fs.readFileSync(path.join(fixtureDir, "README.md"), "utf8")
        const readmePath = path.join(workDir, "README.md")
        const novoPath = path.join(workDir, "diff-novo.txt")
        const currentReadme = fs.existsSync(readmePath) ? fs.readFileSync(readmePath, "utf8") : undefined
        const currentNovo = fs.existsSync(novoPath) ? fs.readFileSync(novoPath, "utf8") : undefined
        const readmeBefore =
          readme && currentReadme !== undefined ? restoreBefore(readme, currentReadme) : undefined
        const novoBefore = novo && currentNovo !== undefined ? restoreBefore(novo, currentNovo) : undefined
        const readmeReverseExact =
          !!readme &&
          currentReadme !== undefined &&
          (readme.patches.length === 1
            ? reverseApply(currentReadme, readme.patches[0]) === originalReadme
            : readmeBefore === originalReadme)
        const novoReverseEmpty =
          !!novo &&
          currentNovo !== undefined &&
          (novo.patches.length === 1 ? reverseApply(currentNovo, novo.patches[0]) === "" : novoBefore === "")
        const patchParses = (c) =>
          !!c && c.patches.length > 0 && c.patches.every((p) => parseUnifiedPatch(p) !== undefined)
        // Simulação do "Desfazer" da extensão, depois das verificações:
        // repor o antes reconstruído do README no disco (nunca
        // session.revert) e apagar o ficheiro criado (com a confirmação que
        // a extensão pede ao utilizador, aqui é só o gesto mecânico).
        let undoRestoredReadme = false
        if (readme && readmeBefore !== undefined && undoActionFor(readme) === "write-before") {
          fs.writeFileSync(readmePath, readmeBefore, "utf8")
          undoRestoredReadme = fs.readFileSync(readmePath, "utf8") === originalReadme
        }
        let undoDeletedNovo = false
        if (novo && novoBefore === "" && currentNovo !== undefined && undoActionFor(novo) === "delete-file") {
          fs.unlinkSync(novoPath)
          undoDeletedNovo = !fs.existsSync(novoPath)
        }
        diffResults = {
          source: diffSource,
          eventCount: diffEvents.length,
          eventFiles: eventFiles.map((f) => f.file),
          counts: {
            endpointSemMsg: rawEndpoint.length,
            endpointComMsg: rawWithMsg.length,
            summaries: rawSummaries.length,
          },
          inlineDiffs,
          ui,
          files: files.map((f) => ({
            file: f.file,
            additions: f.additions,
            deletions: f.deletions,
            status: f.status ?? null,
            patchCount: f.patches.length,
          })),
          readme: readme
            ? {
                file: readme.file,
                status: readme.status ?? null,
                additions: readme.additions,
                patchParses: patchParses(readme),
                reverseExact: readmeReverseExact,
                currentHasMarker: currentReadme !== undefined && currentReadme.includes("linha-editada"),
              }
            : null,
          novo: novo
            ? {
                file: novo.file,
                status: novo.status ?? null,
                additions: novo.additions,
                patchParses: patchParses(novo),
                reverseEmpty: novoReverseEmpty,
                currentHasText: currentNovo !== undefined && currentNovo.includes("linha-nova"),
                undoAction: undoActionFor(novo),
              }
            : null,
          undoRestoredReadme,
          undoDeletedNovo,
        }
        log(
          `diff: WorkingSet da extensão = ${truncate(safeJson(ui), 500)}; reverseApply README exacto: ${readmeReverseExact}; reverseApply criado vazio: ${novoReverseEmpty}; undo simulado README: ${undoRestoredReadme}; undo simulado apaga criado: ${undoDeletedNovo}`,
        )
      }
    }
  } finally {
    abortCtl.abort()
    await Promise.race([eventsDone.catch(() => undefined), sleep(3000)])
  }

  // Verificação (passo 5 do plano; no cenário slash, o AGENTS.md do /init).
  // Os passos a)-f) do slash já lançaram em erro; aqui fica o rasto em disco.
  const problems = []
  if (eventError) problems.push(`erro durante a sessão: ${eventError}`)
  let content

  if (scenario.slash) {
    const agentsPath = path.join(workDir, "AGENTS.md")
    if (!fs.existsSync(agentsPath)) {
      problems.push(`AGENTS.md não existe em ${workDir} depois do /init`)
    } else if (!fs.readFileSync(agentsPath, "utf8").trim()) {
      problems.push("AGENTS.md está vazio depois do /init")
    }
  } else if (scenario.acceptEdits) {
    const aPath = path.join(workDir, "a.txt")
    if (!fs.existsSync(aPath)) {
      problems.push(`a.txt não existe em ${workDir}`)
    } else {
      content = fs.readFileSync(aPath, "utf8")
      if (!content.trim().toLowerCase().includes("x")) {
        problems.push(`a.txt não contém "x": ${JSON.stringify(content.slice(0, 200))}`)
      }
    }
    if (toolParts.size === 0) problems.push("nenhuma part tool observada nos eventos convertidos")
    // A regra (`autoReply`) tem de ter aprovado o `edit` com "always"…
    if (editAlwaysAnswered.size === 0) {
      problems.push(
        'nenhum pedido edit foi respondido com "always" pela regra autoReply("acceptEdits", "edit")',
      )
    }
    // …e nunca um tipo que não seja edit (o bash incluído).
    if (autoApprovedNonEdit.size > 0) {
      problems.push(`a regra auto-aprovou pedidos que não são edit: ${[...autoApprovedNonEdit].join(", ")}`)
    }
    // Um bash que tenha chegado foi registado como não-auto-aprovado e
    // respondido "reject" pelo e2e; nunca pode constar como aprovado pela regra.
    // (Se nenhum bash chegou, nada a verificar aqui — ver o log do cenário.)
    for (const id of bashNotAutoApproved) {
      if (editAlwaysAnswered.has(id)) problems.push(`pedido bash ${id} foi auto-aprovado pela regra`)
    }
  } else if (scenario.tools) {
    if (!toolsResults) {
      problems.push("tools: sem resultados (a sonda de tool.ids/tool.list não correu)")
    } else {
      if (toolsResults.listError) {
        problems.push(`tools: tool.list(${MODEL}) falhou: ${toolsResults.listError}`)
      }
      if (toolsResults.idsError) {
        problems.push(`tools: tool.ids falhou: ${toolsResults.idsError}`)
      }
      if (!toolsResults.listError && toolsResults.builtNames.length === 0) {
        problems.push("tools: a conversão da extensão não produziu nenhuma tool da lista do servidor")
      }
      if (toolsResults.descriptionSemResumo.length > 0) {
        problems.push(
          `tools: descrições sem primeira frase depois da conversão: ${toolsResults.descriptionSemResumo.join(", ")}`,
        )
      }
      if (toolsResults.builtNames.length > 0 && toolsResults.withParameters.length === 0) {
        problems.push("tools: nenhuma tool convertida traz nomes de parâmetros do esquema do servidor")
      }
      if (toolsResults.builtNames.includes("bash") && !toolsResults.bashParameters.includes("command")) {
        problems.push(
          `tools: os parâmetros da bash deviam incluir "command", têm: ${toolsResults.bashParameters.join(", ") || "(nenhum)"}`,
        )
      }
      if (toolsResults.configError) {
        problems.push(`tools: config.get falhou (sem ela não há classificação contra a config real): ${toolsResults.configError}`)
      }
      // A pseudo-tool interna `invalid` sai da lista convertida (e de N, no
      // cabeçalho), nas duas conversões.
      if (toolsResults.builtNames.includes("invalid") || (toolsResults.planNames ?? []).includes("invalid")) {
        problems.push(
          `tools: a pseudo-tool invalid devia estar escondida; convertidas acceptEdits/build: ${toolsResults.builtNames.join(", ")}; plan/plan: ${(toolsResults.planNames ?? []).join(", ")}`,
        )
      }
      // Classificação contra a config REAL: cada efeito convertido tem de
      // bater com `expectedToolEffect` (calculado aqui da config crua, sem
      // reutilizar o núcleo) nos dois contextos. Com a config por omissão do
      // servidor (sem `permission`), isto dá: tudo `free` no build — a
      // `edit` incluída, porque `allow` não precisa de auto-aprovação — e
      // `free` excepto as de edição `deny` no plan.
      for (const [label, effects, mode, agent] of [
        ["acceptEdits/build", toolsResults.effectsAcceptEdits ?? {}, "acceptEdits", "build"],
        ["plan/plan", toolsResults.effectsPlan ?? {}, "plan", "plan"],
      ]) {
        for (const [name, effect] of Object.entries(effects)) {
          const expected = expectedToolEffect(name, mode, agent, toolsResults.configData)
          if (effect !== expected) {
            problems.push(
              `tools: ${name} em ${label} devia ser "${expected}" pela config real (permission=${JSON.stringify(toolsResults.configPermission ?? null)}, agent.build=${JSON.stringify(toolsResults.configAgentBuildPermission ?? null)}, agent.plan=${JSON.stringify(toolsResults.configAgentPlanPermission ?? null)}), é "${effect ?? "(sem efeito)"}"`,
            )
          }
        }
      }
      const expectedHeader = `Tools · ${MODEL} · ${toolsResults.builtNames.length}`
      if (toolsResults.header !== expectedHeader) {
        problems.push(
          `tools: cabeçalho inesperado: ${JSON.stringify(toolsResults.header)}, esperado ${JSON.stringify(expectedHeader)} (N sem a invalid)`,
        )
      }
    }
  } else if (!scenario.subagents && !scenario.diff && !scenario.commit && !scenario.effort && !skipGenericChecks) {
    const helloPath = path.join(workDir, "hello.txt")
    if (!fs.existsSync(helloPath)) {
      problems.push(`hello.txt não existe em ${workDir}`)
    } else {
      content = fs.readFileSync(helloPath, "utf8")
      const normalized = content.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase()
      if (!normalized.includes("ola")) problems.push(`hello.txt não contém "ola": ${JSON.stringify(content.slice(0, 200))}`)
    }

    if (toolParts.size === 0) problems.push("nenhuma part tool observada nos eventos convertidos")
  }
  if (scenario.subagents) {
    if (!taskPartID) {
      problems.push("nenhuma part tool task observada na sessão pai: o prompt não fez o modelo usar a ferramenta task")
    }
    if (subagentChildrenCount === 0) {
      problems.push("session.children não devolveu nenhuma sessão filha depois da task")
    }
    if (!subagentSnapshot) {
      problems.push("o tracker não ligou nenhuma filha à tool task (snapshot undefined)")
    } else {
      if (subagentSnapshot.status !== "completed") {
        problems.push(`snapshot do subagente não está concluído: estado ${subagentSnapshot.status}`)
      }
      if (!subagentSnapshot.title) problems.push("snapshot do subagente sem título")
      if (subagentSnapshot.tools.length === 0) {
        problems.push("a filha não usou nenhuma tool (o prompt pedia ler o README.md com read)")
      }
    }
  }
  if (scenario.diff) {
    if (!diffResults) {
      problems.push("diff: sem resultados (o passo do session.diff não correu)")
    } else {
      if (!diffResults.readme) {
        problems.push(
          `diff: sem entrada para o README.md editado no agregado session.diff (fonte: ${diffResults.source}; contagens ${JSON.stringify(diffResults.counts)})`,
        )
      } else {
        if (!diffResults.readme.patchParses) {
          problems.push("diff: a entrada do README.md editado não traz um patch unificado analisável")
        }
        if (!diffResults.readme.reverseExact) {
          problems.push(
            "diff: reverseApply(conteúdo atual do README.md, patch) não devolve exactamente o texto original da fixture",
          )
        }
        if (!diffResults.readme.currentHasMarker) {
          problems.push("diff: o README.md atual não contém a linha acrescentada pelo agente")
        }
        if (!(diffResults.readme.additions > 0)) {
          problems.push("diff: a entrada do README.md editado não tem additions > 0")
        }
      }
      if (!diffResults.novo) {
        problems.push(
          `diff: sem entrada para o diff-novo.txt criado no agregado session.diff (fonte: ${diffResults.source}; contagens ${JSON.stringify(diffResults.counts)})`,
        )
      } else {
        if (!diffResults.novo.patchParses) {
          problems.push("diff: a entrada do diff-novo.txt criado não traz um patch unificado analisável")
        }
        if (!diffResults.novo.reverseEmpty) {
          problems.push('diff: reverseApply(conteúdo atual do diff-novo.txt, patch) não devolve ""')
        }
        if (!diffResults.novo.currentHasText) {
          problems.push("diff: o diff-novo.txt atual não contém o texto criado pelo agente")
        }
        if (diffResults.novo.undoAction !== "delete-file") {
          problems.push(
            `diff: o Desfazer do diff-novo.txt devia apagar o ficheiro criado, decidia "${diffResults.novo.undoAction}"`,
          )
        }
      }
      if (diffResults.ui.length < 2) {
        problems.push(
          `diff: o WorkingSet da extensão devia listar os 2 ficheiros, lista ${diffResults.ui.length}`,
        )
      }
      if (!diffResults.undoRestoredReadme) {
        problems.push("diff: repor o antes reconstruído do README.md no disco não o devolveu ao texto da fixture")
      }
      if (!diffResults.undoDeletedNovo) {
        problems.push("diff: apagar o diff-novo.txt criado (Desfazer simulado) não o removeu do disco")
      }
      // T37: pelo menos uma part edit/write concluída com UiFileDiff do
      // metadata real; todos os diffs trazidos têm de analisar e bater
      // nas contagens do patch.
      const inline = diffResults.inlineDiffs ?? []
      if (inline.length === 0) {
        problems.push("diff-inline (T37): nenhuma part edit/write concluída no histórico da sessão")
      } else if (!inline.some((x) => x.hasDiff)) {
        problems.push("diff-inline (T37): nenhuma part edit/write concluída traz UiFileDiff do state.metadata")
      }
      for (const x of inline) {
        if (x.hasDiff && !x.patchParses) {
          problems.push(
            `diff-inline (T37): o patch da part ${x.tool} ${x.file} não é um patch unificado analisável`,
          )
        }
        if (x.hasDiff && !x.countsMatch) {
          problems.push(
            `diff-inline (T37): as contagens da part ${x.tool} ${x.file} (+${x.additions}/-${x.deletions}) não batem com as linhas do patch`,
          )
        }
      }
    }
  }
  if (scenario.commit) {
    if (!commitResults) {
      problems.push("commit: sem resultados (o passo da sessão temporária não correu)")
    } else {
      if (!commitResults.rawText?.trim()) {
        problems.push("commit: a sessão temporária não devolveu texto do assistente")
      }
      if (!commitResults.cleaned) {
        problems.push("commit: a mensagem limpa ficou vazia")
      } else if (/^```/.test(commitResults.cleaned)) {
        problems.push("commit: a mensagem limpa ainda começa com uma cerca de código")
      }
      if (commitResults.deleteError) {
        problems.push(`commit: apagar a sessão temporária falhou: ${commitResults.deleteError}`)
      }
      if (commitResults.stillListed !== false) {
        problems.push(
          `commit: a sessão temporária ${commitResults.tempSessionID} ainda aparece em session.list depois de apagada (stillListed=${commitResults.stillListed})`,
        )
      }
      if (commitResults.getAfterDelete === "ok") {
        problems.push(
          `commit: session.get da sessão temporária ${commitResults.tempSessionID} ainda devolve a sessão depois de apagada`,
        )
      }
      if (!commitResults.fileUnchanged) {
        problems.push("commit: o README.md mudou durante a geração (a sessão plan não devia mexer em ficheiros)")
      }
    }
  }
  if (scenario.effort) {
    if (!effortResults) {
      problems.push("effort: sem resultados (a sonda de variantes não correu)")
    } else {
      if (!effortResults.candidate) {
        problems.push(
          `effort: nenhum modelo com variantes em config.providers — sem candidato para sondar${effortResults.providersError ? `; config.providers falhou: ${effortResults.providersError}` : ""}`,
        )
      }
      if (effortResults.validSendError) {
        problems.push(
          `effort: prompt com variant "${effortResults.chosenVariant}" para ${effortResults.candidate} recusado: ${effortResults.validSendError}`,
        )
      }
      if (effortResults.candidate && !effortResults.validAssistantText?.trim()) {
        problems.push("effort: sem texto do assistente depois do prompt com variant válida")
      }
    }
  }
  if (scenario.graph) {
    if (!graphResults) {
      problems.push("graph: sem resultados (a sonda graphify não correu)")
    } else {
      if (graphResults.graphReadError) {
        problems.push(`graph: não foi possível ler o graph.json construído: ${graphResults.graphReadError}`)
      }
      if (graphResults.mcpStatus !== "connected") {
        problems.push(
          `graph: GET /mcp devia trazer graphify connected, trouxe ${JSON.stringify(graphResults.mcpBody ?? null)}${graphResults.mcpError ? ` (${graphResults.mcpError})` : ""}`,
        )
      }
      const names = graphResults.enumeratedNames ?? []
      if (!names.includes("graphify_query_graph")) {
        problems.push(
          `graph: o modelo não enumerou graphify_query_graph (só: ${names.join(", ") || "nenhuma"}; erro: ${graphResults.enumerateError ?? "?"})`,
        )
      }
      for (const pr of ["graphify_list_prs", "graphify_get_pr_impact", "graphify_triage_prs"]) {
        if (names.includes(pr)) {
          problems.push(`graph: ${pr} devia estar desactivada por tools, mas o modelo enumerou-a`)
        }
      }
      if (graphResults.callError) {
        problems.push(`graph: chamada graph_stats falhou: ${graphResults.callError}`)
      }
      const answer = graphResults.answerText ?? ""
      if (!graphResults.callError) {
        const hasNodes = resultsHasCount(answer, graphResults.nodes)
        const hasEdges = resultsHasCount(answer, graphResults.edges)
        if (!hasNodes || !hasEdges) {
          problems.push(
            `graph: a resposta ao graph_stats devia dizer ${graphResults.nodes} nós e ${graphResults.edges} arestas, disse: ${truncate(answer, 300)}`,
          )
        }
      }
    }
  }
  if (!scenario.slash && scenario.requirePermission) {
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

  if (scenario.tools) {
    const r = toolsResults ?? {}
    log(
      `tools: tool.ids ${r.idsError ? `falhou (${r.idsError})` : `com ${r.idsCount} id(s)`}; tool.list(${MODEL}) ${r.listError ? `falhou (${r.listError})` : `com ${r.listCount} item(ns)`} (chaves do 1.º: ${r.itemKeys?.join(", ") || "?"})`,
    )
    log(
      `tools: ${r.builtNames?.length ?? "?"} tool(s) convertidas (${r.builtNames?.join(", ") || "?"}); com parâmetros: ${r.withParameters?.join(", ") || "(nenhuma)"}; só nos ids: ${r.soNosIds?.join(", ") || "(nenhum)"}; só na lista: ${r.soNaLista?.join(", ") || "(nenhum)"}`,
    )
    log(
      `tools: cabeçalho ${JSON.stringify(r.header)}; acceptEdits/build: ${JSON.stringify(r.summary)}; plan/plan: ${JSON.stringify(r.planSummary)} (bash: ${r.bashParameters?.join(", ") || "?"}; parâmetros crus da bash: tipo ${r.bashParametersTipo}, chaves ${r.bashParametersKeys?.join(", ") || "properties"})`,
    )
    log(
      `tools: config real — permission=${JSON.stringify(r.configPermission ?? null)}, agent.build.permission=${JSON.stringify(r.configAgentBuildPermission ?? null)}, agent.plan.permission=${JSON.stringify(r.configAgentPlanPermission ?? null)}; efeitos conferidos contra ela nos dois contextos (invalid escondida)`,
    )
  } else if (scenario.slash) {
    const r = slashResults ?? {}
    log(
      `slash a) GET /command: ${r.commandList?.raw} comando(s) crus -> ${r.commandList?.project?.length ?? "?"} do projeto (${r.commandList?.project?.join(", ") || "nenhum"})`,
    )
    log(`slash b) prompts feitos; histórico com ${r.beforeUndo?.total} mensagens (${r.beforeUndo?.user} do utilizador)`)
    log(
      `slash b2) checkpoint ao vivo (T17): message.updated role=user com ${r.checkpoint?.liveUserMessageIDs?.join(", ") ?? "?"}; revert com o id ao vivo ${r.checkpoint?.targetID ?? "?"} (o mesmo do histórico)`,
    )
    log(
      `slash c) undo de ${r.undo?.targetID}: cruas ${r.undo?.rawTotal} (${r.undo?.rawUser} do utilizador) -> cortado ${r.undo?.visibleTotal} (${r.undo?.visibleUser} do utilizador)`,
    )
    log(`slash d) redo: revert desaparecido, checkpoint ${r.redo?.checkpointRestored ? "reposto" : "?"}; histórico com ${r.redo?.total} mensagens (${r.redo?.user} do utilizador)`)
    log(
      `slash e/f) /compact e /init sem erro (messageID do /init: ${r.initMessageID}); AGENTS.md criado em ${workDir}`,
    )
  } else if (scenario.subagents) {
    log(
      `subagente: filha ${subagentSnapshot.sessionID} (${JSON.stringify(subagentSnapshot.title)}), estado ${subagentSnapshot.status}, ` +
        `tools usadas: ${subagentSnapshot.tools.map((t) => t.tool).join(", ") || "(nenhuma)"}`,
    )
  } else if (scenario.acceptEdits) {
    log(`a.txt existe com o texto esperado: ${JSON.stringify(content.trim().slice(0, 200))}`)
    log(`${toolParts.size} part(s) tool observada(s): ${[...new Set(toolParts.values())].join(", ")}`)
    log(
      `acceptEdits: ${editAlwaysAnswered.size} pedido(s) edit respondido(s) com "always" pela regra (${[...editAlwaysAnswered].join(", ")}); ` +
        `${bashNotAutoApproved.size} pedido(s) bash NÃO auto-aprovado(s) pela regra, respondido(s) com "reject" pelo e2e (${[...bashNotAutoApproved].join(", ") || "nenhum bash chegou"}); ` +
        `${permissionReplied.size} permission.replied (${[...permissionReplied.entries()].map(([id, r]) => `${id}=${r}`).join(", ")})`,
    )
  } else if (scenario.diff) {
    const r = diffResults ?? {}
    log(
      `diff: evento session.diff x${r.eventCount}; fontes — endpoint sem messageID: ${r.counts?.endpointSemMsg}, endpoint com messageID: ${r.counts?.endpointComMsg}, summary.diffs: ${r.counts?.summaries}; agregado usado: ${r.source}`,
    )
    log(
      `diff: README.md (${r.readme?.file}, status ${r.readme?.status}, +${r.readme?.additions}) patch analisável: ${r.readme?.patchParses}, reverseApply exacto para o original: ${r.readme?.reverseExact}; diff-novo.txt (${r.novo?.file}, status ${r.novo?.status}, +${r.novo?.additions}) patch analisável: ${r.novo?.patchParses}, reverseApply para "": ${r.novo?.reverseEmpty}`,
    )
    log(
      `diff: WorkingSet lista ${r.ui?.length} ficheiro(s) (${(r.ui ?? []).map((f) => `${f.file} +${f.additions}/-${f.deletions}`).join(", ")}); "Desfazer" simulado repôs o README da fixture: ${r.undoRestoredReadme}, apagou o criado: ${r.undoDeletedNovo}`,
    )
    log(
      `diff-inline (T37): ${(r.inlineDiffs ?? []).filter((x) => x.hasDiff).length} de ${(r.inlineDiffs ?? []).length} part(s) edit/write com UiFileDiff do metadata; patch analisável e contagens certas em todas as que o trazem: ${(r.inlineDiffs ?? []).every((x) => !x.hasDiff || (x.patchParses && x.countsMatch))}`,
    )
  } else if (scenario.commit) {
    const r = commitResults ?? {}
    log(
      `commit: diff de ${r.diffChars} caracteres (${r.staged ? "em stage" : "total"}); mensagem limpa: ${truncate(r.cleaned ?? "", 200)}`,
    )
    log(
      `commit: sessão temporária ${r.tempSessionID} apagada (ainda na lista: ${r.stillListed}; session.get depois: ${r.getAfterDelete}); tools durante a geração: ${r.toolParts?.join(", ") || "(nenhuma)"}; README igual ao em stage: ${r.fileUnchanged}`,
    )
  } else if (scenario.effort) {
    const r = effortResults ?? {}
    log(
      `effort: /doc message variant=${String(r.docMessageVariant)}, command variant=${String(r.docCommandVariant)}${r.docError ? ` (/doc falhou: ${r.docError})` : ""}`,
    )
    log(
      `effort: modelo ${r.candidate ?? "(nenhum com variantes)"} (variantes: ${r.variants?.join(", ") || "?"}; escolhida: ${r.chosenVariant ?? "?"}); assistente: ${truncate(r.validAssistantText ?? "", 120)}`,
    )
    log(
      `effort: variante nas mensagens guardadas — utilizador ${truncate(safeJson(r.userInfoVariant ?? {}), 200)}, assistente ${truncate(safeJson(r.assistantInfoVariant ?? {}), 200)}; inválida: ${r.invalidOutcome ?? "?"}`,
    )
  } else if (scenario.graph) {
    const r = graphResults ?? {}
    log(
      `graph: GET /mcp ${r.mcpStatusCode ?? "?"} (${r.mcpStatus ?? "?"}); ferramentas enumeradas: ${(r.enumeratedNames ?? []).join(", ") || "(nenhuma)"}`,
    )
    log(
      `graph: graph.json com ${r.nodes ?? "?"} nós / ${r.edges ?? "?"} arestas; tools usadas: ${(r.toolNames ?? []).join(", ") || "(nenhuma visível)"}; resposta: ${truncate(r.answerText ?? "", 200)}`,
    )
  } else if (skipGenericChecks) {
    log(`graph: sem hello.txt (cenário de sonda, sem prompt de ficheiro)`)
  } else {
    log(`hello.txt existe com o texto esperado: ${JSON.stringify(content.trim().slice(0, 200))}`)
    log(`${toolParts.size} part(s) tool observada(s): ${[...new Set(toolParts.values())].join(", ")}`)
    if (scenario.requirePermission) {
      log(
        `permissões: ${permissionAsked.size} pedido(s) (permission.updated/asked), ${permissionAnswered.size} respondida(s) com once, ${permissionReplied.size} permission.replied (${[...permissionReplied.entries()].map(([id, r]) => `${id}=${r}`).join(", ")})`,
      )
    }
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
  {
    name: "acceptEdits (T14)",
    title: "e2e acceptEdits (T14)",
    acceptEdits: true,
    configContent: PERMISSIONS_CONFIG_CONTENT,
  },
  { name: "slash (T11)", title: "e2e slash (T11)", slash: true },
  { name: "subagentes (T16)", title: "e2e subagents (T16)", subagents: true },
  { name: "diff (T20)", title: "e2e diff (T20)", diff: true },
  { name: "commit (T25)", title: "e2e commit (T25)", commit: true },
  { name: "tools (T39)", title: "e2e tools (T39)", tools: true },
  { name: "effort (T41)", title: "e2e effort (T41)", effort: true },
  { name: "graph (T45)", title: "e2e graph (T45)", graph: true },
]

try {
  const args = process.argv.slice(2)
  const unknown = args.filter(
    (a) =>
      a !== "--permissions" &&
      a !== "--slash" &&
      a !== "--accept-edits" &&
      a !== "--subagents" &&
      a !== "--diff" &&
      a !== "--commit" &&
      a !== "--tools" &&
      a !== "--effort" &&
      a !== "--graph",
  )
  if (unknown.length) {
    throw new Error(
      `argumento(s) desconhecido(s): ${unknown.join(", ")} — uso: node test/e2e/server-smoke.mjs [--permissions] [--accept-edits] [--slash] [--subagents] [--diff] [--commit] [--tools] [--effort] [--graph]`,
    )
  }
  const onlyPermissions = args.includes("--permissions")
  const onlyAcceptEdits = args.includes("--accept-edits")
  const onlySlash = args.includes("--slash")
  const onlySubagents = args.includes("--subagents")
  const onlyDiff = args.includes("--diff")
  const onlyCommit = args.includes("--commit")
  const onlyTools = args.includes("--tools")
  const onlyEffort = args.includes("--effort")
  const onlyGraph = args.includes("--graph")
  const scenarios =
    onlyPermissions ||
    onlyAcceptEdits ||
    onlySlash ||
    onlySubagents ||
    onlyDiff ||
    onlyCommit ||
    onlyTools ||
    onlyEffort ||
    onlyGraph
      ? SCENARIOS.filter(
          (s) =>
            (onlyPermissions && s.requirePermission) ||
            (onlyAcceptEdits && s.acceptEdits) ||
            (onlySlash && s.slash) ||
            (onlySubagents && s.subagents) ||
            (onlyDiff && s.diff) ||
            (onlyCommit && s.commit) ||
            (onlyTools && s.tools) ||
            (onlyEffort && s.effort) ||
            (onlyGraph && s.graph),
        )
      : SCENARIOS
  for (const scenario of scenarios) await runScenario(scenario)
  log(`PASS — ${scenarios.length} cenário(s) concluído(s)`)
} catch (err) {
  console.error(`[e2e] FAIL: ${errText(err)}`)
  process.exitCode = 1
} finally {
  await stopServer(currentProc)
}



