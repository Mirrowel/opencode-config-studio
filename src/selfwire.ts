/**
 * Self-wiring: make sure the TUI part of this plugin is registered in a tui
 * config layer once the plugin is registered anywhere in OpenCode config.
 *
 * OpenCode loads server plugins from the `plugin` array in opencode.json
 * layers, but TUI plugins only from tui.json layers. A user (or installer)
 * that registers this plugin in opencode.json alone would get the server part
 * without the wizard. The server entry therefore calls ensureTuiRegistration()
 * on startup: if the plugin spec appears in any opencode.json layer but in no
 * tui config layer, the exact same spec is appended to the tui file of the
 * same level. Which files those are comes from the shared config-layers.ts
 * (tui.json and tui.jsonc, at every level OpenCode loads them from), and a
 * file that does not parse is refused by the edit engine, never rewritten.
 */

import { existsSync, readFileSync } from "node:fs"
import { basename, dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { editConfigFile, isPlainObject, parseJsoncObject, type EditOp } from "./jsonc.js"
import { discoverConfigFiles, type ConfigFileEntry } from "./discovery.js"
import { existingLayers, tuiConfigLayers } from "./config-layers.js"

export const PLUGIN_NPM_NAME = "@mirrowel/opencode-config-studio"

export function ourRootDir(from: string = import.meta.url): string {
  try {
    return dirname(dirname(fileURLToPath(from)))
  } catch {
    return ""
  }
}

function samePath(a: string, b: string): boolean {
  if (!a || !b) return false
  const normalize = (value: string) => value.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase()
  return normalize(a) === normalize(b)
}

export function isOwnSpec(spec: unknown, ourRoot?: string): boolean {
  if (typeof spec !== "string" || spec.length === 0) return false
  if (spec === PLUGIN_NPM_NAME || spec.startsWith(`${PLUGIN_NPM_NAME}@`)) return true
  if (spec.startsWith("file:")) {
    try {
      let url = spec
      if (!url.startsWith("file:///") && url.startsWith("file://")) url = `file:///${url.slice("file://".length)}`
      const path = new URL(url).pathname.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase()
      // Identity, not instance: ANY checkout of this plugin counts, regardless
      // of which copy is currently running (npm cache vs local repo). Without
      // this, switching between local and npm installs made the selfwire stack
      // a second registration because the other copy's path looked foreign.
      if (path.endsWith("/opencode-config-studio")) return true
      if (ourRoot && samePath(fileURLToPath(url), ourRoot)) return true
      return false
    } catch {
      return false
    }
  }
  return false
}

/** Local checkouts win over npm specs when both are registered. */
function preferLocal(specs: string[]): string[] {
  const local = specs.filter(isLocalSpec)
  const npm = specs.filter((spec) => !local.includes(spec))
  return [...local, ...npm]
}

function isLocalSpec(spec: string): boolean {
  return spec.startsWith("file:") || /^([a-zA-Z]:[\\/]|\/)/.test(spec)
}

function pluginArray(data: Record<string, unknown>): unknown[] {
  const plugin = data["plugin"]
  if (!Array.isArray(plugin)) return []
  return plugin
}

function specStrings(data: Record<string, unknown>): string[] {
  const result: string[] = []
  for (const entry of pluginArray(data)) {
    if (typeof entry === "string") result.push(entry)
    else if (Array.isArray(entry) && typeof entry[0] === "string") result.push(entry[0] as string)
  }
  return result
}

/** The file as an object; {} when missing or when it does not parse (the edit engine refuses such a file later). */
function readData(path: string): Record<string, unknown> {
  try {
    if (!existsSync(path)) return {}
    return parseJsoncObject(readFileSync(path, "utf8")) ?? {}
  } catch {
    return {}
  }
}

/** Every tui config file OpenCode loads for this folder that exists (tui.json and tui.jsonc, at every level), weakest first. */
function tuiLayersOf(input: { globalConfigDir: string; directory?: string; worktree?: string; env?: NodeJS.ProcessEnv }): Array<{ path: string; data: Record<string, unknown> }> {
  const layers = existingLayers(tuiConfigLayers({ directory: input.directory ?? "", worktree: input.worktree, globalDir: input.globalConfigDir, env: input.env }))
  return layers.map((layer) => ({ path: layer.path, data: readData(layer.path) }))
}

function opencodeLayers(input: { globalConfigDir: string; directory?: string; worktree?: string; env?: NodeJS.ProcessEnv }): ConfigFileEntry[] {
  // Without a folder only the folder-independent layers remain (global, env, ~/.opencode, OPENCODE_CONFIG_DIR).
  return discoverConfigFiles({
    globalConfigDir: input.globalConfigDir,
    envConfigFile: input.env?.["OPENCODE_CONFIG"],
    directory: input.directory ?? "",
    worktree: input.worktree ?? "",
    env: input.env,
  }).filter((file) => file.exists && file.parseErrors.length === 0)
}

export type WireResult =
  | { status: "already-wired"; spec: string }
  | { status: "wired"; spec: string; target: string }
  | { status: "corrected"; spec: string; target: string; removed: string[] }
  | { status: "not-registered" }
  | { status: "failed"; error: string }

/** Config level directory for a config file path (`.opencode/` nests up). */
function levelDirOf(configPath: string): string {
  let dir = dirname(configPath)
  if (basename(dir) === ".opencode") dir = dirname(dir)
  return dir
}

/** The tui file a level's mirror goes to: the one already there (tui.json or tui.jsonc), else tui.json. */
function tuiPathForLevel(input: { globalConfigDir: string }, levelDir: string): string {
  for (const name of ["tui.json", "tui.jsonc"]) {
    const candidate = join(levelDir, name)
    if (existsSync(candidate)) return candidate
  }
  return join(levelDir, "tui.json")
}

/** Own-spec indices inside a tui.json-style file's plugin array. */
function ownIndicesIn(tuiPath: string, ourRoot: string): number[] {
  const data = readData(tuiPath)
  const plugin = pluginArray(data)
  const indices: number[] = []
  plugin.forEach((entry, index) => {
    const spec =
      typeof entry === "string"
        ? entry
        : Array.isArray(entry) && typeof entry[0] === "string"
          ? (entry[0] as string)
          : entry && typeof entry === "object" && typeof (entry as { package?: unknown }).package === "string"
            ? (entry as { package: string }).package
            : undefined
    if (spec !== undefined && isOwnSpec(spec, ourRoot)) indices.push(index)
  })
  return indices
}

type PlannedEdit = { file: string; ops: EditOp[]; kind: "wire" | "correct" | "prune" }

export function ensureTuiRegistration(input: { globalConfigDir: string; ourRoot: string; directory?: string; worktree?: string; env?: NodeJS.ProcessEnv }): WireResult {
  // Server-side registrations, grouped per config level.
  const opencodeOwn = opencodeLayers(input)
    .map((file) => ({
      path: file.path,
      level: levelDirOf(file.path),
      specs: specStrings(isPlainObject(file.data) ? file.data : {}).filter((spec) => isOwnSpec(spec, input.ourRoot)),
    }))
    .filter((layer) => layer.specs.length > 0)
  if (opencodeOwn.length === 0) return { status: "not-registered" }

  // Local checkouts win over npm installs; discovery order (strongest layer
  // first) breaks ties. This is "the loaded one" the TUI must mirror.
  const preferAt = (layers: typeof opencodeOwn): string | undefined => {
    const ordered = [...layers].sort((a, b) => {
      const aLocal = a.specs.some(isLocalSpec)
      const bLocal = b.specs.some(isLocalSpec)
      if (aLocal !== bLocal) return aLocal ? -1 : 1
      return 0
    })
    const first = ordered[0]
    if (!first) return undefined
    return preferLocal(first.specs)[0]
  }
  const wanted = preferAt(opencodeOwn)
  if (!wanted) return { status: "not-registered" }
  const wantedLevel = opencodeOwn.find((layer) => layer.specs.includes(wanted))?.level ?? input.globalConfigDir
  const target = tuiPathForLevel(input, wantedLevel)

  // Per tui layer: a level with a server registration mirrors it exactly
  // (one entry, the preferred spec); a level WITHOUT a registration must not
  // carry our entry at all (stale mirror removed).
  const planned: PlannedEdit[] = []
  const seenFiles = new Set<string>()
  const planForTuiFile = (tuiPath: string, level: string) => {
    if (seenFiles.has(tuiPath)) return
    seenFiles.add(tuiPath)
    if (!existsSync(tuiPath)) return
    const indices = ownIndicesIn(tuiPath, input.ourRoot)
    if (indices.length === 0) return
    const levelLayers = opencodeOwn.filter((layer) => samePath(layer.level, level))
    if (levelLayers.length === 0) {
      // Stale mirror: no server registration at this level anymore.
      planned.push({
        file: tuiPath,
        kind: "prune",
        ops: [...indices].sort((a, b) => b - a).map((index) => ({ op: "delete" as const, path: ["plugin", index] })),
      })
      return
    }
    const wantedHere = preferAt(levelLayers) ?? wanted
    if (indices.length === 1) {
      const data = readData(tuiPath)
      const entry = pluginArray(data)[indices[0]!]
      const spec = typeof entry === "string" ? entry : Array.isArray(entry) && typeof entry[0] === "string" ? (entry[0] as string) : undefined
      if (spec === wantedHere) return
      planned.push({ file: tuiPath, kind: "correct", ops: [{ op: "set", path: ["plugin", indices[0]!], value: wantedHere }] })
      return
    }
    const [keep, ...drop] = indices
    const ops: EditOp[] = [{ op: "set", path: ["plugin", keep!], value: wantedHere }]
    for (const index of [...drop].sort((a, b) => b - a)) ops.push({ op: "delete", path: ["plugin", index] })
    planned.push({ file: tuiPath, kind: "correct", ops })
  }

  const tuiLayers = tuiLayersOf(input)
  for (const layer of tuiLayers) planForTuiFile(layer.path, levelDirOf(layer.path))

  // Ensure the registration level carries its mirror. A tui file that exists
  // with other plugins but without this one needs the entry too; it was
  // visited above only to be left alone.
  const targetIndices = existsSync(target) ? ownIndicesIn(target, input.ourRoot) : []
  if (targetIndices.length === 0 && !planned.some((edit) => edit.file === target)) {
    const data = readData(target)
    planned.push({ file: target, kind: "wire", ops: [{ op: "set", path: ["plugin", pluginArray(data).length], value: wanted }] })
  }

  if (planned.length === 0) return { status: "already-wired", spec: wanted }

  const removed: string[] = []
  for (const edit of planned) {
    const result = editConfigFile(edit.file, edit.ops, {
      stateDir: join(input.globalConfigDir, "config-studio"),
      reason: "self-wire config-studio TUI registration",
    })
    if (!result.ok) {
      if (/no changes/i.test(result.error ?? "")) continue
      return { status: "failed", error: `${edit.file}: ${result.error ?? "unknown error"}` }
    }
    removed.push(`${edit.file} (${edit.kind})`)
  }
  if (removed.length === 0) return { status: "already-wired", spec: wanted }
  if (planned.every((edit) => edit.kind === "wire")) {
    return { status: "wired", spec: wanted, target }
  }
  return { status: "corrected", spec: wanted, target, removed }
}
