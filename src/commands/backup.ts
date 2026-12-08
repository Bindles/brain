import { copyFileSync, existsSync, mkdirSync, statSync, unlinkSync } from "node:fs"
import { basename, dirname, isAbsolute, resolve } from "node:path"
import { DB_PATH } from "../config"
import { readServeInfo } from "../serve-info"
import { sqliteDb } from "../store/db-sqlite"
import { paint } from "./format"

export type BackupOptions = { out?: string; json?: boolean }
export type RestoreOptions = { from: string; json?: boolean }

function stamp(): string {
  return new Date().toISOString().replace(/[:.]/g, "-").replace("T", "-").slice(0, 19)
}

function absolute(path: string): string {
  return isAbsolute(path) ? path : resolve(process.cwd(), path)
}

/** VACUUM INTO needs a literal in older SQLite builds; bound params work elsewhere. */
async function vacuumInto(target: string): Promise<void> {
  const db = sqliteDb(DB_PATH)
  try {
    await db.run("vacuum into ?", [target])
    return
  } catch {
    const escaped = target.replace(/'/g, "''")
    await db.run(`vacuum into '${escaped}'`)
  }
}

export async function backupCommand(opts: BackupOptions): Promise<void> {
  if (!existsSync(DB_PATH)) throw new Error(`no database at ${DB_PATH} — start the gateway or add a key first`)
  const target = absolute(opts.out ?? `brain-backup-${stamp()}.db`)
  if (existsSync(target)) throw new Error(`${target} already exists; pick another --out`)
  mkdirSync(dirname(target), { recursive: true })
  await vacuumInto(target)
  const size = statSync(target).size
  const report = {
    ok: true,
    database: DB_PATH,
    backup: target,
    bytes: size,
    // This is the honest caveat: the file carries sealed provider keys. On
    // Windows they unseal only under the same user (DPAPI); elsewhere the
    // 0600 master.key is the other half of the backup.
    restorable:
      process.platform === "win32"
        ? "same Windows user, or copy %USERPROFILE%\\.brain\\master.key too"
        : "same machine or the matching ~/.brain/master.key",
  }
  if (opts.json) {
    console.log(JSON.stringify(report, null, 2))
    return
  }
  console.log(`\n${paint.bold("brain backup")}\n  database  ${DB_PATH}\n  backup    ${target} (${(size / 1024).toFixed(0)} KB)`)
  console.log(paint.dim(`  restore needs ${report.restorable}`))
  console.log(paint.dim("  restore with: brain restore " + basename(target)))
}

export async function restoreCommand(opts: RestoreOptions): Promise<void> {
  if (readServeInfo()) {
    throw new Error("the gateway is running. stop it first: brain stop   (then restore, then brain serve)")
  }
  const source = absolute(opts.from)
  if (!existsSync(source)) throw new Error(`no backup at ${source}`)
  const before = `${DB_PATH}.before-restore-${stamp()}`
  if (existsSync(DB_PATH)) copyFileSync(DB_PATH, before)
  // Stale WAL and SHM files would replay writes from the database we are about
  // to replace. Remove them before the copy, never after.
  for (const suffix of ["-wal", "-shm"]) {
    try {
      unlinkSync(`${DB_PATH}${suffix}`)
    } catch {
      /* not present */
    }
  }
  mkdirSync(dirname(DB_PATH), { recursive: true })
  copyFileSync(source, DB_PATH)
  const report = { ok: true, database: DB_PATH, restoredFrom: source, previous: existsSync(before) ? before : null }
  if (opts.json) {
    console.log(JSON.stringify(report, null, 2))
    return
  }
  console.log(`\n${paint.bold("brain restore")}\n  restored  ${source} -> ${DB_PATH}`)
  if (report.previous) console.log(`  previous  ${report.previous}`)
  console.log(paint.dim("  start the gateway again: brain serve"))
}
