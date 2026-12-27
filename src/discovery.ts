/**
 * Config file discovery and provenance merge.
 *
 * Which files exist and in what order OpenCode loads them comes from the
 * shared config-layers.ts (v1's classic loader: global files, OPENCODE_CONFIG,
 * project files with the closer one winning, then the .opencode folders with
 * the farther one winning, ~/.opencode and OPENCODE_CONFIG_DIR). This file
 * reads them and merges them with per-leaf provenance, so the UI can show
 * which file each value comes from; the merge follows the same rules
 * (deep merge, lists replaced, instructions concatenated, plugin lists
 * united). The values OpenCode really runs with are the host's own merged
 * config; this merge is for provenance and for previewing unsaved edits.
 */

import { existsSync, readdirSync, readFileSync } from "node:fs"
import { homedir } from "node:os"
import { basename, dirname, join } from "node:path"
import { mergeArrayValues, opencodeConfigLayers, tuiConfigLayers, type FileLayer } from "./config-layers.js"
import { deepClone, isPlainObject, parseJsonc, stableStringify } from "./jsonc.js"

export type ConfigLayerKind = "global" | "env" | "project" | "opencode-dir" | "home" | "config-dir" | "tui"

export interface ConfigFileEntry {
  id: string
  kind: ConfigLayerKind
  label: string
  path: string
  precedence: number
  exists: boolean
  parseErrors: string[]
  data: Record<string, unknown>
  text: string
}

export interface ProvenancedMerge {
  merged: Record<string, unknown>
  /** dotted pointer -> id of the file that provided the winning value */
  winner: Map<string, string>
  /** dotted pointer -> ids of every file that defined the pointer */
  contributors: Map<string, string[]>
}

export interface DiscoveryInput {
  globalConfigDir: string
  envConfigFile: string | undefined
  directory: string
  worktree: string
  /** OPENCODE_TUI_CONFIG env-pointed file. */
  envTuiFile?: string | undefined
  /** The environment the lookup reads (XDG_CONFIG_HOME, OPENCODE_CONFIG_DIR, OPENCODE_DISABLE_PROJECT_CONFIG); the process environment when omitted. */
  env?: NodeJS.ProcessEnv
  /**
   * Which OpenCode loads the files. v1 (the default) stops the project walk
   * at the git root and lets the farther .opencode folder win; v2 walks every
   * ancestor and lets the closer one win, and OPENCODE_CONFIG_DIR replaces
   * the global folder.
   */
  host?: "v1" | "v2"
}

// ---------------------------------------------------------------------------
// Discovery
// ---------------------------------------------------------------------------

function readConfigFileSafe(path: string): { text: string; data: Record<string, unknown>; errors: string[] } {
  try {
    if (!existsSync(path)) return { text: "", data: {}, errors: [] }
    const text = readFileSync(path, "utf8")
    const report = parseJsonc(text)
    return {
      text,
      data: isPlainObject(report.data) ? report.data : {},
      errors: report.errors,
    }
  } catch (error) {
    return { text: "", data: {}, errors: [error instanceof Error ? error.message : String(error)] }
  }
}

function makeEntry(kind: ConfigLayerKind, label: string, path: string, precedence: number): ConfigFileEntry {
  const read = readConfigFileSafe(path)
  return {
    id: `${kind}:${label}`,
    kind,
    label,
    path,
    precedence,
    exists: existsSync(path),
    parseErrors: read.errors,
    data: read.data,
    text: read.text,
  }
}

function walkUpChain(directory: string, worktree: string): string[] {
  const chain: string[] = []
  let current = directory
  for (let guard = 0; guard < 64; guard++) {
    chain.push(current)
    if (!current || current === worktree || current === dirname(current)) break
    if (!worktree || !current.startsWith(worktree)) break
    current = dirname(current)
  }
  if (worktree && !chain.includes(worktree)) chain.push(worktree)
  return chain
}

