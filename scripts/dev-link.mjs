#!/usr/bin/env node
/**
 * dev:link / dev:unlink / dev:status - switch a sibling-plugin dependency
 * between the npm registry version (used by CI and releases) and the local
 * sibling repo (used while developing the plugins together).
 *
 * package.json and package-lock.json always keep the registry versions. The
 * local checkout is linked straight into node_modules, so a commit can never
 * carry a file: dependency. `npm install` and `npm ci` rebuild node_modules
 * and drop the link: run `link` again afterwards, then rebuild.
 *
 *   node scripts/dev-link.mjs link   [package]   default: agent-variants
 *   node scripts/dev-link.mjs unlink [package]
 *   node scripts/dev-link.mjs status
 *
 * `unlink <package> <registry-version>` writes a registry version into
 * package.json, for a checkout that still carries a file: dependency there.
 */
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, rmdirSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

const root = fileURLToPath(new URL("..", import.meta.url))
const pkgPath = path.join(root, "package.json")

const packages = {
  "agent-variants": { dep: "@mirrowel/opencode-agent-variants", local: "../agent-variants" },
  "subagent-explorer": { dep: "@mirrowel/opencode-subagent-explorer", local: "../subagent-explorer" },
}

const fail = (message) => {
  console.error(message)
  process.exit(1)
}

const readPackage = (dir) => {
  try {
    return JSON.parse(readFileSync(path.join(dir, "package.json"), "utf8"))
  } catch {
    return undefined
  }
}

const depDirOf = (dep) => path.join(root, "node_modules", ...dep.split("/"))
// The registry copy waits here while the local checkout is linked, so unlink
// can put it back without an install. A dot folder: npm skips those when it
// reads node_modules, and it only ever holds a copy npm installed.
const spareDirOf = (name) => path.join(root, "node_modules", ".dev-link", name)

/** What sits in node_modules for a package right now. */
function stateOf(dep) {
  const dir = depDirOf(dep)
  const stat = lstatSync(dir, { throwIfNoEntry: false })
  if (!stat) return { kind: "missing", dir }
  if (stat.isSymbolicLink()) return { kind: "local", dir, real: realpathSync(dir) }
  return { kind: "registry", dir, version: readPackage(dir)?.version ?? "unknown" }
}

/** Removes a link itself, never what it points at. */
function removeLink(dir) {
  try {
    unlinkSync(dir)
  } catch {
    rmdirSync(dir)
  }
}

const mode = process.argv[2]
const which = process.argv[3] ?? "agent-variants"
const target = packages[which]

if (mode === "status") {
  for (const [name, item] of Object.entries(packages)) {
    const state = stateOf(item.dep)
    const shown =
      state.kind === "local" ? `local checkout ${state.real}` : state.kind === "registry" ? `npm ${state.version}` : "not installed (run npm install)"
    console.log(`${item.dep} (${name}): ${shown}`)
  }
  process.exit(0)
}

if (!target) fail(`unknown package "${which}" - known: ${Object.keys(packages).join(", ")}`)

if (mode === "link") {
  const localDir = path.resolve(root, target.local)
  if (readPackage(localDir)?.name !== target.dep) fail(`no ${target.dep} checkout at ${localDir}`)
  const state = stateOf(target.dep)
  if (state.kind === "local") {
    console.log(`${target.dep} is already linked to ${state.real}`)
    process.exit(0)
  }
  if (state.kind === "missing") fail(`${target.dep} is not installed: run npm install first`)
  const spare = spareDirOf(which)
  if (!spare.startsWith(path.join(root, "node_modules", ".dev-link"))) fail(`refusing to touch ${spare}`)
  if (existsSync(spare)) rmSync(spare, { recursive: true, force: true })
  mkdirSync(path.dirname(spare), { recursive: true })
  renameSync(state.dir, spare)
  symlinkSync(localDir, state.dir, "junction")
  console.log(`${target.dep}: local checkout linked (${localDir}); the npm ${state.version} copy waits in node_modules/.dev-link`)
  console.log("package.json and package-lock.json are unchanged. Rebuild with `npm run build`.")
  console.log("`npm install` drops the link: run this again after it.")
  if (!existsSync(path.join(localDir, "dist"))) console.log(`note: ${localDir} has no dist yet, run npm run build there`)
  process.exit(0)
}

if (mode === "unlink") {
  const registryVersion = process.argv[4]
  if (registryVersion) {
    const pkg = JSON.parse(readFileSync(pkgPath, "utf8"))
    pkg.dependencies ??= {}
    pkg.dependencies[target.dep] = registryVersion
    writeFileSync(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`)
    console.log(`package.json: ${target.dep} -> ${registryVersion} (run npm install)`)
    process.exit(0)
  }
  const state = stateOf(target.dep)
  if (state.kind !== "local") {
    console.log(`${target.dep} is not linked (${state.kind === "registry" ? `npm ${state.version}` : "not installed"})`)
    process.exit(0)
  }
  removeLink(state.dir)
  const spare = spareDirOf(which)
  if (existsSync(spare)) {
    renameSync(spare, state.dir)
    console.log(`${target.dep}: unlinked, npm ${readPackage(state.dir)?.version ?? ""} copy restored`)
  } else {
    console.log(`${target.dep}: unlinked. Run npm install to restore the npm copy.`)
  }
  process.exit(0)
}

fail("usage: node scripts/dev-link.mjs link|unlink|status [package] [registry-version]")
