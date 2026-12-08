import { allowsRequestModel } from "../auth"
import { baseUrl, normalizeModel, type Cred } from "../providers/catalog"
import { unpackCred } from "../keys/cred"
import { estimateTokens } from "../relay/canonical"
import type { Dialect } from "../relay/canonical"
import { resolveChoices } from "./ladder"
import { gateWaitMs, upstreamGate } from "./gate"
import { beginApp, finishApp } from "./app-budget"
import { exhausted, failure, type Attempt } from "./respond"
import type { RunDeps } from "./types"

export async function runEmbeddings(body: Record<string, any>, deps: RunDeps): Promise<Response> {
  const input = body?.input
  if (input === undefined || input === null) return failure("openai", 400, "input is required")
  const requested = body?.model ? normalizeModel(String(body.model)) : "brain/embed"
  if (deps.models?.length && !allowsRequestModel(deps.models, requested)) {
    return failure("openai", 403, `this token may not use "${requested}". allowed: ${deps.models.join(", ")}`, undefined, "forbidden")
  }
  const keys = await deps.store.listKeys()
  const choices = await resolveChoices(deps.store, requested, { embed: true }, keys)
  if (!choices.length) {
    return failure("openai", 503, "no embedding model in the pool. add one:  brain add gemini   (gemini-embedding-001 is free)")
  }

  const reservedTokens = Math.max(200, estimateTokens(JSON.stringify(input)))
  const start = await beginApp(deps.store, deps.app, "openai" as Dialect, reservedTokens)
  if (start.denied) return start.denied
  const appLease = start.lease
  let finished = false
  const finish = async (tokens: number | null): Promise<void> => {
    if (finished) return
    finished = true
    await finishApp(deps.store, deps.app, appLease, tokens === null ? null : { input: tokens, output: 0 })
  }

  const stats = await deps.store.stats()
  const attempts: Attempt[] = []
  const now = Date.now()
  const started = Date.now()
  for (const choice of choices.slice(0, 4)) {
    for (const key of keys) {
      if (key.provider !== choice.provider.id || key.status !== "active") continue
      // Embeddings obey the same health and budget rules as chat; otherwise a
      // key cooling down from a 429 gets hammered again through this route.
      if (key.cooldown_until > now) continue
      const stat = stats.get(key.id)
      if (stat && stat.open_until > now) continue
      const limits = await deps.store.getLimits(choice.provider.id, choice.provider.limits)
      const budget = await deps.store.reserve(key.id, limits, reservedTokens, now)
      if (!budget.ok) {
        attempts.push({ provider: choice.provider.id, model: choice.model, outcome: `skipped (${budget.reason})`, retryAt: budget.retryAt })
        continue
      }
      const lease = budget.lease
      let cred: Cred
      try {
        cred = unpackCred(await deps.vault.unseal(key.secret))
      } catch {
        await deps.store.release(lease).catch(() => {})
        continue
      }
      const gateSlot = await upstreamGate().acquire(gateWaitMs())
      if (!gateSlot) {
        await deps.store.release(lease).catch(() => {})
        attempts.push({ provider: choice.provider.id, model: choice.model, outcome: `gateway busy: ${upstreamGate().max} upstream calls in flight` })
        continue
      }
      try {
        const res = await fetch(`${baseUrl(choice.provider, cred)}/embeddings`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${cred.key}`,
            "content-type": "application/json",
            ...(choice.provider.headers ?? {}),
          },
          body: JSON.stringify({ model: choice.model, input }),
          signal: deps.signal ? AbortSignal.any([deps.signal, AbortSignal.timeout(60_000)]) : AbortSignal.timeout(60_000),
        })
        if (!res.ok) {
          await deps.store.settleFailure(lease).catch(() => {})
          const detail = `HTTP ${res.status}: ${(await res.text()).slice(0, 120)}`
          attempts.push({ provider: choice.provider.id, model: choice.model, outcome: detail })
          // The read side of the key store already skips unhealthy keys; without
          // writing state here a dead embedding key is retried forever.
          if (res.status === 401) await deps.store.setKeyStatus(key.id, "invalid", detail).catch(() => {})
          else if (res.status === 403) await deps.store.cooldown(key.id, Date.now() + 10 * 60_000, detail).catch(() => {})
          // Same rule as chat: quota is reported per model, so retire that one
          // embedding model and leave the key's other models usable.
          else if (res.status === 429) await deps.store.markModelGone(choice.provider.id, choice.model, 60_000).catch(() => {})
          else if (res.status >= 500) await deps.store.recordFail(key.id).catch(() => {})
          continue
        }
        const json = (await res.json()) as Record<string, unknown>
        const usage = json.usage as { prompt_tokens?: number; total_tokens?: number } | undefined
        const tokens = Number(usage?.prompt_tokens ?? 0)
        await deps.store.settle(lease, tokens).catch(() => {})
        await deps.store.touchKeyOk(key.id).catch(() => {})
        await finish(tokens)
        if (deps.debug) {
          void deps.store
            .log("info", "request", {
              requestId: deps.requestId,
              app: deps.app,
              route: "embeddings",
              provider: choice.provider.id,
              model: choice.model,
              status: 200,
              attempts: attempts.length + 1,
              tokens,
              ms: Date.now() - started,
            })
            .catch(() => {})
        }
        return new Response(JSON.stringify(json), {
          status: 200,
          headers: {
            "content-type": "application/json; charset=utf-8",
            "x-brain-provider": choice.provider.id,
            "x-brain-model": choice.model,
            "x-brain-attempts": String(attempts.length + 1),
            "cache-control": "no-store",
          },
        })
      } catch (err) {
        await deps.store.settleFailure(lease).catch(() => {})
        attempts.push({ provider: choice.provider.id, model: choice.model, outcome: `unreachable: ${(err as Error).message.slice(0, 100)}` })
      } finally {
        gateSlot()
      }
    }
  }
  await finish(null)
  if (deps.debug) {
    void deps.store
      .log("info", "request", {
        requestId: deps.requestId,
        app: deps.app,
        route: "embeddings",
        status: 503,
        attempts: attempts.length,
        ms: Date.now() - started,
      })
      .catch(() => {})
  }
  return exhausted("openai", attempts, 60_000, keys.length > 0)
}
