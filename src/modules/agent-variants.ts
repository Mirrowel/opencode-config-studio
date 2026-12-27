/**
 * Agent Variants module for Config Studio.
 *
 * Embeds the agent-variants wizard library (@mirrowel/opencode-agent-variants)
 * into the studio. Two layouts (switch on the Modules screen):
 *
 * - integrated (default): variant management lives on the Agents screens
 *   (per-agent Variants submenu + Parent fields), model presets on the
 *   Agents screen. No separate Agent Variants menu.
 * - own-menu: one main-menu entry opens the full standalone wizard loop.
 *
 * Either way, saves are staged: wizard flows mutate an in-memory sidecar
 * draft; the studio's unified Save & exit writes it (saveSidecar) together
 * with any staged opencode.json changes. The standalone plugin remains fully
 * functional on its own.
 *
 * NOTE (layout direction): maintaining BOTH layouts - integrated screens plus
 * the own-menu submenu - keeps growing in cost with every feature (profiles,
 * lens, guards each need wiring in both). If this keeps trending, the likely
 * decision is to consolidate on the own-menu layout and drop the integrated
 * view. Until then, new features must land in both.
 */

import type { TuiPluginApi } from "@opencode-ai/plugin/tui"
import type { SidecarConfig } from "@mirrowel/opencode-agent-variants/config"
import type { WizardLayers, WizardSettings } from "@mirrowel/opencode-agent-variants/wizard"
import type * as EmbeddedWizard from "@mirrowel/opencode-agent-variants/wizard"
import { registerModule, type ModuleContext, type StudioModule } from "../modules.js"
import { av } from "../av-source.js"
import { buildMigrationPlan, savableParentFields } from "../migration.js"

/** Parent-patch fields that stay in the sidecar (config hosts the rest). */
const SIDECAR_PARENT_FIELDS = new Set(["prompt_prepend", "prompt_append", "description_prepend", "description_append"])

let draft: SidecarConfig | undefined
let wizardSettings: WizardSettings | undefined
/** Profile editing lens for this studio run (undefined = global default). Resets on every studio open, save, and discard. */
let avLens: string | undefined
/** The studio's api of this run: where the sidecar is read for (the opened folder decides which project layers count). */
let moduleApi: AVApi | undefined
/** Where the sidecar comes from and which file saves go to; set when the embedded copy reads layers. */
let avLayers: WizardLayers | undefined

/** Called at every studio open. */
export function resetAgentVariantsLens(api?: TuiPluginApi): void {
  avLens = undefined
  draft = undefined
  wizardSettings = undefined
  avLayers = undefined
  if (api) moduleApi = api as AVApi
}

/**
 * The sidecar is read wherever OpenCode reads its own config for the opened
 * folder (the global file, then the project's own files on top), and Save &
 * exit writes only what changed, into the project's own file when it has one
 * and the global file otherwise. Embedded agent-variants copies that predate
 * layered reading keep the single global file.
 */
type LayeredAv = {
  load: (api: AVApi) => WizardLayers
  save: (layers: WizardLayers, edited: SidecarConfig) => { path: string; skipped: unknown[] }
}

function layeredAv(): LayeredAv | undefined {
  const config = av().config as unknown as {
    loadSidecarLayers?: (ctx: unknown, host: string) => SidecarConfig
    saveSidecarEdits?: (options: unknown) => { path: string; skipped: unknown[] }
  }
  const wizard = av().wizard as unknown as {
    newWizardLayers?: (api: AVApi, config: SidecarConfig) => WizardLayers
    wizardLayerContext?: (api: AVApi) => unknown
    wizardHostOf?: (api: AVApi) => string
  }
  if (!config.loadSidecarLayers || !config.saveSidecarEdits || !wizard.newWizardLayers || !wizard.wizardLayerContext || !wizard.wizardHostOf) return undefined
  return {
    load: (api) => wizard.newWizardLayers!(api, config.loadSidecarLayers!(wizard.wizardLayerContext!(api), wizard.wizardHostOf!(api))),
    save: (layers, edited) => config.saveSidecarEdits!({ source: layers.source, target: layers.target, baseline: layers.baseline, edited }),
  }
}

/**
 * Wizard surface with the profile-lens-capable signatures (agent-variants
 * 0.9.0-dev.2+). The embedded copy may be older - lens entry points are
 * optional and feature-detected; the editors accept the lens as a trailing
 * argument and simply ignore it when absent.
 */
