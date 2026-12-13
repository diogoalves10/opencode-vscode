/**
 * Plan / write for importing a Claude Code plugin folder (T72).
 * No `vscode` import; filesystem is injected (`node:fs/promises` fits).
 * The scan lives in `src/core/pluginScan.ts` (re-exported here).
 *
 * Security: plugin content is hostile until proven otherwise.
 * - every scanned file's real path must stay inside the plugin folder;
 * - target names are checked segment by segment before any join;
 * - two sources with one target (case-insensitive) refuse both;
 * - a skill is one unit: file-level refusals and collisions refuse the
 *   whole skill, and an existing target folder skips the whole skill;
 * - existing targets: nothing changes without an explicit per-target
 *   "replace" decision (files, by skill folder target for skills) or
 *   per-MCP-name "replace" decision.
 *
 * `opencode.json` and `chat-hooks.json` are NOT written by write():
 * the plan carries pure merge functions that run 2 calls.
 */
import * as nodePath from "node:path"
import { randomUUID } from "node:crypto"
import { fileSegmentError } from "./plugins.ts"
import {
  convertAgentMarkdown,
  convertCommandMarkdown,
  convertMcpJson,
  mergeHooksText,
  type HooksMerge,
} from "./pluginConvert.ts"
import { mergeMcpIntoProjectConfig, type McpServerConfig } from "./mcp.ts"
import {
  PLUGIN_SCAN_MAX_FILE_BYTES,
  isInside,
  nodePluginFs,
  normKey,
  pathExists,
  type PluginFs,
  type PluginScanResult,
  type RefusedEntry,
  type RunLine,
} from "./pluginScan.ts"

function isRecord(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v)
}

export {
  PLUGIN_MANIFEST_MAX_BYTES,
  PLUGIN_REFUSED_MAX,
  PLUGIN_SCAN_MAX_DEPTH,
  PLUGIN_SCAN_MAX_FILE_BYTES,
  PLUGIN_SCAN_MAX_FILES,
  PLUGIN_SCAN_MAX_TOTAL_BYTES,
  PLUGIN_SCAN_MAX_TOTAL_ENTRIES,
  isInside,
  nodePluginFs,
  scanPluginFolder,
  type PluginFs,
  type PluginScan,
  type PluginScanError,
  type PluginScanOk,
  type PluginScanResult,
  type RefusedEntry,
  type RunLine,
  type ScannedAgent,
  type ScannedCommand,
  type ScannedFile,
  type ScannedHook,
  type ScannedMcpEntry,
  type ScannedSkill,
  type ScannedSkillFile,
} from "./pluginScan.ts"

// ---------- plan ----------

export interface PlanItem {
  source: string
  target: string
  kind: "agent" | "command" | "skill"
  conflict?: "existing"
  warnings: string[]
  commands?: string[]
  content?: string
  /** Skill folder target (`.opencode/skill/<name>`), for per-skill decisions. */
  skillTarget?: string
}

export interface ImportPlan {
  items: PlanItem[]
  refused: RefusedEntry[]
  /** Per-target decisions ("skip" default; only explicit "replace" overwrites). Skills key by folder target. */
  decisions: Record<string, "skip" | "replace">
  /** Real project root (carried for write-time re-checks). */
  projectRealRoot: string
  /** Real plugin root (carried for source re-checks at write time). */
  pluginRealRoot: string
  mergeMcpInto: (config: Record<string, unknown>) =>
    | { kind: "ok"; config: Record<string, unknown>; skipped: string[]; written: string[] }
    | { kind: "error"; message: string }
  mergeHooksInto: (presentText: string | undefined) => HooksMerge & { needsApprovalNote: boolean }
  mcpConflicts: string[]
  /** Names of the chosen MCP servers carrying a literal secret. */
  secretServers: string[]
  warnings: string[]
  runs: Array<{ kind: "mcp-local" | "mcp-remote" | "hook" | "command-shell" | "skill-script"; name: string; command: string; envVars: string[] }>
}

