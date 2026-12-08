import { DAY, MINUTE, dayBucket, minuteBucket, type Limits, type Store } from "../store/store"

export type BudgetCheck = { ok: true } | { ok: false; reason: string; retryAt: number }

/**
 * The pre-flight every upstream call runs: has this key spent the minute or
 * the day yet? Shared by the router and the startup warm-up so a warm boot
 * cannot spend quota the first real request was counting on.
 */
export async function checkBudget(store: Store, keyId: string, limits: Limits, estimate: number, now: number): Promise<BudgetCheck> {
  const minute = await store.readUsage(keyId, "1m", minuteBucket(now))
  if (minute.req + 1 > limits.rpm) {
    return { ok: false, reason: `minute budget ${minute.req}/${limits.rpm}`, retryAt: (minuteBucket(now) + 1) * MINUTE }
  }
  if (limits.tpm && minute.tok + estimate > limits.tpm) {
    // Tokens per minute is the wall most free tiers actually hit first.
    return { ok: false, reason: `minute tokens ${minute.tok}/${limits.tpm}`, retryAt: (minuteBucket(now) + 1) * MINUTE }
  }
  const day = await store.readUsage(keyId, "1d", dayBucket(now))
  if (day.req + 1 > limits.rpd) {
    return { ok: false, reason: `daily requests ${day.req}/${limits.rpd}`, retryAt: (dayBucket(now) + 1) * DAY }
  }
  if (day.tok + estimate > limits.tpd) {
    return { ok: false, reason: `daily tokens ${day.tok}/${limits.tpd}`, retryAt: (dayBucket(now) + 1) * DAY }
  }
  return { ok: true }
}
