import { ALIASES, isFreeModel, providerById, PROVIDERS, type Provider, type Tier } from "../providers/catalog"
import type { KeyRow, Store } from "../store/store"

export type ModelChoice = {
  provider: Provider
  model: string
  tier: Tier
  vision: boolean
  embed: boolean
  /** 0..100 from `brain eval`; 0 means unmeasured. */
  quality: number
}

export type Need = {
  vision?: boolean
  embed?: boolean
  /** The request carries tools, so a model that cannot call them is useless. */
  tools?: boolean
  /** The request asked for JSON mode. */
  json?: boolean
  /** Prompt plus reserved output, checked against a known context window. */
  tokens?: number
}

const TIER_RANK: Record<Tier, number> = { small: 0, mid: 1, large: 2 }
/** A measured score is only a tie-break while it is recent. */
const QUALITY_TTL = 7 * 24 * 3600_000

function qualityOf(row: { quality: number; quality_at: number }): number {
  return row.quality_at && Date.now() - row.quality_at < QUALITY_TTL ? row.quality ?? 0 : 0
}

/** Seeds keep the gateway useful before the first model-list fetch succeeds. */
export async function syncAllSeeds(store: Store): Promise<void> {
  // One read for the whole pool instead of one per provider: this runs on
  // every cold boot, where each D1 round trip is real latency.
  const all = await store.allModels().catch(() => [])
  const have = new Set(all.map((m) => m.provider))
  for (const provider of PROVIDERS) {
    if (have.has(provider.id) || !provider.seeds.length) continue
    await store.upsertModels(
      provider.seeds.map((seed) => ({
        provider: provider.id,
        id: seed.id,
        tier: seed.tier,
        vision: seed.vision ? 1 : 0,
        embed: seed.embed ? 1 : 0,
        caps: seed.caps ? JSON.stringify(seed.caps) : "",
      })),
    )
  }
}

function capsOf(row: { caps?: string }): { tools?: boolean; json?: boolean; context?: number } {
  if (!row.caps) return {}
  try {
    const value = JSON.parse(row.caps)
    return value && typeof value === "object" ? value : {}
  } catch {
    return {}
  }
}

/**
 * Unknown capability is not incapability: a new model is tried until the
 * provider (or a 400) tells us otherwise. Only a known `false` is a veto.
 */
function usable(row: { gone_until: number; embed: number; vision: number; caps?: string }, need: Need): boolean {
  if (row.gone_until && row.gone_until > Date.now()) return false
  if (need.embed) return row.embed === 1
  if (row.embed) return false
  if (need.vision && row.vision !== 1) return false
  const caps = capsOf(row)
  if (need.tools && caps.tools === false) return false
  if (need.json && caps.json === false) return false
  if (need.tokens && typeof caps.context === "number" && caps.context > 0 && need.tokens > caps.context) return false
  return true
}

/**
 * Turn a requested model into an ordered list of concrete (provider, model)
 * pairs. Aliases fan out across the whole pool; explicit ids pin to their
 * provider. Unknown ids fall back to `brain/standard` so a client that hardcodes
 * `gpt-4o` still gets an answer.
 */