/** The studio's label for a layer: the bare file name for the global folder, the shared label (where the file sits) everywhere else. */
function entryLabel(layer: FileLayer): string {
  if (layer.kind === "global") return basename(layer.path)
  if (layer.kind === "env") return layer.path === layer.label ? "OPENCODE_CONFIG" : layer.label
  return layer.label
}

/** The global candidates are always listed (the studio can create them); a project or overlay file is listed when it exists. */
function listable(layer: FileLayer): boolean {
  return layer.kind === "global" || layer.kind === "env" || existsSync(layer.path)
}

export function discoverConfigFiles(input: DiscoveryInput): ConfigFileEntry[] {
  const layers = opencodeConfigLayers({ directory: input.directory, worktree: input.worktree, globalDir: input.globalConfigDir, env: input.env }, input.host ?? "v1")
  return layers.filter(listable).map((layer, precedence) => makeEntry(layer.kind, entryLabel(layer), layer.path, precedence))
}

export function editableFiles(entries: ConfigFileEntry[]): ConfigFileEntry[] {
  return entries.filter((entry) => entry.exists && entry.parseErrors.length === 0)
}

// ---------------------------------------------------------------------------
// tui.json layer discovery (mirrors the opencode.json walk with its own
// precedence family; these files never feed the opencode.json merge)
// ---------------------------------------------------------------------------

export function discoverTuiFiles(input: DiscoveryInput): ConfigFileEntry[] {
  const layers = tuiConfigLayers({ directory: input.directory, worktree: input.worktree, globalDir: input.globalConfigDir, env: input.env })
  const entries: ConfigFileEntry[] = []
  let precedence = 0
  for (const layer of layers) {
    if (layer.kind === "env" && layer.path !== input.envTuiFile) continue
    if (!listable(layer)) continue
    const label = layer.kind === "global" ? `global ${basename(layer.path)}` : entryLabel(layer)
    entries.push(makeEntry("tui", label, layer.path, precedence++))
  }
  // OpenCode v2's one global terminal-client config (migrated from tui.json).
  entries.push(makeEntry("tui", "global cli.json (v2)", join(input.globalConfigDir, "cli.json"), precedence++))
  return entries
}

// ---------------------------------------------------------------------------
// Markdown agent discovery (.opencode/agent|agents/**/*.md)
// ---------------------------------------------------------------------------

export interface MarkdownAgent {
  name: string
  path: string
  source: string
}

function collectMarkdownAgents(root: string, source: string, out: Map<string, MarkdownAgent>): void {
  for (const sub of ["agent", "agents"]) {
    const dir = join(root, sub)
    if (!existsSync(dir)) continue
    visitAgentDir(dir, dir, source, out)
  }
}

function visitAgentDir(root: string, dir: string, source: string, out: Map<string, MarkdownAgent>): void {
  let dirents: import("node:fs").Dirent[]
  try {
    dirents = readdirSync(dir, { withFileTypes: true })
  } catch {
    return
  }
  for (const dirent of dirents) {
    if (dirent.name === "node_modules" || dirent.name === ".git") continue
    const full = join(dir, dirent.name)
    if (dirent.isDirectory()) {
      visitAgentDir(root, full, source, out)
      continue
    }
    if (!dirent.isFile() || !dirent.name.endsWith(".md")) continue
    let text = ""
    try {
      text = readFileSync(full, "utf8")
    } catch {
      continue
    }
    let relative = full.slice(root.length + 1).replace(/\\/g, "/")
    relative = relative.replace(/\.md$/, "")
    let name = relative
    const frontmatterName = parseFrontmatterName(text)
    if (frontmatterName) name = frontmatterName
    out.set(name, { name, path: full, source })
  }
}

