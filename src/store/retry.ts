import type { BatchOp, BrainDb, Params } from "./db"

/**
 * Storage failure semantics.
 *
 * A D1 blip used to surface as a 500 with the raw internal message, and a
 * failed minute reservation was treated as allowed. Both are the wrong answer
 * for a public gateway: the first leaks internals, the second silently turns
 * off the cap. Reads are retried a bounded number of times; any failure that
 * survives is surfaced as StorageUnavailableError so the HTTP layer can answer
 * 503 + Retry-After instead of a 500.
 */
export class StorageUnavailableError extends Error {
  constructor(cause: unknown) {
    super(`storage temporarily unavailable: ${cause instanceof Error ? cause.message.slice(0, 160) : String(cause).slice(0, 160)}`)
    this.name = "StorageUnavailableError"
    ;(this as { cause?: unknown }).cause = cause
  }
}

const TRANSIENT = /(network|fetch failed|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|socket|connection|timed out|timeout|D1_ERROR|service unavailable|temporarily unavailable|HTTP 5\d\d)/i

function transient(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err)
  return TRANSIENT.test(message)
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

/**
 * Reads are safe to retry. Writes are not blindly retried: a reservation that
 * committed before the response was lost must not spend a second slot. The
 * write still maps to a 503, and a client retry with an Idempotency-Key is the
 * right way to repeat it.
 */
export function resilientDb(db: BrainDb, readAttempts = 2): BrainDb {
  const read = async <T>(operation: () => Promise<T>): Promise<T> => {
    let last: unknown
    for (let attempt = 0; attempt <= readAttempts; attempt++) {
      try {
        return await operation()
      } catch (err) {
        last = err
        if (!transient(err) || attempt === readAttempts) break
        await sleep(25 * 2 ** attempt + Math.floor(Math.random() * 25))
      }
    }
    throw new StorageUnavailableError(last)
  }
  const write = async (operation: () => Promise<number>): Promise<number> => {
    try {
      return await operation()
    } catch (err) {
      throw new StorageUnavailableError(err)
    }
  }
  return {
    all<T = Record<string, unknown>>(sql: string, params: Params = []) {
      return read(() => db.all<T>(sql, params))
    },
    get<T = Record<string, unknown>>(sql: string, params: Params = []) {
      return read(() => db.get<T>(sql, params))
    },
    run(sql: string, params: Params = []) {
      return write(() => db.run(sql, params))
    },
    async batch(ops: BatchOp[]) {
      try {
        await db.batch(ops)
      } catch (err) {
        throw new StorageUnavailableError(err)
      }
    },
  }
}