type LensWizard = {
  profileSwitcher?: (api: AVApi, config: SidecarConfig, lens: string | undefined) => Promise<{ config: SidecarConfig; lens: string | undefined } | undefined>
  warnStructuralInProfile?: (api: AVApi, lens: string | undefined) => Promise<boolean>
  lensTitle?: (base: string, lens: string | undefined) => string
  manageProfiles?: (api: AVApi, config: SidecarConfig, settings: WizardSettings) => Promise<SidecarConfig>
  taskValidationScreen?: (api: AVApi, config: SidecarConfig) => Promise<SidecarConfig>
  parentModePicker?: (
    api: AVApi,
    config: SidecarConfig,
    settings: WizardSettings,
    agent: string,
    opts?: {
      currentFlags?: { hidden?: boolean; disable?: boolean }
      writeConfigFlags?: (agent: string, flags: { hidden?: boolean; disable?: boolean }) => Promise<string | undefined>
      lens?: string
    },
  ) => Promise<SidecarConfig>
  editVariantFor: (api: AVApi, config: SidecarConfig, settings: WizardSettings, agent: string, key: string, lens?: string) => Promise<SidecarConfig>
  editParentFields: (api: AVApi, config: SidecarConfig, agent: string, settings: WizardSettings, fieldFilter?: ReadonlySet<string>, lens?: string) => Promise<SidecarConfig>
}

function lensWizard(): LensWizard {
  return av().wizard as unknown as LensWizard
}

function profilesAvailable(): boolean {
  return typeof lensWizard().profileSwitcher === "function"
}

function lensSuffix(base: string): string {
  const title = lensWizard().lensTitle
  return title ? title(base, avLens) : base
}

/** True (and informs) when a structural action must be blocked by the lens. */
async function guardStructural(ctx: ModuleContext): Promise<boolean> {
  if (avLens === undefined) return false
  const warn = lensWizard().warnStructuralInProfile
  if (!warn) return false
  return warn(avApi(ctx.api), avLens)
}

/** Profile-context row shared by the AV submenus (switches the editing lens). */
function profileContextRow(): PickOption {
  return {
    title: `Profile context: ${avLens ?? "Global default"}`,
    value: "__av_lens__",
    description: avLens ? "hot fields only - structural rows grayed out" : "every field editable",
    help: "Switch which layer the AV editors write to: the global default or a named profile overlay (hot-reload fields only). Editing context only - live sessions follow the runtime activation in the standalone wizard's Profiles menu.",
  }
}

async function openProfileSwitcher(ctx: ModuleContext): Promise<void> {
  const switcher = lensWizard().profileSwitcher
  if (!switcher) {
    await ctxAlert(ctx, "Profiles unavailable", "The embedded agent-variants copy lacks profiles. Switch the module source to the standalone install (Modules > Agent Variants > Source & channel), or wait for agent-variants 0.9.0 stable.")
    return
  }
  const switched = await switcher(avApi(ctx.api), ensureDraft(), avLens)
  if (switched) {
    assign(switched.config)
    avLens = switched.lens
  }
}

/** Alert indirection (same one-way-circularity avoidance as pickImpl). */
let alertImpl: ((api: TuiPluginApi, title: string, message: string) => Promise<void>) | undefined

export function setModuleAlertImplementation(impl: typeof alertImpl): void {
  alertImpl = impl
}

async function ctxAlert(ctx: ModuleContext, title: string, message: string): Promise<void> {
  if (alertImpl) await alertImpl(ctx.api, title, message)
}

function ensureDraft(): SidecarConfig {
  if (draft) return draft
  wizardSettings ??= av().wizard.newWizardSettings(true)
  const layered = moduleApi ? layeredAv() : undefined
  if (layered && moduleApi) {
    avLayers = layered.load(moduleApi)
    ;(wizardSettings as { layers?: WizardLayers }).layers = avLayers
    draft = avLayers.source.config
  } else {
    draft = av().config.loadSidecar(av().config.defaultSidecarPath())
  }
  return draft
}

/** The sidecar as last loaded or saved: what staged changes are measured against. */
function baselineConfig(): SidecarConfig {
  return avLayers?.baseline ?? av().config.loadSidecar(av().config.defaultSidecarPath())
}

function settingsOf(): WizardSettings {
  wizardSettings ??= av().wizard.newWizardSettings(true)
  return wizardSettings
}

function assign(next: SidecarConfig): void {
  draft = next
}

function sidecarChanged(): boolean {
  if (!draft) return false
  return JSON.stringify(draft) !== JSON.stringify(baselineConfig())
}

/** Agents the sidecar knows (parents with variants or parent overrides). */
function sidecarAgents(): string[] {
  if (!draft) return []
  return Object.keys(draft.agents)
}

function variantPickerTitle(agent: string): string {
  const entry = draft?.agents[agent]
  const count = Object.keys(entry?.variants ?? {}).length
  return `Agent Variants (${count})`
}

/** Reads one agent's visibility flags from the studio's merged config view. */
function agentConfigFlagsOf(ctx: ModuleContext, agent: string): { hidden?: boolean; disable?: boolean } {
  const agentRoot = (ctx.state.merge.merged as Record<string, unknown>)["agent"] as Record<string, Record<string, unknown>> | undefined
  const entry = agentRoot?.[agent]
  return { hidden: entry?.hidden === true, disable: entry?.disable === true }
}

/** Human label of the current unified mode (mirrors the wizard's rules).
 * Exported for unit tests. */
