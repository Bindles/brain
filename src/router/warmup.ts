import type { Vault } from "../crypto/seal"
import { unpackCred } from "../keys/cred"
import { ALIASES, baseUrl, type Provider } from "../providers/catalog"
import { cannotServeChat } from "../providers/capability"
import { errorMessage } from "../relay/upstream"
import { type KeyRow, type Reservation, type Store } from "../store/store"
import { resolveChoices, type ModelChoice } from "./ladder"

/**
 * A catalogue is not a promise: Google still lists models it now refuses to
 * serve new users. Their first request should not pay for that discovery, so
 * the head of every alias is proved with one tiny live call at startup.
 */
export type WarmResult = {
  /** Aliases considered, whether or not they had a candidate. */
  aliases: number
  /** Live calls actually made (a model shared by two aliases is called once). */
  checked: number
  /** Aliases whose head answered. */
  verified: number
  /** "provider/model" ids retired during the pass. */
  retired: string[]
  /** Probes that answered 429; that model is retired for a minute, as at runtime. */
  rateLimited: number
  /** Aliases with no keyed candidate. */
  idle: number
  /** Aliases skipped because no key had room left in its minute/day window. */
  overBudget: number
  ms: number
  error?: string
}

// Google's free tier takes 10-12s to answer a 16-token prompt (thinking
// tokens are billed too), so shorter probes timed out on healthy models.
const PER_CALL_MS = 14_000
const MAX_PROBES = 8
const PER_ALIAS = 3
/** A hung provider must not hold the port forever; one slow round fits. */
const DEADLINE_MS = 18_000
/** A 1x1 transparent PNG: proves an image request fits through the vision alias. */
const TINY_PNG = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="

type Kind = "chat" | "vision" | "embed"
type Verdict = { status: "ok" | "retired" | "rate" | "busy" | "key" | "other" | "budget"; detail: string; tokens: number }
type Task = { alias: string; kind: Kind; queue: ModelChoice[]; skip: Set<string>; tries: number; done: boolean }

type Deps = {
  store: Store
  vault: Vault
  perCallMs?: number
  maxProbes?: number
  deadlineMs?: number
  /** Fires once an alias is settled (proved, out of candidates, or skipped). */
  onAliasDone?: (alias: string) => void
}

/**
 * One warm pass. State lives on the instance instead of in five closures, so
 * the probe budget, the in-flight map and the verdict rules each have one
 * obvious owner. `warmAliases` stays the public entry point.
 */
class WarmPass {
  private readonly out: WarmResult = {
    aliases: 0,
    checked: 0,
    verified: 0,
    retired: [],
    rateLimited: 0,
    idle: 0,
    overBudget: 0,
    ms: 0,
  }
  private readonly started = Date.now()
  private readonly endsAt: number
  private readonly budget: number
  private probes = 0
  private keys: KeyRow[] = []
  private readonly dead = new Set<string>() // keys rejected mid-pass
  private readonly inflight = new Map<string, { kind: Kind; verdict: Promise<Verdict> }>()
  private readonly counted = new Set<string>() // rate-limited models already counted

  constructor(private readonly deps: Deps) {
    this.endsAt = this.started + (deps.deadlineMs ?? DEADLINE_MS)
    this.budget = deps.maxProbes ?? MAX_PROBES
  }

  async run(): Promise<WarmResult> {
    try {
      const aliases = Object.keys(ALIASES)
      this.out.aliases = aliases.length
      const now = Date.now()
      this.keys = (await this.deps.store.listKeys()).filter((k) => k.status === "active" && k.cooldown_until <= now)
      if (!this.keys.length) {
        this.out.idle = aliases.length
        this.out.ms = Date.now() - this.started
        return this.out
      }

      const tasks: Task[] = []
      for (const alias of aliases) {
        const def = ALIASES[alias]
        const kind: Kind = def.embed === true ? "embed" : def.vision === true ? "vision" : "chat"
        const choices = await resolveChoices(this.deps.store, alias, { embed: def.embed === true, vision: def.vision === true }, this.keys).catch(() => [])
        if (!choices.length) {
          this.out.idle += 1
          this.deps.onAliasDone?.(alias)
          continue
        }
        // One alias's rejected probe body says nothing about another alias's.
        tasks.push({ alias, kind, queue: choices, skip: new Set(), tries: 0, done: false })
      }

      // One candidate per alias per round: a ladder full of refused models can no
      // longer spend the whole probe budget before another alias's head is tried.
      for (let round = 0; round < PER_ALIAS; round++) {
        if (this.probes >= this.budget || Date.now() >= this.endsAt) break
        const active = tasks.filter((t) => !t.done && t.queue.length && t.tries < PER_ALIAS)
        if (!active.length) break
        await Promise.all(active.map((t) => this.step(t)))
      }
      // A pass that ran out of budget or deadline still owes every alias an answer.
      for (const t of tasks) if (!t.done) this.deps.onAliasDone?.(t.alias)
    } catch (err) {
      this.out.error = (err as Error).message.slice(0, 160)
    }
    this.out.ms = Date.now() - this.started
    await this.deps.store.log("info", "warm-start", { ...this.out }).catch(() => {})
    return this.out
  }

