import { Hono } from "hono"
import { bodyLimit } from "hono/body-limit"
import { cors } from "hono/cors"
import type { Vault } from "./crypto/vault"
import { ALIASES, PROVIDERS, customAlias, customAliasNames, normalizeModel, providerById } from "./providers/catalog"
import { capacityReport } from "./capacity"
import { parseInbound } from "./relay/parse"
import { errorBody } from "./relay/emit"
import { runChat, runEmbeddings, type RunDeps } from "./router/run"
import { captureResponse, cacheKey, idemKey, replayResponse, IDEM_TTL } from "./router/replay"
import { countRequestTokens } from "./router/count"
import { runTranscription } from "./router/audio"
import { beginApp, finishApp } from "./router/app-budget"
import type { Store } from "./store/store"
import { envNumber, envVar } from "./env"
import { allowsModel, allowsRequestModel, resolveAuth, type Auth } from "./auth"
import { StorageUnavailableError } from "./store/retry"
import { VERSION } from "./version"

export type AppDeps = {
  store: Store
  vault: Vault
  token: string
  debug?: boolean
  /** Human-facing origin, used by the index page only. */
  origin?: string
  /** Finish of the startup probe. Inference requests wait on it, briefly. */
  ready?: Promise<unknown>
  /** Finish of one alias's probe, so a call waits only for the ladder it uses. */
  readyFor?: (alias: string) => Promise<unknown> | undefined
  /** Override the request body cap (bytes); tests use a small one. */
  maxBody?: number
}

type Variables = { requestId: string; auth: Auth }

type BrainApp = Hono<{ Variables: Variables }>

/** One place to decide which wire shape an error should use. */
function dialectOf(path: string): "openai" | "anthropic" | "responses" {
  if (path.startsWith("/v1/messages")) return "anthropic"
  if (path.startsWith("/v1/responses")) return "responses"
  return "openai"
}

/**
 * The startup probe runs behind the open port. Only the calls that choose a
 * model wait on it, and only until it settles or the cap passes; /health and
 * the model list never wait. After the probe finishes this is a no-op.
 */
export function readyGate(ready: Promise<unknown> | undefined, waitMs: number): () => Promise<void> {
  if (!ready) return async () => {}
  // Settle the rejection here, not only when a request happens to await it:
  // an exported helper must not leak an unhandled rejection if nobody calls it.
  const settled = ready.then(
    () => undefined,
    () => undefined,
  )
  let shared: Promise<void> | undefined
  return () => {
    if (!shared) {
      shared = Promise.race([
        settled,
        new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, Math.max(0, waitMs))
          ;(timer as { unref?: () => void }).unref?.()
        }),
      ])
    }
    return shared
  }
}

function presentedToken(req: Request): string | null {
  const auth = req.headers.get("authorization")
  if (auth) {
    const match = /^Bearer\s+(.+)$/i.exec(auth.trim())
    if (match) return match[1].trim()
    return auth.trim()
  }
  const apiKey = req.headers.get("x-api-key")
  if (apiKey) return apiKey.trim()
  const url = new URL(req.url)
  return url.searchParams.get("api_key") ?? url.searchParams.get("key")
}

/** Apps identify themselves so per-app budgets and status stay readable. */
export function inferApp(req: Request): string {
  const explicit = req.headers.get("x-brain-app")
  if (explicit) return explicit.slice(0, 64)
  const ua = (req.headers.get("user-agent") ?? "").toLowerCase()
  if (ua.includes("claude-cli") || ua.includes("anthropic")) return "claude-code"
  if (ua.includes("codex")) return "codex"
  if (ua.includes("cursor")) return "cursor"
  if (ua.includes("continue")) return "continue"
  if (ua.includes("aider")) return "aider"
  if (ua.includes("open-webui") || ua.includes("openwebui")) return "open-webui"
  if (ua.includes("zed")) return "zed"
  if (ua.includes("python") || ua.includes("openai-python")) return "python"
  if (ua.includes("node") || ua.includes("undici") || ua.includes("axios")) return "node"
  if (ua.includes("bun")) return "bun"
  return "unlabelled"
}