export function parentModeDescription(flags: { hidden?: boolean; disable?: boolean }, entry: { disable?: unknown; disable_base?: unknown; default_variant?: unknown } | undefined): string {
  if (flags.disable || entry?.disable === true) return "fully disabled"
  const baseDisabled = entry?.disable_base === true || (entry?.disable_base === undefined && flags.hidden)
  if (baseDisabled) return entry?.default_variant !== undefined ? `hidden & disabled, reroutes to ${String(entry.default_variant)}` : "hidden & disabled, variants only"
  if (flags.hidden) return "just hidden, still callable"
  return "normal"
}

/** The unified task-list & calling picker (wizard-provided): one control for
 * the OpenCode hidden/disable flags (staged through the studio config queue)
 * plus the sidecar base-disable/fallback (staged module save). */
async function openParentModePicker(ctx: ModuleContext, agent: string): Promise<void> {
  const picker = lensWizard().parentModePicker
  if (!picker) {
    await ctxAlert(ctx, "Picker unavailable", "The embedded agent-variants copy lacks the unified task-list & calling picker. Switch the module source to the standalone install (Modules > Agent Variants > Source & channel), or update agent-variants.")
    return
  }
  const writeConfigFlags = async (name: string, flagWrites: { hidden?: boolean; disable?: boolean }): Promise<string | undefined> => {
    const current = agentConfigFlagsOf(ctx, name)
    const edits: Array<import("../jsonc.js").EditOp> = []
    for (const key of ["hidden", "disable"] as const) {
      const want = flagWrites[key]
      if (want === undefined || current[key] === want) continue
      edits.push(want ? { op: "set", path: ["agent", name, key], value: true } : { op: "delete", path: ["agent", name, key] })
    }
    if (edits.length === 0) return undefined
    const staged = await ctx.stageConfigEdits(edits, `${name}: task-list & calling flags (config)`)
    return staged ? undefined : "could not stage the config edits - see the Review screen"
  }
  assign(
    await picker(avApi(ctx.api), ensureDraft(), settingsOf(), agent, {
      currentFlags: agentConfigFlagsOf(ctx, agent),
      writeConfigFlags,
      lens: avLens,
    }),
  )
}

async function variantsSubmenu(ctx: ModuleContext, agent: string): Promise<void> {
  const config = ensureDraft()
  while (true) {
    const entry = config.agents[agent]
    const variants = Object.entries(entry?.variants ?? {})
    const options = [
      profileContextRow(),
      {
        title: `Task-list & calling: ${parentModeDescription(agentConfigFlagsOf(ctx, agent), entry)}`,
        value: "__mode__",
        description: "hidden / disabled / base-disable / fallback in one picker",
        help: "Unified picker over the flags in their native homes: the OpenCode hidden/disable flags (staged config edits) and the Agent Variants base-disable + reroute fallback (staged sidecar). The same picker the agent detail row opens. Restart required after Save & exit.",
      },
      {
        title: "Add variant",
        value: "__add__",
        description: "New variant under this agent",
        help: "Creates a new variant of this agent. The new task-list alias appears after an OpenCode restart.",
      },
      ...variants.map(([key, variant]) => {
        const disabled = (variant as { disable?: boolean }).disable === true
        return {
          title: `${disabled ? "x " : ""}${key}`,
          value: key,
          description: [
            typeof variant.model === "string" ? variant.model : undefined,
            typeof variant.name === "string" ? variant.name : undefined,
            disabled ? "disabled" : undefined,
          ].filter(Boolean).join(" - "),
          help: "Edit this variant's fields (model, prompt, temperature, inheritance...).",
        }
      }),
      { title: "< Back", value: "__back__", description: "Return to agent detail" },
    ]
    const picked = await ctxPick(ctx, { title: lensSuffix(`${agent} - Agent Variants`), options })
    if (!picked || picked === "__back__") return
    if (picked === "__av_lens__") {
      await openProfileSwitcher(ctx)
      continue
    }
    if (picked === "__mode__") {
      if (await guardStructural(ctx)) continue
      await openParentModePicker(ctx, agent)
      continue
    }
    if (picked === "__add__") {
      if (await guardStructural(ctx)) continue
      assign(await av().wizard.addVariantFor(avApi(ctx.api), config, settingsOf(), agent))
      continue
    }
    assign(await variantActions(ctx, agent, picked))
    if (!config.agents[agent]?.variants[picked]) return
  }
}

async function variantActions(ctx: ModuleContext, agent: string, key: string): Promise<SidecarConfig> {
  const config = ensureDraft()
  const options = [
    { title: "Edit variant", value: "edit", description: "Fields, prompt, inheritance" },
    { title: "Toggle disable", value: "toggle", description: "Hide/show in the task list" },
    { title: "Delete variant", value: "delete", description: "Remove from sidecar", danger: true },
    { title: "< Back", value: "__back__", description: "Return to variants" },
  ]
  const picked = await ctxPick(ctx, { title: lensSuffix(`${agent} / ${key}`), options })
  if (!picked || picked === "__back__") return config
  if (picked === "edit") return lensWizard().editVariantFor(avApi(ctx.api), config, settingsOf(), agent, key, avLens)
  if (picked === "toggle") {
    if (await guardStructural(ctx)) return config
    return av().wizard.toggleEntryFor(avApi(ctx.api), config, settingsOf(), { agent, variant: key })
  }
  if (await guardStructural(ctx)) return config
  return av().wizard.deleteVariantFor(avApi(ctx.api), config, settingsOf(), agent, key)
}

