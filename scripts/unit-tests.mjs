/**
 * Unit tests for the core library, run against compiled dist/ output.
 * Throws on failure; prints one line per passing test.
 */

import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

const root = path.resolve(fileURLToPath(new URL("..", import.meta.url)))
const dist = (name) => pathToFileURL(path.join(root, "dist", `${name}.js`)).href

const { applySet, applyDelete, parseJsonc, editConfigFile, createConfigFile, getValueAtPath, detectFormatting, formatPath } = await import(dist("jsonc"))
const { discoverConfigFiles, mergeWithProvenance, getIn, provenanceAt, findUneditableLayers } = await import(dist("discovery"))
const { deriveVariantsFromMeta, reasoningEffortBody, reasoningBudgetBody, computeBaseDefaults, computeSmallModelOptions, analyzeModel, analyzeProviders, bodyOneLine } = await import(dist("catalog"))
const { diffBodies, buildInlineConfig } = await import(dist("sink"))
const { isOwnSpec, ensureTuiRegistration, ourRootDir, PLUGIN_NPM_NAME } = await import(dist("selfwire"))
const { fuzzyScore, rankOptions } = await import(dist("search"))
const { loadSettings, saveSettings, settingsPath, moduleEnabled, setModuleEnabled, setModuleOption, moduleOption, DEFAULT_HIDDEN_SECTIONS } = await import(dist("settings"))
const { applyOpsToData, getAtPath } = await import(dist("jsonc"))
const { isStandaloneAgentVariantsSpec, findStandaloneAgentVariants, removeStandaloneHits, pluginEntrySpec } = await import(dist("standalone"))
const { resolveStandaloneDirV2In } = await import(dist("av-source"))
const { resolveOpencodeBinary } = await import(dist("sink"))
const serverEntry = await import(dist("server"))
const cache = await import(dist("providercache"))
const { buildMigrationPlan, savableParentFields, CONFIG_SAVABLE_PARENT_FIELDS } = await import(dist("migration"))
const palette = await import(dist("palette-category"))
const keymeta = await import(dist("keymeta"))
const { resolveStandaloneDirIn, avOrigin, avSourceKind, refreshAvSource } = await import(dist("av-source"))
const reload = await import(dist("reload"))
const toollist = await import(dist("toollist"))
const { variantAliasesOf } = await import(dist("modules/agent-variants"))
// The config lookups read ~/.opencode and $XDG_CONFIG_HOME unless told
// otherwise: pin the home folder for the whole run, so no test can read or
// change the developer's real config (CI runners set XDG_CONFIG_HOME).
const realTestHome = process.env.OPENCODE_TEST_HOME
const realXdg = process.env.XDG_CONFIG_HOME
const testHome = mkdtempSync(path.join(tmpdir(), "config-studio-test-home-"))
process.env.OPENCODE_TEST_HOME = testHome
process.env.XDG_CONFIG_HOME = path.join(testHome, "xdg")

function assert(condition, message) {
  if (!condition) throw new Error(`assert failed: ${message}`)
}

function section(name) {
  console.log(`- ${name}`)
}

// ---------------------------------------------------------------------------
// jsonc edit engine
// ---------------------------------------------------------------------------


/** The Agent Variants module reads every sidecar layer and saves only the
 * user's diff, into the project's own file when there is one. */
async function testAvModuleLayers() {
  section("agent-variants module: sidecar layers")
  // Without layer support the module falls back to the single-file path,
  // which reads and writes the real global sidecar: refuse to run on it.
  const embeddedConfig = await import("@mirrowel/opencode-agent-variants/config")
  const embeddedWizard = await import("@mirrowel/opencode-agent-variants/wizard")
  assert(
    typeof embeddedConfig.loadSidecarLayers === "function" && typeof embeddedConfig.saveSidecarEdits === "function" && typeof embeddedWizard.newWizardLayers === "function",
    "the embedded @mirrowel/opencode-agent-variants has no layered sidecar API; raise its version in package.json to a release that reads config layers",
  )
  const mod = await import(dist("modules/agent-variants"))
  const dir = mkdtempSync(path.join(tmpdir(), "config-studio-test-"))
  const saved = { XDG: process.env.XDG_CONFIG_HOME, HOME: process.env.OPENCODE_TEST_HOME }
  try {
    process.env.XDG_CONFIG_HOME = path.join(dir, "xdg")
    process.env.OPENCODE_TEST_HOME = path.join(dir, "home")
    const repo = path.join(dir, "repo")
    const globalSidecar = path.join(dir, "xdg", "opencode", "agent-variants.jsonc")
    const projectSidecar = path.join(repo, ".opencode", "agent-variants.jsonc")
    mkdirSync(path.dirname(globalSidecar), { recursive: true })
    mkdirSync(path.dirname(projectSidecar), { recursive: true })
    writeFileSync(globalSidecar, JSON.stringify({ agents: { explore: { parent: {}, variants: { light: { model: "prov/g-light" } } } } }), "utf8")
    writeFileSync(projectSidecar, '{\n  // project overrides\n  "agents": { "explore": { "variants": { "light": { "model": "prov/web-light" } } } }\n}\n', "utf8")
    const globalBefore = readFileSync(globalSidecar, "utf8")
    const api = { state: { path: { directory: repo, worktree: repo, config: path.join(dir, "xdg", "opencode") } } }
    mod.resetAgentVariantsLens(api)
    assert(mod.agentVariantsHiddenAliases().has("explore-light"), "the draft loads the layered sidecar")

    mod.__testTouchDraft()
    const module = mod.__testAgentVariantsModule
    const summary = module.pendingSummary()
    assert(summary && summary.lines.some((line) => line.includes(projectSidecar)), `the pending summary names the project file as the save target: ${JSON.stringify(summary)}`)
    const ctx = { api, state: {}, settings: {}, refresh: async () => undefined, stageConfigEdits: async () => true }
    await module.save(ctx)
    const projectAfter = readFileSync(projectSidecar, "utf8")
    assert(projectAfter.includes("// project overrides") && projectAfter.includes('"prov/web-light"'), `the project file keeps its comment and its values: ${projectAfter}`)
    assert(projectAfter.includes('"height_percent": 40'), `the user's change landed in the project file: ${projectAfter}`)
    assert(readFileSync(globalSidecar, "utf8") === globalBefore, "the global file is untouched")
    assert(!projectAfter.includes("prov/g-light"), "no global value was copied into the project file")
    assert(module.pendingSummary() === undefined, "nothing is pending after the save")

    // Without a project file the global file is the target.
    rmSync(projectSidecar)
    mod.resetAgentVariantsLens(api)
    mod.__testTouchDraft()
    await module.save(ctx)
    assert(readFileSync(globalSidecar, "utf8").includes('"height_percent": 40'), "with no project file the global sidecar is saved into")
  } finally {
    if (saved.XDG === undefined) delete process.env.XDG_CONFIG_HOME
    else process.env.XDG_CONFIG_HOME = saved.XDG
    process.env.OPENCODE_TEST_HOME = saved.HOME
    mod.resetAgentVariantsLens()
    rmSync(dir, { recursive: true, force: true })
  }
}

{
  section("jsonc: comment preservation on nested set")
  const before = [
    "{",
    "  // my schema",
    '  "$schema": "https://opencode.ai/config.json",',
    "  /* provider tweaks */",
    '  "untouched": { "stay": "inline", "compact": true },',
    '  "provider": {',
    '    "zai": {',
    '      "models": {',
    '        "glm-5.2": {',
    '          "variants": {',
    '            "high": { "reasoningEffort": "high" }',
    "          }",
    "        }",
    "      }",
    "    }",
    "  }",
    "}",
  ].join("\n")
  const after = applySet(before, ["provider", "zai", "models", "glm-5.2", "variants", "max"], { reasoningEffort: "max" })
  assert(after.includes("// my schema"), "line comment lost")
  assert(after.includes("/* provider tweaks */"), "block comment lost")
  assert(after.includes('"untouched": { "stay": "inline", "compact": true },'), "untouched sibling block was reflowed")
  assert(getValueAtPath(after, ["provider", "zai", "models", "glm-5.2", "variants", "high", "reasoningEffort"]) === "high", "existing variant value lost")
  assert(getValueAtPath(after, ["provider", "zai", "models", "glm-5.2", "variants", "max", "reasoningEffort"]) === "max", "new value missing")
  // The edit is confined to the touched container: everything before it is byte-identical.
  const marker = '"provider": {'
  assert(after.slice(0, after.indexOf(marker)) === before.slice(0, before.indexOf(marker)), "text before the edited block changed")
}

{
  section("jsonc: real deletion removes the key")
  const before = '{"a": 1, "provider": {"zai": {"models": {"glm-5.2": {"variants": {"high": {"reasoningEffort": "high"}}}}}}, "b": 2}'
  const after = applyDelete(before, ["provider", "zai", "models", "glm-5.2", "variants", "high"])
  assert(getValueAtPath(after, ["provider", "zai", "models", "glm-5.2", "variants", "high"]) === undefined, "key still present")
  assert(getValueAtPath(after, ["a"]) === 1 && getValueAtPath(after, ["b"]) === 2, "siblings lost")
  const report = parseJsonc(after)
  assert(report.errors.length === 0, "deletion introduced parse errors")
}

{
  section("jsonc: nested path creation from minimal file")
  const before = '{\n  "$schema": "https://opencode.ai/config.json"\n}\n'
  const after = applySet(before, ["provider", "zai", "models", "glm-5.3", "options"], { enable_thinking: true })
  assert(getValueAtPath(after, ["provider", "zai", "models", "glm-5.3", "options", "enable_thinking"]) === true, "nested path not created")
  assert(parseJsonc(after).errors.length === 0, "creation introduced parse errors")
}

{
  section("jsonc: formatting detection")
  assert(detectFormatting('{\r\n    "a": 1\r\n}').tabSize === 4, "4-space indent not detected")
  assert(detectFormatting('{\n\t"a": 1\n}').insertSpaces === false, "tab indent not detected")
  assert(detectFormatting("").tabSize === 2, "default tabSize")
}

