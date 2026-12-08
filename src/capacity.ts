import { ALIASES, providerById, providerOrder } from "./providers/catalog"
import { resolveChoices } from "./router/ladder"
import { DAY, dayBucket, type Limits, type Store } from "./store/store"

export type ProviderCapacity = {
  provider: string
  name: string
  keys: number
  usable: number
  requestsLeft: number
  tokensLeft: number
  exhausted: boolean
  limits: Limits
  resetAt: number
}

export type AliasCapacity = {
  alias: string
  ready: boolean
  providers: string[]
  note: string
}

export type CapacityReport = {
  at: number
  providers: ProviderCapacity[]
  aliases: AliasCapacity[]
  requestsLeft: number
  tokensLeft: number
  usableKeys: number
  storedKeys: number
  resetAt: number
}

/**
 * How much free capacity is actually left today.
 *
 * Capacity is per key: two keys on the same provider each bring their own daily
 * window, which is why the pool adds up. Keys that are invalid or cooling down
 * are excluded from "usable", but still counted as stored so the difference is
 * visible rather than silently lost.
 */
export async function capacityReport(store: Store, now = Date.now()): Promise<CapacityReport> {
  const keys = await store.listKeys()
  // The router refuses a key whose breaker is open, so capacity must not count
  // it until that minute passes.
  const stats = await store.stats()
  const day = dayBucket(now)
  const providers: ProviderCapacity[] = []
  const byProvider = new Map<string, ProviderCapacity>()

  for (const id of providerOrder()) {
    const provider = providerById(id)
    if (!provider) continue
    const limits = await store.getLimits(id, provider.limits)
    const mine = keys.filter((key) => key.provider === id)
    let usable = 0
    let requestsLeft = 0
    let tokensLeft = 0
    for (const key of mine) {
      if (key.status !== "active" || key.cooldown_until > now) continue
      const stat = stats.get(key.id)
      if (stat && stat.open_until > now) continue
      const used = await store.readUsage(key.id, "1d", day)
      const leftRequests = Math.max(0, limits.rpd - used.req)
      const leftTokens = Math.max(0, limits.tpd - used.tok)
      // Usable means it can take a request now, not merely that it is active:
      // a key at 380/380 has zero headroom.
      if (leftRequests > 0 && leftTokens > 0) usable += 1
      requestsLeft += leftRequests
      tokensLeft += leftTokens
    }
    const entry: ProviderCapacity = {
      provider: id,
      name: provider.name,
      keys: mine.length,
      usable,
      requestsLeft,
      tokensLeft,
      exhausted: usable === 0 || requestsLeft <= 0 || tokensLeft <= 0,
      limits,
      resetAt: (day + 1) * DAY,
    }
    providers.push(entry)
    byProvider.set(id, entry)
  }

  const aliases: AliasCapacity[] = []
  for (const [alias, meta] of Object.entries(ALIASES)) {
    const choices = await resolveChoices(store, alias, { vision: meta.vision, embed: meta.embed })
    const ready = [...new Set(choices.map((choice) => choice.provider.id))].filter((id) => {
      const cap = byProvider.get(id)
      return Boolean(cap && !cap.exhausted)
    })
    aliases.push({ alias, ready: ready.length > 0, providers: ready, note: meta.note })
  }

  return {
    at: now,
    providers,
    aliases,
    requestsLeft: providers.reduce((sum, p) => sum + p.requestsLeft, 0),
    tokensLeft: providers.reduce((sum, p) => sum + p.tokensLeft, 0),
    usableKeys: providers.reduce((sum, p) => sum + p.usable, 0),
    storedKeys: providers.reduce((sum, p) => sum + p.keys, 0),
    resetAt: (day + 1) * DAY,
  }
}