  /**
   * Same atomic primitive as the router, so a probe and a real request cannot
   * spend the same slot. One request in the minute is left for the user.
   */
  private async reserve(provider: Provider, key: KeyRow): Promise<Reservation | null> {
    try {
      const limits = await this.deps.store.getLimits(provider.id, provider.limits)
      const result = await this.deps.store.reserve(key.id, { ...limits, rpm: Math.max(1, limits.rpm - 1) }, 64, Date.now())
      return result.ok ? result.lease : null
    } catch {
      return null
    }
  }

  /** A probe at most once per model, shared by every alias that wants it. */
  private probeOnce(provider: Provider, key: KeyRow, model: string, kind: Kind): Promise<Verdict> {
    const id = `${provider.id}/${model}`
    const cached = this.inflight.get(id)
    if (cached) {
      // An image pass proves text too; a text pass says nothing about images,
      // so only its failures travel across, never its success.
      if (cached.kind === kind || (cached.kind === "vision" && kind === "chat")) return cached.verdict
      if (cached.kind === "chat" && kind === "vision") {
        return cached.verdict.then((v) => (v.status !== "ok" ? v : this.start(provider, key, model, "vision")))
      }
      // Different endpoint (embeddings): always a separate call.
    }
    return this.start(provider, key, model, kind)
  }

  private start(provider: Provider, key: KeyRow, model: string, kind: Kind): Promise<Verdict> {
    if (this.probes >= this.budget) return Promise.resolve({ status: "budget", detail: "probe budget spent", tokens: 0 })
    const id = `${provider.id}/${model}`
    this.probes += 1
    // The async body yields at its first await, so setting the entry right
    // after keeps concurrent aliases from calling the same model twice.
    const entry: { kind: Kind; verdict: Promise<Verdict> } = { kind, verdict: undefined as unknown as Promise<Verdict> }
    entry.verdict = (async (): Promise<Verdict> => {
      const remaining = this.endsAt - Date.now()
      if (remaining < 500) return { status: "budget", detail: "warm deadline reached", tokens: 0 }
      const lease = await this.reserve(provider, key)
      if (!lease) return { status: "budget", detail: "key window has no room", tokens: 0 }
      // Reserving can take a moment; the call's own timeout must fit inside
      // what is left of the pass, or the abort fires immediately.
      const left = this.endsAt - Date.now()
      if (left < 500) {
        await this.deps.store.release(lease).catch(() => {})
        return { status: "budget", detail: "warm deadline reached", tokens: 0 }
      }
      let apiKey: string
      try {
        apiKey = unpackCred(await this.deps.vault.unseal(key.secret)).key
      } catch {
        await this.deps.store.release(lease).catch(() => {})
        return { status: "other", detail: "could not unseal key", tokens: 0 }
      }
      this.out.checked += 1
      const verdict = await probe(provider, apiKey, model, kind, Math.min(this.deps.perCallMs ?? PER_CALL_MS, left))
      await this.deps.store.settle(lease, verdict.tokens).catch(() => {})
      return verdict
    })()
    this.inflight.set(id, entry)
    return entry.verdict
  }

  /** One probe at most: fairness comes from the rounds, not from this loop. */
  private async step(t: Task): Promise<void> {
    try {
      await this.stepOnce(t)
    } finally {
      if (!t.done && (t.queue.length === 0 || t.tries >= PER_ALIAS)) {
        t.done = true
        this.deps.onAliasDone?.(t.alias)
      }
    }
  }

