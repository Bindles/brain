import { allowsRequestModel } from "../auth"
import { providerById } from "../providers/catalog"
import { cannotServeChat, capabilityFailure } from "../providers/capability"
import type { CanonicalRequest, CanonicalResult, Delta } from "../relay/canonical"
import { conversationHash, estimateRequestTokens, estimateTokens, newResult } from "../relay/canonical"
import { applyChunk, pickFinish } from "../relay/upstream"
import { jsonFor, sseHeaders, streamBody } from "../relay/emit"
import { MINUTE } from "../store/store"
import { beginApp, finishApp } from "./app-budget"
import { attemptCandidate, chain, type TryResult } from "./attempt"
import { buildCandidates } from "./candidates"
import { exhausted, failure, type Attempt } from "./respond"
import type { RunDeps } from "./types"

export type { RunDeps } from "./types"
export { runEmbeddings } from "./embeddings"

const MAX_ATTEMPTS = 8

/** --------------------------------------------------------------- public */

export async function runChat(req: CanonicalRequest, deps: RunDeps): Promise<Response> {
  const { store } = deps
  if (deps.models?.length && !allowsRequestModel(deps.models, req.model)) {
    return failure(
      req.dialect,
      403,
      `this token may not use "${req.model}". allowed: ${deps.models.join(", ")}`,
      undefined,
      "forbidden",
    )
  }
  const estimated = estimateRequestTokens(req)
  // Reserve the output the client asked for, not just the prompt: otherwise a
  // request admitted near a full token window can generate past tpd. The app's
  // daily reservation uses the same number.
  const reservedTokens = estimated + Math.max(0, req.maxTokens ?? 4096)

  const logOutcome = async (data: Record<string, unknown>): Promise<void> => {
    if (!deps.debug) return
    await store
      .log("info", "request", { requestId: deps.requestId, app: deps.app, dialect: req.dialect, route: "chat", ...data })
      .catch(() => {})
  }

  const start = await beginApp(store, deps.app, req.dialect, reservedTokens)
  if (start.denied) {
    await logOutcome({ status: start.denied.status, reason: "app budget" })
    return start.denied
  }
  const appLease = start.lease
  let appClosed = false
  const finish = async (usage: { input: number; output: number } | null): Promise<void> => {
    if (appClosed) return
    appClosed = true
    await finishApp(store, deps.app, appLease, usage)
  }

  const { candidates, reason } = await buildCandidates(store, deps.vault, req)
  if (!candidates.length) {
    await finish(null)
    const keys = await store.listKeys().catch(() => [])
    const slash = req.model.indexOf("/")
    const pinned = slash > 0 ? providerById(req.model.slice(0, slash)) : undefined
    if (pinned) {
      const rows = await store.listModels(pinned.id).catch(() => [])
      const known = rows.some((r) => r.id === req.model.slice(slash + 1))
      if (known) {
        // The model exists, so this is not a bad request: there is simply no
        // usable key for it right now. A 400 here would tell a client to stop
        // instead of retrying.
        await logOutcome({ status: 503, model: req.model, reason: "no usable key" })
        return failure(
          req.dialect,
          503,
          [`${pinned.name} has no usable key for "${req.model}" right now.`, `add or replace one: brain add ${pinned.id}`, `inspect the pool: brain status`].join("\n"),
          60,
        )
      }
      // An explicit provider/model pin that cannot be honoured must fail
      // loudly. Quietly answering from another provider hides typos and can
      // defeat a deliberate provider choice.
      await logOutcome({ status: 400, model: req.model, reason: "unknown model" })
      return failure(
        req.dialect,
        400,
        [
          `no model "${req.model}" on ${pinned.name}.`,
          `known ${pinned.id} models: brain status  (or GET /v1/models)`,
          `drop the provider prefix to let the ladder pick: brain/standard`,
        ].join("\n"),
        undefined,
        "invalid_request_error",
      )
    }
    await logOutcome({ status: 503, model: req.model, reason: reason ?? "no candidate" })
    return failure(
      req.dialect,
      503,
      [
        reason ?? "nothing in the pool can serve this request",
        keys.length
          ? "try a different alias (brain/fast, brain/standard, brain/best) or add a provider: brain add groq"
          : "the pool is empty. add a free key:  brain scan   |  brain add gemini",
        "inspect the pool:  brain status",
      ].join("\n"),
      60,
    )
  }

  const hash = conversationHash(req)
  const attempts: Attempt[] = []
  const deadKeys = new Set<string>()
  const modelMisses = new Map<string, number>()
  const keyFails = new Map<string, number>()
  let upstreamTries = 0
  let earliest = Number.POSITIVE_INFINITY
  const started = Date.now()

  const noteModelMiss = (keyId: string): void => {
    const misses = (modelMisses.get(keyId) ?? 0) + 1
    modelMisses.set(keyId, misses)
    // Two unusable models on one key means its catalogue drifted; stop
    // spending attempts and let another provider answer.
    if (misses >= 2) deadKeys.add(keyId)
  }

  // One key is one attempt. Counting per model instead let a single degraded
  // provider with many models eat the whole budget and return 503 while a
  // healthy provider sat unused.
  for (const cand of candidates) {
    if (upstreamTries >= MAX_ATTEMPTS) break
    if (deadKeys.has(cand.key.id)) continue
    const limits = await store.getLimits(cand.provider.id, cand.provider.limits)
    const budget = await store.reserve(cand.key.id, limits, reservedTokens, Date.now())
    if (!budget.ok) {
      // No budget now means no budget for this key's other models either.
      deadKeys.add(cand.key.id)
      attempts.push({ provider: cand.provider.id, model: cand.model, outcome: `skipped (${budget.reason})`, retryAt: budget.retryAt })
      earliest = Math.min(earliest, budget.retryAt)
      continue
    }
    const lease = budget.lease

    upstreamTries += 1
    let tried: TryResult
    try {
      tried = await attemptCandidate(cand, req, deps, estimated)
    } catch (err) {
      await store.settleFailure(lease).catch(() => {})
      await finish(null)
      throw err
    }

    // A 400 on our optional fields should not cost the user an answer: retry
    // the same provider once with the smallest possible body. That is a second
    // upstream call, so it buys a second request slot atomically before it
    // runs — otherwise two counted provider calls hide behind one reservation
    // and the key can be spent past its cap. When no slot is free the 400
    // stands and the retry is dropped. The retry's lease holds no tokens: the
    // original reservation already owns this request's token headroom, and
    // only one of the two calls can produce a completion.
    if (tried.kind === "fail" && tried.retryBody) {
      const retryBody = tried.retryBody
      const slot = await store.reserve(cand.key.id, limits, 0, Date.now()).catch(() => null)
      if (slot?.ok) {
        try {
          tried = await attemptCandidate(cand, req, deps, estimated, retryBody)
        } catch (err) {
          await store.settleFailure(lease).catch(() => {})
          await finish(null)
          throw err
        }
      } else if (slot) {
        // No retry ran, so there is nothing to settle; record why, and carry
        // the real reopening time so an exhausted 503 does not claim 30s when
        // the day is closed.
        attempts.push({ provider: cand.provider.id, model: cand.model, outcome: `skipped retry (${slot.reason})`, retryAt: slot.retryAt })
        earliest = Math.min(earliest, slot.retryAt)
      }
    }

    if (tried.kind === "fail") {
      // The call was attempted; the provider may have counted it.
      await store.settleFailure(lease).catch(() => {})
      if (tried.rate) await store.learnHeaderLimits(cand.provider.id, limits, tried.rate).catch(() => {})
      if (tried.status) await store.noteStatus(cand.key.id, tried.status).catch(() => {})
      attempts.push({ provider: cand.provider.id, model: cand.model, outcome: tried.outcome, retryAt: tried.retryAt })
      if (tried.retryAt) earliest = Math.min(earliest, tried.retryAt)
      try {
        if (tried.status === 401) {
          deadKeys.add(cand.key.id)
          await store.setKeyStatus(cand.key.id, "invalid", tried.outcome)
          await store.log("error", `${cand.provider.id} rejected a key`, { hint: cand.key.hint })
        } else if (tried.status === 403) {
          deadKeys.add(cand.key.id)
          await store.cooldown(cand.key.id, Date.now() + 10 * MINUTE, tried.outcome)
        } else if (tried.status === 429) {
          // Free tiers report quota per model ("exceeded your current quota for
          // this model"), so retire the model briefly instead of benching the
          // key: its other models stay usable. The budget preflight and the
          // learned limits still throttle the key itself when it is the wall.
          await store.markModelGone(cand.provider.id, cand.model, 60_000)
          const current = await store.getLimits(cand.provider.id, cand.provider.limits)
          const next = await store.tightenLimits(cand.provider.id, current, cand.provider.limits, 0.8)
          await store.log("warn", `${cand.provider.id} rate limited`, { model: cand.model, rpm: next.rpm, rpd: next.rpd })
        } else if (tried.status === 404) {
          await store.markModelGone(cand.provider.id, cand.model)
          noteModelMiss(cand.key.id)
        } else if (tried.status === 400) {
          // A malformed client body says nothing about the key or the model.
          // But when the provider says this model cannot serve chat, retire it
          // so it stops costing an attempt on every failover. A narrower
          // capability refusal (tools, JSON, context) is learned on the model
          // instead: it may still be the best answer for a plain turn.
          if (cannotServeChat(tried.outcome)) {
            // Six hours, not a miss: the model is wrong, not the key. Two of
            // these must never retire a key that has good models behind them.
            await store.markModelGone(cand.provider.id, cand.model)
          } else {
            const loss = capabilityFailure(tried.outcome, estimated)
            if (loss) await store.setModelCaps(cand.provider.id, cand.model, loss)
          }
        } else {
          // A model-level 5xx is routine on free tiers ("model overloaded"),
          // so give the same key one more model before retiring it. Two
          // failures in a row means the provider, not the model, is down.
          const failures = (keyFails.get(cand.key.id) ?? 0) + 1
          keyFails.set(cand.key.id, failures)
          if (failures >= 2) deadKeys.add(cand.key.id)
          await store.recordFail(cand.key.id)
        }
      } catch {
        /* state bookkeeping is best-effort */
      }
      continue
    }

    const settle = async (result: CanonicalResult, ms: number, ttfbMs: number) => {
      try {
        await store.touchKeyOk(cand.key.id)
        await store.recordOk(cand.key.id, ms, ttfbMs)
        if (tried.rate) await store.learnHeaderLimits(cand.provider.id, limits, tried.rate)
        await store.putStick(hash, cand.provider.id, cand.model)
      } catch {
        /* ignore */
      }
      await store.settle(lease, result.usage.input + result.usage.output).catch(() => {})
      await finish(result.usage)
    }

    const common = {
      "x-brain-provider": cand.provider.id,
      "x-brain-model": cand.model,
      "x-brain-attempts": String(upstreamTries),
      "cache-control": "no-store",
    }

    if (tried.kind === "json") {
      await settle(tried.result, tried.ms, tried.ttfb)
      await logOutcome({
        status: 200,
        model: cand.model,
        provider: cand.provider.id,
        attempts: upstreamTries,
        tokens: tried.result.usage.input + tried.result.usage.output,
        ms: tried.ms,
      })
      return new Response(JSON.stringify(jsonFor(req.dialect, tried.result)), {
        status: 200,
        headers: { "content-type": "application/json; charset=utf-8", ...common },
      })
    }

    const streamed = tried
    const result = newResult(cand.model)
    const providerId = cand.provider.id
    const model = cand.model
    const keyId = cand.key.id

    async function* source(): AsyncGenerator<Delta> {
      let broke = false
      try {
        for await (const raw of chain(streamed.first, streamed.rest)) {
          if (raw === "[DONE]") break
          let json
          try {
            json = JSON.parse(raw)
          } catch {
            continue
          }
          for (const d of applyChunk(result, json)) yield d
        }
        if (!result.usage.input) result.usage.input = estimated
        if (!result.usage.output) result.usage.output = estimateTokens(result.text)
        const finishReason = pickFinish(result)
        yield { type: "finish", reason: finishReason, usage: result.usage }
      } catch (err) {
        // A stream that dies mid-generation is a provider failure, not a win.
        broke = true
        throw err
      } finally {
        try {
          if (broke) {
            await store.recordFail(keyId)
          } else {
            await store.touchKeyOk(keyId)
            await store.recordOk(keyId, streamed.ms, streamed.ttfb)
            if (streamed.rate) await store.learnHeaderLimits(providerId, limits, streamed.rate)
            await store.putStick(hash, providerId, model)
          }
        } catch {
          /* ignore */
        }
        // A broken stream may already have been billed; charge at least the
        // prompt estimate instead of refunding tokens the provider counted.
        // The key window and the app window must agree on that number.
        const charged = result.usage.input + result.usage.output > 0 ? result.usage : { input: estimated, output: 0 }
        await store.settle(lease, charged.input + charged.output).catch(() => {})
        await finish(broke ? charged : result.usage)
        await logOutcome({
          status: broke ? 502 : 200,
          model,
          provider: providerId,
          attempts: upstreamTries,
          tokens: result.usage.input + result.usage.output,
          ms: Date.now() - started,
          stream: true,
        })
      }
    }

    return new Response(streamBody(req.dialect, model, source()), {
      status: 200,
      headers: { ...sseHeaders(), ...common },
    })
  }

  await finish(null)
  const hasKeys = (await store.listKeys().catch(() => [])).length > 0
  await logOutcome({ status: 503, attempts: attempts.length, hasKeys, waitMs: Number.isFinite(earliest) ? earliest - Date.now() : 30_000 })
  return exhausted(req.dialect, attempts, Number.isFinite(earliest) ? earliest - Date.now() : 30_000, hasKeys)
}