{
  section("jsonc: editConfigFile end to end with backup")
  const dir = mkdtempSync(path.join(tmpdir(), "config-studio-test-"))
  const stateDir = path.join(dir, "state")
  const file = path.join(dir, "opencode.jsonc")
  try {
    writeFileSync(file, '{\n  // keep me\n  "model": "zai/glm-5.2"\n}\n', "utf8")
    const result = editConfigFile(file, [{ op: "set", path: ["provider", "zai", "models", "glm-5.2", "variants", "fast"], value: { reasoningEffort: "low" } }], { stateDir, reason: "unit test" })
    assert(result.ok, `edit failed: ${result.error}`)
    const text = readFileSync(file, "utf8")
    assert(text.includes("// keep me"), "comment lost on disk")
    assert(text.includes('"fast"'), "new variant missing on disk")
    assert(result.backupId, "no backup created")
    assert(existsSync(path.join(stateDir, "backups")), "backup dir missing")

    const second = editConfigFile(file, [{ op: "delete", path: ["provider", "zai", "models", "glm-5.2", "variants", "fast"] }], { stateDir, reason: "unit test 2" })
    assert(second.ok, `delete failed: ${second.error}`)
    assert(!readFileSync(file, "utf8").includes('"fast"'), "variant still on disk after delete")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

{
  section("jsonc: parse-error files are refused")
  const dir = mkdtempSync(path.join(tmpdir(), "config-studio-test-"))
  const file = path.join(dir, "opencode.jsonc")
  try {
    writeFileSync(file, '{ "broken": ', "utf8")
    const result = editConfigFile(file, [{ op: "set", path: ["model"], value: "zai/glm-5.2" }], { stateDir: path.join(dir, "state"), reason: "unit test" })
    assert(!result.ok, "edit should have been refused")
    assert(result.error?.includes("parse errors"), `unexpected error: ${result.error}`)
    assert(readFileSync(file, "utf8") === '{ "broken": ', "file was modified despite refusal")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

{
  section("jsonc: createConfigFile")
  const dir = mkdtempSync(path.join(tmpdir(), "config-studio-test-"))
  const file = path.join(dir, "opencode.jsonc")
  try {
    const created = createConfigFile(file)
    assert(created.ok, `create failed: ${created.error}`)
    assert(readFileSync(file, "utf8").includes('"$schema"'), "schema header missing")
    const again = createConfigFile(file)
    assert(!again.ok, "second create should fail")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

// ---------------------------------------------------------------------------
// discovery + provenance merge
// ---------------------------------------------------------------------------

{
  section("discovery: precedence merge with provenance")
  const dir = mkdtempSync(path.join(tmpdir(), "config-studio-test-"))
  const global = path.join(dir, "global")
  const project = path.join(dir, "project")
  const src = path.join(project, "src")
  mkdirSync(global, { recursive: true })
  mkdirSync(src, { recursive: true })
  try {
    writeFileSync(path.join(global, "opencode.jsonc"), JSON.stringify({
      model: "zai/glm-5.2",
      provider: { zai: { models: { "glm-5.2": { options: { store: false }, variants: { high: { reasoningEffort: "high" } } } } } },
    }), "utf8")
    writeFileSync(path.join(src, "opencode.json"), JSON.stringify({
      provider: { zai: { models: { "glm-5.2": { variants: { high: { reasoningEffort: "max" } } } } } },
    }), "utf8")

    const files = discoverConfigFiles({ globalConfigDir: global, envConfigFile: undefined, directory: src, worktree: project })
    const editable = files.filter((file) => file.exists)
    assert(editable.length === 2, `expected 2 files, got ${editable.length}`)
    const projectFile = editable.find((file) => file.kind === "project")
    const globalFile = editable.find((file) => file.kind === "global")
    assert(projectFile && globalFile, "file kinds missing")
    assert(projectFile.precedence > globalFile.precedence, "project should outrank global")

    const merge = mergeWithProvenance(files)
    assert(getIn(merge.merged, ["model"]) === "zai/glm-5.2", "root model lost")
    assert(getIn(merge.merged, ["provider", "zai", "models", "glm-5.2", "options", "store"]) === false, "options lost in merge")
    const variantWinner = provenanceAt(merge, ["provider", "zai", "models", "glm-5.2", "variants", "high"])
    assert(variantWinner.winner === projectFile.id, `variant winner wrong: ${variantWinner.winner}`)
    assert(variantWinner.contributors.length === 2, `contributors wrong: ${variantWinner.contributors.join(",")}`)
    const optionsWinner = provenanceAt(merge, ["provider", "zai", "models", "glm-5.2", "options"])
    assert(optionsWinner.winner === globalFile.id, "options winner wrong")

    const uneditable = findUneditableLayers(merge.merged, { model: "zai/glm-5.2", small_model: "openai/gpt-5.2" })
    const smallModelFinding = uneditable.find((finding) => finding.pointer === "small_model")
    assert(smallModelFinding, "small_model from env layer not detected")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

{
  section("discovery: the layers OpenCode really loads, in its order, with its merge rules")
  const dir = mkdtempSync(path.join(tmpdir(), "config-studio-test-"))
  const global = path.join(dir, "global")
  const repo = path.join(dir, "repo")
  const web = path.join(repo, "packages", "web")
  const home = path.join(dir, "home")
  const cfgdir = path.join(dir, "cfgdir")
  const put = (file, data) => {
    mkdirSync(path.dirname(file), { recursive: true })
    writeFileSync(file, JSON.stringify(data), "utf8")
  }
  try {
    put(path.join(global, "opencode.json"), { model: "prov/global", instructions: ["g.md"], plugin: ["a@1"], disabled_providers: ["p-g"] })
    // A file OpenCode never reads: the global folder has no .opencode layer.
    put(path.join(global, ".opencode", "opencode.json"), { model: "prov/invented-layer" })
    put(path.join(repo, "opencode.json"), { instructions: ["r.md"], plugin: ["b@1"], disabled_providers: ["p-r"] })
    put(path.join(repo, ".opencode", "opencode.json"), { model: "prov/root-dot" })
    put(path.join(web, ".opencode", "opencode.jsonc"), { model: "prov/web-dot" })
    const env = { OPENCODE_TEST_HOME: home }
    const input = { globalConfigDir: global, envConfigFile: undefined, directory: web, worktree: repo, env }
    const layersOf = (files) => files.filter((file) => file.exists).map((file) => `${file.kind}:${file.label}`)
    const same = (actual, expected, message) => assert(JSON.stringify(actual) === JSON.stringify(expected), `${message} (got ${JSON.stringify(actual)})`)

    same(
      layersOf(discoverConfigFiles(input)),
      ["global:opencode.json", "project:./opencode.json", "opencode-dir:packages/web/.opencode/opencode.jsonc", "opencode-dir:./.opencode/opencode.json"],
      "v1 load order: global, project root files (closer wins), then the .opencode folders nearest first (so the farther one wins)",
    )
    assert(!discoverConfigFiles(input).some((file) => file.path === path.join(global, ".opencode", "opencode.json")), "the global folder's .opencode is not a layer")
    let merge = mergeWithProvenance(discoverConfigFiles(input))
    assert(getIn(merge.merged, ["model"]) === "prov/root-dot", `v1: the farther .opencode file wins (got ${getIn(merge.merged, ["model"])})`)
    same(getIn(merge.merged, ["instructions"]), ["g.md", "r.md"], "instructions concatenate")
    same(getIn(merge.merged, ["plugin"]), ["a@1", "b@1"], "plugin lists unite")
    same(getIn(merge.merged, ["disabled_providers"]), ["p-r"], "every other list is replaced, never unioned")
    assert(getIn(merge.merged, ["model"]) !== "prov/invented-layer", "the invented layer never leaks into the merge")
    same(provenanceAt(merge, ["model"]).contributors.length, 3, "the global file and both .opencode files contributed to the model")

    // ~/.opencode beats every project file; OPENCODE_CONFIG_DIR beats everything.
    put(path.join(home, ".opencode", "opencode.json"), { model: "prov/home" })
    merge = mergeWithProvenance(discoverConfigFiles({ ...input, env: { ...env, OPENCODE_CONFIG_DIR: cfgdir } }))
    assert(layersOf(discoverConfigFiles({ ...input, env: { ...env, OPENCODE_CONFIG_DIR: cfgdir } })).includes("home:~/.opencode/opencode.json"), "~/.opencode is a layer on v1")
    assert(getIn(merge.merged, ["model"]) === "prov/home", "~/.opencode beats the project")
    put(path.join(cfgdir, "opencode.jsonc"), { model: "prov/cfgdir" })
    const withCfgDir = { ...input, env: { ...env, OPENCODE_CONFIG_DIR: cfgdir } }
    merge = mergeWithProvenance(discoverConfigFiles(withCfgDir))
    assert(getIn(merge.merged, ["model"]) === "prov/cfgdir", "OPENCODE_CONFIG_DIR beats everything")
    assert(layersOf(discoverConfigFiles(withCfgDir)).at(-1) === "config-dir:$OPENCODE_CONFIG_DIR/opencode.jsonc", "OPENCODE_CONFIG_DIR is the last layer")

    // A file that does not parse is listed with its errors and never merged.
    writeFileSync(path.join(cfgdir, "opencode.jsonc"), "{ broken", "utf8")
    const broken = discoverConfigFiles(withCfgDir).find((file) => file.path === path.join(cfgdir, "opencode.jsonc"))
    assert(broken.exists && broken.parseErrors.length > 0, "a broken file is listed with its parse errors")
    assert(getIn(mergeWithProvenance(discoverConfigFiles(withCfgDir)).merged, ["model"]) === "prov/home", "a broken file is left out of the merge")
    rmSync(path.join(cfgdir, "opencode.jsonc"))

    // v2: the closer .opencode file wins, there is no ~/.opencode layer, and OPENCODE_CONFIG_DIR is the global folder.
    const v2 = { globalConfigDir: cfgdir, envConfigFile: undefined, directory: web, worktree: repo, env: { ...env, OPENCODE_CONFIG_DIR: cfgdir }, host: "v2" }
    assert(!layersOf(discoverConfigFiles(v2)).some((label) => label.startsWith("home:")), "v2 has no ~/.opencode layer")
    put(path.join(cfgdir, "opencode.jsonc"), { model: "prov/cfgdir" })
    rmSync(path.join(cfgdir, "opencode.jsonc"))
    assert(getIn(mergeWithProvenance(discoverConfigFiles(v2)).merged, ["model"]) === "prov/web-dot", `v2: the closer .opencode file wins (got ${getIn(mergeWithProvenance(discoverConfigFiles(v2)).merged, ["model"])})`)

    // Outside a git repository v1 walks up to the drive root.
    put(path.join(dir, "plain", "a", "opencode.json"), { model: "prov/a" })
    put(path.join(dir, "plain", "a", "b", "opencode.json"), { model: "prov/b" })
    const plain = discoverConfigFiles({ globalConfigDir: global, envConfigFile: undefined, directory: path.join(dir, "plain", "a", "b"), worktree: "/", env: { OPENCODE_TEST_HOME: path.join(dir, "home-empty") } })
    same(
      layersOf(plain).filter((label) => label.startsWith("project:")),
      ["project:../opencode.json", "project:./opencode.json"],
      "non-git folder: every ancestor up to the drive root, farthest first",
    )
    assert(getIn(mergeWithProvenance(plain).merged, ["model"]) === "prov/b", "non-git folder: the closer file wins")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

{
  section("selfwire: the mirror goes into an existing tui.jsonc; a tui file that does not parse is refused")
  const dir = mkdtempSync(path.join(tmpdir(), "config-studio-test-"))
  const global = path.join(dir, "global")
  const env = { OPENCODE_TEST_HOME: path.join(dir, "home") }
  mkdirSync(global, { recursive: true })
  try {
    writeFileSync(path.join(global, "opencode.json"), JSON.stringify({ plugin: [PLUGIN_NPM_NAME] }), "utf8")
    writeFileSync(path.join(global, "tui.jsonc"), '{\n  // my terminal setup\n  "theme": "mine",\n  "plugin": ["@cortexkit/magic",]\n}\n', "utf8")
    const result = ensureTuiRegistration({ globalConfigDir: global, ourRoot: "C:/npm-cache", env })
    assert(result.status === "wired" && result.target === path.join(global, "tui.jsonc"), `expected the mirror in the existing tui.jsonc, got ${JSON.stringify(result)}`)
    const after = readFileSync(path.join(global, "tui.jsonc"), "utf8")
    assert(after.includes("// my terminal setup") && after.includes('"mine"') && after.includes("@cortexkit/magic") && after.includes(PLUGIN_NPM_NAME), `tui.jsonc lost content: ${after}`)
    assert(!existsSync(path.join(global, "tui.json")), "no tui.json is created next to an existing tui.jsonc")

    const broken = '{\n  "theme": "mine"\n  "plugin": ["@cortexkit/magic"]\n}\n'
    writeFileSync(path.join(global, "tui.json"), broken, "utf8")
    const refused = ensureTuiRegistration({ globalConfigDir: global, ourRoot: "C:/npm-cache", env })
    assert(refused.status === "failed" && /parse errors/.test(refused.error ?? ""), `a tui file that does not parse must be refused: ${JSON.stringify(refused)}`)
    assert(readFileSync(path.join(global, "tui.json"), "utf8") === broken, "the refused file must not change")

    // A tui.json that exists with other plugins only gets the entry too. This
    // used to answer "already-wired" and register nothing.
    const other = path.join(dir, "other")
    mkdirSync(other, { recursive: true })
    writeFileSync(path.join(other, "opencode.json"), JSON.stringify({ plugin: [PLUGIN_NPM_NAME] }), "utf8")
    writeFileSync(path.join(other, "tui.json"), JSON.stringify({ plugin: ["@cortexkit/magic"] }), "utf8")
    const added = ensureTuiRegistration({ globalConfigDir: other, ourRoot: "C:/npm-cache", env })
    assert(added.status === "wired", `expected wired into the existing tui.json, got ${JSON.stringify(added)}`)
    const otherTui = JSON.parse(readFileSync(path.join(other, "tui.json"), "utf8"))
    assert(otherTui.plugin.length === 2 && otherTui.plugin.includes(PLUGIN_NPM_NAME) && otherTui.plugin.includes("@cortexkit/magic"), `the entry is appended next to the others: ${JSON.stringify(otherTui)}`)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

// ---------------------------------------------------------------------------
// catalog derivation
// ---------------------------------------------------------------------------

{
  section("catalog: effort derivation")
  const derived = deriveVariantsFromMeta("@ai-sdk/openai-compatible", "glm-5.3", {
    reasoning: true,
    reasoning_options: [{ type: "effort", values: ["low", "high", "max"] }],
    limit: { context: 200000, output: 32768 },
  })
  assert(derived, "no derivation")
  assert(JSON.stringify(derived.names) === JSON.stringify(["low", "high", "max"]), `names wrong: ${derived.names.join(",")}`)
  assert(JSON.stringify(derived.bodies["high"]) === JSON.stringify({ reasoningEffort: "high" }), `body wrong: ${JSON.stringify(derived.bodies["high"])}`)
}

{
  section("catalog: budget derivation clamps to output limit")
  const derived = deriveVariantsFromMeta("@ai-sdk/anthropic", "claude-x", {
    reasoning: true,
    reasoning_options: [{ type: "budget_tokens", min: 1024, max: 999999 }],
    limit: { context: 200000, output: 8192 },
  })
  assert(derived && derived.names.includes("max") && derived.names.includes("high"), "budget names missing")
  const maxBody = derived.bodies["max"]
  assert(maxBody && maxBody["thinking"] && maxBody["thinking"]["budgetTokens"] === 8191, `max budget not clamped: ${JSON.stringify(maxBody)}`)
}

{
  section("catalog: toggle derivation for qwen-style models")
  const derived = deriveVariantsFromMeta("@ai-sdk/openai-compatible", "qwen3", {
    reasoning: true,
    reasoning_options: [{ type: "toggle" }],
  })
  assert(derived && JSON.stringify(derived.names) === JSON.stringify(["none", "high"]), `toggle names wrong: ${JSON.stringify(derived?.names)}`)
}

{
  section("catalog: reasoning effort bodies per SDK")
  assert(JSON.stringify(reasoningEffortBody("@openrouter/ai-sdk-provider", "m", "high")) === JSON.stringify({ reasoning: { effort: "high" } }), "openrouter body wrong")
  assert(JSON.stringify(reasoningEffortBody("@ai-sdk/openai", "gpt-5", "medium")) === JSON.stringify({ reasoningEffort: "medium", reasoningSummary: "auto", include: ["reasoning.encrypted_content"] }), "openai body wrong")
  assert(reasoningBudgetBody("@ai-sdk/openai-compatible", 1000) === undefined, "budget body for openai-compatible should be undefined")
}

{
  section("catalog: base defaults preview for zai")
  const preview = computeBaseDefaults("@ai-sdk/openai-compatible", "zai-coding-plan", {
    id: "glm-5.3",
    api: { id: "glm-5.3", npm: "@ai-sdk/openai-compatible" },
    capabilities: { reasoning: true },
  })
  const thinking = preview.options["thinking"]
  assert(thinking && thinking["type"] === "enabled" && thinking["clear_thinking"] === false, `zai thinking default wrong: ${JSON.stringify(preview.options)}`)
  assert(preview.approximate === true, "preview must be labeled approximate")
}

{
  section("catalog: small model options use first variant")
  assert(computeSmallModelOptions({ variants: { high: { reasoningEffort: "high" } } }) && JSON.stringify(computeSmallModelOptions({ variants: { high: { reasoningEffort: "high" } } })) === JSON.stringify({ reasoningEffort: "high" }), "small options wrong")
  assert(computeSmallModelOptions({ variants: {} }) === undefined, "empty variants should give undefined")
}

// ---------------------------------------------------------------------------
// model analysis provenance
// ---------------------------------------------------------------------------

{
  section("catalog: analyzeModel attributes config vs catalog")
  const files = [
    {
      id: "global:opencode.jsonc",
      kind: "global",
      label: "opencode.jsonc",
      path: "/tmp/opencode.jsonc",
      precedence: 0,
      exists: true,
      parseErrors: [],
      data: { provider: { zai: { models: { "glm-5.2": { variants: { high: { reasoningEffort: "max" }, custom: { reasoningEffort: "low" }, off: { disabled: true } } } } } } },
      text: "{}",
    },
  ]
  const merge = mergeWithProvenance(files)
  const runtime = {
    id: "glm-5.2",
    name: "GLM-5.2",
    api: { id: "glm-5.2", npm: "@ai-sdk/openai-compatible" },
    capabilities: { reasoning: true },
    options: {},
    variants: { high: { reasoningEffort: "max" }, custom: { reasoningEffort: "low" }, medium: { reasoningEffort: "medium" } },
  }
  const modelsDev = { zai: { npm: "@ai-sdk/openai-compatible", models: { "glm-5.2": { reasoning: true, reasoning_options: [{ type: "effort", values: ["high", "medium"] }] } } } }
  const analysis = analyzeModel(runtime, "zai", "glm-5.2", merge, modelsDev)

  const high = analysis.variants.find((variant) => variant.name === "high")
  assert(high, "high variant missing")
  assert(high.keyProvenance.find((key) => key.key === "reasoningEffort")?.source === "config", "high body key should be config-sourced")
  assert(high.resolvedBody["reasoningEffort"] === "max", "resolved body should reflect config override")

  const medium = analysis.variants.find((variant) => variant.name === "medium")
  assert(medium, "medium variant missing")
  assert(medium.files.length === 0, "medium should be catalog-only")
  assert(medium.keyProvenance.find((key) => key.key === "reasoningEffort")?.source === "catalog", "medium key should be catalog-sourced")

  const custom = analysis.variants.find((variant) => variant.name === "custom")
  assert(custom && custom.source === "config", "custom variant should be config-sourced")

  const off = analysis.variants.find((variant) => variant.name === "off")
  assert(off && off.disabled, "off variant should be disabled")
  assert(analysis.variants[analysis.variants.length - 1] === off || off.disabled, "disabled variant present in list")
}

{
  section("catalog: analyzeProviders sorts edited first")
  const files = [
    { id: "g", kind: "global", label: "opencode.jsonc", path: "/g", precedence: 0, exists: true, parseErrors: [], data: { provider: { zai: { models: { "glm-5.2": {} } } } }, text: "" },
  ]
  const merge = mergeWithProvenance(files)
  const providers = [
    { id: "aaa", name: "AAA", models: { m1: {} } },
    { id: "zai", name: "Z.ai", models: {} },
    { id: "bbb", name: "BBB", models: {} },
  ]
  const analyses = analyzeProviders(providers, { zai: "glm-5.2" }, merge)
  assert(analyses[0].providerID === "zai", `edited provider not first: ${analyses[0].providerID}`)
  assert(analyses[0].edited, "zai should be marked edited")
}

{
  section("catalog: bodyOneLine truncates")
  const line = bodyOneLine({ reasoningEffort: "high" }, 10)
  assert(line.length <= 10 && line.endsWith("..."), `truncation wrong: "${line}"`)
}

// ---------------------------------------------------------------------------
// sink helpers
// ---------------------------------------------------------------------------

{
  section("sink: buildInlineConfig redirects baseURL")
  const config = buildInlineConfig({
    providerID: "zai",
    modelID: "glm-5.3",
    runtimeModel: { id: "glm-5.3", name: "GLM-5.3", capabilities: { reasoning: true }, limit: { context: 128000, output: 8192 }, variants: { high: { reasoningEffort: "high" } } },
    providerNpm: "@ai-sdk/openai-compatible",
    variant: "high",
  }, "http://127.0.0.1:45678")
  assert(config["provider"]["zai"]["options"]["baseURL"] === "http://127.0.0.1:45678", "baseURL wrong")
  assert(config["provider"]["zai"]["npm"] === "@ai-sdk/openai-compatible", "npm wrong")
  const model = config["provider"]["zai"]["models"]["glm-5.3"]
  assert(model["reasoning"] === true && model["tool_call"] === true, "capabilities not cloned")
  assert(model["limit"]["context"] === 128000, "limit not cloned")
  assert(model["variants"]["high"]["reasoningEffort"] === "high", "variants not cloned")
  assert(config["agent"]["config-studio-sim"]["model"] === "zai/glm-5.3", "sim agent wrong")
}

{
  section("sink: diffBodies finds added/removed/changed")
  const diff = diffBodies(
    { model: "m", reasoningEffort: "low", extra: 1 },
    { model: "m", reasoningEffort: "high" },
  )
  const changed = diff.find((entry) => entry.pointer === "reasoningEffort")
  const removed = diff.find((entry) => entry.pointer === "extra")
  assert(changed && changed.kind === "changed", "changed entry missing")
  assert(removed && removed.kind === "removed", "removed entry missing")
  assert(diff.length === 2, `unexpected diff size: ${diff.length}`)
}

// ---------------------------------------------------------------------------
// utils
// ---------------------------------------------------------------------------

{
  section("utils: formatPath")
  assert(formatPath(["provider", "zai", "models", "glm-5.2", "variants"]) === "provider.zai.models.glm-5.2.variants", `formatPath wrong: ${formatPath(["provider", "zai", "models", "glm-5.2", "variants"])}`)
}

// ---------------------------------------------------------------------------
// selfwire
// ---------------------------------------------------------------------------

{
  section("selfwire: spec matching")
  // Path-based specs go through fileURLToPath, which is platform-dependent:
  // build the spec from a real temp path so the test is cross-platform.
  const ownRoot = mkdtempSync(path.join(tmpdir(), "selfwire own "))
  try {
    const ownSpec = pathToFileURL(ownRoot).href
    assert(isOwnSpec(PLUGIN_NPM_NAME, "C:/irrelevant"), "npm name should match")
    assert(isOwnSpec(`${PLUGIN_NPM_NAME}@latest`, "C:/irrelevant"), "npm name with tag should match")
    assert(isOwnSpec(ownSpec, ownRoot), "file spec with encoded spaces should match")
    assert(!isOwnSpec("file:///C:/other/plugin", ownRoot), "foreign file spec should not match")
    assert(!isOwnSpec("@mirrowel/opencode-agent-variants", "C:/irrelevant"), "foreign npm name should not match")
    assert(!isOwnSpec(42, "C:/irrelevant"), "non-string should not match")
    // Identity, not instance: any checkout folder counts even when a
    // different copy is running.
    assert(isOwnSpec("file:///C:/Projects/OC%20Plugins/opencode-config-studio", "C:/npm-cache/other-copy"), "local checkout folder matches regardless of running root")
    assert(ourRootDir().length > 0, "ourRootDir should resolve")
  } finally {
    rmSync(ownRoot, { recursive: true, force: true })
  }
}

{
  section("selfwire: wires opencode.json registration into tui.json")
  const dir = mkdtempSync(path.join(tmpdir(), "config-studio-test-"))
  const globalDir = path.join(dir, "global")
  const pluginRoot = path.join(dir, "plugins", "config-studio")
  mkdirSync(globalDir, { recursive: true })
  mkdirSync(pluginRoot, { recursive: true })
  try {
    const spec = pathToFileURL(pluginRoot).href
    writeFileSync(path.join(globalDir, "opencode.json"), JSON.stringify({ plugin: ["@mirrowel/opencode-agent-variants", spec] }), "utf8")

    const first = ensureTuiRegistration({ globalConfigDir: globalDir, ourRoot: pluginRoot })
    if (first.status !== "wired") throw new Error(`expected wired, got ${JSON.stringify(first)}`)
    const tuiText = readFileSync(path.join(globalDir, "tui.json"), "utf8")
    if (!tuiText.includes(spec)) throw new Error(`tui.json does not contain the spec: ${tuiText}`)
    if (tuiText.includes("agent-variants")) throw new Error("foreign plugin spec leaked into tui.json")

    const second = ensureTuiRegistration({ globalConfigDir: globalDir, ourRoot: pluginRoot })
    if (second.status !== "already-wired") throw new Error(`expected already-wired, got ${second.status}`)
    if (second.spec !== spec) throw new Error(`spec mismatch: ${second.spec}`)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

{
  section("selfwire: npm spec and project tui.json detection")
  const dir = mkdtempSync(path.join(tmpdir(), "config-studio-test-"))
  const globalDir = path.join(dir, "global")
  const project = path.join(dir, "project", "src")
  mkdirSync(globalDir, { recursive: true })
  mkdirSync(project, { recursive: true })
  try {
    writeFileSync(path.join(globalDir, "opencode.json"), JSON.stringify({ plugin: [PLUGIN_NPM_NAME] }), "utf8")
    const first = ensureTuiRegistration({ globalConfigDir: globalDir, ourRoot: "C:/somewhere" })
    if (first.status !== "wired" || first.spec !== PLUGIN_NPM_NAME) throw new Error(`npm wiring failed: ${JSON.stringify(first)}`)
    // A project-level tui entry without a project-level server registration is
    // a stale mirror: the global entry is (re)created and the stale project
    // entry is removed.
    rmSync(path.join(globalDir, "tui.json"))
    writeFileSync(path.join(project, "tui.json"), JSON.stringify({ plugin: [[PLUGIN_NPM_NAME, {}]] }), "utf8")
    const second = ensureTuiRegistration({ globalConfigDir: globalDir, ourRoot: "C:/somewhere", directory: project, worktree: path.join(dir, "project") })
    if (second.status !== "corrected") throw new Error(`expected corrected (re-wire + stale prune), got ${second.status}`)
    if (!readFileSync(path.join(globalDir, "tui.json"), "utf8").includes(PLUGIN_NPM_NAME)) throw new Error("global tui.json must carry the mirror")
    const projectTui = JSON.parse(readFileSync(path.join(project, "tui.json"), "utf8"))
    if (projectTui.plugin.length !== 0) throw new Error(`stale project tui entry must be removed, got ${JSON.stringify(projectTui)}`)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

{
  section("selfwire: no registration is a no-op")
  const dir = mkdtempSync(path.join(tmpdir(), "config-studio-test-"))
  const globalDir = path.join(dir, "global")
  mkdirSync(globalDir, { recursive: true })
  try {
    writeFileSync(path.join(globalDir, "opencode.json"), JSON.stringify({ model: "zai/glm-5.2" }), "utf8")
    const result = ensureTuiRegistration({ globalConfigDir: globalDir, ourRoot: "C:/somewhere" })
    if (result.status !== "not-registered") throw new Error(`expected not-registered, got ${result.status}`)
    if (existsSync(path.join(globalDir, "tui.json"))) throw new Error("tui.json should not be created")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

{
  section("selfwire: tui entry auto-corrects to match the server registration")
  const dir = mkdtempSync(path.join(tmpdir(), "config-studio-test-"))
  const globalDir = path.join(dir, "global")
  const pluginRoot = path.join(dir, "plugins", "opencode-config-studio")
  mkdirSync(globalDir, { recursive: true })
  mkdirSync(pluginRoot, { recursive: true })
  try {
    const localSpec = pathToFileURL(pluginRoot).href
    // Server runs the LOCAL copy (opencode.json), tui.json still has the npm
    // entry - the exact local-vs-npm mismatch that used to stack duplicates.
    writeFileSync(path.join(globalDir, "opencode.json"), JSON.stringify({ plugin: ["@cortexkit/other", localSpec] }), "utf8")
    writeFileSync(path.join(globalDir, "tui.json"), JSON.stringify({ plugin: ["@cortexkit/other", `${PLUGIN_NPM_NAME}@latest`] }), "utf8")
    const result = ensureTuiRegistration({ globalConfigDir: globalDir, ourRoot: "C:/npm-cache/different-copy" })
    if (result.status !== "corrected") throw new Error(`expected corrected, got ${result.status} (${result.error ?? ""})`)
    if (result.spec !== localSpec) throw new Error(`wanted the local spec, got ${result.spec}`)
    const tui = JSON.parse(readFileSync(path.join(globalDir, "tui.json"), "utf8"))
    if (tui.plugin.filter((entry) => entry.includes("opencode-config-studio")).length !== 1) throw new Error(`expected exactly one own entry, got ${JSON.stringify(tui.plugin)}`)
    if (!tui.plugin.includes(localSpec)) throw new Error(`tui.json does not contain the local spec: ${JSON.stringify(tui.plugin)}`)
    if (tui.plugin.includes("@cortexkit/other") === false) throw new Error("foreign entries must survive the correction")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

{
  section("selfwire: local checkout wins over npm when both are registered")
  const dir = mkdtempSync(path.join(tmpdir(), "config-studio-test-"))
  const globalDir = path.join(dir, "global")
  const pluginRoot = path.join(dir, "plugins", "opencode-config-studio")
  mkdirSync(globalDir, { recursive: true })
  mkdirSync(pluginRoot, { recursive: true })
  try {
    const localSpec = pathToFileURL(pluginRoot).href
    writeFileSync(path.join(globalDir, "opencode.json"), JSON.stringify({ plugin: [`${PLUGIN_NPM_NAME}@latest`, localSpec] }), "utf8")
    writeFileSync(path.join(globalDir, "tui.json"), JSON.stringify({ plugin: [localSpec, `${PLUGIN_NPM_NAME}@latest`, "@cortexkit/other"] }), "utf8")
    const result = ensureTuiRegistration({ globalConfigDir: globalDir, ourRoot: pluginRoot })
    if (result.status !== "corrected") throw new Error(`expected corrected, got ${result.status}`)
    if (result.spec !== localSpec) throw new Error(`local must win, got ${result.spec}`)
    const tui = JSON.parse(readFileSync(path.join(globalDir, "tui.json"), "utf8"))
    const own = tui.plugin.filter((entry) => entry.includes("opencode-config-studio"))
    if (own.length !== 1 || own[0] !== localSpec) throw new Error(`expected exactly the local spec, got ${JSON.stringify(tui.plugin)}`)
    if (!tui.plugin.includes("@cortexkit/other")) throw new Error("foreign entries must survive the dedup")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

{
  section("selfwire: project-level registration mirrors to project tui.json")
  const dir = mkdtempSync(path.join(tmpdir(), "config-studio-test-"))
  const globalDir = path.join(dir, "global")
  const project = path.join(dir, "project", "src")
  mkdirSync(globalDir, { recursive: true })
  mkdirSync(project, { recursive: true })
  try {
    const localSpec = pathToFileURL(path.join(dir, "plugins", "opencode-config-studio")).href
    mkdirSync(path.join(dir, "plugins", "opencode-config-studio"), { recursive: true })
    writeFileSync(path.join(globalDir, "opencode.json"), JSON.stringify({ plugin: ["@cortexkit/other"] }), "utf8")
    writeFileSync(path.join(project, "opencode.json"), JSON.stringify({ plugin: [localSpec] }), "utf8")
    const result = ensureTuiRegistration({ globalConfigDir: globalDir, ourRoot: "C:/npm-cache", directory: project, worktree: path.join(dir, "project") })
    if (result.status !== "wired") throw new Error(`expected wired, got ${result.status} (${result.error ?? ""})`)
    if (result.spec !== localSpec) throw new Error(`spec mismatch: ${result.spec}`)
    // The mirror lands at the SAME level as the registration: next to the
    // project opencode.json that carries it.
    const projectTui = readFileSync(path.join(project, "tui.json"), "utf8")
    if (!projectTui.includes(decodeURIComponent(localSpec))) throw new Error(`project tui.json must carry the spec: ${projectTui}`)
    if (existsSync(path.join(globalDir, "tui.json"))) throw new Error("global tui.json must stay absent for a project-level registration")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

// ---------------------------------------------------------------------------
// search (debounced picker scoring)
// ---------------------------------------------------------------------------

{
  section("search: ranking basics")
  const options = [
    { title: "glm-5.2", value: "a", category: "z.ai" },
    { title: "gpt-5.1", value: "b", category: "OpenAI" },
    { title: "glm-4.7", value: "c", category: "z.ai" },
    { title: "kimi-k2", value: "d", category: "Moonshot" },
  ]
  const ranked = rankOptions(options, "glm")
  if (ranked.length !== 2) throw new Error(`expected 2 glm hits, got ${ranked.length}`)
  if (ranked[0].value !== "a" && ranked[0].value !== "c") throw new Error(`unexpected top hit ${ranked[0].value}`)
  if (rankOptions(options, "zzz").length !== 0) throw new Error("no-match query should exclude everything")
  if (rankOptions(options, "  ").length !== 4) throw new Error("blank query should return all options")
}

{
  section("search: provider-only query matches via category")
  const options = [
    { title: "glm-5.2", value: "a", category: "z.ai" },
    { title: "kimi-k2", value: "d", category: "Moonshot" },
  ]
  const ranked = rankOptions(options, "zai")
  if (ranked.length !== 1 || ranked[0].value !== "a") throw new Error("category match failed")
  // A model matching on title should outrank one matching only on category.
  const mixed = [
    { title: "gpt-5.2", value: "cat-only", category: "OpenAI" },
    { title: "openai-mini", value: "title-hit", category: "Other Corp" },
  ]
  const ranked2 = rankOptions(mixed, "openai")
  if (ranked2[0].value !== "title-hit") throw new Error(`title match should outrank category match, got ${ranked2[0].value}`)
}

{
  section("search: substring beats scattered subsequence")
  const options = [
    { title: "g-l-m-scattered", value: "scattered", category: "" },
    { title: "xglm", value: "substring", category: "" },
  ]
  const ranked = rankOptions(options, "glm")
  if (ranked[0].value !== "substring") throw new Error(`substring should win, got ${ranked[0].value}`)
  if (fuzzyScore("glm", "g-l-m") === Number.NEGATIVE_INFINITY) throw new Error("subsequence should still match")
  if (fuzzyScore("glm", "glx") !== Number.NEGATIVE_INFINITY) throw new Error("missing char must not match")
}

{
  section("search: case-insensitive on both keys")
  const options = [{ title: "GLM-5.2", value: "a", category: "Z.AI" }]
  if (rankOptions(options, "glm")[0]?.value !== "a") throw new Error("lowercase query vs uppercase title failed")
  if (rankOptions(options, "z.ai")[0]?.value !== "a") throw new Error("category case-insensitive failed")
}

// ---------------------------------------------------------------------------
// settings
// ---------------------------------------------------------------------------

{
  section("settings: defaults, persistence, module toggles")
  const dir = mkdtempSync(path.join(tmpdir(), "config-studio-test-"))
  try {
    const initial = loadSettings(dir)
    assert(JSON.stringify(initial.capture.hiddenSections) === JSON.stringify(DEFAULT_HIDDEN_SECTIONS), "default hidden sections should match")
    assert(moduleEnabled(initial, "agent-variants"), "modules default to enabled")

    initial.capture.hiddenSections = ["messages"]
    setModuleEnabled(dir, initial, "agent-variants", false)
    setModuleOption(dir, initial, "agent-variants", "ownMenu", true)
    assert(existsSync(settingsPath(dir)), "settings file should be written")

    const reloaded = loadSettings(dir)
    assert(JSON.stringify(reloaded.capture.hiddenSections) === JSON.stringify(["messages"]), "capture settings should persist")
    assert(!moduleEnabled(reloaded, "agent-variants"), "disabled module should stay disabled")
    assert(moduleOption(reloaded, "agent-variants", "ownMenu", false) === true, "module option should persist")
    assert(moduleOption(reloaded, "agent-variants", "missing", "fallback") === "fallback", "missing option should fall back")
    assert(moduleEnabled(reloaded, "unknown-module"), "unknown modules default to enabled")

    writeFileSync(settingsPath(dir), "{ broken json !!!", "utf8")
    const corrupt = loadSettings(dir)
    assert(JSON.stringify(corrupt.capture.hiddenSections) === JSON.stringify(DEFAULT_HIDDEN_SECTIONS), "corrupt settings fall back to defaults")

    // Quick access: deep pins only; defaults are rendered, never stored.
    assert(Array.isArray(initial.quickAccess) && initial.quickAccess.length === 0, "fresh settings carry no pins (defaults are hardcoded)")
    corrupt.quickAccess = ["settings:Providers:disabled_providers", "settings:Providers"]
    saveSettings(dir, corrupt)
    const pinned = loadSettings(dir)
    assert(JSON.stringify(pinned.quickAccess) === JSON.stringify(["settings:Providers:disabled_providers", "settings:Providers"]), "quick access pins persist verbatim")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

// ---------------------------------------------------------------------------
// provider universe (Settings provider list: runtime + catalog + config)
// ---------------------------------------------------------------------------

{
  section("catalog: provider universe union with enabled flags")
  const { providerUniverse } = await import(dist("catalog"))
  const merge = {
    merged: {
      disabled_providers: ["opencode-go"],
      enabled_providers: ["zai-coding-plan"],
      provider: { "my-gateway": { models: { "custom-1": {} } } },
    },
    winner: new Map(),
    contributors: new Map(),
  }
  const runtime = [
    { id: "zai-coding-plan", name: "ZAI", models: { "glm-5.3": {} } },
  ]
  const modelsDev = {
    "zai-coding-plan": { name: "ZAI", models: { "glm-5.3": {} } },
    "opencode": { name: "OpenCode", models: { "gpt-5": {} } },
    "opencode-go": { name: "OpenCode GO", models: { "gpt-5-go": {} } },
    "some-catalog-only": { name: "Catalog Only", models: { m1: {}, m2: {} } },
  }
  const rows = providerUniverse(runtime, modelsDev, merge)
  const byId = Object.fromEntries(rows.map((row) => [row.providerID, row]))
  assert(rows.length === 5, `universe dedupes across sources (got ${rows.length}: ${rows.map((r) => r.providerID).join(", ")})`)
  assert(byId["zai-coding-plan"].connected === true, "runtime provider is enabled")
  assert(byId["zai-coding-plan"].isDisabled !== true && byId["zai-coding-plan"].isExcluded !== true, "allowlisted provider is neither disabled nor excluded")
  assert(byId["opencode-go"].connected === false && byId["opencode-go"].isDisabled === true, "disabled_providers entry is flagged disabled")
  assert(byId["opencode"].connected === false && byId["opencode"].isExcluded === true, "provider missing from the allowlist is flagged excluded")
  assert(byId["my-gateway"].known === true && byId["my-gateway"].edited === true, "config-only provider is known + edited")
  assert(byId["some-catalog-only"].known === false && byId["some-catalog-only"].modelCount === 2, "catalog-only provider carries catalog model count")
  const firstConnected = rows.findIndex((row) => row.providerID === "zai-coding-plan")
  const firstInactive = rows.findIndex((row) => row.providerID === "opencode-go" || row.providerID === "opencode" || row.providerID === "some-catalog-only")
  assert(firstConnected < firstInactive, "within the unedited set, enabled providers sort before inactive ones")
}

// ---------------------------------------------------------------------------
// jsonc: applyOpsToData + getAtPath (staged-save overlay)
// ---------------------------------------------------------------------------

{
  section("jsonc: applyOpsToData and getAtPath")
  const data = { provider: { zai: { models: { "glm-5.2": { options: { temperature: 0.2 } } } } }, model: "a/b" }
  const overlay = applyOpsToData(data, [
    { op: "set", path: ["provider", "zai", "models", "glm-5.2", "options", "reasoningEffort"], value: "high" },
    { op: "delete", path: ["model"] },
  ])
  assert(overlay.provider.zai.models["glm-5.2"].options.reasoningEffort === "high", "set op should apply")
  assert(overlay.model === undefined, "delete op should apply")
  assert(data.model === "a/b" && data.provider.zai.models["glm-5.2"].options.reasoningEffort === undefined, "source data must not be mutated")
  assert(getAtPath(overlay, ["provider", "zai", "models", "glm-5.2", "options", "temperature"]) === 0.2, "getAtPath should read nested values")
  assert(getAtPath(overlay, ["provider", "nope"]) === undefined, "getAtPath missing key = undefined")

  const created = applyOpsToData({}, [{ op: "set", path: ["agent", "build", "temperature"], value: 0.7 }])
  assert(created.agent.build.temperature === 0.7, "set should create intermediate objects")

  const arr = applyOpsToData({ plugin: ["a", "b"] }, [{ op: "set", path: ["plugin", 2], value: "c" }])
  assert(JSON.stringify(arr.plugin) === JSON.stringify(["a", "b", "c"]), "array index set should append")

  const removed = applyOpsToData({ plugin: ["a", "b"] }, [{ op: "delete", path: ["plugin", 0] }])
  assert(JSON.stringify(removed.plugin) === JSON.stringify(["b"]), "array index delete should splice")
}

// ---------------------------------------------------------------------------
// standalone agent-variants detection + removal
// ---------------------------------------------------------------------------

{
  section("standalone: spec matching")
  assert(isStandaloneAgentVariantsSpec("@mirrowel/opencode-agent-variants"), "npm name should be standalone")
  assert(isStandaloneAgentVariantsSpec("@mirrowel/opencode-agent-variants@latest"), "npm name with tag should be standalone")
  assert(isStandaloneAgentVariantsSpec("file:///C:/Projects/OC%20Plugins/agent-variants"), "file path to av repo should be standalone")
  assert(isStandaloneAgentVariantsSpec("file:///C:/x/node_modules/@mirrowel/opencode-agent-variants"), "file path to av install should be standalone")
  assert(!isStandaloneAgentVariantsSpec("file:///C:/Projects/OC%20Plugins/opencode-config-studio"), "studio spec should not be standalone")
  assert(!isStandaloneAgentVariantsSpec("@mirrowel/opencode-config-studio"), "studio npm name should not be standalone")
  assert(!isStandaloneAgentVariantsSpec(undefined), "non-string should not be standalone")
}

{
  section("standalone: find + remove across opencode.json and tui.json")
  const dir = mkdtempSync(path.join(tmpdir(), "config-studio-test-"))
  const globalDir = path.join(dir, "global")
  mkdirSync(globalDir, { recursive: true })
  try {
    const avSpec = "file:///C:/Projects/OC%20Plugins/agent-variants"
    writeFileSync(path.join(globalDir, "opencode.json"), JSON.stringify({ plugin: ["@cortexkit/other", avSpec, "file:///C:/Projects/OC%20Plugins/opencode-config-studio"] }), "utf8")
    writeFileSync(path.join(globalDir, "tui.json"), JSON.stringify({ plugin: [avSpec] }), "utf8")

    const hits = findStandaloneAgentVariants({ globalConfigDir: globalDir })
    assert(hits.length === 2, `expected 2 hits (opencode.json + tui.json), got ${hits.length}`)

    const results = removeStandaloneHits(hits, path.join(dir, "state"))
    assert(results.every((result) => !result.error), `removal should succeed: ${JSON.stringify(results)}`)
    const after = JSON.parse(readFileSync(path.join(globalDir, "opencode.json"), "utf8"))
    assert(JSON.stringify(after.plugin) === JSON.stringify(["@cortexkit/other", "file:///C:/Projects/OC%20Plugins/opencode-config-studio"]), `opencode.json plugin array wrong: ${JSON.stringify(after.plugin)}`)
    const tuiAfter = JSON.parse(readFileSync(path.join(globalDir, "tui.json"), "utf8"))
    assert(Array.isArray(tuiAfter.plugin) && tuiAfter.plugin.length === 0, `tui.json plugin array should be empty: ${JSON.stringify(tuiAfter.plugin)}`)

    const recheck = findStandaloneAgentVariants({ globalConfigDir: globalDir })
    assert(recheck.length === 0, "no standalone hits should remain")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

{
  section("standalone: multiple standalone entries in one file")
  const dir = mkdtempSync(path.join(tmpdir(), "config-studio-test-"))
  const globalDir = path.join(dir, "global")
  mkdirSync(globalDir, { recursive: true })
  try {
    writeFileSync(path.join(globalDir, "opencode.json"), JSON.stringify({ plugin: ["@mirrowel/opencode-agent-variants", "middle", "@mirrowel/opencode-agent-variants@1.0.0"] }), "utf8")
    const hits = findStandaloneAgentVariants({ globalConfigDir: globalDir })
    assert(hits.length === 2, `expected 2 hits, got ${hits.length}`)
    const results = removeStandaloneHits(hits, path.join(dir, "state"))
    assert(results.every((result) => !result.error), "removal should succeed")
    const after = JSON.parse(readFileSync(path.join(globalDir, "opencode.json"), "utf8"))
    assert(JSON.stringify(after.plugin) === JSON.stringify(["middle"]), `plugin array wrong: ${JSON.stringify(after.plugin)}`)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

{
  section("jsonc: array element deletion across formats (library bug workaround)")
  const cases = [
    { name: "compact middle", text: JSON.stringify({ plugin: ["a", "middle", "b"] }), path: ["plugin", 1], expect: ["a", "b"] },
    { name: "compact last", text: JSON.stringify({ plugin: ["a", "middle", "b"] }), path: ["plugin", 2], expect: ["a", "middle"] },
    { name: "compact only child", text: JSON.stringify({ plugin: ["x"] }), path: ["plugin", 0], expect: [] },
    { name: "pretty last", text: JSON.stringify({ plugin: ["a", "b"] }, null, 2), path: ["plugin", 1], expect: ["a"] },
    { name: "pretty middle", text: JSON.stringify({ plugin: ["a", "b", "c"] }, null, 2), path: ["plugin", 1], expect: ["a", "c"] },
    { name: "trailing comma last", text: '{ "plugin": ["a", "b", ] }', path: ["plugin", 1], expect: ["a"] },
    { name: "leading comment survives", text: '{\n  // plugins below\n  "plugin": ["a", "b"]\n}', path: ["plugin", 1], expect: ["a"] },
  ]
  for (const item of cases) {
    const after = applyDelete(item.text, item.path)
    const report = parseJsonc(after)
    assert(report.errors.length === 0, `${item.name}: parse errors in result: ${JSON.stringify(after)}`)
    assert(JSON.stringify(report.data.plugin) === JSON.stringify(item.expect), `${item.name}: expected ${JSON.stringify(item.expect)}, got ${JSON.stringify(report.data.plugin)}`)
  }
  // Trailing comments on the deleted separator may go with it (same as the
  // library); comments elsewhere and on surviving elements must survive.
  const commented = applyDelete('{ // header\n "plugin": [\n  "a", // keep a\n  "b",\n  "c"\n ]\n}', ["plugin", 2])
  assert(commented.includes("keep a"), "trailing comment of a surviving element must survive")
  assert(commented.includes("header"), "unrelated comment must survive")
  assert(parseJsonc(commented).errors.length === 0, "commented deletion must stay parseable")
}

// ---------------------------------------------------------------------------
// providercache
// ---------------------------------------------------------------------------

{
  section("providercache: key + hit/miss + TTL")
  const keyA = cache.providerCacheKey({ merged: { a: 1 }, winner: new Map(), contributors: new Map() })
  const keyB = cache.providerCacheKey({ merged: { a: 2 }, winner: new Map(), contributors: new Map() })
  assert(keyA !== keyB, "different config content must produce different keys")
  assert(cache.getCachedProviders(keyA) === undefined, "empty cache must miss")

  const snapshot = { providers: [{ id: "zai" }], defaults: { zai: "glm-5.2" }, source: "provider-list" }
  cache.setCachedProviders(keyA, snapshot, 1000)
  assert(cache.getCachedProviders(keyA, 2000)?.providers.length === 1, "same key within TTL must hit")
  assert(cache.getCachedProviders(keyB, 2000) === undefined, "different key must miss")
  assert(cache.getCachedProviders(keyA, 1000 + 5 * 60 * 1000 + 1) === undefined, "expired cache must miss")
  cache.setCachedProviders(keyB, snapshot, 1000)
  assert(cache.getCachedProviders(keyB, 2000) !== undefined, "latest key wins")
  cache.clearProviderCache()
  assert(cache.getCachedProviders(keyB, 2000) === undefined, "cleared cache must miss")
}

{
  section("providercache: outside-change detection")
  const bases = new Map([["/cfg/opencode.json", '{\n  "model": "a/b"\n}\n']])
  const unchanged = cache.detectOutsideChanges(bases, () => '{\n  "model": "a/b"\n}\n')
  assert(unchanged.length === 0, "identical content must not report changes")
  const changed = cache.detectOutsideChanges(bases, () => '{\n  "model": "a/c"\n}\n')
  assert(changed.length === 1 && changed[0].path === "/cfg/opencode.json", "changed content must report")
  assert(changed[0].diffLines.some((line) => line.includes("+")), `diff should show added lines: ${JSON.stringify(changed[0].diffLines)}`)
  assert(changed[0].diffLines.some((line) => line.includes("-")), "diff should show removed lines")
  const missing = cache.detectOutsideChanges(bases, () => undefined)
  assert(missing.length === 1 && missing[0].diffLines[0].includes("no longer"), "unreadable file must report")
}

// ---------------------------------------------------------------------------
// migration: sidecar parent fields -> config ops
// ---------------------------------------------------------------------------

{
  section("migration: preset resolution + template materialization")
  const sidecar = {
    $schema: "https://opencode.ai/config.json",
    agents: {
      general: {
        parent: {
          model: "light", // preset reference -> must resolve to concrete model
          prompt: "You are {parent}.", // template token -> materialized
          temperature: 0.3, // passthrough
          prompt_prepend: "keep me", // NOT migrated (stays sidecar)
        },
        variants: {},
      },
    },
    models: {
      light: { model: "zai/glm-5.2", temperature: 0.1 },
    },
    routing: { prompt_markers: false },
  }
  const savable = savableParentFields(sidecar, "general")
  assert(JSON.stringify(savable) === JSON.stringify(["model", "temperature", "prompt"]), `savable fields wrong: ${JSON.stringify(savable)}`)

  const plan = buildMigrationPlan(sidecar, "general")
  assert(plan, "plan must build")
  const modelOp = plan.ops.find((op) => op.path.join(".") === "agent.general.model")
  assert(modelOp && modelOp.value === "zai/glm-5.2", `preset must resolve to concrete model: ${JSON.stringify(modelOp)}`)
  const promptOp = plan.ops.find((op) => op.path.join(".") === "agent.general.prompt")
  assert(promptOp && promptOp.value === "You are general.", `template must materialize: ${JSON.stringify(promptOp)}`)
  const tempOp = plan.ops.find((op) => op.path.join(".") === "agent.general.temperature")
  assert(tempOp && tempOp.value === 0.3, "plain values pass through")
  assert(!plan.ops.some((op) => op.path.includes("prompt_prepend")), "prepend fields must not migrate")
  assert(JSON.stringify(plan.sidecarRemovals) === JSON.stringify(["model", "temperature", "prompt"]), `removals wrong: ${JSON.stringify(plan.sidecarRemovals)}`)
  assert(plan.notes.some((note) => note.includes("materialized")), "template materialization must be noted")
}

{
  section("migration: nothing savable + unknown preset kept raw")
  const empty = { agents: { general: { parent: { prompt_append: "x" }, variants: {} } }, models: {}, routing: { prompt_markers: false } }
  assert(savableParentFields(empty, "general").length === 0, "append-only parent has nothing savable")
  assert(buildMigrationPlan(empty, "general") === undefined, "no plan for nothing savable")

  const broken = { agents: { general: { parent: { model: "nonexistent-preset" }, variants: {} } }, models: {}, routing: { prompt_markers: false } }
  const plan = buildMigrationPlan(broken, "general")
  assert(plan, "plan builds for unknown preset")
  const modelOp = plan.ops.find((op) => op.path.join(".") === "agent.general.model")
  assert(modelOp && modelOp.value === "nonexistent-preset", "unresolvable preset keeps raw value")
}

// ---------------------------------------------------------------------------
// palette-category: runtime registry join
// ---------------------------------------------------------------------------

{
  section("palette-category: registry declaration and joins")
  palette.__resetPaletteRegistry()

  const avCommand = { category: "" }
  assert(palette.declarePaletteCategory("Agent Variants", avCommand) === "Agent Variants", "lone declaration returns its own name")
  assert(avCommand.category === "Agent Variants", "lone declaration stamps its command")

  const studioCommand = { category: "" }
  assert(palette.declarePaletteCategory("Config Studio", studioCommand) === "Agent Variants & Config Studio", "second declaration returns the join")
  assert(avCommand.category === "Agent Variants & Config Studio", "earlier command mutated to the join")
  assert(palette.currentPaletteCategory() === "Agent Variants & Config Studio", "live getter matches")

  const soukCommand = { category: "" }
  palette.declarePaletteCategory("Souk", soukCommand)
  const expected = "Agent Variants, Config Studio & Souk"
  assert(soukCommand.category === expected, "three-way join stamped")
  assert(avCommand.category === expected && studioCommand.category === expected, "all commands mutated to the three-way join")

  palette.declarePaletteCategory("Agent Variants")
  assert(palette.currentPaletteCategory() === expected, "duplicate label does not duplicate in the join")

  avCommand.category = "stale"
  palette.reconcilePaletteCategories()
  assert(avCommand.category === expected, "reconcile repairs stale categories")

  palette.__resetPaletteRegistry()
  assert(palette.currentPaletteCategory() === "", "reset clears the registry")
}

async function testKeyMeta() {
  const { ROOT_KEYS, TUI_KEYS, toolsToPermission, keybindGroupsMatching, ALL_KEYBIND_NAMES, PERMISSION_TOOL_KEYS } = keymeta
  assert(ROOT_KEYS.length >= 30, `root key registry covers the schema (got ${ROOT_KEYS.length})`)
  const rootKeyNames = new Set(ROOT_KEYS.map((meta) => meta.key))
  for (const required of ["model", "small_model", "default_agent", "share", "autoupdate", "permission", "mcp", "command", "instructions", "provider", "agent", "plugin", "experimental", "server", "compaction", "tool_output", "attachment", "formatter", "lsp", "skills", "references", "watcher", "snapshot", "subagent_depth", "username", "disabled_providers", "enabled_providers", "shell", "mode", "tools", "autoshare", "reference", "layout", "logLevel", "enterprise"]) {
    assert(rootKeyNames.has(required), `ROOT_KEYS covers "${required}"`)
  }
  for (const meta of ROOT_KEYS) {
    assert(typeof meta.doc === "string" && meta.doc.length > 10, `key ${meta.key} has documentation`)
    assert(["live", "reload", "restart"].includes(meta.timing), `key ${meta.key} has a timing badge`)
  }
  assert(new Set(ROOT_KEYS.map((meta) => meta.key)).size === ROOT_KEYS.length, "no duplicate root keys")
  assert(new Set(TUI_KEYS.map((meta) => meta.key)).size === TUI_KEYS.length, "no duplicate tui keys")

  const converted = toolsToPermission({ bash: true, read: false })
  assert(converted["bash"] === "allow" && converted["read"] === "deny", "tools -> permission actions")
  const folded = toolsToPermission({ write: false })
  assert(folded["edit"] === "deny" && folded["write"] === undefined, "write/edit/patch fold into edit")

  assert(keybindGroupsMatching("").length > 5, "empty keybind query returns all groups")
  const sessionHits = keybindGroupsMatching("session_delete")
  assert(sessionHits.length === 1 && sessionHits[0].names.includes("session_delete"), "keybind name search")
  assert(ALL_KEYBIND_NAMES.length >= 150, `keybind catalog is large (got ${ALL_KEYBIND_NAMES.length})`)
  assert(PERMISSION_TOOL_KEYS.includes("bash") && PERMISSION_TOOL_KEYS.includes("doom_loop"), "permission tool list")
}

async function testCleanupScanner() {
  const { __testInternals } = await import(dist("tui"))
  const scan = __testInternals.scanCleanupFindings
  const fakeState = (data) => ({
    files: [{ path: "C:/fake/opencode.json", data, exists: true, parseErrors: [] }],
    tuiFiles: [],
    markdownAgents: [],
  })
  const findings = scan(
    fakeState({
      mode: { reviewer: { prompt: "review" } },
      tools: { bash: true, read: false },
      autoshare: true,
      reference: { docs: "owner/repo" },
      layout: "auto",
      logLevel: "INFO",
      theme: "dracula",
      agent: { general: { tools: { edit: true }, maxSteps: 40 } },
    }),
  )
  const rules = findings.map((finding) => finding.rule)
  for (const expected of ["mode", "tools", "autoshare", "reference", "layout", "logLevel", "tui-migrate", "agent.tools", "agent.maxSteps"]) {
    assert(rules.includes(expected), `cleanup finds ${expected} (got ${rules.join(",")})`)
  }
  const modeFinding = findings.find((finding) => finding.rule === "mode")
  const modeSet = modeFinding.ops.find((op) => op.path.join(".") === "agent.reviewer")
  assert(modeSet && modeSet.value.mode === "primary", "mode migration forces primary")
  const toolsFinding = findings.find((finding) => finding.rule === "tools")
  const permSet = toolsFinding.ops.find((op) => op.path.join(".") === "permission")
  assert(permSet && permSet.value.bash === "allow" && permSet.value.read === "deny", "tools migration converts actions")
  assert(findings.every((finding) => finding.file === "C:/fake/opencode.json"), "findings carry their file")

  const clean = scan(fakeState({ model: "zai-coding-plan/glm-5.2", share: "auto" }))
  assert(clean.length === 0, "no false positives on a clean config")
}

async function testAvSource() {
  const dir = mkdtempSync(path.join(tmpdir(), "av-source-"))
  const family = path.join(dir, "@mirrowel")
  // Real OpenCode cache layout: wrapper dirs whose package.json only declares
  // the dependency, with the actual package nested under node_modules.
  for (const tag of ["dev", "latest", "0.9.0-dev.1"]) {
    const wrapper = path.join(family, `opencode-agent-variants@${tag}`)
    const nested = path.join(wrapper, "node_modules", "@mirrowel", "opencode-agent-variants")
    mkdirSync(nested, { recursive: true })
    writeFileSync(path.join(wrapper, "package.json"), JSON.stringify({ dependencies: { "@mirrowel/opencode-agent-variants": tag } }), "utf8")
    writeFileSync(path.join(nested, "package.json"), JSON.stringify({ name: "@mirrowel/opencode-agent-variants", version: tag === "latest" ? "0.8.0" : tag }), "utf8")
  }
  mkdirSync(path.join(family, "unrelated-pkg@dev"), { recursive: true })
  writeFileSync(path.join(family, "unrelated-pkg@dev", "package.json"), JSON.stringify({ name: "@mirrowel/unrelated-pkg" }), "utf8")
  // A direct (non-wrapper) package directory, as file:// checkouts have.
  const local = path.join(dir, "local-av")
  mkdirSync(local, { recursive: true })
  writeFileSync(path.join(local, "package.json"), JSON.stringify({ name: "@mirrowel/opencode-agent-variants", version: "file-local" }), "utf8")

  // Wrapper dirs resolve to the nested package, not the wrapper root.
  const devDir = resolveStandaloneDirIn(dir, "@mirrowel/opencode-agent-variants@dev")
  assert(devDir?.includes(path.join("node_modules", "@mirrowel", "opencode-agent-variants")), "exact @dev tag resolves through the wrapper")
  const exactDir = resolveStandaloneDirIn(dir, "@mirrowel/opencode-agent-variants@0.9.0-dev.1")
  assert(exactDir?.includes("node_modules"), "exact version resolves through the wrapper")
  assert(resolveStandaloneDirIn(dir, "@mirrowel/opencode-agent-variants")?.endsWith(path.join("node_modules", "@mirrowel", "opencode-agent-variants")), "bare spec resolves @latest through the wrapper")
  assert(resolveStandaloneDirIn(dir, "@mirrowel/opencode-agent-variants@beta")?.includes("node_modules"), "unknown tag falls back to @dev through the wrapper")
  // Direct package dirs pass through unwrapped.
  const fileSpec = pathToFileURL(local).href
  assert(resolveStandaloneDirIn(dir, fileSpec) === local, "file:// spec resolves to its directory (direct layout)")
  assert(resolveStandaloneDirIn(path.join(dir, "empty-cache"), "@mirrowel/opencode-agent-variants@dev") === undefined, "empty cache resolves nothing")
  assert(avSourceKind() === "embedded", "studio starts on the embedded implementation")
  assert(avOrigin().includes("embedded"), "origin reports embedded by default")

  // A local checkout (repo folder named plain "agent-variants") registered
  // via file:// is a valid standalone source and WINS over npm specs. The
  // dir carries a minimal dist with the two required exports.
  const repo = path.join(dir, "agent-variants")
  mkdirSync(path.join(repo, "dist"), { recursive: true })
  writeFileSync(path.join(repo, "package.json"), JSON.stringify({ name: "@mirrowel/opencode-agent-variants", version: "9.9.9-local" }), "utf8")
  writeFileSync(path.join(repo, "dist", "wizard.js"), "export function mainMenu() {}\n", "utf8")
  writeFileSync(path.join(repo, "dist", "config.js"), "export function loadSidecar() {}\nexport const defaultSidecarPath = () => \"\"\n", "utf8")
  const repoSpec = pathToFileURL(repo).href
  const loaded = await refreshAvSource("standalone", ["@mirrowel/opencode-agent-variants@latest", repoSpec])
  assert(loaded.ok, `local checkout must load: ${loaded.error}`)
  assert(loaded.origin.includes("standalone") && loaded.origin.includes("9.9.9-local"), `origin reports the local standalone: ${loaded.origin}`)
  assert(avSourceKind() === "standalone", "source kind flips to standalone")
  // No candidate specs at all -> embedded fallback with a clear error.
  const none = await refreshAvSource("standalone", ["@cortexkit/other"])
  assert(!none.ok && none.error.includes("No standalone"), "missing registration reports clearly")
  // Embedded resets the active implementation.
  const reset = await refreshAvSource("embedded", [repoSpec])
  assert(reset.ok && avSourceKind() === "embedded", "embedded source resets")
}

testKeyMeta()
await testAvSource()

async function testToolGrouping() {
  const { groupToolsBySource, sanitizeMcpName, describeToolParameters, mcpStatusLabel, toolInfoText } = toollist
  // sanitize mirrors OpenCode mcp/catalog.ts.
  assert(sanitizeMcpName("my.server:2") === "my_server_2", "sanitize replaces non [a-zA-Z0-9_-] with _")

  const tools = [
    { id: "bash", description: "Run a command" },
    { id: "read", description: "Read a file" },
    { id: "context7_resolve_library_id", description: "" },
    { id: "context7_get_docs", description: "" },
    { id: "deep_search_search", description: "" },
    { id: "deep_search_search_deep", description: "" },
  ]
  // Registry grouping: builtin + plugins only; MCP-prefixed ids are EXCLUDED
  // (probe groups own MCP data in this OpenCode generation).
  const groups = groupToolsBySource(tools, ["context7", "deep_search"])
  assert(groups.length === 1, "registry grouping = builtin only (MCP ids excluded)")
  assert(groups[0].source === "builtin" && groups[0].tools.length === 2, "known builtins grouped, MCP ids dropped")

  // Probe groups append per server with runtime ids.
  const { appendProbeGroups } = toollist
  const probes = {
    "deep_search": { status: "ok", at: 0, tools: [
      { name: "search", runtimeId: "deep_search_search", description: "a" },
      { name: "search_deep", runtimeId: "deep_search_search_deep", description: "b" },
    ] },
    failed_srv: { status: "failed", at: 0, error: "boom" },
  }
  const merged = appendProbeGroups(groups, probes)
  assert(merged.length === 2, "one group per ok-probed server (failed servers add none)")
  assert(merged[1].source === "mcp:deep_search" && merged[1].tools.length === 2, "probe tools carry runtime ids")
  assert(merged[1].tools[0].id === "deep_search_search", "runtime id used as the group tool id")

  // Empty servers: MCP-named tools cannot be attributed -> plugin group.
  {
    const noServers = groupToolsBySource(tools, [])
    assert(noServers.length === 2, "no servers -> builtin + plugins groups")
    assert(noServers[0].source === "builtin" && noServers[0].tools.length === 2, "known builtins still grouped")
    assert(noServers[1].source === "plugins" && noServers[1].tools.length === 4, "unattributed ids fall to plugins")
  }

  // Unknown non-MCP ids separate into a plugin-tools group (deep_search tools
  // also land there - their server is not in the passed list).
  const withPlugins = groupToolsBySource([...tools, { id: "magic_compact", description: "" }, { id: "souk_install", description: "" }], ["context7"])
  const pluginGroup = withPlugins.find((group) => group.source === "plugins")
  assert(pluginGroup?.tools.length === 4, "plugin-registered tools get their own group (context7 ids excluded, deep_search ids unattributed)")
  assert(withPlugins.find((group) => group.source === "builtin")?.tools.length === 2, "known builtin ids stay in the builtin group")

  // mcpprobe helpers: runtime id derivation, env expansion, fingerprint.
  const mcpprobe = await import(new URL(`file://${path.join(root, "dist", "mcpprobe.js").replaceAll("\\", "/").replaceAll(" ", "%20")}`).href)
  assert(mcpprobe.mcpRuntimeToolId("tavily", "tavily_search") === "tavily_tavily_search", "runtime id = server + tool")
  assert(mcpprobe.mcpRuntimeToolId("my.server/x", "a b") === "my_server_x_a_b", "sanitization applied to both parts")
  assert(mcpprobe.__testMcpProbeInternals.expandEnvValue("Bearer ${HOME}!", { HOME: "h" }) === "Bearer h!", "${VAR} expanded")
  process.env.__PROBE_UNIT_TEST = "vv"
  const env = mcpprobe.__testMcpProbeInternals.localServerEnv({ environment: { A: "x-${__PROBE_UNIT_TEST}", B: 2 } })
  assert(env.A === "x-vv" && env.B === "2", "environment expansion with process.env fallback")
  const fp = mcpprobe.__testMcpProbeInternals.configFingerprint
  assert(fp({ type: "local", command: ["a"] }) === fp({ type: "local", command: ["a"], somethingElse: true }), "fingerprint ignores probe-irrelevant keys")
  assert(fp({ type: "local", command: ["a"] }) !== fp({ type: "local", command: ["b"] }), "fingerprint changes with config")
  assert(fp({ type: "remote", url: "u" }) !== fp({ type: "remote", url: "u", headers: { Authorization: "x" } }), "headers change invalidates")

  // File/runtime MCP union: runtime-contributed servers (plugin config()
  // hooks) merge with file entries; file wins for editing, runtime fills gaps.
  const { mergeMcpSources, maskSecretHeaders } = toollist
  const rows = mergeMcpSources(
    { filesrv: { type: "remote", url: "http://file" }, overlayonly: { enabled: false } },
    { filesrv: { type: "remote", url: "http://runtime" }, closedrouter: { type: "remote", url: "https://router/mcp", headers: { Authorization: "Bearer secret" } } },
    ["ghoststatus"],
  )
  const byName = Object.fromEntries(rows.map((row) => [row.name, row]))
  assert(rows.length === 4, "union covers file + runtime + status keys")
  assert(byName.filesrv.kind === "file" && byName.filesrv.effective?.url === "http://file", "file entry with server type wins for probing")
  assert(byName.filesrv.runtime?.url === "http://runtime", "runtime entry preserved alongside file")
  assert(byName.closedrouter.kind === "runtime" && byName.closedrouter.runtimeOnly, "runtime-only server flagged (closedrouter case)")
  assert(byName.closedrouter.effective?.url === "https://router/mcp", "runtime-only server still probeable via runtime entry")
  assert(byName.overlayonly.kind === "overlay" && byName.overlayonly.effective === undefined, "partial file entry stays an overlay, not probeable")
  assert(byName.ghoststatus.kind === "runtime" && byName.ghoststatus.effective === undefined, "status-only ghost listed but not probeable")
  assert(maskSecretHeaders(byName.closedrouter.runtime) === "Authorization: (set)", "header values masked to (set)")
  assert(maskSecretHeaders(undefined) === "(not set)", "missing headers labeled")

  // Parameter schema rendering.
  const lines = describeToolParameters({ type: "object", description: "Query docs", required: ["library"], properties: { library: { type: "string", description: "Library name" }, depth: { type: "number", enum: [1, 2] } } })
  assert(lines.some((line) => line.includes("Query docs")), "schema description included")
  assert(lines.some((line) => line.trim().startsWith("library (string, required)")), "required param flagged")
  assert(lines.some((line) => line.trim().startsWith("depth (number, optional)")), "optional param flagged")
  assert(lines.some((line) => line.includes("values: 1, 2")), "enum values rendered")

  // Status labels carry verbatim errors.
  const failed = mcpStatusLabel({ status: "failed", error: "spawn failed" })
  assert(failed.label === "failed" && failed.error === "spawn failed" && failed.kind === "failed", "failed status keeps its error")
  assert(mcpStatusLabel(undefined).label === "unknown", "missing status reads unknown")

  const info = toolInfoText({ id: "context7_get_docs", description: "Fetch docs", parameters: { type: "object", properties: { q: { type: "string" } } } }, "deny")
  assert(info.includes("Tool: context7_get_docs") && info.includes("Permission rule: deny") && info.includes("Raw schema:"), "tool [i] carries rule, description, parameters, raw schema")
}

await testToolGrouping()

async function testDeferredReload() {
  const tick = (ms = 25) => new Promise((resolve) => setTimeout(resolve, ms))

  // The host SDK client uses CLASS methods that dereference `this` (e.g.
  // dispose() { return this._client.post(...) }). The fakes mirror that: every
  // method reads `this._store`, so a detached call throws - proving the
  // coordinator never detaches methods from their namespace object.
  function fakeReloadApi({ active, statusMap, sessions = {}, waitControl = false, disposeNamespace = "global", surface = "active", disposeFails = 0 } = {}) {
    const store = { disposed: 0, toasts: [], activeMap: active, statusMap, waitResolvers: [], disposeFails }
    class FakeSession {
      async status() {
        if (store.statusMap === "fail") throw new Error("unreachable")
        return { data: store.statusMap ?? {} }
      }
      async get({ sessionID } = {}) {
        return { data: sessions[sessionID] ?? { id: sessionID } }
      }
      wait() {
        return new Promise((resolve) => {
          if (waitControl) store.waitResolvers.push(resolve)
          else resolve(undefined)
        })
      }
    }
    class FakeSessionWithActive extends FakeSession {
      async active() {
        if (store.activeMap === "fail") throw new Error("unreachable")
        return { data: store.activeMap ?? {} }
      }
    }
    const sessionInstance = surface === "status" ? new FakeSession() : new FakeSessionWithActive()
    class FakeDispose {
      async dispose() {
        if (store.disposeFails > 0) {
          store.disposeFails--
          throw new Error("instance busy")
        }
        store.disposed++
        return { data: undefined }
      }
    }
    const disposeGroup = new FakeDispose()
    const client = { session: sessionInstance }
    if (disposeNamespace) client[disposeNamespace] = disposeGroup
    const state = store
    return {
      api: { client, ui: { toast: (input) => store.toasts.push(input) } },
      state,
      setActive: (next) => {
        store.activeMap = next
      },
      releaseWaits: () => {
        const resolvers = store.waitResolvers.splice(0)
        resolvers.forEach((resolve) => resolve(undefined))
      },
    }
  }

  // Idle: reload happens immediately.
  reload.__testReset()
  reload.__testSetTimings({ studioHoldPoll: 5, failureBase: 5, failureMax: 10 })
  {
    const { api, state } = fakeReloadApi({ active: {} })
    const result = await reload.requestReload(api)
    assert(result.kind === "reloaded", "idle config reloads immediately")
    assert(state.disposed === 1, "idle path disposes once")
    assert(reload.pendingReload() === undefined, "no pending state after idle reload")
  }

  // Busy: deferred, then watcher applies the reload once sessions finish.
  {
    const { api, state } = fakeReloadApi({ active: { ses_a: { type: "running" }, ses_b: { type: "running" } } })
    const result = await reload.requestReload(api)
    assert(result.kind === "deferred" && result.active === 2, "running sessions defer the reload")
    assert(state.disposed === 0, "no dispose while sessions run")
    assert(reload.pendingReload()?.active === 2, "pending state records the active count")
    state.activeMap = {}
    await tick()
    assert(state.disposed === 1, "watcher disposes once sessions go idle")
    assert(reload.pendingReload() === undefined, "pending cleared after auto-reload")
    assert(state.toasts.some((toast) => String(toast.message).includes("reloaded")), "success toast emitted")
  }

  // New session starts while waiting: the watcher keeps waiting.
  {
    const { api, state, releaseWaits } = fakeReloadApi({ active: { ses_a: { type: "running" } }, waitControl: true })
    const result = await reload.requestReload(api)
    assert(result.kind === "deferred", "deferred with controlled waits")
    await tick()
    state.activeMap = { ses_a: { type: "running" }, ses_new: { type: "running" } }
    releaseWaits()
    await tick()
    assert(state.disposed === 0, "still waiting after a new session appeared")
    state.activeMap = {}
    releaseWaits()
    await tick()
    assert(state.disposed === 1, "reloads only when every session finished")
  }

  // Dispose failure on the immediate path: hands off to the never-stop
  // watcher, which retries (warning once) and eventually applies.
  {
    const { api, state } = fakeReloadApi({ active: {}, disposeFails: 2 })
    const result = await reload.requestReload(api)
    assert(result.kind === "deferred", "failed immediate dispose defers to the watcher")
    assert(state.disposed === 0, "nothing applied on the failed attempt")
    await tick(40)
    assert(state.disposed === 1, "watcher retried the dispose and applied")
    assert(reload.pendingReload() === undefined, "pending cleared once applied")
    const warnings = state.toasts.filter((toast) => String(toast.variant) === "warning")
    const successes = state.toasts.filter((toast) => String(toast.message).includes("reloaded"))
    assert(warnings.length === 1, "exactly one retry warning toast")
    assert(successes.length === 1, "one success toast after applying")
  }

  // Detection failure recovers: the watcher retries forever, then applies.
  {
    const { api, state } = fakeReloadApi({ surface: "status", statusMap: "fail" })
    const result = await reload.requestReload(api)
    assert(result.kind === "deferred" && result.detectionFailed === true, "detection failure defers")
    state.statusMap = {}
    await tick(40)
    assert(state.disposed === 1, "watcher applied the reload after detection recovered")
    assert(reload.pendingReload() === undefined, "pending cleared after recovery")
  }

  // Older host clients lack session.active(): fall back to session.status()
  // (idle/retry/busy map) - busy and retry count as running, idle does not.
  {
    const { api } = fakeReloadApi({ surface: "status", statusMap: { ses_a: { type: "busy" }, ses_b: { type: "retry" }, ses_c: { type: "idle" } } })
    const ids = await reload.fetchActiveSessions(api)
    assert(Array.isArray(ids) && ids.includes("ses_a") && ids.includes("ses_b") && !ids.includes("ses_c"), "status fallback counts busy/retry, skips idle")
  }

  // The dispose namespace moved between SDK generations (global -> instance).
  {
    const { api, state } = fakeReloadApi({ active: {}, disposeNamespace: "instance" })
    const result = await reload.requestReload(api)
    assert(result.kind === "reloaded" && state.disposed === 1, "instance.dispose namespace works")
  }

  // No dispose surface at all: defers to the watcher (never silently drops).
  {
    const { api, state } = fakeReloadApi({ active: {}, disposeNamespace: null })
    const result = await reload.requestReload(api)
    assert(result.kind === "deferred" && state.disposed === 0, "missing dispose surface defers instead of claiming success")
    assert(reload.pendingReload() !== undefined, "pending state kept while dispose is impossible")
    reload.cancelPendingReload()
  }

  // Detection failure (no usable session surface): defers - never interrupts
  // on uncertainty.
  {
    const { api, state } = fakeReloadApi({ surface: "status", statusMap: "fail" })
    const result = await reload.requestReload(api)
    assert(result.kind === "deferred" && result.detectionFailed === true, "status-surface detection failure defers")
    assert(state.disposed === 0, "no dispose when detection fails")
    reload.cancelPendingReload()
  }

  // Studio flow guard: the watcher holds off while the studio is open.
  {
    if (reload.__testWatching()) {
      // A prior block left an immortal watcher (its fake wait never settles
      // after that block's assertions); reset so this scenario starts clean.
      reload.__testReset()
      reload.__testSetTimings({ studioHoldPoll: 5, failureBase: 5, failureMax: 10 })
    }
    const { api, state } = fakeReloadApi({ active: { ses_a: { type: "running" } } })
    reload.beginStudioFlow()
    const result = await reload.requestReload(api)
    assert(result.kind === "deferred", "deferred while studio open")
    state.activeMap = {}
    await tick()
    assert(state.disposed === 0, "watcher holds while the studio flow is open")
    reload.endStudioFlow()
    await tick(30)
    assert(state.disposed === 1, "watcher resumes after the studio flow ends")
  }

  // Manual force: clears pending and disposes immediately.
  {
    const { api, state, releaseWaits } = fakeReloadApi({ active: { ses_a: { type: "running" } }, waitControl: true })
    await reload.requestReload(api)
    await tick()
    const ok = await reload.reloadNow(api)
    assert(ok === true, "force reload reports success")
    assert(state.disposed === 1, "force reload disposes")
    // Let the cancelled watcher observe the cleared pending state and exit.
    state.activeMap = {}
    releaseWaits()
    await tick()
  }

  // Cancel: drops the pending auto-reload without disposing.
  {
    const { api, state, releaseWaits } = fakeReloadApi({ active: { ses_a: { type: "running" } }, waitControl: true })
    await reload.requestReload(api)
    await tick()
    reload.cancelPendingReload()
    state.activeMap = {}
    releaseWaits()
    await tick()
    assert(state.disposed === 0, "cancelled watcher never disposes")
  }

  // Running session details for confirmation dialogs.
  {
    const { api } = fakeReloadApi({
      active: { ses_a: { type: "running" } },
      sessions: { ses_a: { id: "ses_a", title: "Refactor sprint", agent: "build", directory: "C:\\repo\\app", parentID: "ses_parent", model: { providerID: "zai-coding-plan", id: "glm-5.3" } } },
    })
    const running = await reload.fetchRunningSessions(api)
    assert(running?.length === 1, "one running session detailed")
    const session = running[0]
    assert(session.title === "Refactor sprint" && session.agent === "build", "title and agent surfaced")
    assert(session.model === "zai-coding-plan/glm-5.3", "model formatted provider/id")
    assert(session.parentID === "ses_parent", "parentID marks child sessions")
  }

  reload.__testReset()
  reload.__testSetTimings({ studioHoldPoll: 5000, failureBase: 5000, failureMax: 30000 })
}

await testDeferredReload()

function testVariantAliases() {
  const cfg = () => ({
    debug: false,
    routing: { prompt_markers: false },
    ui: { width: "large", height: "normal" },
    models: {},
    agents: {
      general: { parent: {}, variants: { quick: { model: "zai/glm-5.2" }, deep: { name: "Deep Research" }, off: { disable: true } } },
      ghost: { disable: true, parent: {}, variants: { gone: {} } },
    },
  })
  const aliases = variantAliasesOf(cfg())
  assert(aliases.has("general-quick"), "default alias parent-key")
  assert(aliases.has("Deep Research"), "name override becomes the alias")
  assert(!aliases.has("general-off"), "disabled variant produces no alias")
  assert(!aliases.has("ghost-gone"), "disabled parent produces no aliases")
  assert(!aliases.has("general"), "parents are not aliases")
  assert(variantAliasesOf({ ...cfg(), agents: {} }).size === 0, "no variants means no aliases")
}
testVariantAliases()

async function testParentModeDescription() {
  const mod = await import(dist("modules/agent-variants"))
  const { parentModeDescription } = mod
  assert(parentModeDescription({}, undefined) === "normal", "no flags = normal")
  assert(parentModeDescription({ hidden: true }, undefined) === "hidden & disabled, variants only", "legacy hidden = hide & disable")
  assert(parentModeDescription({ hidden: true }, { disable_base: false }) === "just hidden, still callable", "explicit false = just hide")
  assert(parentModeDescription({}, { disable_base: true }) === "hidden & disabled, variants only", "explicit base disable")
  assert(parentModeDescription({ hidden: true }, { disable_base: true, default_variant: "seek" }) === "hidden & disabled, reroutes to seek", "fallback mode")
  assert(parentModeDescription({ disable: true }, { disable_base: true }) === "fully disabled", "full disable wins")
  assert(parentModeDescription({ hidden: true }, { disable_base: false, default_variant: "seek" }) === "just hidden, still callable", "fallback key inert without base-disable")
}
testParentModeDescription()

async function testSuggestionsAndMetrics() {
  const { SDK_PACKAGES, PROVIDER_FIELDS, MODEL_FIELDS } = keymeta
  assert(SDK_PACKAGES.length >= 25, `SDK package table is exhaustive (got ${SDK_PACKAGES.length})`)
  for (const entry of SDK_PACKAGES) {
    assert(entry.value.startsWith("@") || entry.value.includes("-provider") || entry.value.includes("provider"), `SDK entry looks like a package: ${entry.value}`)
    assert(entry.detail.length > 20, `SDK entry has pick guidance: ${entry.value}`)
  }
  const npmField = PROVIDER_FIELDS.find((field) => field.key === "npm")
  assert(npmField?.suggestions === SDK_PACKAGES, "provider npm field uses the SDK suggestion table")
  const modelNpmField = MODEL_FIELDS.find((field) => field.key === "provider")?.fields?.find((field) => field.key === "npm")
  assert(modelNpmField?.suggestions === SDK_PACKAGES, "per-model provider npm uses the SDK suggestion table")
  const shellMeta = keymeta.ROOT_KEYS.find((meta) => meta.key === "shell")
  assert((shellMeta?.suggestions ?? []).length >= 6, "shell has curated suggestions")
  const modalities = MODEL_FIELDS.find((field) => field.key === "modalities")?.fields ?? []
  assert(modalities.some((field) => (field.suggestions ?? []).some((s) => s.value === "pdf")), "modalities suggestions include pdf")

  // dialogMetrics math (pure module - Node-testable without the OpenTUI runtime).
  const { computeDialogRows } = await import(dist("size"))
  {
    const low = computeDialogRows(30, 60, 6, 4)
    const high = computeDialogRows(100, 60, 6, 4)
    assert(high.targetRows > low.targetRows, `height percent must drive dialog size (30%=${low.targetRows}, 100%=${high.targetRows})`)
    const ceiling = Math.max(4, Math.floor(60 * 0.75) - 1 - 6)
    assert(high.targetRows <= ceiling, `100% saturates at the physical backdrop ceiling (got ${high.targetRows}, ceiling ${ceiling})`)
    assert(high.targetRows >= ceiling - 1, `100% must use (nearly) the whole ceiling - no artificial shrink (got ${high.targetRows}, ceiling ${ceiling})`)
    const tiny = computeDialogRows(10, 20, 6, 4)
    assert(tiny.targetRows >= 4 && tiny.availableRows >= 4, "min rows floor holds on tiny terminals")
    const grows = computeDialogRows(50, 100, 6, 4)
    assert(grows.targetRows === Math.min(Math.floor(100 * 0.5) - 6, Math.floor(100 * 0.75) - 1 - 6), "exact percent math")
  }
}
testSuggestionsAndMetrics()

// ---------------------------------------------------------------------------
// OpenCode v2 dual-target surface
// ---------------------------------------------------------------------------

function testDualServerEntry() {
  const mod = serverEntry.default
  assert(mod?.id === "config-studio", "server entry carries the plugin id")
  assert(typeof mod?.server === "function", "server entry exposes the v1 server factory")
  assert(typeof mod?.setup === "function", "server entry exposes a v2 setup function")
  assert(mod?.tui === undefined, "server entry must not advertise a tui export (v1 both-present rejection)")
}

function testPluginEntrySpecForms() {
  assert(pluginEntrySpec("@mirrowel/opencode-agent-variants") === "@mirrowel/opencode-agent-variants", "string spec passes through")
  assert(pluginEntrySpec(["@mirrowel/opencode-agent-variants", { a: 1 }]) === "@mirrowel/opencode-agent-variants", "v1 tuple spec extracts the spec")
  assert(pluginEntrySpec({ package: "@mirrowel/opencode-agent-variants", options: {} }) === "@mirrowel/opencode-agent-variants", "v2 object spec extracts package")
  assert(pluginEntrySpec({ options: {} }) === undefined, "object without package yields no spec")
  assert(pluginEntrySpec(undefined) === undefined, "undefined entry yields no spec")
}

function testStandaloneV2Scanning() {
  const dir = mkdtempSync(path.join(tmpdir(), "studio-standalone-"))
  try {
    const project = path.join(dir, "project")
    mkdirSync(project, { recursive: true })
    const opencode = path.join(project, "opencode.json")
    writeFileSync(opencode, JSON.stringify({
      plugin: [["file:///c:/x/agent-variants", {}]],
      plugins: [
        "some-other-plugin",
        { package: "@mirrowel/opencode-agent-variants", options: { x: 1 } },
      ],
    }))
    const cli = path.join(dir, "cli.json")
    writeFileSync(cli, JSON.stringify({ plugins: ["@mirrowel/opencode-agent-variants@dev"] }))
    const tui = path.join(dir, "tui.json")
    writeFileSync(tui, JSON.stringify({ plugin: ["@mirrowel/opencode-agent-variants"] }))

    const hits = findStandaloneAgentVariants({ globalConfigDir: dir, directory: project, worktree: project, env: {} })
    assert(hits.length === 4, `all four registrations found (got ${hits.length})`)
    assert(hits.some((hit) => hit.file === opencode && hit.key === "plugin" && hit.spec.startsWith("file:")), "v1 tuple entry found under plugin key")
    assert(hits.some((hit) => hit.file === opencode && hit.key === "plugins" && hit.spec === "@mirrowel/opencode-agent-variants"), "v2 object entry found under plugins key")
    assert(hits.some((hit) => hit.file === cli && hit.key === "plugins" && hit.spec === "@mirrowel/opencode-agent-variants@dev"), "cli.json scanned")

    // Removal deletes by the correct key+index; unrelated entries survive.
    const results = removeStandaloneHits(hits, path.join(dir, "state"))
    assert(results.every((result) => !result.error), "removal succeeds")
    const afterOpencode = JSON.parse(readFileSync(opencode, "utf8"))
    assert(afterOpencode.plugin.length === 0, "v1 plugin entries removed")
    assert(afterOpencode.plugins.length === 1 && afterOpencode.plugins[0] === "some-other-plugin", "v2 sibling entry survives")
    const afterTui = JSON.parse(readFileSync(tui, "utf8"))
    assert(afterTui.plugin.length === 0, "tui.json entry removed")
    const afterCli = JSON.parse(readFileSync(cli, "utf8"))
    assert(afterCli.plugins.length === 0, "cli.json entry removed")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

function testStandaloneV2CacheScan() {
  const base = mkdtempSync(path.join(tmpdir(), "studio-avcache-"))
  try {
    const pkgName = "@mirrowel/opencode-agent-variants"
    const install = (gen) => {
      const dir = path.join(base, `${pkgName}@dev`, String(gen), "node_modules", ...pkgName.split("/"))
      mkdirSync(dir, { recursive: true })
      writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: pkgName, version: `0.9.${gen}` }))
      return dir
    }
    install(1)
    const newest = install(3)
    const resolved = resolveStandaloneDirV2In(base, `${pkgName}@dev`)
    assert(resolved === newest, `v2 cache picks the newest generation (got ${resolved}, want ${newest})`)
    assert(resolveStandaloneDirV2In(base, "@mirrowel/unrelated") === undefined, "unknown specs resolve to nothing")
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
}

function testResolveOpencodeBinaryV2() {
  const dir = mkdtempSync(path.join(tmpdir(), "studio-bin-"))
  try {
    if (process.platform === "win32") {
      writeFileSync(path.join(dir, "opencode2.cmd"), "@echo off\r\n")
      writeFileSync(path.join(dir, "opencode2.exe"), "")
      writeFileSync(path.join(dir, "opencode.exe"), "")
    } else {
      writeFileSync(path.join(dir, "opencode2"), "#!/bin/sh\n")
      writeFileSync(path.join(dir, "opencode"), "#!/bin/sh\n")
    }
    const previous = process.env.PATH
    process.env.PATH = `${dir}${path.delimiter}${previous ?? ""}`
    try {
      const v2 = resolveOpencodeBinary(2)
      assert(v2.toLowerCase().includes("opencode2"), `v2 resolution prefers opencode2 binaries (got ${v2})`)
      // Node >= 18.20 cannot spawn .cmd/.bat shims directly; the .exe must win.
      assert(!/\.(cmd|bat)$/i.test(v2), `v2 resolution must prefer real executables over shims (got ${v2})`)
      const v1 = resolveOpencodeBinary(1)
      assert(!v1.toLowerCase().includes("opencode2"), `v1 resolution ignores opencode2 (got ${v1})`)
      assert(!/\.(cmd|bat)$/i.test(v1), `v1 resolution must prefer real executables over shims (got ${v1})`)
    } finally {
      process.env.PATH = previous
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

testDualServerEntry()
testPluginEntrySpecForms()
testStandaloneV2Scanning()
testStandaloneV2CacheScan()
testResolveOpencodeBinaryV2()

await testAvModuleLayers()

if (realTestHome === undefined) delete process.env.OPENCODE_TEST_HOME
else process.env.OPENCODE_TEST_HOME = realTestHome
if (realXdg === undefined) delete process.env.XDG_CONFIG_HOME
else process.env.XDG_CONFIG_HOME = realXdg
rmSync(testHome, { recursive: true, force: true })

console.log("all unit tests passed")
