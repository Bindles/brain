import type { Vault } from "../crypto/vault"
import { unpackCred } from "../keys/cred"
import { baseUrl } from "../providers/catalog"
import { estimateRequestTokens, type CanonicalRequest } from "../relay/canonical"
import type { Store } from "../store/store"
import { resolveChoices } from "./ladder"

/**
 * `/v1/messages/count_tokens` used to be a character heuristic. Claude Code
 * uses the answer to decide when to compact, so a 30–50% miss is a real
 * behaviour change. Gemini exposes a token counter for the model that will
 * actually answer; use it when that is the target and fall back to the local
 * estimate everywhere else (no provider-agnostic counter exists).
 */
export type TokenCount = { tokens: number; source: "gemini" | "estimate" }

export async function countRequestTokens(store: Store, vault: Vault, req: CanonicalRequest): Promise<TokenCount> {
  const fallback = { tokens: estimateRequestTokens(req), source: "estimate" as const }
  try {
    const keys = await store.listKeys()
    const choices = await resolveChoices(store, req.model, { vision: req.hasImage }, keys)
    // Count with the model that would actually answer. If the first candidate
    // is not Gemini, a Gemini count would describe a different model.
    const choice = choices[0]
    if (!choice || choice.provider.id !== "gemini") return fallback
    const key = keys.find((k) => k.provider === "gemini" && k.status === "active" && k.cooldown_until <= Date.now())
    if (!key) return fallback
    const cred = unpackCred(await vault.unseal(key.secret))
    if (!cred.key) return fallback
    const limits = await store.getLimits("gemini", choice.provider.limits)
    const budget = await store.reserve(key.id, limits, 0)
    if (!budget.ok) return fallback

    const text = [
      req.system ?? "",
      ...req.messages.map((m) => m.parts.map((p) => (p.type === "text" ? p.text : "[image]")).join("")),
      // Tool schemas are input tokens too; leave them out and Claude Code
      // under-compacts exactly when a large tool set is present.
      ...(req.tools ?? []).map((tool) => `${tool.name}\n${tool.description ?? ""}\n${JSON.stringify(tool.schema ?? {})}`),
    ]
      .filter(Boolean)
      .join("\n")
    // The OpenAI-compatible base ends in /openai; countTokens lives beside it
    // on the native v1beta surface.
    const base = baseUrl(choice.provider, cred).replace(/\/openai\/?$/, "")
    const url = `${base}/models/${encodeURIComponent(choice.model)}:countTokens`
    let spent = false
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: { authorization: `Bearer ${cred.key}`, "x-goog-api-key": cred.key, "content-type": "application/json" },
        body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: text || " " }] }] }),
        signal: AbortSignal.timeout(5_000),
      })
      if (!res.ok) return fallback
      spent = true
      const json = (await res.json().catch(() => null)) as { totalTokens?: number } | null
      const tokens = Number(json?.totalTokens)
      if (!Number.isFinite(tokens) || tokens <= 0) return fallback
      return { tokens: Math.round(tokens), source: "gemini" }
    } finally {
      if (spent) await store.settle(budget.lease, 0).catch(() => {})
      else await store.settleFailure(budget.lease).catch(() => {})
    }
  } catch {
    return fallback
  }
}