// The wizard library is compiled inside the agent-variants package, whose
// TuiPluginApi type may come from a different @opencode-ai/plugin copy than
// the studio's (guaranteed identical shape). Derive the exact parameter type
// from a wizard entry point and cast once at this boundary.
type AVApi = Parameters<typeof EmbeddedWizard.pickParentAgent>[0]

function avApi(api: TuiPluginApi): AVApi {
  // Embedded scope: the wizard adopts Config Studio's dialog sizing and
  // hides its own size editor (see wizard.tsx isEmbeddedScope).
  ;(api as TuiPluginApi & { dialogScope?: "standalone" | "embedded" }).dialogScope = "embedded"
  return api as unknown as AVApi
}

// Small indirection so this file does not import UI helpers from tui.tsx
// (tui.tsx imports this module for registration; circularity stays one-way).
type PickOption = { title: string; value: string; description?: string; help?: string; danger?: boolean }
let pickImpl: ((api: TuiPluginApi, props: { title: string; options: PickOption[] }) => Promise<string | undefined>) | undefined

export function setModulePickImplementation(impl: typeof pickImpl): void {
  pickImpl = impl
}

async function ctxPick(ctx: ModuleContext, props: { title: string; options: PickOption[] }): Promise<string | undefined> {
  if (!pickImpl) return undefined
  return pickImpl(ctx.api, props)
}

/** Picker: agents that have variants (for edit/delete flows). */
async function pickAgentWithVariants(ctx: ModuleContext, title: string): Promise<string | undefined> {
  const config = ensureDraft()
  const agents = Object.entries(config.agents).filter(([, entry]) => Object.keys((entry as { variants?: object }).variants ?? {}).length > 0)
  if (agents.length === 0) return undefined
  const picked = await ctxPick(ctx, {
    title,
    options: [
      ...agents.map(([agent, entry]) => ({
        title: agent,
        value: agent,
        description: `${Object.keys((entry as { variants: object }).variants).length} variant(s)`,
      })),
      { title: "< Cancel", value: "__cancel__" },
    ],
  })
  if (!picked || picked === "__cancel__") return undefined
  return picked
}

async function pickVariantOf(ctx: ModuleContext, agent: string, title: string): Promise<string | undefined> {
  const entry = ensureDraft().agents[agent]
  const variants = Object.entries((entry as { variants?: Record<string, { name?: string; model?: string; disable?: boolean }> }).variants ?? {})
  if (variants.length === 0) return undefined
  const picked = await ctxPick(ctx, {
    title,
    options: [
      ...variants.map(([key, variant]) => ({
        title: `${variant.disable === true ? "x " : ""}${key}`,
        value: key,
        description: [typeof variant.model === "string" ? variant.model : undefined, typeof variant.name === "string" ? variant.name : undefined].filter(Boolean).join(" - "),
      })),
      { title: "< Cancel", value: "__cancel__" },
    ],
  })
  if (!picked || picked === "__cancel__") return undefined
  return picked
}

/**
 * Own-menu layout: the variant-management actions in one submenu. Not the
 * full standalone wizard - save/review, diagnostics, info, and advanced tools
 * stay merged in the studio's own screens.
 */