// Lazy on purpose: workerd freezes Date.now() during module evaluation, so a
// top-level timestamp reads as 0 and uptime becomes epoch seconds.
let bootedAt = 0
function uptimeSeconds(): number {
  const now = Date.now()
  if (!bootedAt) bootedAt = now
  return Math.max(0, Math.round((now - bootedAt) / 1000))
}

/**
 * Longest an inference request waits for the startup probe. Twelve seconds
 * covers a slow free tier's round; 0 makes early requests go at once.
 */
function readyWaitMs(): number {
  const raw = envVar("BRAIN_WARM_WAIT_MS")
  if (raw === undefined || raw.trim() === "") return 12_000
  const value = Number(raw)
  return Number.isFinite(value) && value >= 0 ? value : 12_000
}

/**
 * Which alias a request will actually resolve to, from an already parsed body.
 * A provider pin or `provider/model` bypasses the ladders, so it waits on
 * nothing; an unknown bare id falls back to standard, exactly as the router.
 */
function gateAlias(model: string | undefined): string | undefined {
  const requested = normalizeModel(model)
  if (ALIASES[requested]) return requested
  if (providerById(requested) || requested.includes("/")) return undefined
  return "brain/standard"
}

/** The client hung up before we answered; nothing was charged. */
const gone = () => new Response(null, { status: 499 })