export interface PlanChoices {
  agents: string[]
  commands: string[]
  skills: string[]
  mcpServers: string[]
  hooks: string[]
  decisions?: Record<string, "skip" | "replace">
  mcpDecisions?: Record<string, "skip" | "replace">
}

export interface ProjectInfo {
  root: string
  realRoot: string
  hooksText?: string
  config?: Record<string, unknown>
  catalog?: readonly string[]
}

/** Checks every segment BEFORE any join (join removes `..`). */
function unsafeSegmentReason(segments: string[]): string | undefined {
  for (const seg of segments) {
    const err = fileSegmentError(seg)
    if (err) return err
  }
  return undefined
}

function targetKey(target: string, platform: string): string {
  return normKey(target, platform)
}

async function nearestReal(
  fs: PluginFs, target: string, p: typeof nodePath.win32 | typeof nodePath.posix,
): Promise<string> {
  let cur = target
  const rest: string[] = []
  for (;;) {
    try {
      const rp = await fs.realpath(cur)
      return rest.length ? p.join(rp, ...rest) : rp
    } catch {
      const parent = p.dirname(cur)
      if (parent === cur) return target
      rest.unshift(p.basename(cur))
      cur = parent
    }
  }
}

/**
 * Builds the import plan before any write. Every target segment is
 * validated before joining; duplicate targets (case-insensitive) refuse
 * both sources; existing targets are marked `conflict:"existing"` and
 * are only ever changed with an explicit per-target "replace" decision.
 * `runs` lists everything that can execute because of this import.
 */