export async function resolveChoices(
  store: Store,
  requested: string,
  need: Need = {},
  /** Already-loaded keys, so a request does not read the same table twice. */
  keys?: KeyRow[],
): Promise<ModelChoice[]> {
  const alias = ALIASES[requested]

  // A bare provider id ("groq", "gemini") means "any model from that provider",
  // which is what /v1/models advertises. Without this it silently fell through
  // to the standard ladder and could be answered by a different provider.
  if (!alias && !requested.includes("/")) {
    const bare = providerById(requested)
    if (bare) {
      const rows = await store.listModels(bare.id)
      const hits: ModelChoice[] = rows
        .filter((row) => isFreeModel(bare, row.id) && usable(row, need))
        .map((row) => ({ provider: bare, model: row.id, tier: row.tier, vision: row.vision === 1, embed: row.embed === 1, quality: qualityOf(row) }))
      if (hits.length) return sortChoices(hits)
    }
  }

  if (!alias) {
    const slash = requested.indexOf("/")
    if (slash > 0) {
      const maybe = providerById(requested.slice(0, slash))
      if (maybe) {
        const model = requested.slice(slash + 1)
        const rows = await store.listModels(maybe.id)
        const row = rows.find((r) => r.id === model)
        if (row && usable(row, need)) return [{ provider: maybe, model: row.id, tier: row.tier, vision: row.vision === 1, embed: row.embed === 1, quality: qualityOf(row) }]
        // Explicit pin, unknown model: return nothing so the caller can be told,
        // instead of silently rerouting to a different provider.
        return []
      }
    }
    // Exact model id anywhere in the catalogue.
    const all = await store.allModels()
    const hits: ModelChoice[] = []
    for (const row of all) {
      if (row.id !== requested || !usable(row, need)) continue
      const provider = providerById(row.provider)
      if (!provider) continue
      hits.push({ provider, model: row.id, tier: row.tier, vision: row.vision === 1, embed: row.embed === 1, quality: qualityOf(row) })
    }
    if (hits.length) return sortChoices(hits)
    return resolveAlias(store, "brain/standard", need, keys)
  }

  return resolveAlias(store, requested, need, keys)
}

async function resolveAlias(
  store: Store,
  requested: string,
  need: Need,
  keys?: KeyRow[],
): Promise<ModelChoice[]> {
  const alias = ALIASES[requested]
  if (!alias) return []

  const strictVis = alias.vision === true
  const embed = alias.embed === true || need.embed === true
  const wantVision = strictVis || need.vision === true

  const all = await store.allModels()
  // A model nobody can serve is not a candidate: without this, a seeded model
  // from a provider with no key fills the ladder and the request fails with
  // "no active key covers the models for this alias" instead of widening.
  const keyed = new Set((keys ?? (await store.listKeys())).filter((k) => k.status === "active").map((k) => k.provider))
  const out: ModelChoice[] = []
  for (const row of all) {
    const provider = providerById(row.provider)
    if (!provider) continue
    if (!keyed.has(provider.id)) continue
    // Bring-your-own providers never enter an alias ladder. A request can still
    // pin them explicitly (`openai/gpt-...`), but failover must never quietly
    // spend money on a provider the user did not ask to use.
    if (provider.kind !== "free") continue
    if (!isFreeModel(provider, row.id)) continue
    if (!usable(row, { vision: wantVision, embed, tools: need.tools, json: need.json, tokens: need.tokens })) continue
    if (alias.tier && row.tier !== alias.tier) continue
    out.push({ provider, model: row.id, tier: row.tier, vision: row.vision === 1, embed: row.embed === 1, quality: qualityOf(row) })
  }

  if (!out.length && alias.tier && !embed) {
    // "best" with no large model still has to answer: widen one step at a time.
    for (const fallback of alias.tier === "large" ? ["mid", "small"] : alias.tier === "small" ? ["mid", "large"] : ["small", "large"]) {
      for (const row of all) {
        const provider = providerById(row.provider)
        if (!provider || !keyed.has(provider.id) || provider.kind !== "free" || !isFreeModel(provider, row.id)) continue
        if (!usable(row, { vision: wantVision, embed, tools: need.tools, json: need.json, tokens: need.tokens })) continue
        if (row.tier !== fallback) continue
        out.push({ provider, model: row.id, tier: row.tier, vision: row.vision === 1, embed: row.embed === 1, quality: qualityOf(row) })
      }
      if (out.length) break
    }
  }
  return sortChoices(out)
}

function sortChoices(choices: ModelChoice[]): ModelChoice[] {
  const order = new Map(PROVIDERS.map((p, i) => [p.id, i]))
  return [...choices].sort((a, b) => {
    const tier = TIER_RANK[b.tier] - TIER_RANK[a.tier]
    if (tier) return tier
    // A measured model beats an unmeasured one inside the same tier. Quality
    // never promotes a small model over a large one; the tier is still a
    // deliberate user-facing promise.
    const quality = (b.quality ?? 0) - (a.quality ?? 0)
    if (quality) return quality
    return (order.get(a.provider.id) ?? 99) - (order.get(b.provider.id) ?? 99)
  })
}