async function ownMenuSubmenu(ctx: ModuleContext): Promise<void> {
  while (true) {
    const config = ensureDraft()
    const action = await ctxPick(ctx, {
      title: lensSuffix("Agent Variants"),
      options: [
        profileContextRow(),
        { title: "Add variant", value: "add", description: "Create a new agent variant", help: "Creates a new variant under a parent agent. The new task-list alias appears after an OpenCode restart." },
        { title: "Edit variant", value: "edit", description: "Change fields on an existing variant" },
        { title: "Toggle disable", value: "toggle", description: "Enable or disable agents/variants" },
        { title: "Delete variant", value: "delete", description: "Remove a variant", danger: true },
        { title: "Edit parent fields", value: "parent", description: "Override fields on an agent parent" },
        { title: `Model presets (${Object.keys(config.models).length})`, value: "presets", description: "Reusable model shortcuts" },
        { title: `< Back`, value: "__back__", description: "Return to Config Studio" },
      ],
    })
    if (!action || action === "__back__") return

    if (action === "__av_lens__") {
      await openProfileSwitcher(ctx)
      continue
    }
    if (action === "add") {
      if (await guardStructural(ctx)) continue
      const agent = await av().wizard.pickParentAgent(avApi(ctx.api), config, settingsOf(), "Add variant - pick parent agent")
      if (agent) assign(await av().wizard.addVariantFor(avApi(ctx.api), ensureDraft(), settingsOf(), agent))
      continue
    }
    if (action === "edit" || action === "delete") {
      const agent = await pickAgentWithVariants(ctx, `Pick agent (${action} variant)`)
      if (!agent) continue
      const key = await pickVariantOf(ctx, agent, `${action} variant of "${agent}"`)
      if (!key) continue
      if (action === "edit") assign(await lensWizard().editVariantFor(avApi(ctx.api), ensureDraft(), settingsOf(), agent, key, avLens))
      else {
        if (await guardStructural(ctx)) continue
        assign(await av().wizard.deleteVariantFor(avApi(ctx.api), ensureDraft(), settingsOf(), agent, key))
      }
      continue
    }
    if (action === "toggle") {
      if (await guardStructural(ctx)) continue
      const config2 = ensureDraft()
      const items: Array<{ title: string; value: string }> = []
      for (const [agent, raw] of Object.entries(config2.agents)) {
        const entry = raw as { disable?: boolean; variants?: Record<string, { disable?: boolean }> }
        items.push({ title: `${entry.disable === true ? "x" : "ok"} ${agent} (parent)`, value: `p:${agent}` })
        for (const [key, variant] of Object.entries(entry.variants ?? {})) {
          items.push({ title: `  ${variant.disable === true ? "x" : "ok"} ${agent}-${key}`, value: `v:${agent}:${key}` })
        }
      }
      if (items.length === 0) continue
      const picked = await ctxPick(ctx, {
        title: "Toggle disable",
        options: [...items, { title: "< Cancel", value: "__cancel__" }],
      })
      if (!picked || picked === "__cancel__") continue
      const [kind, agent, key] = picked.split(":")
      void kind
      const target = key !== undefined ? { agent: agent!, variant: key } : { agent: agent! }
      assign(await av().wizard.toggleEntryFor(avApi(ctx.api), config2, settingsOf(), target))
      continue
    }
    if (action === "parent") {
      const agent = await av().wizard.pickParentAgent(avApi(ctx.api), config, settingsOf(), lensSuffix("Edit parent fields - pick agent"))
      if (agent) assign(await lensWizard().editParentFields(avApi(ctx.api), ensureDraft(), agent, settingsOf(), undefined, avLens))
      continue
    }
    if (action === "presets") {
      assign(await av().wizard.manageModelPresets(avApi(ctx.api), ensureDraft()))
      continue
    }
  }
}

/** Interactive migration: stages config ops + sidecar removals together. */
async function runMigration(ctx: ModuleContext, agent: string): Promise<void> {
  const config = ensureDraft()
  const plan = buildMigrationPlan(config, agent)
  if (!plan) {
    await ctxPick(ctx, { title: "Nothing to migrate", options: [{ title: "< Back", value: "__back__" }] })
    return
  }
  const confirmed = await showConfirmViaPick(ctx, {
    title: `Migrate parent fields of "${agent}"?`,
    lines: [
      "These sidecar parent patches move into opencode.json and disappear from the sidecar:",
      ...plan.ops.map((op) => `  - ${op.op === "set" ? "set" : "delete"} ${formatPath(op.path)}`),
      "",
      ...(plan.notes.length > 0 ? ["Notes:", ...plan.notes.map((note) => `  * ${note}`), ""] : []),
      "Both halves are staged; Save & exit writes them together.",
    ],
  })
  if (!confirmed) return
  const staged = await ctx.stageConfigEdits(plan.ops, `migrate AV parent fields of ${agent} to config`)
  if (!staged) return
  const next = structuredClone(ensureDraft())
  const entry = next.agents[agent]
  if (entry) {
    const parent = entry.parent as Record<string, unknown>
    for (const key of plan.sidecarRemovals) delete parent[key]
    if (Object.keys(parent).length === 0) delete next.agents[agent]
  }
  assign(next)
  settingsOf().restartReasons.push(`${agent}: parent field migration changes the sidecar; restart after save.`)
  ctx.api.ui.toast({ variant: "info", title: "Migration staged", message: `${plan.sidecarRemovals.length} field(s) -> config; sidecar cleanup staged. Finish with Save & exit.` })
}

async function showConfirmViaPick(ctx: ModuleContext, props: { title: string; lines: string[] }): Promise<boolean> {
  const picked = await ctxPick(ctx, {
    title: props.title,
    options: [
      { title: "Confirm", value: "__yes__", description: props.lines[0] ?? "" },
      { title: "< Cancel", value: "__no__" },
    ],
  })
  return picked === "__yes__"
}

function formatPath(path: (string | number)[]): string {
  return path
    .map((segment, index) => (typeof segment === "number" ? `[${segment}]` : index === 0 ? String(segment) : `.${segment}`))
    .join("")
}