export async function planPluginImport(
  scan: PluginScanResult,
  choices: PlanChoices,
  project: ProjectInfo,
  fsImpl: PluginFs = nodePluginFs,
  platform: string = process.platform,
): Promise<ImportPlan> {
  if (scan.kind === "error") {
    const base = mergeHooksText(undefined, [])
    const emptyHooks: HooksMerge & { needsApprovalNote: boolean } = { ...base, needsApprovalNote: false } as HooksMerge & { needsApprovalNote: boolean }
    return {
      items: [], refused: [{ source: "", rel: "", reason: scan.message }],
      decisions: {},
      projectRealRoot: project.realRoot, pluginRealRoot: "",
      mergeMcpInto: (config) => ({ kind: "ok", config, skipped: [], written: [] }),
      mergeHooksInto: () => emptyHooks,
      mcpConflicts: [], secretServers: [], warnings: [scan.message], runs: [],
    }
  }
  const p = platform === "win32" ? nodePath.win32 : nodePath.posix
  const items: PlanItem[] = []
  const refused: RefusedEntry[] = [...scan.refused]
  const warnings: string[] = [...scan.warnings]
  const runs: ImportPlan["runs"] = []
  const targetMap = new Map<string, PlanItem>()
  const duplicateKeys = new Set<string>()

  /** Refuses every planned item of one skill (a skill is one unit). */
  const refuseSkillItems = (skillTargetKey: string, reason: string): void => {
    for (let i = items.length - 1; i >= 0; i--) {
      const it = items[i] as PlanItem
      if (it.kind === "skill" && it.skillTarget !== undefined && targetKey(it.skillTarget, platform) === skillTargetKey) {
        refused.push({ source: it.source, rel: it.source, reason })
        items.splice(i, 1)
      }
    }
  }

  const addItem = async (item: PlanItem, nameSegments: string[], extraSegmentsSource: string): Promise<boolean> => {
    if (item.target === "") {
      refused.push({ source: item.source, rel: extraSegmentsSource, reason: "Destino recusado: vazio." })
      return false
    }
    const segErr = unsafeSegmentReason(nameSegments)
    if (segErr) {
      refused.push({ source: item.source, rel: extraSegmentsSource, reason: `${segErr} (destino recusado).` })
      return false
    }
    const key = targetKey(item.target, platform)
    if (duplicateKeys.has(key)) {
      refused.push({ source: item.source, rel: item.source, reason: `Destino duplicado recusado (já recusado): «${item.target}».` })
      return false
    }
    const prior = targetMap.get(key)
    if (prior) {
      duplicateKeys.add(key)
      targetMap.delete(key)
      const priorIndex = items.indexOf(prior)
      if (priorIndex >= 0) items.splice(priorIndex, 1)
      refused.push({ source: prior.source, rel: prior.source, reason: `Destino duplicado recusado (dois ficheiros, um destino): «${prior.target}».` })
      refused.push({ source: item.source, rel: item.source, reason: `Destino duplicado recusado (dois ficheiros, um destino): «${item.target}».` })
      warnings.push(`Dois ficheiros do plugin apontam para o mesmo destino: «${item.target}».`)
      // A collision inside a skill refuses the whole skill.
      if (prior.kind === "skill" && prior.skillTarget !== undefined || item.kind === "skill" && item.skillTarget !== undefined) {
        const st = (prior.skillTarget ?? item.skillTarget) as string
        refuseSkillItems(targetKey(st, platform), `Skill recusada como um todo (colisão de destino): «${st}».`)
      }
      return false
    }
    // Real-path check of the target (nearest existing ancestor).
    const real = await nearestReal(fsImpl, item.target, p)
    if (!isInside(real, project.realRoot, platform)) {
      refused.push({ source: item.source, rel: item.source, reason: `Destino fora do projeto por caminho real (symlink/junction): «${item.target}».` })
      return false
    }
    const exists = await pathExists(fsImpl, item.target)
    const finalItem: PlanItem = { ...item, ...(exists ? { conflict: "existing" as const } : {}) }
    targetMap.set(key, finalItem)
    items.push(finalItem)
    return true
  }

  const readText = async (source: string): Promise<string> => (await fsImpl.readFile(source)).toString("utf8")
  const fileByRel = new Map(scan.files.map((f) => [f.rel, f]))

  // Agents: stem comes from the scan list (name), checked before join.
  // Targets are built from project.realRoot (write works from the real root).
  for (const rel of choices.agents) {
    const file = fileByRel.get(rel)
    if (!file) continue
    const stem = scan.agents.find((a) => a.rel === rel)?.name ?? (rel.split("/").pop() ?? "").replace(/\.md$/i, "")
    const segErr = unsafeSegmentReason([stem + ".md"])
    if (segErr) { refused.push({ source: file.source, rel, reason: segErr }); continue }
    const target = p.join(project.realRoot, ".opencode", "agent", `${stem}.md`)
    try {
      const text = await readText(file.source)
      const conv = convertAgentMarkdown(text, stem, { catalog: project.catalog })
      warnings.push(...conv.warnings)
      if (conv.name === undefined) {
        refused.push({ source: file.source, rel, reason: `Agente recusado: ${conv.warnings.join(" ")}` })
        continue
      }
      await addItem({ source: file.source, target, kind: "agent", warnings: [...conv.warnings], content: conv.content }, [`${stem}.md`], rel)
    } catch {
      refused.push({ source: file.source, rel, reason: "Agente ilegível: recusado." })
    }
  }

  // Commands: keep sub-folders. Name = path under the folder that declared it.
  for (const rel of choices.commands) {
    const file = fileByRel.get(rel)
    if (!file) continue
    const name = scan.commands.find((c) => c.rel === rel)?.name ?? (rel.split("/").pop() ?? "").replace(/\.md$/i, "")
    const nameSegments = name.split("/")
    const fileName = `${nameSegments[nameSegments.length - 1]}.md`
    const segErr = unsafeSegmentReason([...nameSegments.slice(0, -1), fileName])
    if (segErr) { refused.push({ source: file.source, rel, reason: segErr }); continue }
    const target = p.join(project.realRoot, ".opencode", "command", ...nameSegments.slice(0, -1), fileName)
    try {
      const text = await readText(file.source)
      const conv = convertCommandMarkdown(text, { catalog: project.catalog })
      warnings.push(...conv.warnings)
      for (const cmd of conv.shellCommands) runs.push({ kind: "command-shell", name: rel, command: cmd, envVars: [] })
      await addItem({ source: file.source, target, kind: "command", warnings: [...conv.warnings], ...(conv.shellCommands.length ? { commands: conv.shellCommands } : {}), content: conv.content }, [...nameSegments.slice(0, -1), fileName], rel)
    } catch {
      refused.push({ source: file.source, rel, reason: "Comando ilegível: recusado." })
    }
  }

  // Skills: one unit. Two skills with the same target name refuse both;
  // a refused file refuses the whole skill.
  const skillNameOwner = new Map<string, string>()
  const skillTargetOf = (skillName: string): string => p.join(project.realRoot, ".opencode", "skill", skillName)
  for (const skillFolder of choices.skills) {
    const skill = scan.skills.find((s) => s.relFolder === skillFolder)
    if (!skill) continue
    const skillTarget = skillTargetOf(skill.name)
    const skillKey = targetKey(skillTarget, platform)
    const owner = skillNameOwner.get(skillKey)
    if (owner !== undefined && owner !== skillFolder) {
      refused.push({ source: skillFolder, rel: skillFolder, reason: `Skill recusada como um todo (nome duplicado «${skill.name}» com «${owner}»): «${skillFolder}».` })
      refuseSkillItems(skillKey, `Skill recusada como um todo (nome duplicado): «${skillTarget}».`)
      continue
    }
    skillNameOwner.set(skillKey, skillFolder)
    const insidePrefix = skill.relFolder + "/"
    let skillOk = true
    for (const sf of skill.files) {
      const inside = sf.rel.startsWith(insidePrefix) ? sf.rel.slice(insidePrefix.length) : sf.rel
      const insideSegs = inside.split("/")
      const segErr = unsafeSegmentReason([skill.name, ...insideSegs])
      if (segErr) {
        refused.push({ source: sf.source, rel: sf.rel, reason: `${segErr} (destino recusado).` })
        skillOk = false
        break
      }
      const target = p.join(project.realRoot, ".opencode", "skill", skill.name, ...insideSegs)
      const added = await addItem({ source: sf.source, target, kind: "skill", warnings: [], skillTarget }, [skill.name, ...insideSegs], sf.rel)
      if (!added) { skillOk = false; break }
    }
    if (!skillOk) {
      refuseSkillItems(skillKey, `Skill recusada como um todo (um ficheiro foi recusado): «${skillTarget}».`)
      continue
    }
    for (const scriptRel of skill.scripts) {
      runs.push({ kind: "skill-script", name: skillFolder, command: scriptRel, envVars: [] })
    }
  }

  // MCP: convert ONLY the chosen servers. Warnings of un-chosen servers
  // never enter the plan — no need to search names in warning text.
  const chosenNames = new Set(choices.mcpServers)
  const mcpConv = convertMcpJson(
    Object.fromEntries(scan.mcpServers.filter((e) => chosenNames.has(e.name)).map((e) => [e.name, e.config])),
    { pluginRoot: scan.realRoot, platform },
  )
  const chosenMcp = mcpConv.entries
  warnings.push(...mcpConv.warnings)
  const secretServers = chosenMcp.filter((e) => e.hasSecret).map((e) => e.name)
  const existingAtPlan: Record<string, unknown> = isRecord(project.config?.mcp) ? (project.config.mcp as Record<string, unknown>) : {}
  const mcpConflicts = chosenMcp.filter((e) => Object.hasOwn(existingAtPlan, e.name)).map((e) => e.name)
  const mcpDecisions = choices.mcpDecisions ?? {}
  const mergeMcpInto = (
    config: Record<string, unknown>,
  ): { kind: "ok"; config: Record<string, unknown>; skipped: string[]; written: string[] } | { kind: "error"; message: string } => {
    if (config.mcp !== undefined && !isRecord(config.mcp)) {
      return { kind: "error", message: "A chave «mcp» do opencode.json não é um objeto: não substituo sem perguntar. Edita-a à mão ou apaga-a e tenta outra vez." }
    }
    const currentMcp: Record<string, unknown> = isRecord(config.mcp) ? (config.mcp as Record<string, unknown>) : {}
    let next: Record<string, unknown> = { ...config }
    const skipped: string[] = []
    const written: string[] = []
    for (const entry of chosenMcp) {
      if (entry.name === "__proto__") { skipped.push(entry.name); continue }
      const existsNow = Object.hasOwn(currentMcp, entry.name)
      if (existsNow && mcpDecisions[entry.name] !== "replace") {
        skipped.push(entry.name)
        continue
      }
      next = mergeMcpIntoProjectConfig(next, entry.name, entry.config as McpServerConfig)
      written.push(entry.name)
    }
    return { kind: "ok", config: next, skipped, written }
  }
  for (const entry of chosenMcp) {
    if (entry.config.type === "local") {
      const argv = entry.config.command
      const envRec = (entry.config as unknown as { environment?: Record<string, string> }).environment
      const envNames = envRec ? Object.keys(envRec) : []
      const envSuffix = envNames.length ? ` (env: ${envNames.join(", ")})` : ""
      runs.push({ kind: "mcp-local", name: entry.name, command: argv.join(" ") + envSuffix, envVars: entry.envVars })
    } else {
      runs.push({ kind: "mcp-remote", name: entry.name, command: `${entry.name} → ${entry.config.url}`, envVars: entry.envVars })
    }
  }

  // Hooks: chosen by stable id.
  const chosenHookIds = new Set(choices.hooks)
  const chosenHooks = scan.hooks.filter((h) => chosenHookIds.has(h.id))
  for (const h of chosenHooks) {
    runs.push({ kind: "hook", name: h.id, command: h.command, envVars: [] })
  }
  const mergeHooksInto = (presentText: string | undefined): HooksMerge & { needsApprovalNote: boolean } => {
    const converted = chosenHooks.map((h) => ({
      event: h.event as never,
      ...(h.matcher !== undefined ? { matcher: h.matcher } : {}),
      command: h.command,
    }))
    const r = mergeHooksText(presentText, converted as never)
    return r.kind === "ok" ? { ...r, needsApprovalNote: true } : { ...r, needsApprovalNote: false }
  }

  return {
    items, refused, projectRealRoot: project.realRoot, pluginRealRoot: scan.realRoot,
    decisions: { ...(choices.decisions ?? {}) },
    mergeMcpInto, mergeHooksInto, mcpConflicts, secretServers, warnings, runs,
  }
}