function parseFrontmatterName(text: string): string | undefined {
  if (!text.startsWith("---")) return undefined
  const end = text.indexOf("\n---", 3)
  if (end < 0) return undefined
  for (const line of text.slice(3, end).split(/\r?\n/)) {
    const match = /^name:\s*(.+)$/.exec(line)
    if (match) return match[1]!.trim().replace(/^["']|["']$/g, "")
  }
  return undefined
}

export function discoverMarkdownAgents(input: DiscoveryInput): MarkdownAgent[] {
  const out = new Map<string, MarkdownAgent>()
  collectMarkdownAgents(input.globalConfigDir, "global config", out)
  if (input.directory && input.worktree && input.directory.startsWith(input.worktree)) {
    const chain = walkUpChain(input.directory, input.worktree)
    for (const dir of chain) {
      collectMarkdownAgents(join(dir, ".opencode"), `.opencode (${dir})`, out)
    }
  }
  collectMarkdownAgents(join(homedir(), ".opencode"), "~/.opencode", out)
  return [...out.values()]
}

// ---------------------------------------------------------------------------
// Provenance merge
// ---------------------------------------------------------------------------

function recordAll(value: Record<string, unknown>, sourceId: string, prefix: string, winner: Map<string, string>, contributors: Map<string, string[]>): void {
  for (const [key, item] of Object.entries(value)) {
    const pointer = `${prefix}.${key}`
    winner.set(pointer, sourceId)
    const list = contributors.get(pointer) ?? ([] as string[])
    if (!list.includes(sourceId)) list.push(sourceId)
    contributors.set(pointer, list)
    if (isPlainObject(item)) recordAll(item, sourceId, pointer, winner, contributors)
  }
}

function mergeInto(
  target: Record<string, unknown>,
  source: Record<string, unknown>,
  sourceId: string,
  prefix: string,
  winner: Map<string, string>,
  contributors: Map<string, string[]>,
): void {
  for (const [key, value] of Object.entries(source)) {
    const pointer = prefix ? `${prefix}.${key}` : key
    const existing = target[key]
    const record = () => {
      winner.set(pointer, sourceId)
      const list = contributors.get(pointer) ?? ([] as string[])
      if (!list.includes(sourceId)) list.push(sourceId)
      contributors.set(pointer, list)
    }
    if (isPlainObject(existing) && isPlainObject(value)) {
      // Object-level provenance: this file participates in defining the subtree.
      record()
      mergeInto(existing as Record<string, unknown>, value, sourceId, pointer, winner, contributors)
    } else if (Array.isArray(existing) && Array.isArray(value)) {
      // OpenCode's rule: a list is replaced, except instructions (concatenated) and plugin (united).
      target[key] = mergeArrayValues(key, existing, value, { concatKeys: new Set(["instructions"]) })
      record()
    } else {
      // Assign a copy so the merged tree never aliases parsed file data.
      const assigned = isPlainObject(value) ? deepClone(value) : Array.isArray(value) ? [...value] : value
      target[key] = assigned
      record()
      if (isPlainObject(assigned)) recordAll(assigned, sourceId, pointer, winner, contributors)
    }
  }
}

export function mergeWithProvenance(files: ConfigFileEntry[]): ProvenancedMerge {
  const merged: Record<string, unknown> = {}
  const winner = new Map<string, string>()
  const contributors = new Map<string, string[]>()
  for (const file of files) {
    if (!file.exists || file.parseErrors.length > 0) continue
    mergeInto(merged, file.data, file.id, "", winner, contributors)
  }
  return { merged, winner, contributors }
}

// ---------------------------------------------------------------------------
// Value access helpers
// ---------------------------------------------------------------------------

export type JSONPointer = (string | number)[]

export function getIn(value: unknown, pointer: JSONPointer): unknown {
  let current: unknown = value
  for (const segment of pointer) {
    if (typeof segment === "number") {
      if (!Array.isArray(current)) return undefined
      current = current[segment]
    } else {
      if (!isPlainObject(current)) return undefined
      current = current[segment]
    }
    if (current === undefined) return undefined
  }
  return current
}

export function provenanceAt(merge: ProvenancedMerge, pointer: JSONPointer): { winner?: string; contributors: string[] } {
  const key = pointer.join(".")
  return { winner: merge.winner.get(key), contributors: merge.contributors.get(key) ?? [] }
}

// ---------------------------------------------------------------------------
// File summaries for the selector UI
// ---------------------------------------------------------------------------

export interface FileSummary {
  entry: ConfigFileEntry
  providerCount: number
  editedModelCount: number
  agentCount: number
  hasRootModel: boolean
  topKeys: string[]
}

export function summarizeFile(entry: ConfigFileEntry): FileSummary {
  const provider = entry.data["provider"]
  const providerCount = isPlainObject(provider) ? Object.keys(provider).length : 0
  let editedModelCount = 0
  if (isPlainObject(provider)) {
    for (const providerEntry of Object.values(provider)) {
      if (!isPlainObject(providerEntry)) continue
      const models = providerEntry["models"]
      if (isPlainObject(models)) editedModelCount += Object.keys(models).length
    }
  }
  const agent = entry.data["agent"]
  const agentCount = isPlainObject(agent) ? Object.keys(agent).length : 0
  return {
    entry,
    providerCount,
    editedModelCount,
    agentCount,
    hasRootModel: typeof entry.data["model"] === "string",
    topKeys: Object.keys(entry.data),
  }
}

/** Model entries in a file that carry edits worth surfacing. */
export function fileModelEdits(entry: ConfigFileEntry): Array<{ providerID: string; modelID: string; entry: Record<string, unknown> }> {
  const result: Array<{ providerID: string; modelID: string; entry: Record<string, unknown> }> = []
  const provider = entry.data["provider"]
  if (!isPlainObject(provider)) return result
  for (const [providerID, rawProvider] of Object.entries(provider)) {
    if (!isPlainObject(rawProvider)) continue
    const models = rawProvider["models"]
    if (!isPlainObject(models)) continue
    for (const [modelID, rawModel] of Object.entries(models)) {
      if (!isPlainObject(rawModel)) continue
      result.push({ providerID, modelID, entry: rawModel })
    }
  }
  return result
}

/** Agent entries defined in a file. */
export function fileAgentEdits(entry: ConfigFileEntry): Array<{ agentID: string; entry: Record<string, unknown> }> {
  const agent = entry.data["agent"]
  if (!isPlainObject(agent)) return []
  return Object.entries(agent)
    .filter((entry): entry is [string, Record<string, unknown>] => isPlainObject(entry[1]))
    .map(([agentID, agentEntry]) => ({ agentID, entry: agentEntry }))
}

/**
 * Diff the file-merged config against OpenCode's resolved config to find keys
 * that come from non-file layers (inline env content, remote, managed).
 */
export function findUneditableLayers(merged: Record<string, unknown>, resolved: Record<string, unknown>): Array<{ pointer: string; mergedValue?: unknown; resolvedValue: unknown }> {
  const findings: Array<{ pointer: string; mergedValue?: unknown; resolvedValue: unknown }> = []

  const walk = (mergedNode: unknown, resolvedNode: unknown, prefix: string) => {
    if (!isPlainObject(resolvedNode)) return
    for (const [key, resolvedValue] of Object.entries(resolvedNode)) {
      if (key === "$schema" || key === "plugin" || key === "plugin_origins") continue
      const pointer = prefix ? `${prefix}.${key}` : key
      const mergedValue = isPlainObject(mergedNode) ? mergedNode[key] : undefined
      if (mergedValue === undefined && resolvedValue !== undefined) {
        findings.push({ pointer, resolvedValue })
        continue
      }
      if (isPlainObject(resolvedValue) && isPlainObject(mergedValue)) {
        walk(mergedValue, resolvedValue, pointer)
      }
    }
  }

  walk(merged, resolved, "")
  return findings.slice(0, 200)
}
