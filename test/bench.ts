/**
 * Local hot-path benchmark and query budget.
 *
 * Wall-clock numbers vary by machine, so the hard gate is deterministic:
 * database operations per successful chat. Latency and RSS are printed (and
 * checked against generous ceilings) to catch pathological regressions, not to
 * pretend one laptop is a benchmark lab.
 *
 * Run with `bun test/bench.ts`.
 */
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createApp } from "../src/app"
import { plainVault } from "../src/crypto/vault"
import { addCredential } from "../src/keys/pool"
import { syncAllSeeds } from "../src/router/ladder"
import type { BatchOp, BrainDb, Params } from "../src/store/db"
import { sqliteDb } from "../src/store/db-sqlite"
import { makeStore } from "../src/store/store"
import { startMock } from "./mock"

const MOCK_PORT = 9916
const TOKEN = "sk-bench-token-0123456789"
process.env.BRAIN_BASE_GEMINI = `http://127.0.0.1:${MOCK_PORT}/gemini/v1beta/openai`
process.env.NO_COLOR = "1"
// The benchmark measures routing and SQL, not the free tier's 12/min wall.
// Caps and their tests live in test/capacity.ts; these windows are test-only.
process.env.BRAIN_APP_RPM = "100000"
process.env.BRAIN_APP_RPD = "1000000"
process.env.BRAIN_APP_TPD = "1000000000"

const WARM = 50
const RUNS = 500
const CONCURRENT = 50
const MAX_QUERIES_PER_REQUEST = 13
// Measured p95 is 0.6-0.9ms; 5ms catches a real routing/storage regression
// without turning host noise into a red build.
const MAX_P95_MS = 5
const MAX_RSS_GROWTH_MB = 12
const MAX_CONCURRENT_P95_MS = 100

function counting(base: BrainDb): { db: BrainDb; reset: () => void; count: () => number } {
  let ops = 0
  return {
    db: {
      async all<T>(sql: string, params: Params = []) {
        ops += 1
        return base.all<T>(sql, params)
      },
      async get<T>(sql: string, params: Params = []) {
        ops += 1
        return base.get<T>(sql, params)
      },
      async run(sql: string, params: Params = []) {
        ops += 1
        return base.run(sql, params)
      },
      async batch(items: BatchOp[]) {
        return base.batch(items)
      },
    },
    reset: () => {
      ops = 0
    },
    count: () => ops,
  }
}

function percentile(values: number[], p: number): number {
  if (!values.length) return 0
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))]
}

async function main(): Promise<void> {
  const mock = startMock(MOCK_PORT)
  const home = mkdtempSync(join(tmpdir(), "brain-bench-"))
  const raw = sqliteDb(join(home, "brain.db"))
  const counted = counting(raw)
  const store = await makeStore(counted.db)
  await syncAllSeeds(store)
  await raw.run(
    `insert into providers (id, rpm, rpd, tpd, limits_at) values ('gemini', 100000, 1000000, 1000000000, ?)
     on conflict(id) do update set rpm = excluded.rpm, rpd = excluded.rpd, tpd = excluded.tpd, limits_at = excluded.limits_at`,
    [Date.now()],
  )
  await addCredential(store, plainVault, "gemini", { key: "test-gemini-ok" }, { validate: false })
  const app = createApp({ store, vault: plainVault, token: TOKEN })

  const call = (prompt: string) =>
    app.fetch(
      new Request("http://brain.test/v1/chat/completions", {
        method: "POST",
        headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
        body: JSON.stringify({ model: "brain/standard", messages: [{ role: "user", content: prompt }] }),
      }),
    )

  for (let i = 0; i < WARM; i++) await call(`warm ${i}`)

  counted.reset()
  const rssBefore = process.memoryUsage().rss
  const latencies: number[] = []
  let failures = 0
  let firstFailure = ""
  const started = performance.now()
  for (let i = 0; i < RUNS; i++) {
    const at = performance.now()
    const res = await call(`bench ${i}`)
    latencies.push(performance.now() - at)
    if (res.status !== 200) {
      failures += 1
      if (!firstFailure) firstFailure = `${res.status} ${(await res.clone().text()).slice(0, 300)}`
    }
    await res.arrayBuffer()
  }
  const elapsed = performance.now() - started
  const queries = counted.count()
  const rssAfter = process.memoryUsage().rss

  const concurrentLatencies: number[] = []
  const burstStarted = performance.now()
  const burst = await Promise.all(
    Array.from({ length: CONCURRENT }, async (_, i) => {
      const at = performance.now()
      const res = await call(`burst ${i}`)
      concurrentLatencies.push(performance.now() - at)
      await res.arrayBuffer()
      return res.status
    }),
  )
  const burstMs = performance.now() - burstStarted
  const burstFailures = burst.filter((status) => status !== 200).length

  const summary = {
    runs: RUNS,
    warmups: WARM,
    failures,
    queries,
    queriesPerRequest: Number((queries / RUNS).toFixed(2)),
    rps: Number(((RUNS / elapsed) * 1000).toFixed(1)),
    p50Ms: Number(percentile(latencies, 50).toFixed(2)),
    p95Ms: Number(percentile(latencies, 95).toFixed(2)),
    p99Ms: Number(percentile(latencies, 99).toFixed(2)),
    rssBeforeMb: Number((rssBefore / 1024 / 1024).toFixed(1)),
    rssAfterMb: Number((rssAfter / 1024 / 1024).toFixed(1)),
    rssGrowthMb: Number(((rssAfter - rssBefore) / 1024 / 1024).toFixed(1)),
    concurrent: CONCURRENT,
    concurrentFailures: burstFailures,
    concurrentP95Ms: Number(percentile(concurrentLatencies, 95).toFixed(2)),
    concurrentMs: Number(burstMs.toFixed(0)),
  }
  console.log(JSON.stringify({ ...summary, firstFailure }, null, 2))

  let failuresOut = failures + burstFailures
  if (summary.queriesPerRequest > MAX_QUERIES_PER_REQUEST) {
    console.log(`  FAIL ${summary.queriesPerRequest} queries/request > ${MAX_QUERIES_PER_REQUEST}`)
    failuresOut += 1
  } else {
    console.log(`  ok   ${summary.queriesPerRequest} queries/request <= ${MAX_QUERIES_PER_REQUEST}`)
  }
  if (summary.p95Ms > MAX_P95_MS) {
    console.log(`  FAIL p95 ${summary.p95Ms}ms > ${MAX_P95_MS}ms`)
    failuresOut += 1
  } else {
    console.log(`  ok   p95 ${summary.p95Ms}ms <= ${MAX_P95_MS}ms`)
  }
  if (summary.rssGrowthMb > MAX_RSS_GROWTH_MB) {
    console.log(`  FAIL RSS grew ${summary.rssGrowthMb}MB > ${MAX_RSS_GROWTH_MB}MB`)
    failuresOut += 1
  } else {
    console.log(`  ok   RSS grew ${summary.rssGrowthMb}MB <= ${MAX_RSS_GROWTH_MB}MB`)
  }
  if (summary.concurrentP95Ms > MAX_CONCURRENT_P95_MS) {
    console.log(`  FAIL 50-way p95 ${summary.concurrentP95Ms}ms > ${MAX_CONCURRENT_P95_MS}ms`)
    failuresOut += 1
  } else {
    console.log(`  ok   50-way p95 ${summary.concurrentP95Ms}ms <= ${MAX_CONCURRENT_P95_MS}ms`)
  }

  mock.stop(true)
  if (failuresOut) process.exit(1)
}

await main()