// ---------- write ----------

export interface WriteOutcome {
  written: string[]
  skipped: Array<{ target: string; reason: string }>
  failed: Array<{ target: string; reason: string }>
}

/**
 * Writes planned files safely:
 * - carries the plan's real project root; every ancestor level and the
 *   temp file's folder are re-checked by real path before writing;
 * - a target that is itself a link (lstat) is refused — never followed;
 * - source re-checked at write time (inside plugin, regular file, size);
 * - writes to a new temp file in the real target folder with flag "wx",
 *   re-checks, then renames (replace) or links/renames without overwrite
 *   (new). Temp files are removed on failure.
 * - "skip" items (existing without explicit replace) are reported in
 *   `skipped`; a failure does not stop later items.
 */
export async function writePluginImport(
  plan: ImportPlan,
  fsImpl: PluginFs = nodePluginFs,
  platform: string = process.platform,
): Promise<WriteOutcome> {
  const p = platform === "win32" ? nodePath.win32 : nodePath.posix
  const written: string[] = []
  const skipped: WriteOutcome["skipped"] = []
  const failed: WriteOutcome["failed"] = []
  const decisions = plan.decisions

  // Skill units: a skill whose target folder exists may only be written
  // with an explicit "replace" on its FOLDER target — never mixed into a
  // user's existing skill.
  const skillFolderExists = new Map<string, boolean>()
  const checkSkillFolder = async (folderTarget: string): Promise<boolean> => {
    const k = targetKey(folderTarget, platform)
    const cached = skillFolderExists.get(k)
    if (cached !== undefined) return cached
    const exists = await pathExists(fsImpl, folderTarget)
    skillFolderExists.set(k, exists)
    return exists
  }

  for (const item of plan.items) {
    const target = item.target
    let tempPath: string | undefined
    try {
      // Decision key: file target normally; skill FOLDER target for skills.
      const decisionKey = item.kind === "skill" && item.skillTarget !== undefined ? item.skillTarget : target
      const decision = decisions[decisionKey] ?? decisions[targetKey(decisionKey, platform)]
      const isExisting = item.conflict === "existing"
      if (item.kind === "skill" && item.skillTarget !== undefined) {
        const folderExists = await checkSkillFolder(item.skillTarget)
        if (folderExists && decision !== "replace") {
          skipped.push({ target, reason: "Pasta de skill já existe e não há substituição explícita para ela: skill ignorada como um todo (skip)." })
          continue
        }
      } else if (isExisting && decision !== "replace") {
        skipped.push({ target, reason: "Destino já existe e não há substituição explícita para este destino: ignorado (skip)." })
        continue
      }

      // Target itself must not be a link: lstat check (never follow it).
      let targetLst: Awaited<ReturnType<PluginFs["lstat"]>> | undefined
      try { targetLst = await fsImpl.lstat(target) } catch { targetLst = undefined }
      if (targetLst?.isSymbolicLink()) {
        failed.push({ target, reason: "Destino é uma ligação (symlink/junction): recusado, nunca seguido." })
        continue
      }
      if (targetLst && !targetLst.isFile()) {
        failed.push({ target, reason: "Destino não é um ficheiro regular: recusado." })
        continue
      }
      const existsNow = targetLst !== undefined

      // Source re-check at write time (only for items with a source file).
      let data: Buffer | string
      if (item.content !== undefined) {
        data = item.content
      } else {
        if (item.source === "") { failed.push({ target, reason: "Sem fonte nem conteúdo convertido." }); continue }
        // Real path must stay inside the plugin.
        let realSource: string
        try { realSource = await fsImpl.realpath(item.source) } catch {
          failed.push({ target, reason: "Fonte ilegível (caminho real não resolve): recusado." }); continue
        }
        if (!isInside(realSource, plan.pluginRealRoot, platform)) {
          failed.push({ target, reason: "Fonte fora da pasta do plugin por caminho real: recusado." }); continue
        }
        let st: Awaited<ReturnType<PluginFs["stat"]>>
        try { st = await fsImpl.stat(item.source) } catch {
          failed.push({ target, reason: "Fonte ilegível: recusado." }); continue
        }
        if (!st.isFile()) {
          failed.push({ target, reason: "Fonte não é um ficheiro regular: recusado." }); continue
        }
        if (st.size > PLUGIN_SCAN_MAX_FILE_BYTES) {
          failed.push({ target, reason: `Fonte maior que ${PLUGIN_SCAN_MAX_FILE_BYTES} bytes: recusado.` }); continue
        }
        data = await fsImpl.readFile(item.source)
      }

      // Create parent folders one level at a time, checking real path each level.
      const parentDir = p.dirname(target)
      // Relative segments from project root to parentDir.
      const relParent = p.relative(p.join(plan.projectRealRoot), parentDir)
      // Build lexical path from the real root by walking segments.
      const segments = relParent === "" ? [] : relParent.split(p.sep).filter((s) => s !== "")
      let curReal = plan.projectRealRoot
      for (const seg of segments) {
        curReal = p.join(curReal, seg)
        // If this level exists as a link, refuse.
        let lst: Awaited<ReturnType<PluginFs["lstat"]>> | undefined
        try { lst = await fsImpl.lstat(curReal) } catch { lst = undefined }
        if (lst?.isSymbolicLink()) {
          failed.push({ target, reason: "Pasta intermédia é uma ligação (symlink/junction): recusado, nunca seguido." })
          tempPath = undefined
          throw new Error("__abort__")
        }
        if (!lst) {
          await fsImpl.mkdir(curReal)
          lst = await fsImpl.lstat(curReal).catch(() => undefined)
          if (lst?.isSymbolicLink()) {
            failed.push({ target, reason: "Pasta intermédia criada é uma ligação: recusado." })
            throw new Error("__abort__")
          }
        } else if (!lst.isDirectory()) {
          failed.push({ target, reason: "Pasta intermédia não é uma pasta: recusado." })
          throw new Error("__abort__")
        }
        let realCur: string
        try { realCur = await fsImpl.realpath(curReal) } catch {
          failed.push({ target, reason: "Não consegui resolver a pasta intermédia: recusado." })
          throw new Error("__abort__")
        }
        if (!isInside(realCur, plan.projectRealRoot, platform)) {
          failed.push({ target, reason: "Pasta intermédia fora do projeto por caminho real (symlink/junction): recusado." })
          throw new Error("__abort__")
        }
        curReal = realCur
      }
      const realTargetFolder = curReal

      // Temp file in the real target folder with flag "wx".
      tempPath = p.join(realTargetFolder, `.opencode-import-${randomUUID()}.tmp`)
      await fsImpl.writeFile(tempPath, data, { flag: "wx" })

      // Re-check real path of the temp folder before publishing.
      let realFolderNow: string
      try { realFolderNow = await fsImpl.realpath(realTargetFolder) } catch {
        await fsImpl.unlink(tempPath).catch(() => undefined)
        failed.push({ target, reason: "Pasta de destino ilegível antes de publicar: recusado." })
        continue
      }
      if (!isInside(realFolderNow, plan.projectRealRoot, platform)) {
        await fsImpl.unlink(tempPath).catch(() => undefined)
        failed.push({ target, reason: "Pasta de destino fora do projeto por caminho real: recusado." })
        continue
      }
      // Also re-check the claimed target folder real path.
      const expectedTarget = p.join(realFolderNow, p.basename(target))
      if (!isInside(expectedTarget, plan.projectRealRoot, platform)) {
        await fsImpl.unlink(tempPath).catch(() => undefined)
        failed.push({ target, reason: "Destino fora do projeto por caminho real: recusado." })
        continue
      }

      // Publish into the REAL target folder, never the plan-time path.
      const publishTarget = p.join(realFolderNow, p.basename(target))
      if (decision === "replace" && existsNow) {
        // Replace: rename over the existing file.
        await fsImpl.rename(tempPath, publishTarget)
        written.push(target)
      } else {
        // New file: link without overwrite when available; the fallback
        // writes with flag "wx" at the target, never a bare rename that
        // could overwrite a file that appeared in between.
        try {
          await fsImpl.link(tempPath, publishTarget)
          await fsImpl.unlink(tempPath).catch(() => undefined)
          written.push(target)
        } catch (linkErr) {
          if (await pathExists(fsImpl, publishTarget)) {
            await fsImpl.unlink(tempPath).catch(() => undefined)
            failed.push({ target, reason: "O destino apareceu depois do plano: recusado sem sobrescrever." })
            continue
          }
          const code = (linkErr as { code?: unknown })?.code
          if (code === "EXDEV" || code === "EPERM" || code === "ENOTSUP" || code === "EOPNOTSUPP") {
            try {
              await fsImpl.writeFile(publishTarget, data, { flag: "wx" })
              await fsImpl.unlink(tempPath).catch(() => undefined)
              written.push(target)
            } catch (wxErr) {
              await fsImpl.unlink(tempPath).catch(() => undefined)
              const msg = wxErr instanceof Error ? wxErr.message : String(wxErr)
              failed.push({ target, reason: `Não consegui publicar sem sobrescrever: ${msg}` })
            }
          } else {
            await fsImpl.unlink(tempPath).catch(() => undefined)
            const msg = linkErr instanceof Error ? linkErr.message : String(linkErr)
            failed.push({ target, reason: `Não consegui publicar sem sobrescrever: ${msg}` })
          }
        }
      }
      tempPath = undefined
    } catch (err) {
      if (tempPath) await fsImpl.unlink(tempPath).catch(() => undefined)
      const message = err instanceof Error ? err.message : String(err)
      if (message === "__abort__") continue
      // Avoid duplicating a failure already pushed for this target.
      if (!failed.some((f) => f.target === target)) failed.push({ target, reason: message })
    }
  }
  return { written, skipped, failed }
}
