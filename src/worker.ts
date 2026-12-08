/**
 * Cloudflare Workers deployment.
 *
 * Same router, same dialects, same ladder as the local binary. The only
 * differences are where state lives (D1) and where keys come from (Worker
 * secrets), which is exactly the seam the store and vault interfaces exist for.
 *
 *   bun x wrangler d1 create brain
 *   bun x wrangler d1 execute brain --file ./src/store/schema.sql --remote
 *   bun x wrangler secret put BRAIN_TOKEN
 *   bun x wrangler secret put BRAIN_KEYS      # [{"provider":"gemini","key":"..."}]
 *   bun x wrangler deploy
 */
import { createApp } from "./app"
import { seedClientTokens } from "./auth"
import { plainVault } from "./crypto/vault"
import { applyEnv } from "./env"
import { fingerprintAsync, hintOf } from "./keys/cred"
import { applyBaseOverrides, applyCustomProviders, providerById } from "./providers/catalog"
import { refreshStaleModels } from "./providers/refresh"
import { syncAllSeeds } from "./router/ladder"
import { d1Db, type D1DatabaseLike } from "./store/db-d1"
import { makeStore, type Store } from "./store/store"
import { resilientDb } from "./store/retry"

export interface Env {
  DB: D1DatabaseLike
  BRAIN_TOKEN?: string
  BRAIN_KEYS?: string
  BRAIN_TOKENS?: string
  BRAIN_DEBUG?: string
  /** `BRAIN_BASE_<PROVIDER>` overrides and any other Worker var. */
  [key: string]: unknown
}

type Booted = {
  store: Store
  app: ReturnType<typeof createApp>
  /** Runs behind the app: inference waits on it, /health and /models do not. */
  discovery: Promise<{ models: number; pending: number }>
}

type WorkerCtx = { waitUntil?: (work: Promise<unknown>) => void }

let booted: Booted | null = null
let booting: Promise<Booted> | null = null
let toppedUp = false
let nextTopUpAt = 0

async function seedKeys(store: Store, env: Env): Promise<void> {
  if (!env.BRAIN_KEYS) return
  let list: unknown
  try {
    list = JSON.parse(env.BRAIN_KEYS)
  } catch {
    throw new Error("BRAIN_KEYS is not valid JSON")
  }
  if (!Array.isArray(list)) throw new Error("BRAIN_KEYS must be a JSON array")

  const keep = new Set<string>()
  for (const raw of list) {
    const item = raw as Record<string, unknown>
    if (typeof item.provider !== "string" || typeof item.key !== "string") continue
    const provider = providerById(item.provider)
    if (!provider) continue
    const fp = await fingerprintAsync(item.key)
    keep.add(`${provider.id}:${fp}`)
    await store.ensureKey({
      id: `${provider.id}_${fp.slice(0, 10)}`,
      provider: provider.id,
      label: typeof item.label === "string" ? item.label : "worker secret",
      secret: `plain:${JSON.stringify({ key: item.key, account: item.account })}`,
      hint: hintOf(item.key),
      fingerprint: fp,
      status: "active",
      created_at: Date.now(),
      last_ok_at: 0,
      last_error: null,
      cooldown_until: 0,
    })
  }

  // Rotating (or removing) a key in BRAIN_KEYS must retire it here too, or the
  // old key stays in D1 and the ladder keeps spending it forever. A list that
  // produced nothing valid is treated as a typo, not an order to empty the pool.
  if (keep.size === 0) return
  for (const key of await store.listKeys()) {
    if (!keep.has(`${key.provider}:${key.fingerprint}`)) await store.removeKey(key.id)
  }
}

async function boot(env: Env): Promise<Booted> {
  applyEnv(env as unknown as Record<string, unknown>)
  applyBaseOverrides(env as unknown as Record<string, unknown>)
  // Worker-safe parser: the node:fs loader is never imported into the bundle.
  applyCustomProviders(typeof env.BRAIN_PROVIDERS === "string" ? env.BRAIN_PROVIDERS : undefined)
  // Retry read blips and turn any surviving storage failure into a 503 at the
  // HTTP layer, instead of a 500 that echoes the D1 driver's message.
  const store = await makeStore(resilientDb(d1Db(env.DB)))
  // No timer on Workers: reclaim old usage rows at most every six hours, and
  // only one cold isolate wins the claim. Awaited once per boot, not per request.
  await store.pruneIfDue().catch(() => {})
  await syncAllSeeds(store)
  await seedKeys(store, env)
  await seedClientTokens(store, env.BRAIN_TOKENS)
  // Workers have no `brain add`, so a cold deployment must discover models
  // itself or providers without seeds (OpenRouter) would have none at all.
  // At most two seconds of upstream waiting: providers are queried in parallel,
  // and a list that arrives is written even if the deadline passes.
  //
  // Discovery runs behind the app instead of before it: a cold `/health` or
  // `/models` answers in milliseconds, while an inference request waits for the
  // ladder it needs through the same ready gate as the local warm-up. The
  // promise never rejects, so the gate always settles.
  const discovery = refreshStaleModels(store, plainVault, { budgetMs: 2_000 }).catch(() => ({ models: 0, pending: 0 }))
  const app = createApp({
    store,
    vault: plainVault,
    token: env.BRAIN_TOKEN!,
    debug: env.BRAIN_DEBUG === "1",
    ready: discovery,
  })
  return { store, app, discovery }
}

export default {
  async fetch(request: Request, env: Env, ctx: unknown): Promise<Response> {
    if (!env.BRAIN_TOKEN || env.BRAIN_TOKEN.length < 16 || env.BRAIN_TOKEN === "sk-brain-local") {
      return new Response(
        JSON.stringify({
          error: {
            message:
              "BRAIN_TOKEN is missing or too weak for a public deployment. Set one with `wrangler secret put BRAIN_TOKEN` (32+ random characters).",
            type: "misconfigured",
          },
        }),
        { status: 500, headers: { "content-type": "application/json" } },
      )
    }
    try {
      applyEnv(env as unknown as Record<string, unknown>)
      if (!booted) {
        booting ??= boot(env)
        booted = await booting
      }
      const ready = booted
      const response = await ready.app.fetch(request, env as unknown as Record<string, unknown>, ctx as never)
      // Boot discovery is bounded, so a slow provider may have been cut. One
      // longer attempt runs in the background, after this response is built:
      // bounded on the first request, eventually complete for the isolate.
      if (!toppedUp && Date.now() >= nextTopUpAt) {
        toppedUp = true
        try {
          const topUp = ready.discovery
            .then((result) => (result.pending > 0 ? refreshStaleModels(ready.store, plainVault, { budgetMs: 5_000 }) : result))
            .then((result) => {
              toppedUp = false
              // Still incomplete? Do not hammer a stalled upstream on every
              // request; one more attempt a minute from now is enough.
              nextTopUpAt = result.pending > 0 ? Date.now() + 60_000 : 0
            })
            .catch(() => {
              toppedUp = false
              nextTopUpAt = Date.now() + 60_000
            })
          const workerCtx = ctx as WorkerCtx | undefined
          if (typeof workerCtx?.waitUntil === "function") workerCtx.waitUntil(topUp)
        } catch {
          // Background work must never turn a served request into a 500.
          toppedUp = false
        }
      }
      return response
    } catch (err) {
      booting = null
      return new Response(
        JSON.stringify({ error: { message: `brain failed to start: ${(err as Error).message}`, type: "server_error" } }),
        { status: 500, headers: { "content-type": "application/json" } },
      )
    }
  },
}