  private async stepOnce(t: Task): Promise<void> {
    while (t.queue.length && t.tries < PER_ALIAS) {
      const cand = t.queue.shift()!
      if (t.skip.has(cand.provider.id)) continue
      const key = this.keys.find((k) => k.provider === cand.provider.id)
      if (!key || this.dead.has(key.id)) continue
      const id = `${cand.provider.id}/${cand.model}`
      if (!this.inflight.has(id)) t.tries += 1
      const verdict = await this.probeOnce(cand.provider, key, cand.model, t.kind)
      if (verdict.status !== "ok") {
        await this.deps.store.log(verdict.status === "retired" ? "warn" : "info", `warm ${id}`, { detail: verdict.detail }).catch(() => {})
      }
      if (verdict.status === "ok") {
        this.out.verified += 1
        t.done = true
        this.deps.onAliasDone?.(t.alias)
        return
      }
      if (verdict.status === "retired") {
        await this.deps.store.markModelGone(cand.provider.id, cand.model).catch(() => {})
        if (!this.out.retired.includes(id)) this.out.retired.push(id)
        return
      }
      if (verdict.status === "key") {
        this.dead.add(key.id)
        const detail = verdict.detail.slice(0, 160)
        // 401 is a bad key; 403 is a key the provider will not serve right now.
        if (verdict.detail.startsWith("HTTP 401")) await this.deps.store.setKeyStatus(key.id, "invalid", detail).catch(() => {})
        else await this.deps.store.cooldown(key.id, Date.now() + 10 * 60_000, detail).catch(() => {})
        t.skip.add(cand.provider.id)
        return
      }
      if (verdict.status === "rate") {
        // Gemini reports quota per model. Retire that model for a minute (the
        // same window the router uses) and let the alias try the next one.
        // Two aliases can share a model, so count the model once.
        if (!this.counted.has(id)) {
          this.counted.add(id)
          this.out.rateLimited += 1
        }
        await this.deps.store.markModelGone(cand.provider.id, cand.model, 60_000).catch(() => {})
        return
      }
      if (verdict.status === "busy") {
        // "High demand, try again later" is temporary, but a head that just
        // answered 503 must not be the one the user's first request meets:
        // bench it for a minute and let the next candidate be the head.
        await this.deps.store.markModelGone(cand.provider.id, cand.model, 60_000).catch(() => {})
        return
      }
      if (verdict.status === "budget") this.out.overBudget += 1
      // Budget, an unreachable provider or a 400 about our own probe shape:
      // stop spending this alias's attempts on that provider.
      t.skip.add(cand.provider.id)
      return
    }
  }
}

export async function warmAliases(deps: Deps): Promise<WarmResult> {
  return new WarmPass(deps).run()
}

async function probe(provider: Provider, apiKey: string, model: string, kind: Kind, timeoutMs: number): Promise<Verdict> {
  const base = baseUrl(provider, { key: apiKey })
  const body =
    kind === "embed"
      ? { model, input: "ping" }
      : {
          model,
          messages: [
            {
              role: "user",
              content:
                kind === "vision"
                  ? [
                      { type: "text", text: "ping" },
                      { type: "image_url", image_url: { url: TINY_PNG } },
                    ]
                  : "ping",
            },
          ],
          max_tokens: 16,
          stream: false,
        }
  let res: Response
  try {
    res = await fetch(kind === "embed" ? `${base}/embeddings` : `${base}/chat/completions`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${apiKey}`,
        "content-type": "application/json",
        ...(provider.headers ?? {}),
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    })
  } catch (err) {
    return { status: "other", detail: `unreachable: ${(err as Error).message.slice(0, 100)}`, tokens: 0 }
  }
  const text = await res.text().catch(() => "")
  const tokens = spentTokens(text)
  if (res.ok) return { status: "ok", detail: `HTTP ${res.status}`, tokens }
  const detail = `HTTP ${res.status}: ${errorMessage(text).slice(0, 120) || "no error body"}`
  if (res.status === 404 || (res.status === 400 && cannotServeChat(text))) return { status: "retired", detail, tokens: 0 }
  if (res.status === 401 || res.status === 403) return { status: "key", detail, tokens: 0 }
  if (res.status === 429) return { status: "rate", detail, tokens: 0 }
  if (res.status >= 500) return { status: "busy", detail, tokens }
  return { status: "other", detail, tokens }
}

/** Tokens the provider says it billed; the probe is capped at a handful. */
function spentTokens(text: string): number {
  try {
    const usage = (JSON.parse(text) as { usage?: { total_tokens?: number; prompt_tokens?: number; completion_tokens?: number } }).usage
    const total = usage?.total_tokens ?? (usage?.prompt_tokens ?? 0) + (usage?.completion_tokens ?? 0)
    return Number.isFinite(total) ? Math.min(Math.max(0, total), 10_000) : 0
  } catch {
    return 0
  }
}
