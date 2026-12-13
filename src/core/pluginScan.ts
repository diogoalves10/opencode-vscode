/**
 * Scan for importing a Claude Code plugin folder (T72). No `vscode` import;
 * filesystem is injected (`node:fs/promises` fits). Split out of
 * `pluginImport.ts` (plan/write) so each file stays focused; the import
 * module re-exports these names.
 *
 * Security: plugin content is hostile until proven otherwise.
 * - every scanned file's real path must stay inside the plugin folder;
 * - only regular files after following links are accepted;
 * - custom paths from plugin.json must be relative and stay inside;
 * - the manifest's real path and size are checked BEFORE its content is read;
 * - MCP/hooks files are read ONLY from the walked `files` list (a file the
 *   scan refused is never read back).
 */
import * as fsPromises from "node:fs/promises"
import * as nodePath from "node:path"
import { convertClaudeHooks } from "./pluginConvert.ts"

/** Injected filesystem: `node:fs/promises` fits this shape directly. */
export interface PluginFs {
  readdir(dir: string): Promise<string[]>
  stat(p: string): Promise<{ isDirectory(): boolean; isFile(): boolean; size: number }>
  lstat(p: string): Promise<{ isDirectory(): boolean; isFile(): boolean; isSymbolicLink(): boolean; size: number }>
  realpath(p: string): Promise<string>
  readFile(p: string): Promise<Buffer>
  writeFile(p: string, data: Buffer | string, opts?: { flag?: string }): Promise<void>
  mkdir(p: string, opts?: { recursive?: boolean }): Promise<unknown>
  access(p: string): Promise<void>
  rename(oldPath: string, newPath: string): Promise<void>
  unlink(p: string): Promise<void>
  link(oldPath: string, newPath: string): Promise<void>
}

export const nodePluginFs: PluginFs = fsPromises as unknown as PluginFs

export const PLUGIN_SCAN_MAX_DEPTH = 12
export const PLUGIN_SCAN_MAX_FILES = 1000
export const PLUGIN_SCAN_MAX_TOTAL_ENTRIES = 2000
export const PLUGIN_SCAN_MAX_FILE_BYTES = 5 * 1024 * 1024
export const PLUGIN_SCAN_MAX_TOTAL_BYTES = 20 * 1024 * 1024
export const PLUGIN_MANIFEST_MAX_BYTES = 1024 * 1024
export const PLUGIN_REFUSED_MAX = 100

export interface ScannedFile {
  source: string
  rel: string
  kind: "agent" | "command" | "skill" | "mcp" | "hooks" | "other"
  size: number
}

export interface RefusedEntry {
  source: string
  rel: string
  reason: string
}

export interface ScannedAgent { rel: string; name: string }
export interface ScannedCommand { rel: string; name: string }
export interface ScannedSkillFile { rel: string; source: string; size: number }
export interface ScannedSkill {
  relFolder: string
  name: string
  files: ScannedSkillFile[]
  scripts: string[]
}
export interface ScannedHook { id: string; event: string; matcher?: string; command: string }
export interface ScannedMcpEntry { name: string; config: Record<string, unknown> }
export interface RunLine { kind: "mcp-local" | "mcp-remote" | "hook" | "command-shell" | "skill-script"; name: string; command: string }

export type PluginScanError = { kind: "error"; message: string }
export type PluginScanOk = {
  kind: "ok"
  root: string
  realRoot: string
  manifest: Record<string, unknown>
  files: ScannedFile[]
  refused: RefusedEntry[]
  agents: ScannedAgent[]
  commands: ScannedCommand[]
  skills: ScannedSkill[]
  mcpServers: ScannedMcpEntry[]
  hooks: ScannedHook[]
  warnings: string[]
}
export type PluginScanResult = PluginScanOk | PluginScanError
/** Backward-compat alias (the ok shape). */
export type PluginScan = PluginScanOk