const agentVariantsModule: StudioModule = {
  id: "agent-variants",
  title: "Agent Variants",
  version: "embedded",
  description: "Model variants of subagents: aliases, routing, presets, inheritance.",
  defaultEnabled: true,
  ownMenuOption: {
    key: "ownMenu",
    title: "Own menu",
    description: "Dedicated Agent Variants entry instead of integrated menus",
    help: "Off (default): variant and preset management lives on the Agents screens, merged into Config Studio. On: adds a dedicated Agent Variants main-menu entry with the variant-management actions in one place. Diagnostics, docs, advanced tools, review, and save always stay merged either way.",
  },
  hasPendingChanges: () => sidecarChanged(),
  mainMenuEntry: (ctx) => ({
    title: "Agent Variants",
    description: `${av().wizard.variantCount(ensureDraft())} variant(s), ${sidecarAgents().length} agent(s)`,
    help: "Variant management in one menu: add/edit/toggle/delete variants, parent fields, presets. Saves stage into the studio queue - use the studio's Save & exit.",
    run: async (context) => {
      await ownMenuSubmenu(context)
    },
  }),
  toolsEntries: () => {
    // The embedded (pre-0.12-dev) sidecar type lacks taskValidation; read loosely.
    const loose = ensureDraft() as unknown as { taskValidation?: { typoDistance?: number; suggestLimit?: number } }
    const typoDistance = loose.taskValidation?.typoDistance ?? 3
    const suggestLimit = loose.taskValidation?.suggestLimit ?? 10
    return [
      {
        title: `Task id suggestions (typo ${typoDistance}, list ${suggestLimit})`,
        description: "Agent Variants: unknown-task-id rejection tuning",
        help: "When a resumed task id does not exist, agent-variants proposes the typo-corrected id (confident within 2 edits, fuzzy within the configured distance) and lists the session's recent subagent sessions so the model can self-correct. 0 disables either feature.",
        run: async (context: ModuleContext) => {
          const screen = lensWizard().taskValidationScreen
          if (!screen) {
            await ctxAlert(context, "Task id suggestions unavailable", "The embedded agent-variants copy predates this screen. Switch the module source to the standalone install (Modules > Agent Variants > Source & channel), or update the studio so the embedded dependency resolves a newer agent-variants.")
            return
          }
          assign(await screen(avApi(context.api), ensureDraft()))
        },
      },
    ]
  },
  agentsScreenEntries: (ctx) => {
    const config = ensureDraft()
    // The embedded (0.8.x) sidecar type lacks `profiles`; read it loosely.
    const profileCount = Object.keys((config as unknown as { profiles?: Record<string, unknown> }).profiles ?? {}).length
    void ctx
    return [
      {
        title: `AV profiles (${profileCount})`,
        description: profilesAvailable() ? `Conditional overlays - editing context: ${avLens ?? "global default"}` : "embedded copy lacks profiles - use the standalone source",
        help: "Profiles are conditional hot-field overlays on top of the global default, activated by the primary session's model or a manual pin. This opens the full manager (activation, match rules, per-agent overrides); the quick context switcher lives inside the AV submenus' Profile context row.",
        run: async (context) => {
          const manager = lensWizard().manageProfiles
          if (!manager) {
            await ctxAlert(context, "Profiles unavailable", "The embedded agent-variants copy lacks profiles. Switch the module source to the standalone install (Modules > Agent Variants > Source & channel), or wait for agent-variants 0.9.0 stable.")
            return
          }
          assign(await manager(avApi(context.api), ensureDraft(), settingsOf()))
        },
      },
      {
        title: `Model presets (${Object.keys(config.models).length})`,
        description: "Reusable model shortcuts",
        help: "Create reusable model presets (light, heavy, ...) that variant and parent fields can reference.",
        run: async (context) => {
          assign(await av().wizard.manageModelPresets(avApi(context.api), ensureDraft()))
        },
      },
    ]
  },
  agentDetailEntries: (ctx, agent) => {
    const config = ensureDraft()
    const entry = config.agents[agent]
    const parentOverrides = Object.keys(entry?.parent ?? {}).length
    const savable = savableParentFields(config, agent)
    const entries = []
    entries.push({
      title: `Task-list & calling: ${parentModeDescription(agentConfigFlagsOf(ctx, agent), entry)}`,
      description: "hidden / disabled / base-disable / fallback in one picker",
      help: "Unified picker over the flags in their native homes: the OpenCode hidden/disable flags (staged config edits) and the Agent Variants base-disable + reroute fallback (staged sidecar). One control replaces the old separate Hidden field and disable rows. Restart required after Save & exit.",
      run: async (context: ModuleContext) => {
        if (await guardStructural(context)) return
        await openParentModePicker(context, agent)
      },
    })
    entries.push({
      title: variantPickerTitle(agent),
      description: entry && Object.keys(entry.variants).length > 0 ? `${Object.keys(entry.variants).length} variant(s)` : "none yet",
      help: "Agent Variants: variants are full copies of this agent with overridden fields (model, prompt, ...), selectable in the task tool.",
      run: async (context: ModuleContext) => {
        await variantsSubmenu(context, agent)
      },
    })
    if (savable.length > 0) {
      entries.push({
        title: `Migrate AV parent fields to config (${savable.length})`,
        description: `${savable.join(", ")} - move to opencode.json`,
        help: "Moves config-savable parent patches (model, variant, temperature, top_p, prompt, description, options, color) into opencode.json and removes them from the sidecar. Model preset references resolve to concrete models; template tokens are materialized. Stages both halves - review before Save & exit.",
        run: async (context: ModuleContext) => {
          await runMigration(context, agent)
        },
      })
    }
    entries.push({
      title: `AV parent patches${parentOverrides > 0 ? ` (${parentOverrides})` : ""}`,
      description: "Prepend/append prompt & description patches",
      help: "Agent Variants parent patches that stay sidecar-only: relative prompt/description prepend+append (config cannot express them).",
      run: async (context: ModuleContext) => {
        assign(await lensWizard().editParentFields(avApi(context.api), ensureDraft(), agent, settingsOf(), SIDECAR_PARENT_FIELDS, avLens))
      },
    })
    return entries
  },
  /** The unified task-list & calling picker REPLACES the plain Hidden and
   * Disabled field rows for AV-managed parents (integrated layout only -
   * with the module disabled or in own-menu layout the plain rows return
   * and the picker lives in Agent Variants' own TUI). */
  agentDetailReplacedFields: (_ctx, agent) => {
    void _ctx
    return ensureDraft().agents[agent] ? new Set(["hidden", "disable"]) : new Set<string>()
  },
  diagnosticsSections: async (ctx) => {
    const config = ensureDraft()
    const generatedAliases = av().wizard.generatedAliasSet(config)
    const agents = agentsFromState(avApi(ctx.api)).filter((agent) => !generatedAliases.has(agent))
    const diagnostics = av().config.diagnoseConfig(config, {
      agents,
      providers: avApi(ctx.api).state.provider,
      pluginEntries: avApi(ctx.api).state.config.plugin as unknown[] | undefined,
      agentModes: av().wizard.agentModes(avApi(ctx.api)),
    })
    const errors = diagnostics.filter((item) => item.level === "error").length
    const warnings = diagnostics.filter((item) => item.level === "warning").length
    const infos = diagnostics.filter((item) => item.level === "info").length
    const migrateHints: string[] = []
    for (const [agent, entry] of Object.entries(config.agents)) {
      if (entry.disable === true) continue
      const savable = savableParentFields(config, agent)
      if (savable.length > 0) {
        migrateHints.push(`agent "${agent}" keeps ${savable.join(", ")} in the sidecar - consider "Migrate AV parent fields to config" on its agent page (sidecar values shadow config at assembly time).`)
      }
    }
    return [
      {
        title: "AV summary",
        lines: [
          `sidecar: ${av().config.defaultSidecarPath()}`,
          `agents configured: ${Object.keys(config.agents).length}`,
          `variants configured: ${av().wizard.variantCount(config)}`,
          `debug mode: ${config.debug ? "enabled" : "disabled"}`,
          `prompt route markers: ${config.routing.prompt_markers ? "enabled" : "disabled"}`,
          `summary: ${errors} error(s), ${warnings} warning(s), ${infos} info`,
        ],
      },
      {
        title: "AV diagnostics",
        lines: diagnostics.length === 0 ? ["No diagnostics."] : diagnostics.map((item) => `${item.level.toUpperCase()}: ${item.message}`),
      },
      ...(migrateHints.length > 0
        ? [
            {
              title: "AV migrate hints",
              lines: migrateHints,
            },
          ]
        : []),
    ]
  },
  infoSections: () => [{ title: "Agent Variants", lines: av().wizard.wizardInfoText().split("\n") }],
  advancedEntries: (ctx) => {
    void ctx
    const config = ensureDraft()
    const settings = settingsOf()
    return [
      {
        title: `AV debug mode: ${config.debug ? "on" : "off"}`,
        description: "Routing/model diagnostic toasts and debug log",
        help: "Toggles the sidecar debug flag. Applies as soon as the studio's Save & exit writes it (the server hot-reads the flag).",
        run: async (context) => {
          const next = structuredClone(ensureDraft())
          next.debug = !next.debug
          assign(next)
          context.api.ui.toast({ variant: "info", title: "Agent Variants", message: `Debug mode ${next.debug ? "enabled" : "disabled"} - staged, applies on Save & exit.` })
        },
      },
      {
        title: `AV prompt route markers: ${config.routing.prompt_markers ? "on" : "off"}`,
        description: config.routing.prompt_markers ? "Legacy prompt-marker correlation active" : "Markerless metadata correlation active",
        danger: config.routing.prompt_markers,
        help: "Default off. Markerless routing matches the child session through OpenCode's task metadata. Enable only as a legacy debug fallback if markerless routing fails.",
        run: async (context) => {
          const next = structuredClone(ensureDraft())
          next.routing.prompt_markers = !next.routing.prompt_markers
          assign(next)
          context.api.ui.toast({ variant: "warning", title: "Agent Variants", message: `Prompt route markers ${next.routing.prompt_markers ? "enabled" : "disabled"} - staged, applies on Save & exit.` })
        },
      },
      {
        title: "AV view debug log",
        description: "Recent agent-variants.debug.log entries",
        help: "Shows the tail of the debug log written while the sidecar debug flag is on.",
        run: async (context) => {
          await av().wizard.viewDebugLog(avApi(context.api))
        },
      },
      {
        title: "AV clear debug log",
        description: "Empty agent-variants.debug.log",
        help: "Clears the debug log file immediately (not staged).",
        run: async (context) => {
          await av().wizard.clearDebugLog(avApi(context.api))
        },
      },
      {
        title: "AV sidecar backups",
        description: "Preview, restore, and snapshot the agent-variants config",
        help: "Browse the sidecar backup journal (reverse patches and full snapshots). Restoring replaces the staged draft.",
        run: async (context) => {
          assign(await av().wizard.configBackupsMenu(avApi(context.api), ensureDraft()))
        },
      },
      {
        title: `AV parent picker filter: ${settings.subagentCapableOnly ? "subagent-capable only" : "all agents"}`,
        description: "Filters the parent pickers in variant flows",
        help: "When on, only agents the task tool can use are offered as variant parents.",
        run: async (context) => {
          settingsOf().subagentCapableOnly = !settingsOf().subagentCapableOnly
          context.api.ui.toast({ variant: "info", title: "Agent Variants", message: `Parent picker now shows ${settingsOf().subagentCapableOnly ? "subagent-capable agents only" : "all agents"}.` })
        },
      },
    ]
  },
  pendingSummary: () => {
    if (!sidecarChanged() || !draft) return undefined
    const baseline = baselineConfig()
    const changedSections: string[] = []
    for (const key of ["agents", "models", "routing", "ui", "debug"] as const) {
      if (JSON.stringify(draft[key]) !== JSON.stringify(baseline[key])) changedSections.push(key)
    }
    return {
      title: "Agent Variants sidecar",
      lines: [
        `Changed sections: ${changedSections.join(", ") || "(unknown)"}`,
        `Variants: ${av().wizard.variantCount(draft)} (saved: ${av().wizard.variantCount(baseline)})`,
        ...(avLayers ? [`Saved into: ${avLayers.target.path}`] : []),
        ...settingsOf().restartReasons.map((reason) => `restart: ${reason}`),
      ],
      restartReasons: [...settingsOf().restartReasons],
    }
  },
  save: async (ctx) => {
    if (!draft || !sidecarChanged()) return { restartReasons: [] }
    if (avLayers) {
      const report = layeredAv()!.save(avLayers, draft)
      // A layer can only override or switch off what a lower layer defines; removals of inherited values are reported, not written.
      if (report.skipped.length > 0) {
        await ctxAlert(
          ctx,
          "Some Agent Variants changes were not saved",
          [
            `${report.skipped.length} change(s) remove values that a lower layer defines; a layer can only override or switch off:`,
            ...report.skipped.map((change) => `  - ${(change as { path?: unknown[] }).path?.join(".") ?? JSON.stringify(change)}`),
            "Switch those entries off instead (Toggle disable), or make the change at the level that defines them.",
          ].join("\n"),
        )
      }
    } else {
      av().config.saveSidecar(draft, av().config.defaultSidecarPath())
    }
    const restartReasons = [...new Set(settingsOf().restartReasons)]
    wizardSettings = av().wizard.newWizardSettings(true)
    avLens = undefined
    draft = undefined
    avLayers = undefined
    return { restartReasons }
  },
  discard: () => {
    draft = undefined
    avLayers = undefined
    wizardSettings = av().wizard.newWizardSettings(true)
    avLens = undefined
  },
}

