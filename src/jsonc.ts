/**
 * JSONC editing in the studio.
 *
 * The engine itself is the shared jsonc-edit.ts (an identical copy in every
 * plugin): parse, surgical edits, verification, atomic writes. This file adds
 * what is the studio's own: the backup journal that keeps every previous
 * version of an edited file, and the studio's `editConfigFile` signature that
 * feeds it. See jsonc-edit.ts for the edit rules; a file with parse errors is
 * refused, never rewritten.
 */

import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import {
  applyDelete,
  applyOpsToData,
  applySet,
  deepClone,
  detectFormatting,
  editConfigFile as editConfigFileCore,
  formatPath,
  getAtPath,
  getNodeAtPath,
  getValueAtPath,
  hasParseErrors,
  isBlank,
  isPlainObject,
  parseJsonc,
  parseJsoncObject,
  stableStringify,
  writeTextAtomic,
  type BackupHook,
  type EditOp,
  type FileEditResult,
  type JSONPath,
  type ParseReport,
} from "./jsonc-edit.js"

export {
  applyDelete,
  applyOpsToData,
  applySet,
  deepClone,
  detectFormatting,
  formatPath,
  getAtPath,
  getNodeAtPath,
  getValueAtPath,
  hasParseErrors,
  isBlank,
  isPlainObject,
  parseJsonc,
  parseJsoncObject,
  stableStringify,
  writeTextAtomic,
  type BackupHook,
  type EditOp,
  type FileEditResult,
  type JSONPath,
  type ParseReport,
}

// ---------------------------------------------------------------------------
// Backup snapshots
// ---------------------------------------------------------------------------

export interface BackupEntry {
  id: string
  timestamp: number
  target: string
  reason: string
  file: string
}

export interface BackupJournal {
  entries: BackupEntry[]
}

const BACKUP_RETENTION = 40

export function backupsDir(stateDir: string): string {
  return join(stateDir, "backups")
}

function journalPath(stateDir: string): string {
  return join(stateDir, "backup-journal.json")
}

export function loadBackupJournal(stateDir: string): BackupJournal {
  try {
    const file = journalPath(stateDir)
    if (!existsSync(file)) return { entries: [] }
    const report = parseJsonc(readFileSync(file, "utf8"))
    if (report.errors.length > 0 || !report.data || typeof report.data !== "object") return { entries: [] }
    const entries = (report.data as { entries?: unknown }).entries
    if (!Array.isArray(entries)) return { entries: [] }
    return {
      entries: entries.filter((entry): entry is BackupEntry => {
        if (!entry || typeof entry !== "object") return false
        const record = entry as Record<string, unknown>
        return typeof record.id === "string" && typeof record.file === "string" && typeof record.target === "string"
      }),
    }
  } catch {
    return { entries: [] }
  }
}

function saveBackupJournal(stateDir: string, journal: BackupJournal): void {
  try {
    mkdirSync(stateDir, { recursive: true })
    writeTextAtomic(journalPath(stateDir), JSON.stringify(journal, null, 2))
  } catch {
    // Backups are best-effort bookkeeping; never block an edit on them.
  }
}

export function createBackup(stateDir: string, target: string, reason: string, content: string): BackupEntry | undefined {
  try {
    const dir = backupsDir(stateDir)
    mkdirSync(dir, { recursive: true })
    const id = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
    const sanitized = target.replace(/[^a-zA-Z0-9._-]+/g, "_").slice(-80)
    const file = join(dir, `${id}.${sanitized}.jsonc`)
    writeFileSync(file, content, "utf8")
    const entry: BackupEntry = { id, timestamp: Date.now(), target, reason, file }
    const journal = loadBackupJournal(stateDir)
    journal.entries.push(entry)
    while (journal.entries.length > BACKUP_RETENTION) journal.entries.shift()
    saveBackupJournal(stateDir, journal)
    return entry
  } catch {
    return undefined
  }
}

export function readBackupContent(entry: BackupEntry): string | undefined {
  try {
    if (!existsSync(entry.file)) return undefined
    return readFileSync(entry.file, "utf8")
  } catch {
    return undefined
  }
}

export function deleteBackup(stateDir: string, id: string): boolean {
  const journal = loadBackupJournal(stateDir)
  const entry = journal.entries.find((item) => item.id === id)
  if (!entry) return false
  try {
    rmSync(entry.file, { force: true })
  } catch {
    // ignore
  }
  journal.entries = journal.entries.filter((item) => item.id !== id)
  saveBackupJournal(stateDir, journal)
  return true
}

// ---------------------------------------------------------------------------
// The studio's guarded edit entry point: the shared engine plus the journal
// ---------------------------------------------------------------------------

export interface EditConfigOptions {
  stateDir: string
  reason: string
  backup?: boolean
}

/** editConfigFile with the studio's backup journal: every previous version of the file is kept under `stateDir/backups` unless `backup` is false. */
export function editConfigFile(filePath: string, ops: EditOp[], options: EditConfigOptions): FileEditResult {
  const backup: BackupHook | undefined = options.backup === false ? undefined : (_filePath, before, reason) => createBackup(options.stateDir, filePath, reason, before)?.id
  return editConfigFileCore(filePath, ops, { reason: options.reason, backup })
}

export function createConfigFile(filePath: string, schemaUrl = "https://opencode.ai/config.json"): { ok: boolean; error?: string } {
  if (existsSync(filePath)) return { ok: false, error: "File already exists" }
  const content = `{\n  "$schema": "${schemaUrl}"\n}\n`
  try {
    writeTextAtomic(filePath, content)
    return { ok: true }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
}