function isRecord(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v)
}
export function normKey(p: string, platform: string): string {
  const s = p.replace(/\\/g, "/")
  return platform === "win32" ? s.toLowerCase() : s
}
export function isInside(realTarget: string, realRoot: string, platform: string): boolean {
  const t = normKey(realTarget, platform)
  const r = normKey(realRoot, platform).replace(/\/+$/, "")
  return t === r || t.startsWith(r + "/")
}
function relSlash(root: string, full: string, platform: string): string {
  const p = platform === "win32" ? nodePath.win32 : nodePath.posix
  return p.relative(root, full).replace(/\\/g, "/")
}
function joinRel(root: string, rel: string, platform: string): string {
  const p = platform === "win32" ? nodePath.win32 : nodePath.posix
  return p.join(root, ...rel.split("/").filter((s) => s !== ""))
}
export async function pathExists(fs: PluginFs, p: string): Promise<boolean> {
  try { await fs.access(p); return true } catch { return false }
}
const SKIP_DIRS = new Set([".git", "node_modules", ".claude-plugin"])

/**
 * Checks a custom path declared in plugin.json. Returns the cleaned
 * plugin-relative path (with `/`) or a refusal reason. A value that is
 * not text, is empty, absolute, uses a URI scheme, contains control
 * characters, or escapes the plugin folder is refused (and listed).
 */
function checkCustomPath(
  value: unknown, root: string, platform: string,
): { ok: true; rel: string } | { ok: false; reason: string } {
  if (typeof value !== "string") return { ok: false, reason: `Caminho declarado em plugin.json não é texto («${String(value)}»): recusado.` }
  const raw = value.trim()
  if (raw === "") return { ok: false, reason: "Caminho declarado em plugin.json vazio: recusado." }
  if (/[\0-\x1f\x7f]/.test(raw)) return { ok: false, reason: `Caminho declarado em plugin.json com caracteres de controlo: recusado («${value}»).` }
  const p = platform === "win32" ? nodePath.win32 : nodePath.posix
  if (p.isAbsolute(raw) || /^[A-Za-z][A-Za-z0-9+.-]*:/.test(raw)) {
    return { ok: false, reason: `Caminho declarado em plugin.json absoluto ou com esquema: recusado («${value}»).` }
  }
  const full = p.normalize(p.join(root, raw))
  const relToRoot = p.relative(root, full)
  if (relToRoot === ".." || relToRoot.startsWith(".." + p.sep) || p.isAbsolute(relToRoot)) {
    return { ok: false, reason: `Caminho declarado em plugin.json fora da pasta do plugin: recusado («${value}»).` }
  }
  if (relToRoot === "") return { ok: false, reason: "Caminho declarado em plugin.json aponta para a pasta do plugin: recusado." }
  return { ok: true, rel: relToRoot.replace(/\\/g, "/") }
}

/**
 * Classifies one walked file. Order matters: custom paths first (longest
 * matching prefix wins), then the standard layout. Skill files are only
 * recognised inside a skill folder (a folder with SKILL.md); the caller
 * resolves skill folders after the walk and reclassifies.
 */
function classifyRel(
  rel: string,
  customPrefix: ReadonlyArray<{ prefix: string; kind: ScannedFile["kind"] }>,
): ScannedFile["kind"] {
  let best: { kind: ScannedFile["kind"]; len: number } | undefined
  for (const c of customPrefix) {
    if (rel === c.prefix || rel.startsWith(c.prefix + "/")) {
      if (!best || c.prefix.length > best.len) best = { kind: c.kind, len: c.prefix.length }
    }
  }
  if (best) {
    // A custom skill folder must contain SKILL.md; handled after the walk.
    return best.kind
  }
  if (rel === ".mcp.json") return "mcp"
  if (rel === "hooks/hooks.json") return "hooks"
  const parts = rel.split("/")
  if (parts[0] === "agents" && parts.length === 2 && /\.md$/i.test(parts[1] ?? "")) return "agent"
  if (parts[0] === "commands" && parts.length >= 2 && /\.md$/i.test(rel)) return "command"
  if (parts[0] === "skills" && parts.length >= 3) return "skill"
  return "other"
}

const IMAGE_EXT = /\.(?:png|jpe?g|gif|webp|svg|ico|bmp|avif)$/i
function isScriptFile(rel: string): boolean {
  if (/\.md$/i.test(rel) || /\.txt$/i.test(rel)) return false
  if (IMAGE_EXT.test(rel)) return false
  return true
}

