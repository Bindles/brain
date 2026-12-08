import { BRAIN_HOME, DB_PATH, DEFAULT_HOST, DEFAULT_PORT, originFor, resolveToken } from "../config"
import { capacityReport } from "../capacity"
import { CachedVault, createVault } from "../crypto/seal"
import { warmVault } from "../keys/pool"
import { syncAllSeeds } from "../router/ladder"
import { readServeInfo, verifiedServe } from "../serve-info"
import { sqliteDb } from "../store/db-sqlite"
import { makeStore } from "../store/store"
import { VERSION } from "../version"
import { humanCount, humanIn, paint, table } from "./format"

export type DoctorOptions = { json?: boolean; url?: string; token?: string }

type Check = { name: string; ok: boolean; warn?: boolean; detail: string }

/**
 * One command that answers "can this brain serve a request, and for how long?".
 *
 * It reads the real store, unseals every key, computes today's headroom, and
 * optionally probes a deployed URL. `--json` makes it usable from scripts; a
 * FAIL line sets exit code 1 so a deploy check can gate on it.
 */
export async function doctorCommand(opts: DoctorOptions): Promise<void> {
  const checks: Check[] = []
  // With --url, the remote host is the subject: an empty local pool is a
  // warning, not a failure, so a clean CI machine can gate on a deployment.
  const remote = Boolean(opts.url)
  const add = (name: string, ok: boolean, detail: string, warn = false): void => {
    checks.push({ name, ok, detail, warn })
  }

  const store = await makeStore(sqliteDb(DB_PATH))
  await syncAllSeeds(store)
  add("database", true, DB_PATH)

  const vault = new CachedVault(createVault())
  const keys = await store.listKeys()
  await warmVault(store, vault)
  let unsealed = 0
  let locked = 0
  for (const key of keys) {
    try {
      await vault.unseal(key.secret)
      unsealed += 1
    } catch {
      locked += 1
    }
  }
  const vaultOk = locked === 0 || unsealed > 0
  add(
    "vault",
    vaultOk,
    keys.length ? `${unsealed}/${keys.length} keys unlocked${locked ? `, ${locked} unreadable` : ""}` : "no keys stored",
    locked > 0 && unsealed > 0,
  )

  const active = keys.filter((key) => key.status === "active").length
  add("pool", active > 0, `${active} active / ${keys.length} stored`, active === 0 && remote)

  const capacity = await capacityReport(store)
  const headroomOk = capacity.requestsLeft > 0 && capacity.tokensLeft > 0
  add(
    "headroom",
    headroomOk,
    `${remote ? "local pool: " : ""}${humanCount(capacity.requestsLeft)} requests · ${humanCount(capacity.tokensLeft)} tokens left today` +
      (capacity.usableKeys ? ` (${capacity.usableKeys} usable key${capacity.usableKeys === 1 ? "" : "s"})` : ""),
    !headroomOk && remote,
  )

  const ready = capacity.aliases.filter((alias) => alias.ready).map((alias) => alias.alias.replace("brain/", ""))
  const standard = capacity.aliases.find((alias) => alias.alias === "brain/standard")?.ready ?? false
  add("aliases", standard, ready.length ? ready.join(", ") : "none available", !standard && remote)

  const live = await verifiedServe()
  const recorded = readServeInfo()
  const localUrl = live?.url ?? recorded?.url ?? originFor(DEFAULT_HOST, DEFAULT_PORT)
  add("gateway", Boolean(live), live ? `running at ${live.url}` : `not running at ${localUrl} — start it with: brain serve`, true)

  if (opts.url) {
    const base = opts.url.replace(/\/+$/, "")
    const token = opts.token ?? resolveToken()
    try {
      const health = await fetch(`${base}/health`, { signal: AbortSignal.timeout(10_000) })
      const body = (await health.json().catch(() => ({}))) as { service?: string }
      add("remote health", health.ok && body.service === "brain", `${base} → ${health.status}${body.service ? ` ${body.service}` : ""}`)

      const denied = await fetch(`${base}/v1/models`, { signal: AbortSignal.timeout(10_000) })
      add("remote auth", denied.status === 401, `without token → ${denied.status}`)

      const models = await fetch(`${base}/v1/models`, {
        headers: { authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(30_000),
      })
      const list = (await models.json().catch(() => ({}))) as { data?: unknown[] }
      add("remote models", models.status === 200 && Array.isArray(list.data) && list.data.length > 0, `with token → ${models.status}`)

      const usage = await fetch(`${base}/v1/usage`, {
        headers: { authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(30_000),
      })
      if (usage.status === 404) {
        add("remote capacity", false, "deployment predates /v1/usage", true)
      } else {
        const report = (await usage.json().catch(() => ({}))) as {
          requestsLeft?: number
          tokensLeft?: number
          aliases?: Array<{ alias?: string; ready?: boolean }>
        }
        const standardReady = Boolean(report.aliases?.some((alias) => alias.alias === "brain/standard" && alias.ready))
        // Zero headroom is not a pass: a hosted gate must fail closed.
        const remoteCapacityOk =
          usage.status === 200 && Number(report.requestsLeft) > 0 && Number(report.tokensLeft) > 0 && standardReady
        add(
          "remote capacity",
          remoteCapacityOk,
          `${humanCount(Number(report.requestsLeft ?? 0))} requests · ${humanCount(Number(report.tokensLeft ?? 0))} tokens left today` +
            (standardReady ? " · standard ready" : " · standard NOT ready"),
        )
      }
    } catch (err) {
      add("remote", false, (err as Error).message)
    }
  }

  const failed = checks.filter((check) => !check.ok && !check.warn)
  const ok = failed.length === 0

  if (opts.json) {
    console.log(JSON.stringify({ version: VERSION, home: BRAIN_HOME, ok, checks, capacity, capacityScope: "local" }, null, 2))
    if (!ok) process.exit(1)
    return
  }

  console.log(`\n${paint.bold("brain doctor")} ${paint.dim(VERSION)}`)
  for (const check of checks) {
    const mark = check.ok ? paint.green("ok  ") : check.warn ? paint.yellow("warn") : paint.red("FAIL")
    console.log(`  ${mark}  ${check.name.padEnd(14)} ${check.detail}`)
  }

  const rows = capacity.providers
    .filter((provider) => provider.keys > 0)
    .map((provider) => [
      provider.provider,
      `${provider.usable}/${provider.keys}`,
      humanCount(provider.requestsLeft),
      humanCount(provider.tokensLeft),
      humanIn(provider.resetAt),
    ])
  if (rows.length) {
    console.log(`\n${paint.bold(opts.url ? "capacity (local)" : "capacity")}\n${table(["provider", "keys", "requests left", "tokens left", "resets"], rows)}`)
  }

  console.log(ok ? `\n${paint.green("ready")}` : `\n${paint.red("not ready")} — fix the FAIL lines above`)
  if (!ok) process.exit(1)
}
