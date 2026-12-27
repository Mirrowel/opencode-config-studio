#!/usr/bin/env node
/**
 * Release dependency gate: the published package must depend on the agent
 * variants package through the registry, never through a local file: link.
 * A sibling checkout belongs in node_modules (scripts/dev-link.mjs link),
 * which leaves package.json and the lockfile on the registry versions. Also
 * verifies the dependency exists on the npm registry unless
 * ALLOW_UNPUBLISHED=1 (used before the first agent-variants release).
 */
import { readFileSync } from "node:fs"
import { execSync } from "node:child_process"

const fail = (message) => {
  console.error(message)
  process.exit(1)
}

const pkg = JSON.parse(readFileSync("package.json", "utf8"))
const depName = "@mirrowel/opencode-agent-variants"
const dependency = pkg.dependencies?.[depName]
if (!dependency) fail(`${depName} must be listed in dependencies.`)
if (dependency.startsWith("file:")) {
  fail(
    `${depName} is linked locally (${dependency}). package.json must keep the registry version: restore it with 'node scripts/dev-link.mjs unlink ${depName} <version>' and npm install, then link the checkout into node_modules with 'node scripts/dev-link.mjs link'.`,
  )
}

if (process.env.ALLOW_UNPUBLISHED !== "1") {
  try {
    execSync(`npm view "${depName}@${dependency.replace(/[\^~]/, "")}" version`, { stdio: "pipe" })
  } catch {
    fail(`No published ${depName} version matches "${dependency}". Publish agent-variants first, or set ALLOW_UNPUBLISHED=1 if this is intentional.`)
  }
}

console.log(`Release dependency ok: ${depName} ${dependency}`)