function hookId(index: number, event: string, command: string): string {
  return `hook-${index}-${event}-${command.length}`
}
async function readManifestFile(
  manifestPath: string, realRoot: string, fs: PluginFs, platform: string,
): Promise<{ ok: true; parsed: Record<string, unknown> } | { ok: false; message: string }> {
  const rel = ".claude-plugin/plugin.json"
  if (!(await pathExists(fs, manifestPath))) {
    return { ok: false, message: `Pasta sem .claude-plugin/plugin.json («${rel}» não encontrado): importação recusada.` }
  }
  // Real path FIRST: a manifest reached through a link to outside is
  // refused before any content is read.
  let realManifest: string
  try { realManifest = await fs.realpath(manifestPath) } catch {
    return { ok: false, message: `Não consegui resolver «${rel}»: importação recusada.` }
  }
  if (!isInside(realManifest, realRoot, platform)) {
    return { ok: false, message: "plugin.json aponta para fora da pasta do plugin: importação recusada." }
  }
  // Size BEFORE reading: lstat (itself, if a file) else stat (the target).
  let lst: Awaited<ReturnType<PluginFs["lstat"]>>
  try { lst = await fs.lstat(manifestPath) } catch {
    return { ok: false, message: `Não consegui ler «${rel}»: importação recusada.` }
  }
  const actualSize = lst.isFile() ? lst.size : (await fs.stat(manifestPath).catch(() => undefined))?.size
  if (actualSize !== undefined && actualSize > PLUGIN_MANIFEST_MAX_BYTES) {
    return { ok: false, message: `plugin.json maior que ${PLUGIN_MANIFEST_MAX_BYTES} bytes: importação recusada.` }
  }
  let text: string
  try { text = (await fs.readFile(manifestPath)).toString("utf8") } catch {
    return { ok: false, message: `Não consegui ler «${rel}»: importação recusada.` }
  }
  if (Buffer.byteLength(text, "utf8") > PLUGIN_MANIFEST_MAX_BYTES) {
    return { ok: false, message: `plugin.json maior que ${PLUGIN_MANIFEST_MAX_BYTES} bytes: importação recusada.` }
  }
  let parsed: unknown
  try { parsed = JSON.parse(text.replace(/^\uFEFF/, "")) } catch {
    return { ok: false, message: "plugin.json inválido (JSON inválido): importação recusada." }
  }
  if (!isRecord(parsed)) {
    return { ok: false, message: "plugin.json inválido (não é um objeto JSON): importação recusada." }
  }
  return { ok: true, parsed }
}

/**
 * Scans a plugin folder. Returns `{kind:"error", message}` when
 * `.claude-plugin/plugin.json` is missing, invalid JSON, not an object,
 * larger than 1 MB, or its real path leaves the folder. Otherwise walks
 * the tree counting EVERY directory entry (files and folders), stopping
 * the whole walk at the entry limit, accepting only regular files whose
 * real path stays inside the plugin (a link to a folder is refused).
 * Custom paths from plugin.json that are refused are listed; the
 * `refused` list is capped (100 entries, then one summary line).
 * Returns clear `agents`/`commands`/`skills` lists (a skill folder
 * without SKILL.md is refused; `scripts` = files that are not .md/.txt
 * or images).
 */
