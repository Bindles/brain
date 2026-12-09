import type { Vault } from "../crypto/vault"
import { unpackCred } from "../keys/cred"
import type { KeyRow, Store } from "../store/store"
import { inferModel, PROVIDERS, type Provider } from "./catalog"
import { validateCredential, type DiscoveredModel } from "./discover"

/**
 * Model lists mix chat models with everything else a provider ships: image,
 * speech, video, research agents, search indexes. Those answer chat requests
 * with 400s, which used up the failover budget before a real model was tried.
 */
const NOT_CHAT =
  /(embed|bge|gte-|e5-|text-embedding|aqa|image|imagen|veo|tts|audio|speech|transcribe|whisper|realtime|dall-e|sora|lyria|genie|nano-banana|robotics|computer-use|deep-research|antigravity|guard|safety|rerank|moderation|\bdecision\b|\blive\b|\bomni\b)/i

/**
 * True when an id can answer a chat request. Embeddings take their own route,
 * and image, speech, live and agent families answer chat with a 4xx. The chat
 * probe uses this same rule, so it never tests a key on a model the router
 * would not have stored.
 */
export function isChatModel(id: string): boolean {
  return !inferModel(id).embed && !NOT_CHAT.test(id)
}

/** Store a discovered model list, keeping OpenRouter on its free shelf. */
export async function applyModelList(store: Store, provider: Provider, ids: string[], metadata?: DiscoveredModel[]): Promise<number> {
  const filtered = ids.filter((id) => {
    const guess = inferModel(id)
    // Embedding models are useful on their own route; other non-chat families
    // are noise that would otherwise answer 4xx before a chat model is reached.
    if (!guess.embed && !isChatModel(id)) return false
    if (provider.freeOnly && !id.endsWith(":free")) return false
    if (provider.freeIds && !provider.freeIds.includes(id)) return false
    return true
  })
  const capsById = new Map((metadata ?? []).map((model) => [model.id, model.caps]))
  const rows = filtered.map((id) => {
    const guess = inferModel(id)
    const caps = capsById.get(id)
    return { provider: provider.id, id, tier: guess.tier, vision: guess.vision ? 1 : 0, embed: guess.embed ? 1 : 0, caps: caps ? JSON.stringify(caps) : "" }
  })
  // Batched: a cold start writes an entire list, not one row per round trip.
  await store.upsertModels(rows)
  // The list is authoritative: anything it no longer mentions is retired, so a
  // seed for a model the provider dropped stops being tried before live ones.
  if (ids.length) {
    const keep = new Set(filtered)
    const now = Date.now()
    const stale = (await store.listModels(provider.id))
      .filter((m) => !keep.has(m.id) && m.gone_until <= now)
      .map((m) => m.id)
    if (stale.length) await store.markModelsGone(provider.id, stale)
  }
  // A provider that answered is fresh even when it has nothing usable for us
  // (an all-paid OpenRouter catalogue). Zero ids means the request failed in a
  // way validateCredential did not catch, so it stays stale and is retried.
  if (ids.length) await store.markModelsFetched(provider.id)
  return filtered.length
}

export type RefreshOptions = {
  /** Skip providers whose list was fetched more recently than this. */
  maxAgeMs?: number
  /** Ceiling on the network wait. A list that already arrived is still written. */
  budgetMs?: number
}

export type RefreshResult = {
  models: number
  /** Providers that could not be checked within the budget and deserve a retry. */
  pending: number
}

/** A provider can hold several keys; revoked ones must not hide the working rest. */
const MAX_KEYS_PER_PROVIDER = 5

async function refreshOne(
  store: Store,
  vault: Vault,
  provider: Provider,
  candidates: KeyRow[],
  maxAgeMs: number,
  deadline: number,
): Promise<{ models: number; done: boolean }> {
  try {
    const fetchedAt = await store.modelsFetchedAt(provider.id)
    if (fetchedAt && Date.now() - fetchedAt < maxAgeMs) return { models: 0, done: true }
    for (let index = 0; index < candidates.length; index += 1) {
      const key = candidates[index]
      // The provider gets whatever is left of the budget, and nothing more. The
      // write below is never cut: a list we paid for is a list we keep.
      const left = deadline - Date.now()
      if (left <= 0) return { models: 0, done: false }
      // Each remaining key gets a fair slice, so a hanging first key cannot
      // starve a good second one the way a slow provider cannot starve others.
      const slice = Math.max(750, Math.floor(left / (candidates.length - index)))
      let cred
      try {
        cred = unpackCred(await vault.unseal(key.secret))
      } catch {
        continue
      }
      if (!cred.key) continue
      const check = await validateCredential(provider, cred, Math.min(12_000, left, slice))
      if (check.authFailure) {
        // Same rules as the router: 401 means the key is wrong, 403 can be a
        // quota or region block, so it cools down instead of being retired.
        if (check.status === 403) {
          await store.cooldown(key.id, Date.now() + 10 * 60_000, check.error ?? "forbidden").catch(() => {})
        } else {
          await store.setKeyStatus(key.id, "invalid", check.error ?? "rejected the key").catch(() => {})
        }
        continue
      }
      if (!check.ok) return { models: 0, done: false }
      if (!check.models.length) {
        // It answered: 404 for a chat-only mirror, or a catalogue with nothing
        // we can use. Recording that stops every cold start from paying the
        // budget again for an answer we already have.
        await store.markModelsFetched(provider.id).catch(() => {})
        return { models: 0, done: true }
      }
      return { models: await applyModelList(store, provider, check.models, check.catalog), done: true }
    }
    return { models: 0, done: true }
  } catch {
    return { models: 0, done: false }
  }
}

/**
 * Refresh model lists older than `maxAgeMs`. Seeds go stale when a provider
 * retires an id, and OpenRouter ships with no seeds at all, so this is the
 * difference between a working pool and an empty one after a cold start.
 *
 * Providers are queried together and share one deadline, so a single slow
 * provider can neither delay the others nor hold a Worker's cold start open.
 * `pending` reports the ones that were cut, so a caller can retry them later.
 * Best effort: a failed or late discovery leaves existing rows alone.
 */
export async function refreshStaleModels(store: Store, vault: Vault, opts: RefreshOptions = {}): Promise<RefreshResult> {
  const maxAgeMs = opts.maxAgeMs ?? 6 * 3600_000
  const budgetMs = opts.budgetMs ?? Number.POSITIVE_INFINITY

  const keys = await store.listKeys().catch(() => [])
  const byProvider = new Map<string, KeyRow[]>()
  for (const key of keys) {
    if (key.status !== "active") continue
    const list = byProvider.get(key.provider) ?? []
    if (list.length < MAX_KEYS_PER_PROVIDER) list.push(key)
    byProvider.set(key.provider, list)
  }
  if (!byProvider.size) return { models: 0, pending: 0 }

  const targets = PROVIDERS.filter((p) => byProvider.has(p.id))
  const deadline = Date.now() + budgetMs

  const results = await Promise.all(
    targets.map((provider) => refreshOne(store, vault, provider, byProvider.get(provider.id)!, maxAgeMs, deadline)),
  )
  let models = 0
  let pending = 0
  for (const result of results) {
    models += result.models
    if (!result.done) pending += 1
  }
  return { models, pending }
}