export function createApp(deps: AppDeps): BrainApp {
  const app: BrainApp = new Hono<{ Variables: Variables }>()
  const gates = new Map<string, () => Promise<void>>()
  const waitFor = async (model: unknown): Promise<void> => {
    const alias = gateAlias(typeof model === "string" ? model : undefined)
    if (!alias) return
    let gate = gates.get(alias)
    if (!gate) {
      gate = readyGate(deps.readyFor ? deps.readyFor(alias) : deps.ready, readyWaitMs())
      gates.set(alias, gate)
    }
    await gate()
  }

  // Header auth means no ambient credential, so `*` is safe by default. A
  // browser-facing deployment can still pin an explicit origin list; a
  // wildcard response to an arbitrary Origin is what lets a hostile page read
  // a local gateway's responses if it ever gains the token.
  const allowedOrigins = (envVar("BRAIN_CORS_ORIGINS") ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)

  app.use(
    "*",
    cors({
      origin: allowedOrigins.length ? allowedOrigins : "*",
      allowMethods: ["GET", "POST", "OPTIONS"],
      allowHeaders: ["authorization", "content-type", "x-api-key", "x-brain-app", "x-brain-request-id", "x-brain-cache", "idempotency-key", "x-idempotency-key", "anthropic-version", "anthropic-beta", "openai-beta"],
      exposeHeaders: ["x-brain-provider", "x-brain-model", "x-brain-attempts", "x-brain-request-id", "x-brain-idempotent", "x-brain-cache", "x-brain-replay", "retry-after"],
      maxAge: 86_400,
    }),
  )

  // Every API response carries a correlation id, including a 401, so a user can
  // quote one line from a client error and the hosted log can be searched.
  app.use("/v1/*", async (c, next) => {
    const presented = (c.req.header("x-brain-request-id") ?? "").trim().slice(0, 64)
    const id = presented || crypto.randomUUID()
    c.set("requestId", id)
    await next()
    c.header("x-brain-request-id", id)
  })

  app.get("/health", (c) => c.json({ ok: true, service: "brain", version: VERSION, uptime: uptimeSeconds() }))

  app.get("/", (c) => {
    const origin = deps.origin ?? new URL(c.req.url).origin
    return c.json({
      service: "brain",
      version: VERSION,
      endpoints: {
        openai: `${origin}/v1`,
        anthropic: origin,
        responses: `${origin}/v1`,
        models: `${origin}/v1/models`,
        usage: `${origin}/v1/usage`,
        stats: `${origin}/v1/stats`,
        logs: `${origin}/v1/logs`,
        audio: `${origin}/v1/audio/transcriptions`,
        health: `${origin}/health`,
      },
      aliases: [...Object.keys(ALIASES), ...customAliasNames()],
      auth: "Authorization: Bearer <token>  ·  x-api-key: <token>",
    })
  })

  app.use("/v1/*", async (c, next) => {
    if (c.req.method === "OPTIONS") return next()
    const presented = presentedToken(c.req.raw)
    const auth = presented ? await resolveAuth(deps.store, presented, deps.token) : null
    if (!auth) {
      return c.json(errorBody(dialectOf(c.req.path), "missing or wrong bearer token — use the token printed by `brain serve`", "unauthorized"), 401)
    }
    c.set("auth", auth)
    return next()
  })

  // Reject an oversized body before it is parsed, estimated or forwarded. The
  // limit is generous enough for a base64 image turn; `BRAIN_MAX_BODY` raises it.
  const maxBody = deps.maxBody && deps.maxBody > 0 ? deps.maxBody : envNumber("BRAIN_MAX_BODY", 12 * 1024 * 1024, 1024)
  app.use(
    "/v1/*",
    bodyLimit({
      maxSize: maxBody,
      onError: (c) => {
        return c.json(
          errorBody(dialectOf(c.req.path), `request body is larger than ${maxBody} bytes (raise it with BRAIN_MAX_BODY)`, "payload_too_large"),
          413,
        )
      },
    }),
  )

  app.get("/v1/models", async (c) => {
    const now = Math.floor(Date.now() / 1000)
    const auth = c.get("auth")
    const visible = (id: string) => allowsRequestModel(auth.models, id)
    const data: Record<string, unknown>[] = Object.keys(ALIASES).filter(visible).map((id) => ({
      id,
      object: "model",
      created: now,
      owned_by: "brain",
      description: ALIASES[id].note,
    }))
    const rows = await deps.store.allModels()
    const seen = new Set<string>()
    for (const row of rows) {
      if (seen.has(row.id) || row.gone_until > Date.now()) continue
      if (!visible(row.id) && !visible(`${row.provider}/${row.id}`)) continue
      seen.add(row.id)
      data.push({ id: row.id, object: "model", created: now, owned_by: row.provider })
    }
    for (const p of PROVIDERS) {
      if (!visible(p.id) && !visible(`${p.id}/model`)) continue
      data.push({ id: p.id, object: "model", created: now, owned_by: "brain", description: `route to ${p.name} only` })
    }
    for (const id of customAliasNames()) {
      if (!visible(id)) continue
      data.push({ id, object: "model", created: now, owned_by: "brain", description: `custom alias -> ${customAlias(id)}` })
    }
    return c.json({ object: "list", data })
  })

  // Hosted deployments have no `brain status`; this is the same view, behind
  // the same token, with no key material in it. It describes the whole pool,
  // so a scoped client token must not read it.
  app.get("/v1/usage", async (c) => {
    if (!c.get("auth").admin) return c.json(errorBody("openai", "this view needs an admin token", "forbidden"), 403)
    return c.json({ object: "usage", ...(await capacityReport(deps.store)) })
  })

  // Operational detail that /v1/usage deliberately leaves out: per-key health,
  // refusals and time-to-first-token. Admin only; no secret or full key id.
  app.get("/v1/stats", async (c) => {
    const auth = c.get("auth")
    if (!auth.admin) return c.json(errorBody("openai", "this view needs an admin token", "forbidden"), 403)
    const now = Date.now()
    const [keys, stats] = await Promise.all([deps.store.listKeys(), deps.store.stats()])
    const rows = await Promise.all(
      keys.map(async (key) => {
        const provider = providerById(key.provider)
        const limits = await deps.store.getLimits(key.provider, provider?.limits ?? { rpm: 0, rpd: 0, tpd: 0 })
        const [minute, day] = await Promise.all([
          deps.store.readUsage(key.id, "1m", Math.floor(now / 60_000)),
          deps.store.readUsage(key.id, "1d", Math.floor(now / 86_400_000)),
        ])
        const stat = stats.get(key.id)
        return {
          provider: key.provider,
          hint: key.hint,
          status: key.status,
          rpmLeft: Math.max(0, limits.rpm - minute.req),
          rpdLeft: Math.max(0, limits.rpd - day.req),
          tpdLeft: Math.max(0, limits.tpd - day.tok),
          ok: stat?.ok ?? 0,
          fail: stat?.fail ?? 0,
          rate429: stat?.n429 ?? 0,
          auth401: stat?.n401 ?? 0,
          ewmaMs: Math.round(stat?.ewma_ms ?? 0),
          ttfbMs: Math.round(stat?.ttfb_ms ?? 0),
        }
      }),
    )
    const providers = new Map<string, { provider: string; keys: number; active: number; ok: number; fail: number; rate429: number; auth401: number; ewmaMs: number; ttfbMs: number; rpmLeft: number; rpdLeft: number }>()
    for (const row of rows) {
      const entry = providers.get(row.provider) ?? { provider: row.provider, keys: 0, active: 0, ok: 0, fail: 0, rate429: 0, auth401: 0, ewmaMs: 0, ttfbMs: 0, rpmLeft: 0, rpdLeft: 0 }
      entry.keys += 1
      if (row.status === "active") entry.active += 1
      entry.ok += row.ok
      entry.fail += row.fail
      entry.rate429 += row.rate429
      entry.auth401 += row.auth401
      entry.ewmaMs = Math.max(entry.ewmaMs, row.ewmaMs)
      entry.ttfbMs = Math.max(entry.ttfbMs, row.ttfbMs)
      entry.rpmLeft += row.rpmLeft
      entry.rpdLeft += row.rpdLeft
      providers.set(row.provider, entry)
    }
    return c.json({ object: "stats", generatedAt: new Date(now).toISOString(), keys: rows, providers: [...providers.values()] })
  })

  // The hosted debug log: newest events first, same token as the pool. It
  // explains a bad request without exposing a key (only hints ever reach it).
  app.get("/v1/logs", async (c) => {
    if (!c.get("auth").admin) return c.json(errorBody("openai", "this view needs an admin token", "forbidden"), 403)
    const raw = Number(c.req.query("limit") ?? 50)
    const limit = Number.isFinite(raw) ? Math.max(1, Math.min(200, Math.floor(raw))) : 50
    const rows = await deps.store.recentEvents(limit)
    return c.json({
      object: "list",
      data: rows.map((row) => {
        let data: unknown = null
        if (row.data) {
          try {
            data = JSON.parse(row.data)
          } catch {
            data = row.data
          }
        }
        return { at: new Date(row.at).toISOString(), level: row.level, msg: row.msg, data }
      }),
    })
  })

  app.get("/v1/models/:id", async (c) => {
    const id = decodeURIComponent(c.req.param("id"))
    const auth = c.get("auth")
    if (!allowsRequestModel(auth.models, id)) {
      const provider = providerById(id)
      if (!provider || !allowsModel(auth.models, `${provider.id}/model`)) {
        return c.json({ error: { message: `no such model: ${id}`, type: "not_found" } }, 404)
      }
    }
    if (ALIASES[id]) {
      return c.json({ id, object: "model", created: Math.floor(Date.now() / 1000), owned_by: "brain", description: ALIASES[id].note })
    }
    if (customAlias(id)) {
      return c.json({ id, object: "model", created: Math.floor(Date.now() / 1000), owned_by: "brain", description: `custom alias -> ${customAlias(id)}` })
    }
    const provider = providerById(id)
    if (provider) return c.json({ id, object: "model", created: Math.floor(Date.now() / 1000), owned_by: "brain", description: `route to ${provider.name}` })
    return c.json({ error: { message: `no such model: ${id}`, type: "not_found" } }, 404)
  })

  /** Idempotency and the opt-in cache share one wrapper around a chat call. */
  const replayable = async (
    req: Request,
    auth: Auth,
    body: Record<string, any>,
    dialect: "openai" | "anthropic" | "responses",
    run: () => Promise<Response>,
  ): Promise<Response> => {
    const app = auth.label ?? inferApp(req)
    const stream = body.stream === true
    // Policy is authoritative before a stored answer is considered. Otherwise
    // a token narrowed to brain/fast could still replay a cached brain/best
    // response, and a cache hit would skip the per-client request cap.
    const requested = typeof body.model === "string" ? body.model : ""
    if (!allowsRequestModel(auth.models, requested) && !allowsModel(auth.models, normalizeModel(requested))) {
      return new Response(JSON.stringify(errorBody(dialect, `this token may not use "${requested}"`, "forbidden")), {
        status: 403,
        headers: { "content-type": "application/json; charset=utf-8" },
      })
    }
    const countReplay = async (): Promise<Response | null> => {
      const start = await beginApp(deps.store, app, dialect, 0)
      if (start.denied) return start.denied
      await finishApp(deps.store, app, start.lease, null)
      return null
    }
    const header = (req.headers.get("idempotency-key") ?? req.headers.get("x-idempotency-key") ?? "").trim()
    let idem: string | null = null
    if (header && !stream) {
      // Distinct payloads under one key must not return the other's answer.
      idem = await idemKey(auth.id, app, dialect, `${header}\u0000${JSON.stringify(body)}`)
      const state = await deps.store.beginIdempotent(idem, IDEM_TTL)
      if (state.state === "done") {
        const denied = await countReplay()
        return denied ?? replayResponse(state.body, state.code, "idempotent")
      }
      if (state.state === "pending") {
        const denied = await countReplay()
        if (denied) return denied
        return new Response(
          JSON.stringify(errorBody(dialect, "a request with this Idempotency-Key is still in flight", "conflict")),
          { status: 409, headers: { "content-type": "application/json; charset=utf-8", "retry-after": "1" } },
        )
      }
    }
    let cache: string | null = null
    if (!stream && /^(1|true)$/i.test(req.headers.get("x-brain-cache") ?? "")) {
      cache = await cacheKey(auth.id, app, dialect, JSON.stringify(body))
      const hit = await deps.store.cacheGet(cache)
      if (hit !== null) {
        const denied = await countReplay()
        return denied ?? replayResponse(hit, 200, "cache")
      }
    }
    try {
      const res = await run()
      await captureResponse(deps.store, res, idem, cache)
      return res
    } catch (err) {
      if (idem) await deps.store.dropIdempotent(idem).catch(() => {})
      throw err
    }
  }

  app.post("/v1/chat/completions", async (c) => {
    const body = await readJson(c.req.raw)
    if (!body) return c.json(errorBody("openai", "request body must be JSON"), 400)
    await waitFor(body.model)
    if (c.req.raw.signal.aborted) return gone()
    return replayable(c.req.raw, c.get("auth"), body, "openai", () =>
      runChat(parseInbound("openai", body), runDeps(deps, c.req.raw, c.get("requestId"), c.get("auth"))),
    )
  })

  app.post("/v1/messages", async (c) => {
    const body = await readJson(c.req.raw)
    if (!body) return c.json(errorBody("anthropic", "request body must be JSON"), 400)
    if (!Number(body.max_tokens)) body.max_tokens = 4096
    await waitFor(body.model)
    if (c.req.raw.signal.aborted) return gone()
    return replayable(c.req.raw, c.get("auth"), body, "anthropic", () =>
      runChat(parseInbound("anthropic", body), runDeps(deps, c.req.raw, c.get("requestId"), c.get("auth"))),
    )
  })

  // Claude Code asks for a token count before it sends a large turn. Ask the
  // model that will answer (Gemini exposes a counter); otherwise estimate.
  // This still spends one request: enforce the same token allowlist and app
  // budget as a chat before touching a provider.
  app.post("/v1/messages/count_tokens", async (c) => {
    const body = await readJson(c.req.raw)
    if (!body) return c.json(errorBody("anthropic", "request body must be JSON"), 400)
    const auth = c.get("auth")
    const req = parseInbound("anthropic", body)
    if (!allowsRequestModel(auth.models, req.model)) {
      return c.json(errorBody("anthropic", `this token may not use "${req.model}"`, "forbidden"), 403)
    }
    const app = auth.label ?? inferApp(c.req.raw)
    const start = await beginApp(deps.store, app, "anthropic", 0)
    if (start.denied) return start.denied
    try {
      const counted = await countRequestTokens(deps.store, deps.vault, req)
      c.header("x-brain-count", counted.source)
      return c.json({ input_tokens: counted.tokens })
    } finally {
      await finishApp(deps.store, app, start.lease, { input: 0, output: 0 })
    }
  })

  app.post("/v1/responses", async (c) => {
    const body = await readJson(c.req.raw)
    if (!body) return c.json(errorBody("responses", "request body must be JSON"), 400)
    await waitFor(body.model)
    if (c.req.raw.signal.aborted) return gone()
    return replayable(c.req.raw, c.get("auth"), body, "responses", () =>
      runChat(parseInbound("responses", body), runDeps(deps, c.req.raw, c.get("requestId"), c.get("auth"))),
    )
  })

  app.post("/v1/embeddings", async (c) => {
    const body = await readJson(c.req.raw)
    if (!body) return c.json(errorBody("openai", "request body must be JSON"), 400)
    await waitFor(body.model ?? "brain/embed")
    if (c.req.raw.signal.aborted) return gone()
    return runEmbeddings(body, runDeps(deps, c.req.raw, c.get("requestId"), c.get("auth")))
  })

  // OpenAI-compatible transcription. Multipart is parsed by the platform, then
  // forwarded unchanged except for auth and the resolved model.
  app.post("/v1/audio/transcriptions", async (c) => {
    let form: FormData
    try {
      form = await c.req.raw.formData()
    } catch {
      return c.json(errorBody("openai", "request body must be multipart/form-data with a `file` field"), 400)
    }
    if (c.req.raw.signal.aborted) return gone()
    return runTranscription(form, runDeps(deps, c.req.raw, c.get("requestId"), c.get("auth")))
  })

  app.notFound((c) =>
    c.json(
      {
        error: {
          message: `no route ${c.req.method} ${c.req.path}. Use /v1/chat/completions, /v1/messages, /v1/responses, /v1/embeddings or /v1/models.`,
          type: "not_found",
        },
      },
      404,
    ),
  )

  app.onError((err, c) => {
    // A storage outage is not an internal bug: it has a retryable status and
    // must not echo the driver's message to a client. Everything else is
    // logged locally and answered with a generic 500; the request id is the
    // handle for finding the detail.
    if (err instanceof StorageUnavailableError) {
      c.header("retry-after", "5")
      return c.json(errorBody(dialectOf(c.req.path), "storage temporarily unavailable; retry shortly", "storage_unavailable"), 503)
    }
    const message = err instanceof Error ? err.stack ?? err.message : String(err)
    console.error(`[brain] unhandled ${c.req.method} ${c.req.path}: ${message}`)
    return c.json(errorBody(dialectOf(c.req.path), "internal gateway error", "server_error"), 500)
  })

  return app
}

function runDeps(deps: AppDeps, req: Request, requestId: string | undefined, auth: Auth): RunDeps {
  return {
    store: deps.store,
    vault: deps.vault,
    // A client token owns its label; the header is only a fallback for the
    // master credential, where one operator may run several apps.
    app: auth.label ?? inferApp(req),
    models: auth.models,
    signal: req.signal,
    debug: deps.debug,
    requestId,
  }
}

async function readJson(req: Request): Promise<Record<string, any> | null> {
  try {
    const value = await req.json()
    return value && typeof value === "object" ? (value as Record<string, any>) : null
  } catch {
    return null
  }
}
