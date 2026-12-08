import type { Vault } from "../crypto/vault"
import { unpackCred } from "../keys/cred"
import { PROVIDERS, type Cred, type Provider, type Tier } from "../providers/catalog"
import { envFlag } from "../env"
import { conversationHash, estimateRequestTokens, type CanonicalRequest } from "../relay/canonical"
import type { KeyRow, Store } from "../store/store"
import { resolveChoices } from "./ladder"
import { headroomBonus } from "./headroom"

export type Candidate = { key: KeyRow; provider: Provider; cred: Cred; model: string; tier: Tier; score: number }

const PROVIDER_RANK = new Map(PROVIDERS.map((p, i) => [p.id, i * 0.5]))

function providerRank(id: string): number {
  return PROVIDER_RANK.get(id) ?? 50
}

/** Every (key, model) pair the ladder can serve, best first. */
export async function buildCandidates(
  store: Store,
  vault: Vault,
  req: CanonicalRequest,
): Promise<{ candidates: Candidate[]; reason?: string }> {
  // One read of the key table feeds both the ladder and the candidate walk.
  const keys = await store.listKeys()
  const estimated = estimateRequestTokens(req) + Math.max(0, req.maxTokens ?? 4096)
  const need = { vision: req.hasImage, tools: Boolean(req.tools?.length), json: req.jsonMode, tokens: estimated }
  let choices = await resolveChoices(store, req.model, need, keys)
  if (!choices.length && req.hasImage && req.model !== "brain/vision") {
    // A text-only model may still answer when the image was not the blocker;
    // capability filters stay on except vision, exactly as before.
    choices = await resolveChoices(store, req.model, { ...need, vision: false }, keys)
  }
  if (!choices.length) {
    return { candidates: [], reason: keys.length ? `no model in the pool matches "${req.model}"` : "the pool is empty" }
  }
  if (!keys.length) return { candidates: [], reason: "the pool is empty" }

  const stats = await store.stats()
  const sticky = await store.stick(conversationHash(req))
  const now = Date.now()
  const out: Candidate[] = []
  const seen = new Set<string>()

  for (const choice of choices) {
    for (const key of keys) {
      if (key.provider !== choice.provider.id) continue
      if (key.status !== "active") continue
      if (key.cooldown_until > now) continue
      const stat = stats.get(key.id)
      if (stat && stat.open_until > now) continue
      const dedupe = `${key.id}:${choice.model}`
      if (seen.has(dedupe)) continue
      seen.add(dedupe)

      let cred: Cred
      try {
        cred = unpackCred(await vault.unseal(key.secret))
      } catch {
        await store.setKeyStatus(key.id, "invalid", "this secret cannot be decrypted on this machine").catch(() => {})
        continue
      }
      if (!cred.key) continue

      const tierScore = choice.tier === "large" ? 3000 : choice.tier === "mid" ? 2000 : 1000
      const raw = stat?.ewma_ms
      const latency = raw && Number.isFinite(raw) && raw > 0 ? Math.min(raw, 4000) : 600
      // Provider order is a tie-break inside the score so ordering never depends
      // on the stability of the sort.
      let score = tierScore - latency / 40 - providerRank(choice.provider.id)
      // Measured quality is a real routing signal, but it stays inside the
      // tier: it can reorder mid models, not promote a small one to "best".
      if (choice.quality > 0) score += (choice.quality - 50) * 2
      score += headroomBonus(key.id)
      if (sticky && sticky.provider === choice.provider.id && sticky.model === choice.model) score += 500
      out.push({ key, provider: choice.provider, cred, model: choice.model, tier: choice.tier, score })
    }
  }

  out.sort((a, b) => b.score - a.score)
  if (envFlag("BRAIN_TRACE")) {
    console.error("[brain] choices:", choices.map((c) => `${c.provider.id}/${c.model}`).join(", ") || "none")
    console.error("[brain] keys:", keys.map((k) => `${k.provider}${k.status !== "active" ? `(${k.status})` : ""}${k.cooldown_until > now ? "(cooling)" : ""}`).join(", ") || "none")
    console.error("[brain] candidates:", out.map((c) => `${c.provider.id}/${c.model}@${c.score.toFixed(1)}`).join(", ") || "none")
    console.error("[brain] stats:", [...stats.entries()].map(([id, s]) => `${id}:ewma=${Math.round(s.ewma_ms)}:streak=${s.streak}`).join(" | ") || "none")
  }
  return { candidates: out, reason: out.length ? undefined : "no active key covers the models for this alias" }
}