/** Test seam: dirties the sidecar draft the same way wizard edits do. */
export function __testTouchDraft(): void {
  const draft = ensureDraft()
  ;(draft as { ui?: { height_percent?: number } }).ui = { ...(draft.ui as { height_percent?: number }), height_percent: 40 }
}

/** Variant aliases a sidecar config injects as task-tool agent clones
 * (mirrors agent-variants' assembly: name override or parent-key; disabled
 * parents/variants produce no alias). Pure - no sidecar I/O.
 */
export function variantAliasesOf(config: SidecarConfig): Set<string> {
  const aliases = new Set<string>()
  for (const [parent, raw] of Object.entries(config.agents)) {
    const entry = raw as { disable?: boolean; variants?: Record<string, { name?: string; disable?: boolean }> }
    if (entry.disable === true) continue
    for (const [key, variant] of Object.entries(entry.variants ?? {})) {
      if (variant.disable === true) continue
      aliases.add(variant.name?.trim() || `${parent}-${key}`)
    }
  }
  return aliases
}

/**
 * Variant aliases to silently exclude from the studio's config-editor agents
 * list. They are NOT real agents: they are task-tool clones of a parent agent
 * maintained entirely by agent-variants. Editing one here would materialize a
 * real agent.<name> entry in opencode.json and fork the variant's single
 * source of truth (the studio would show both). Worth exploring a read-only
 * view of them someday - until then they belong to the AV module only.
 */
export function agentVariantsHiddenAliases(): Set<string> {
  try {
    return variantAliasesOf(ensureDraft())
  } catch {
    return new Set<string>()
  }
}

function agentsFromState(api: { state: { config: { agent?: Record<string, unknown> } } }): string[] {
  const config = api.state.config
  const names = Object.keys(config.agent ?? {})
  for (const builtin of ["build", "plan", "general"]) {
    if (!names.includes(builtin)) names.push(builtin)
  }
  return names
}

registerModule(agentVariantsModule)

/** Test seam: the module object itself (pending summary, save, discard). */
export const __testAgentVariantsModule: StudioModule = agentVariantsModule

export const agentVariantsModuleId = agentVariantsModule.id
