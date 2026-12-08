import { BRAIN_HOME, DB_PATH, DEFAULT_HOST, DEFAULT_PORT, originFor, resolveToken } from "../config"
import { capacityReport } from "../capacity"
import { CachedVault, createVault } from "../crypto/seal"
import { warmVault } from "../keys/pool"
import { ALIASES, providerById, providerOrder } from "../providers/catalog"
import { resolveChoices, syncAllSeeds } from "../router/ladder"
import { readServeInfo, verifiedServe } from "../serve-info"
import { sqliteDb } from "../store/db-sqlite"
import { dayBucket, minuteBucket, makeStore, type KeyRow } from "../store/store"
import { VERSION } from "../version"
import { humanAgo, humanCount, humanIn, paint, statusDot, table } from "./format"

export type StatusOptions = { json?: boolean; events?: boolean; showToken?: boolean }

/** Event data is stored as JSON; show `key=value · key=value` instead of a cut raw blob. */
function brief(data: string | null): string {
  if (!data) return ""
  try {
    const parsed = JSON.parse(data) as Record<string, unknown>
    return Object.entries(parsed)
      .map(([key, value]) => `${key}=${Array.isArray(value) ? value.join(",") : String(value)}`)
      .join(" · ")
  } catch {
    return data
  }
}

async function gatewayRunning(base: string): Promise<boolean> {
  try {
    const res = await fetch(`${base}/health`, { signal: AbortSignal.timeout(500) })
    if (!res.ok) return false
    const body = (await res.json()) as { service?: string }
    return body.service === "brain"
  } catch {
    return false
  }
}