export async function scanPluginFolder(
  folder: string,
  fs: PluginFs = nodePluginFs,
  platform: string = process.platform,
): Promise<PluginScanResult> {
  const p = platform === "win32" ? nodePath.win32 : nodePath.posix
  const root = folder
  let realRoot: string
  try { realRoot = await fs.realpath(root) } catch {
    return { kind: "error", message: "Não consegui resolver a pasta do plugin: importação recusada." }
  }
  const manifestPath = p.join(root, ".claude-plugin", "plugin.json")
  const manifestRes = await readManifestFile(manifestPath, realRoot, fs, platform)
  if (!manifestRes.ok) return { kind: "error", message: manifestRes.message }
  const manifest = manifestRes.parsed

  const refusedRaw: RefusedEntry[] = []
  const pushRefused = (entry: RefusedEntry): void => { refusedRaw.push(entry) }

  // Custom paths: accepted prefix map + refusals listed.
  const custom: Array<{ prefix: string; kind: ScannedFile["kind"] }> = []
  const collectCustom = (value: unknown, kind: ScannedFile["kind"], field: string): void => {
    const items: unknown[] = Array.isArray(value) ? value : [value]
    for (const v of items) {
      const checked = checkCustomPath(v, root, platform)
      if (!checked.ok) {
        pushRefused({ source: typeof v === "string" ? v : `${field}: ${String(v)}`, rel: typeof v === "string" ? v : field, reason: checked.reason })
        continue
      }
      custom.push({ prefix: checked.rel, kind })
    }
  }
  if ("agents" in manifest) collectCustom(manifest.agents, "agent", "agents")
  if ("commands" in manifest) collectCustom(manifest.commands, "command", "commands")
  if ("skills" in manifest) collectCustom(manifest.skills, "skill", "skills")

  // MCP / hooks can be inline or files (string/array of paths). ALL files read.
  let inlineMcp: Record<string, unknown> | undefined
  let inlineHooks: Record<string, unknown> | undefined
  const mcpPaths: string[] = []
  const hooksPaths: string[] = []
  const collectMcpHooks = (value: unknown, kind: "mcp" | "hooks"): void => {
    if (isRecord(value)) {
      if (kind === "mcp") inlineMcp = value; else inlineHooks = value
      return
    }
    const items: unknown[] = Array.isArray(value) ? value : [value]
    for (const v of items) {
      const checked = checkCustomPath(v, root, platform)
      if (!checked.ok) {
        pushRefused({ source: typeof v === "string" ? v : `${kind}: ${String(v)}`, rel: typeof v === "string" ? v : kind, reason: checked.reason })
        continue
      }
      if (kind === "mcp") mcpPaths.push(checked.rel); else hooksPaths.push(checked.rel)
    }
  }
  if ("mcpServers" in manifest) collectMcpHooks(manifest.mcpServers, "mcp")
  if ("hooks" in manifest) collectMcpHooks(manifest.hooks, "hooks")

  const files: ScannedFile[] = []
  let totalBytes = 0
  let entryCount = 0
  let entryLimitHit = false
  let totalBytesHit = false

  const walk = async (dir: string, depth: number): Promise<void> => {
    if (entryLimitHit) return
    if (depth > PLUGIN_SCAN_MAX_DEPTH) {
      pushRefused({ source: dir, rel: relSlash(root, dir, platform), reason: `Profundidade máxima (${PLUGIN_SCAN_MAX_DEPTH}) excedida.` })
      return
    }
    let names: string[]
    try { names = await fs.readdir(dir) } catch { return }
    names.sort()
    for (const name of names) {
      if (entryLimitHit) return
      entryCount++
      if (entryCount > PLUGIN_SCAN_MAX_TOTAL_ENTRIES) {
        if (!entryLimitHit) {
          entryLimitHit = true
          pushRefused({ source: dir, rel: relSlash(root, dir, platform), reason: `Limite de entradas (${PLUGIN_SCAN_MAX_TOTAL_ENTRIES}) atingido: varredura interrompida.` })
        }
        return
      }
      const full = p.join(dir, name)
      const rel = relSlash(root, full, platform)
      let lst: Awaited<ReturnType<PluginFs["lstat"]>>
      try { lst = await fs.lstat(full) } catch { continue }
      if (lst.isDirectory() && !lst.isSymbolicLink()) {
        if (SKIP_DIRS.has(name) && dir === root) continue
        await walk(full, depth + 1)
        continue
      }
      // File or link: follow the link only to check it ends at a regular file inside.
      let stat: Awaited<ReturnType<PluginFs["stat"]>>
      try { stat = await fs.stat(full) } catch {
        pushRefused({ source: full, rel, reason: "Ficheiro ilegível: recusado." })
        continue
      }
      if (!stat.isFile()) {
        pushRefused({ source: full, rel, reason: "Entrada não é um ficheiro regular (pasta ou ligação para pasta): recusada." })
        continue
      }
      let real: string
      try { real = await fs.realpath(full) } catch {
        pushRefused({ source: full, rel, reason: "Não consegui resolver o caminho real do ficheiro: recusado." })
        continue
      }
      if (!isInside(real, realRoot, platform)) {
        pushRefused({ source: full, rel, reason: "Symlink/junction para fora da pasta do plugin: recusado." })
        continue
      }
      const size = stat.size
      if (size > PLUGIN_SCAN_MAX_FILE_BYTES) {
        pushRefused({ source: full, rel, reason: `Ficheiro maior que ${PLUGIN_SCAN_MAX_FILE_BYTES} bytes: recusado.` })
        continue
      }
      if (files.length >= PLUGIN_SCAN_MAX_FILES) {
        if (!entryLimitHit) {
          entryLimitHit = true
          pushRefused({ source: full, rel, reason: `Limite de ficheiros (${PLUGIN_SCAN_MAX_FILES}) atingido: varredura interrompida.` })
        }
        return
      }
      if (totalBytes + size > PLUGIN_SCAN_MAX_TOTAL_BYTES) {
        if (!totalBytesHit) {
          totalBytesHit = true
          pushRefused({ source: full, rel, reason: "Tamanho total do plugin excedido: recusado." })
        }
        continue
      }
      totalBytes += size
      files.push({ source: full, rel, kind: classifyRel(rel, custom), size })
    }
  }
  if (await pathExists(fs, root)) await walk(root, 0)

  // Custom files/folders declared but missing: list refused (once per path).
  const seenCustom = new Set<string>()
  for (const c of custom) {
    const key = `${c.kind}:${c.prefix}`
    if (seenCustom.has(key)) continue
    seenCustom.add(key)
    const covered = files.some((f) => f.rel === c.prefix || f.rel.startsWith(c.prefix + "/"))
    if (!covered) {
      const full = joinRel(root, c.prefix, platform)
      if (!(await pathExists(fs, full))) {
        pushRefused({ source: full, rel: c.prefix, reason: "Caminho declarado em plugin.json não existe: ignorado." })
      }
    }
  }

  // MCP paths declared but missing.
  for (const rel of mcpPaths) {
    if (!files.some((f) => f.rel === rel)) {
      const full = joinRel(root, rel, platform)
      if (!(await pathExists(fs, full))) pushRefused({ source: full, rel, reason: "Caminho MCP declarado em plugin.json não existe: ignorado." })
    }
  }
  for (const rel of hooksPaths) {
    if (!files.some((f) => f.rel === rel)) {
      const full = joinRel(root, rel, platform)
      if (!(await pathExists(fs, full))) pushRefused({ source: full, rel, reason: "Caminho de hooks declarado em plugin.json não existe: ignorado." })
    }
  }

  // --- agents / commands lists (only `.md` files count) ---
  const agents: ScannedAgent[] = []
  const commands: ScannedCommand[] = []
  for (const f of files) {
    if (f.kind === "agent" && /\.md$/i.test(f.rel)) {
      const name = f.rel.split("/").pop()?.replace(/\.md$/i, "") ?? ""
      agents.push({ rel: f.rel, name })
    } else if (f.kind === "command" && /\.md$/i.test(f.rel)) {
      // Name = path below the commands folder that declared it (standard
      // `commands/` or the custom prefix), never just the file stem.
      let name: string | undefined
      if (f.rel.startsWith("commands/")) name = f.rel.slice("commands/".length)
      else {
        const c = [...custom].filter((x) => x.kind === "command").sort((a, b) => b.prefix.length - a.prefix.length)
          .find((x) => f.rel === x.prefix || f.rel.startsWith(x.prefix + "/"))
        if (c) {
          const below = f.rel.slice(c.prefix.length).replace(/^\//, "")
          // A custom path naming the FILE itself ("commands": ["./custom/x.md"]):
          // below the prefix is empty, so use the file name.
          name = below === "" ? (f.rel.split("/").pop() ?? "") : below
        }
      }
      if (name === undefined || name === "") continue
      commands.push({ rel: f.rel, name: name.replace(/\.md$/i, "") })
    }
  }

  // --- skills: standard skills/<name>/ plus custom folders ---
  const skillFolders = new Map<string, { folder: string; name: string }>()
  // A skill folder is a folder containing SKILL.md DIRECTLY (never the
  // plugin root itself: a root SKILL.md makes no empty skill folder).
  const skillMdFiles = files.filter((f) => /^(?!SKILL\.md$).+\/SKILL\.md$/i.test(f.rel))
  for (const sm of skillMdFiles) {
    const folder = sm.rel.replace(/\/SKILL\.md$/i, "")
    const name = folder.split("/").pop() ?? ""
    if (folder !== "" && !skillFolders.has(folder)) skillFolders.set(folder, { folder, name })
  }
  // Custom skill folders: the declared folder itself (SKILL.md direct)
  // or sub-folders with SKILL.md.
  for (const c of custom.filter((x) => x.kind === "skill")) {
    for (const sm of skillMdFiles) {
      if (sm.rel === `${c.prefix}/SKILL.md` || sm.rel.startsWith(c.prefix + "/")) {
        const folder = sm.rel.replace(/\/SKILL\.md$/i, "")
        const name = folder.split("/").pop() ?? ""
        if (folder !== "" && !skillFolders.has(folder)) skillFolders.set(folder, { folder, name })
      }
    }
  }
  // Any folder under skills/ without SKILL.md is a refused skill folder.
  const standardSkillFolders = new Set<string>()
  for (const f of files) {
    if (f.rel.startsWith("skills/")) {
      const rest = f.rel.slice("skills/".length)
      const seg = rest.split("/")[0]
      if (seg) standardSkillFolders.add(`skills/${seg}`)
    }
  }
  for (const folder of standardSkillFolders) {
    if (!skillFolders.has(folder)) {
      // Maybe a nested skill inside it (skills/<group>/<name>/SKILL.md) — then
      // the group folder itself has no SKILL.md: refuse the group folder only
      // if it has no recognised skill inside it.
      const hasInner = [...skillFolders.keys()].some((k) => k.startsWith(folder + "/"))
      if (!hasInner) {
        pushRefused({ source: joinRel(root, folder, platform), rel: folder, reason: `Pasta de skill sem SKILL.md: recusada («${folder}»).` })
      }
    }
  }
  // Custom skill folders without any SKILL.md: refused.
  for (const c of custom.filter((x) => x.kind === "skill")) {
    const has = [...skillFolders.keys()].some((k) => k === c.prefix || k.startsWith(c.prefix + "/"))
    if (!has) {
      const full = joinRel(root, c.prefix, platform)
      if (await pathExists(fs, full)) {
        pushRefused({ source: full, rel: c.prefix, reason: `Pasta de skill indicada em plugin.json sem SKILL.md: recusada («${c.prefix}»).` })
      }
    }
  }

  const skills: ScannedSkill[] = []
  for (const sf of [...skillFolders.values()].sort((a, b) => a.folder.localeCompare(b.folder))) {
    const prefix = sf.folder + "/"
    const skillFiles = files.filter((f) => f.rel.startsWith(prefix))
    for (const f of skillFiles) f.kind = "skill"
    const scripts = skillFiles.filter((f) => isScriptFile(f.rel)).map((f) => f.rel)
    skills.push({
      relFolder: sf.folder,
      name: sf.name,
      files: skillFiles.map((f) => ({ rel: f.rel, source: f.source, size: f.size })),
      scripts,
    })
  }
  // Reclassify files that were under a refused skill folder back to other,
  // so plan never imports them as skills.
  for (const f of files) {
    if (f.kind === "skill" && !skills.some((s) => f.rel.startsWith(s.relFolder + "/"))) f.kind = "other"
  }

  // --- MCP servers (inline and/or every declared file) ---
  const warnings: string[] = []
  const mcpEntries: ScannedMcpEntry[] = []
  const mcpNameSeen = new Map<string, string>() // name -> origin label
  const addMcpSource = (servers: Record<string, unknown>, origin: string): void => {
    for (const name of Object.keys(servers)) {
      if (mcpNameSeen.has(name)) {
        warnings.push(`Servidor MCP «${name}» duplicado (${origin} e ${mcpNameSeen.get(name)}): conflito nomeado — a segunda definição é ignorada.`)
        pushRefused({ source: origin, rel: name, reason: `Servidor MCP «${name}» duplicado: conflito entre «${origin}» e «${mcpNameSeen.get(name)}».` })
        continue
      }
      mcpNameSeen.set(name, origin)
      if (isRecord(servers[name])) mcpEntries.push({ name, config: servers[name] as Record<string, unknown> })
    }
  }
  const readMcpFile = async (rel: string): Promise<Record<string, unknown> | undefined> => {
    // ONLY files the walk accepted: a declared file the scan refused
    // (link to outside, too large) is never read back.
    const f = files.find((x) => x.rel === rel)
    if (!f) {
      pushRefused({ source: rel, rel, reason: "Ficheiro MCP declarado não está na varredura (recusado ou ausente): nunca lido." })
      return undefined
    }
    const source = f.source
    try {
      const text = (await fs.readFile(source)).toString("utf8")
      const parsed: unknown = JSON.parse(text.replace(/^\uFEFF/, ""))
      if (!isRecord(parsed)) {
        pushRefused({ source, rel, reason: "Ficheiro MCP não é um objeto JSON válido: ignorado." })
        return undefined
      }
      return isRecord(parsed.mcpServers) ? (parsed.mcpServers as Record<string, unknown>) : parsed
    } catch {
      pushRefused({ source, rel, reason: "O ficheiro MCP não é JSON válido: ignorado." })
      return undefined
    }
  }
  if (inlineMcp) addMcpSource(inlineMcp, "plugin.json (inline)")
  const mcpFileRels = [...new Set([...mcpPaths, ...(files.some((f) => f.rel === ".mcp.json") ? [".mcp.json"] : [])])]
  for (const rel of mcpFileRels) {
    const servers = await readMcpFile(rel)
    if (servers) addMcpSource(servers, rel)
  }
  // Keep files kind in sync for UI.
  for (const f of files) if (f.rel === ".mcp.json" || mcpFileRels.includes(f.rel)) f.kind = "mcp"

  // --- hooks (inline and/or every declared file); keep conversion warnings ---
  const scannedHooks: ScannedHook[] = []
  const addHooksSource = (parsed: unknown, origin: string): void => {
    const conv = convertClaudeHooks(parsed, { pluginRoot: realRoot, platform })
    warnings.push(...conv.warnings)
    let base = scannedHooks.length
    for (const h of conv.hooks) {
      const id = hookId(base, h.event, h.command)
      base++
      scannedHooks.push({ id, event: h.event, ...(h.matcher !== undefined ? { matcher: h.matcher } : {}), command: h.command })
    }
  }
  if (inlineHooks) addHooksSource(inlineHooks, "plugin.json (inline)")
  const hooksFileRels = [...new Set([...hooksPaths, ...(files.some((f) => f.rel === "hooks/hooks.json") ? ["hooks/hooks.json"] : [])])]
  for (const rel of hooksFileRels) {
    const f = files.find((x) => x.rel === rel)
    if (!f) {
      pushRefused({ source: rel, rel, reason: "Ficheiro de hooks declarado não está na varredura (recusado ou ausente): nunca lido." })
      continue
    }
    const source = f.source
    try {
      const text = (await fs.readFile(source)).toString("utf8")
      const parsed: unknown = JSON.parse(text.replace(/^\uFEFF/, ""))
      addHooksSource(parsed, rel)
    } catch {
      pushRefused({ source, rel, reason: "O ficheiro de hooks não é JSON válido: ignorado." })
    }
  }
  for (const f of files) if (f.rel === "hooks/hooks.json" || hooksFileRels.includes(f.rel)) f.kind = "hooks"

  // Cap refused with a single summary line.
  const refused: RefusedEntry[] = refusedRaw.length > PLUGIN_REFUSED_MAX
    ? [...refusedRaw.slice(0, PLUGIN_REFUSED_MAX - 1), { source: "", rel: "", reason: `e mais ${refusedRaw.length - (PLUGIN_REFUSED_MAX - 1)} recusados…` }]
    : refusedRaw

  return {
    kind: "ok", root, realRoot, manifest, files, refused,
    agents, commands, skills, mcpServers: mcpEntries, hooks: scannedHooks, warnings,
  }
}

