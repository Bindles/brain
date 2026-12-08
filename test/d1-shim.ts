import { Database } from "bun:sqlite"
import type { D1DatabaseLike, D1Statement } from "../src/store/db-d1"

/**
 * D1's surface over real SQL, so every statement the Worker sends actually runs.
 * Used by the handler test and by its cold-isolate child; keeping one copy means
 * both processes agree on how D1 behaves.
 */
export function d1Shim(path: string): { d1: D1DatabaseLike; raw: Database } {
  const raw = new Database(path, { create: true })
  raw.exec("PRAGMA busy_timeout = 5000;")
  const d1: D1DatabaseLike = {
    prepare(sql) {
      return {
        bind(...params) {
          return {
            async all() {
              return { results: raw.query(sql).all(...params) as unknown[] }
            },
            async first() {
              return (raw.query(sql).get(...params) ?? null) as unknown
            },
            run() {
              // Execute synchronously so a failure aborts the surrounding
              // transaction; an async wrapper would turn it into an unobserved
              // rejected promise (the old batch bug).
              const result = raw.query(sql).run(...params)
              return Promise.resolve({ meta: { changes: result.changes } })
            },
          }
        },
      }
    },
    async batch(statements: D1Statement[]) {
      // Same contract as D1: all statements or none. The shim is used by the
      // migration test, so this path must be atomic too.
      const tx = raw.transaction((items: D1Statement[]) => {
        for (const item of items) void item.run()
      })
      await tx(statements)
    },
  }
  return { d1, raw }
}