export async function statusCommand(opts: StatusOptions): Promise<void> {
  const store = await makeStore(sqliteDb(DB_PATH))
  await syncAllSeeds(store)
  const vault = new CachedVault(createVault())
  await warmVault(store, vault)

  const keys = await store.listKeys()
  const stats = await store.stats()
  const now = Date.now()
  // `brain serve` records the address it actually bound (a custom --port is
  // common). Trust it only when a brain answers there; a live pid alone can be
  // a recycled one, and a recorded-but-quiet address is still worth showing.
  const live = await verifiedServe()
  const recorded = readServeInfo()
  const base = live?.url ?? recorded?.url ?? originFor(DEFAULT_HOST, DEFAULT_PORT)
  const running = live ? true : recorded ? false : await gatewayRunning(base)
  const token = resolveToken()

  type Agg = { active: number; total: number; req1m: number; req1d: number; tok1d: number; latency: number; cooling: number }
  const agg = new Map<string, Agg>()

  for (const key of keys) {
    const a = agg.get(key.provider) ?? { active: 0, total: 0, req1m: 0, req1d: 0, tok1d: 0, latency: 0, cooling: 0 }
    a.total += 1
    if (key.status === "active") a.active += 1
    if (key.cooldown_until > now) a.cooling += 1
    const m = await store.readUsage(key.id, "1m", minuteBucket(now))
    const d = await store.readUsage(key.id, "1d", dayBucket(now))
    a.req1m += m.req
    a.req1d += d.req
    a.tok1d += d.tok
    const stat = stats.get(key.id)
    if (stat?.ewma_ms) a.latency = Math.max(a.latency, stat.ewma_ms)
    agg.set(key.provider, a)
  }

  const aliases: Record<string, string[]> = {}
  for (const alias of Object.keys(ALIASES)) {
    const choices = await resolveChoices(store, alias, {})
    aliases[alias] = choices.slice(0, 4).map((c) => `${c.provider.id}/${c.model}${agg.get(c.provider.id)?.active ? "" : paint.dim(" (no key)")}`)
  }
  const capacity = await capacityReport(store, now)

  if (opts.json) {
    console.log(
      JSON.stringify(
        {
          version: VERSION,
          home: BRAIN_HOME,
          database: DB_PATH,
          listen: base,
          running,
          token: opts.showToken ? token : `${token.slice(0, 8)}…`,
          providers: providerOrder()
            .map((id) => providerById(id)!)
            .map((p) => ({
              id: p.id,
              name: p.name,
              keys: agg.get(p.id)?.active ?? 0,
              stored: agg.get(p.id)?.total ?? 0,
              requestsLastMinute: agg.get(p.id)?.req1m ?? 0,
              requestsToday: agg.get(p.id)?.req1d ?? 0,
              tokensToday: agg.get(p.id)?.tok1d ?? 0,
              limits: p.limits,
              signup: p.signup,
            })),
          keys: keys.map((k) => ({
            id: k.id,
            provider: k.provider,
            hint: k.hint,
            status: k.status,
            cooldownUntil: k.cooldown_until,
            lastOk: k.last_ok_at,
            lastError: k.last_error,
          })),
          aliases,
          capacity,
          events: (await store.recentEvents(opts.events ? 30 : 8)).map((e) => ({ ...e, at: new Date(e.at).toISOString() })),
        },
        null,
        2,
      ),
    )
    return
  }

  console.log("")
  console.log(`${paint.bold("brain")} ${paint.dim(VERSION)}   ${running ? paint.green("gateway running") : paint.yellow("gateway not running")}`)
  console.log(`  listen  ${paint.cyan(base)}${running ? "" : paint.dim("   start it with: brain serve")}`)
  console.log(`  token   ${opts.showToken ? token : `${token.slice(0, 8)}…${paint.dim("  (--show-token to print)")}`}`)
  console.log(`  home    ${BRAIN_HOME}`)

  const rows: string[][] = []
  for (const id of providerOrder()) {
    const p = providerById(id)!
    const a = agg.get(id)
    const state = !a || !a.total ? "off" : a.cooling && !a.active ? "warn" : a.active ? "ok" : "bad"
    const dot = a && a.total ? statusDot(state as "ok" | "warn" | "bad" | "off") : paint.dim("missing")
    rows.push([
      p.id,
      String(a?.active ?? 0),
      dot,
      a ? `${a.req1m}/${p.limits.rpm}` : "-",
      a ? `${a.req1d}/${humanCount(p.limits.rpd)}` : "-",
      a ? `${humanCount(a.tok1d)}/${humanCount(p.limits.tpd)}` : "-",
      a?.latency ? `${Math.round(a.latency)}ms` : "-",
    ])
  }
  console.log(`\n${paint.bold("pool")}\n${table(["provider", "keys", "state", "1m", "1d", "tokens/day", "latency"], rows)}`)
  console.log(
    `\n${paint.bold("headroom")}  ${humanCount(capacity.requestsLeft)} requests · ${humanCount(capacity.tokensLeft)} tokens left today` +
      (capacity.usableKeys ? "" : paint.red("   no usable key")),
  )
  const withKeys = capacity.providers.filter((p) => p.keys > 0)
  if (withKeys.length) console.log(`  ${withKeys.map((p) => `${p.provider} ${humanCount(p.requestsLeft)}`).join(" · ")}`)

  const stored = keys.length
  if (!stored) {
    console.log(paint.yellow("\nthe pool is empty. add a free key:"))
    console.log("  brain add gemini      Google AI Studio (vision, long context)")
    console.log("  brain add groq        fastest inference")
    console.log("  brain add openrouter  many models, one key")
    console.log("  brain add --auto      guided through all of them")
  } else {
    const keyRows = keys.map((k: KeyRow) => {
      const stat = stats.get(k.id)
      const cooling = k.cooldown_until > now
      return [
        providerById(k.provider)?.name ?? k.provider,
        k.hint,
        k.status === "invalid" ? paint.red("invalid") : cooling ? paint.yellow(`cooling ${humanIn(k.cooldown_until)}`) : paint.green("ready"),
        stat?.ok ? String(stat.ok) : "0",
        stat?.fail ? String(stat.fail) : "0",
        humanAgo(k.last_ok_at),
        (k.last_error ?? "").slice(0, 48),
      ]
    })
    console.log(`\n${paint.bold("keys")}\n${table(["provider", "key", "state", "ok", "fail", "last ok", "last error"], keyRows)}`)
  }

  console.log(`\n${paint.bold("aliases")}`)
  for (const [alias, list] of Object.entries(aliases)) {
    const note = ALIASES[alias].note
    console.log(`  ${paint.cyan(alias.padEnd(15))} ${list.join(", ") || paint.dim("nothing available")}`)
    console.log(`  ${" ".repeat(15)} ${paint.dim(note)}`)
  }

  const events = await store.recentEvents(opts.events ? 30 : 5)
  if (events.length) {
    console.log(`\n${paint.bold("recent events")}`)
    for (const e of events) {
      const level = e.level === "error" ? paint.red("error") : e.level === "warn" ? paint.yellow("warn ") : paint.dim("info ")
      const detail = brief(e.data)
      const shown = detail.length > 110 ? `${detail.slice(0, 109).trimEnd()}…` : detail
      console.log(`  ${level} ${paint.dim(humanAgo(e.at).padEnd(8))} ${e.msg}${shown ? paint.dim(` ${shown}`) : ""}`)
    }
  }
  console.log("")
}
