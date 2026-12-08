import { createApp } from "../app"
import { BRAIN_HOME, DB_PATH, DEFAULT_HOST, DEFAULT_PORT, DEFAULT_TOKEN, VERSION, isLoopbackHost, originFor, resolveToken } from "../config"
import { CachedVault, createVault } from "../crypto/seal"
import { warmVault } from "../keys/pool"
import { refreshStaleModels } from "../providers/refresh"
import { ALIASES, PROVIDERS, providerById } from "../providers/catalog"
import { sqliteDb } from "../store/db-sqlite"
import { makeStore } from "../store/store"
import { syncAllSeeds } from "../router/ladder"
import { warmAliases, type WarmResult } from "../router/warmup"
import { clearServeInfo, tokenFingerprint, writeServeInfo } from "../serve-info"
import { paint } from "./format"

export type ServeOptions = {
  host?: string
  port?: number
  token?: string
  debug?: boolean
  /** false with --no-warm: do not spend a live call proving each alias head. */
  warm?: boolean
}

export async function serveCommand(opts: ServeOptions): Promise<void> {
  const host = opts.host ?? DEFAULT_HOST
  const port = opts.port ?? DEFAULT_PORT
  const token = opts.token ?? resolveToken()
  const loopback = isLoopbackHost(host)

  if (!loopback && token === DEFAULT_TOKEN) {
    throw new Error(
      `refusing to listen on ${host} with the default token. Set one first:\n  BRAIN_TOKEN=$(openssl rand -hex 24) brain serve --host ${host}\n` +
        "or pass --token <secret>. A public gateway with sk-brain-local is someone else's free API key.",
    )
  }

  const store = await makeStore(sqliteDb(DB_PATH))
  const vault = new CachedVault(createVault())
  await syncAllSeeds(store)
  await warmVault(store, vault)
  // The port opens now; the probe runs behind it. One gate per alias means a
  // standard call waits for the standard ladder — not for an embed probe or a
  // pro model answering 429 — and never longer than readyWaitMs; /health and
  // the banner never wait. Gates exist only when a probe does: with --no-warm
  // nothing would resolve them, and handing one to a request held its first
  // chat for the full ready budget (measured: 12 s).
  const aliasGates = opts.warm === false ? undefined : new Map<string, { promise: Promise<void>; resolve: () => void }>()
  if (aliasGates) {
    for (const alias of Object.keys(ALIASES)) {
      let resolve!: () => void
      const promise = new Promise<void>((r) => {
        resolve = r
      })
      aliasGates.set(alias, { promise, resolve })
    }
  }
  const settleAlias = (alias: string) => aliasGates?.get(alias)?.resolve()

  // Discovery and probing are independent: seeds are enough to prove a head,
  // so waiting any part of the discovery budget before the first probe only
  // delays the first real answer. Start both together; discovery fills the
  // catalogue in the background while warm-up spends seed requests.
  const discovery = refreshStaleModels(store, vault, { budgetMs: 2500 }).catch(() => undefined)
  const warming =
    opts.warm === false
      ? undefined
      : (async () => {
          try {
            return await warmAliases({ store, vault, onAliasDone: settleAlias })
          } finally {
            // A pass that dies must not leave a request waiting on a gate.
            if (aliasGates) for (const gate of aliasGates.values()) gate.resolve()
          }
        })()
  // --no-warm means "do not probe", not "do not discover".
  if (!warming) void discovery

  const origin = originFor(host, port)
  const app = createApp({
    store,
    vault,
    token,
    debug: opts.debug,
    origin,
    ready: warming,
    // No probe, no gate; see the aliasGates note above.
    readyFor: warming && aliasGates ? (alias: string) => aliasGates.get(alias)?.promise : undefined,
  })

  let server
  try {
    server = Bun.serve({
      hostname: host,
      port,
      idleTimeout: 255,
      fetch: (request) => app.fetch(request),
      error(err) {
        return new Response(JSON.stringify({ error: { message: err.message, type: "server_error" } }), { status: 500 })
      },
    })
  } catch (err) {
    const message = (err as Error).message
    if (/EADDRINUSE|address already in use/i.test(message)) {
      throw new Error(`port ${port} is already in use. Something else is listening — try --port ${port + 1}.`)
    }
    throw err
  }

  // The effective token may come from --token or BRAIN_TOKEN. Record both as
  // custom so a tokenless restart refuses instead of silently reverting to
  // sk-brain-local after the operator's environment is gone.
  writeServeInfo({
    url: origin,
    port,
    pid: process.pid,
    customToken: token !== DEFAULT_TOKEN,
    tokenHash: tokenFingerprint(token),
    warm: opts.warm !== false,
    debug: Boolean(opts.debug),
  })

  const keys = await store.listKeys()
  const byProvider = new Map<string, number>()
  for (const key of keys) if (key.status === "active") byProvider.set(key.provider, (byProvider.get(key.provider) ?? 0) + 1)
  const pool = [...byProvider.entries()]
    .map(([id, n]) => `${providerById(id)?.name ?? id} x${n}`)
    .join(", ")

  const shown = loopback ? token : `${token.slice(0, 6)}… (BRAIN_TOKEN)`

  console.log(
    [
      "",
      `${paint.bold("brain")} ${paint.dim(VERSION)}`,
      `  listen   ${paint.cyan(origin)}`,
      `  token    ${shown}`,
      `  store    ${DB_PATH.replace(BRAIN_HOME, "~/.brain")}`,
      `  pool     ${pool || paint.yellow("empty")}`,
      `  warm     ${warming ? paint.dim("probing in the background (first request waits)") : paint.dim("skipped (--no-warm)")}`,
      ...(runningUnderBunCli()
        ? [`  memory   ${paint.dim("this process is the Bun CLI (~100 MB); dist/brain.exe serve runs the same code at ~30 MB")}`]
        : []),
      "",
      `  OpenAI-compatible   base_url  ${origin}/v1`,
      `  Anthropic           base_url  ${origin}`,
      `  Responses           base_url  ${origin}/v1`,
      "",
      keys.length ? `  sync an app   ${paint.dim("brain point codefield")}` : `  add a key     ${paint.dim("brain scan")}  or  ${paint.dim("brain add gemini")}`,
      `  inspect       ${paint.dim("brain status")}`,
      "",
    ].join("\n"),
  )

  if (warming) {
    void warming
      .then((w) => console.log(`  warm     ${warmLine(w)}`))
      .catch(() => {})
  }

  if (!keys.length) {
    console.log(
      paint.yellow(
        `No keys in the pool yet. The gateway is up, but every request will answer 503 until you add one.\n` +
          `Free options: ${PROVIDERS.filter((p) => p.kind === "free").map((p) => p.name).join(", ")}\n`,
      ),
    )
  }

  const prune = setInterval(() => void store.prune().catch(() => {}), 10 * 60_000)
  const shutdown = () => {
    clearInterval(prune)
    clearServeInfo(process.pid)
    void server.stop()
    process.exit(0)
  }
  process.on("SIGINT", shutdown)
  process.on("SIGTERM", shutdown)

  await new Promise(() => {})
}

/**
 * The compiled build is the lean daemon: the Bun CLI keeps its transpiler,
 * bundler and installer resident (~70 MB measured) and the binary does not.
 * Detect it so the banner can say where the memory went instead of leaving a
 * 100 MB process unexplained.
 */
function runningUnderBunCli(): boolean {
  const exe = process.execPath.replace(/\\/g, "/")
  const name = exe.slice(exe.lastIndexOf("/") + 1)
  return /^bun(\.exe)?$/i.test(name)
}

function warmLine(w: WarmResult): string {
  if (w.error) return paint.yellow(`failed: ${w.error}`)
  const live = w.aliases - w.idle
  const parts = [`${w.verified}/${live} heads verified`, `${w.checked} call${w.checked === 1 ? "" : "s"}`]
  if (w.retired.length) parts.push(`retired ${w.retired.map((id) => id.slice(id.indexOf("/") + 1)).join(", ")}`)
  if (w.rateLimited) parts.push(`${w.rateLimited} rate limited`)
  if (w.overBudget) parts.push(`${w.overBudget} over budget`)
  return `${parts.join(paint.dim(" · "))}  ${paint.dim(`${(w.ms / 1000).toFixed(1)}s`)}`
}
