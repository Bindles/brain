import type { BatchOp, BrainDb, Params } from "./db"

/** The prepared-statement surface both D1 and the test shim implement. */
export interface D1Statement {
  all(): Promise<{ results?: unknown[] }>
  first(): Promise<unknown>
  run(): Promise<{ meta?: { changes?: number } }>
}

export interface D1Prepared {
  bind(...params: Params): D1Statement
}

/** Cloudflare D1 implementation. Same SQL, one HTTP-ish hop per statement. */
export function d1Db(d1: D1DatabaseLike): BrainDb {
  return {
    async all<T>(sql: string, params: Params = []) {
      const res = await d1.prepare(sql).bind(...params).all()
      return (res?.results ?? []) as T[]
    },
    async get<T>(sql: string, params: Params = []) {
      const row = await d1.prepare(sql).bind(...params).first()
      return (row ?? null) as T | null
    },
    async run(sql: string, params: Params = []) {
      const res = await d1.prepare(sql).bind(...params).run()
      return Number(res?.meta?.changes ?? 0)
    },
    async batch(ops: BatchOp[]) {
      if (!ops.length) return
      const prepared = ops.map((op) => d1.prepare(op.sql).bind(...(op.params ?? [])))
      if (typeof d1.batch === "function") {
        await d1.batch(prepared)
        return
      }
      // Test shims and very old D1 bindings may not expose batch. Do not
      // pretend it was atomic: migrations still guard every step, so a retry
      // is safe. Production D1 has batch and takes the branch above.
      for (const stmt of prepared) await stmt.run()
    },
  }
}

/** Minimal shape we use, so this file needs no Workers types to compile. */
export interface D1DatabaseLike {
  prepare(sql: string): D1Prepared
  /** One transaction. Optional so the local shim can omit it. */
  batch?(statements: D1Statement[]): Promise<unknown>
}
