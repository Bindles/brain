import { Database } from "bun:sqlite"
import { mkdirSync } from "node:fs"
import { dirname } from "node:path"
import type { BatchOp, BrainDb, Params } from "./db"

/**
 * Local store. WAL keeps a reader (brain status) from blocking the daemon's
 * writes, and busy_timeout absorbs the rare overlap anyway.
 */
export function sqliteDb(path: string): BrainDb {
  // First run on a clean machine has no ~/.brain yet; sqlite will not create it.
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true })
  const db = new Database(path, { create: true })
  db.exec("PRAGMA journal_mode = WAL;")
  db.exec("PRAGMA synchronous = NORMAL;")
  db.exec("PRAGMA busy_timeout = 5000;")
  db.exec("PRAGMA foreign_keys = ON;")

  // The hot path repeats a few dozen fixed statements. Preparing on every call
  // spends CPU in SQLite's parser for no reason; a bounded cache keeps the
  // warm statement objects without letting dynamic SQL grow memory forever.
  type Prepared = ReturnType<Database["query"]>
  const prepared = new Map<string, Prepared>()
  const MAX_STATEMENTS = 128
  const statement = (sql: string): Prepared => {
    const hit = prepared.get(sql)
    if (hit) {
      // Refresh insertion order so the eviction target is the least recently used.
      prepared.delete(sql)
      prepared.set(sql, hit)
      return hit
    }
    const stmt = db.query(sql)
    if (prepared.size >= MAX_STATEMENTS) {
      const oldest = prepared.keys().next().value
      if (oldest) prepared.delete(oldest)
    }
    prepared.set(sql, stmt)
    return stmt
  }

  return {
    async all<T>(sql: string, params: Params = []) {
      return statement(sql).all(...params) as T[]
    },
    async get<T>(sql: string, params: Params = []) {
      const row = statement(sql).get(...params)
      return (row ?? null) as T | null
    },
    async run(sql: string, params: Params = []) {
      return statement(sql).run(...params).changes as number
    },
    async batch(ops: BatchOp[]) {
      if (!ops.length) return
      const tx = db.transaction((items: BatchOp[]) => {
        for (const op of items) statement(op.sql).run(...(op.params ?? []))
      })
      tx(ops)
    },
    close() {
      prepared.clear()
      db.close()
    },
  }
}
