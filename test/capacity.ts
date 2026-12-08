/**
 * Capacity and exhaustion proof.
 *
 * This is the file that answers "can it run out?" with behaviour, not prose:
 * every key is capped atomically (including concurrent calls), a spent provider
 * fails over or returns an honest retry, the next window reopens by itself, and
 * `brain doctor` tells the same story from the real store. It also checks that
 * signup URLs are catalogue text, never a request: the gateway creates no
 * accounts and generates no keys.
 *
 * Run with `bun test/capacity.ts`.
 */
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createApp } from "../src/app"
import { capacityReport } from "../src/capacity"
import { plainVault } from "../src/crypto/vault"
import { addCredential } from "../src/keys/pool"
import { UpstreamGate } from "../src/router/gate"
import { syncAllSeeds } from "../src/router/ladder"
import { sqliteDb } from "../src/store/db-sqlite"
import { DAY, MINUTE, dayBucket, makeStore, minuteBucket, type Store } from "../src/store/store"
import { startMock } from "./mock"

const MOCK_PORT = 9914
const TOKEN = "sk-capacity-test-1234"
process.env.BRAIN_BASE_GEMINI = `http://127.0.0.1:${MOCK_PORT}/gemini/v1beta/openai`
process.env.BRAIN_BASE_GROQ = `http://127.0.0.1:${MOCK_PORT}/groq/v1`
process.env.NO_COLOR = "1"

let pass = 0
let fail = 0

/** A day refusal must name the next UTC midnight, not a minute wait. */
function secondsToDayReset(): number {
  return Math.round(((dayBucket() + 1) * DAY - Date.now()) / 1000)
}

function check(name: string, condition: boolean, detail?: string): void {
  if (condition) {
    pass += 1
    console.log(`  ok   ${name}`)
    return
  }
  fail += 1
  console.log(`  FAIL ${name}${detail ? `\n       ${detail.slice(0, 500)}` : ""}`)
}

async function chat(app: ReturnType<typeof createApp>): Promise<Response> {
  return app.fetch(
    new Request("http://brain.test/v1/chat/completions", {
      method: "POST",
      headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
      body: JSON.stringify({ model: "brain/standard", messages: [{ role: "user", content: "capacity" }] }),
    }),
  )
}

async function seeded(home: string, keys: Array<[string, string]>): Promise<Store> {
  const store = await makeStore(sqliteDb(join(home, "brain.db")))
  await syncAllSeeds(store)
  for (const [provider, key] of keys) await addCredential(store, plainVault, provider, { key }, { validate: false })
  return store
}

async function cli(args: string[], env: Record<string, string>): Promise<{ code: number; out: string; err: string }> {
  const proc = Bun.spawn({
    cmd: [process.execPath, "bin/brain.ts", ...args],
    cwd: process.cwd(),
    env: { ...process.env, ...env } as Record<string, string>,
    stdout: "pipe",
    stderr: "pipe",
    timeout: 30_000,
  })
  const outP = new Response(proc.stdout).text()
  const errP = new Response(proc.stderr).text()
  const code = await proc.exited
  return { code, out: await outP, err: await errP }
}

async function main(): Promise<void> {
  const mock = startMock(MOCK_PORT)
  const home = mkdtempSync(join(tmpdir(), "brain-capacity-"))
  const store = await seeded(home, [
    ["gemini", "test-gemini-ok"],
    ["groq", "test-groq-ok"],
  ])
  const app = createApp({ store, vault: plainVault, token: TOKEN })

  console.log("\ncapacity adds every key's own window")
  const fresh = await capacityReport(store)
  check("two providers add up to their published daily requests", fresh.requestsLeft === 380 + 950, String(fresh.requestsLeft))
  check("tokens add up too", fresh.tokensLeft === 900_000 + 190_000, String(fresh.tokensLeft))
  check("both keys count as usable", fresh.usableKeys === 2 && fresh.storedKeys === 2)
  check("the standard alias is ready", fresh.aliases.find((a) => a.alias === "brain/standard")?.ready === true)
  check("the embed alias only counts embedding models", fresh.aliases.find((a) => a.alias === "brain/embed")?.ready === true)

  const geminiKey = (await store.listKeys("gemini"))[0]
  const groqKey = (await store.listKeys("groq"))[0]
  await store.bumpUsage(geminiKey.id, "1d", dayBucket(), 380, 900_000)
  const oneSpent = await capacityReport(store)
  check("a spent provider contributes zero requests", oneSpent.providers.find((p) => p.provider === "gemini")?.requestsLeft === 0)
  check("a spent key stops counting as usable", oneSpent.usableKeys === 1, String(oneSpent.usableKeys))
  check("the other provider keeps the standard alias alive", oneSpent.aliases.find((a) => a.alias === "brain/standard")?.ready === true)
  check("the spent provider is marked exhausted", oneSpent.providers.find((p) => p.provider === "gemini")?.exhausted === true)

  await store.bumpUsage(groqKey.id, "1d", dayBucket(), 950, 190_000)
  const spent = await capacityReport(store)
  check("an empty pool of capacity reports zero", spent.requestsLeft === 0 && spent.tokensLeft === 0)
  check("no key counts as usable when the pool is spent", spent.usableKeys === 0, String(spent.usableKeys))
  check("no alias claims to be ready", spent.aliases.every((a) => !a.ready))

  const dry = await chat(app)
  const dryBody = (await dry.json()) as any
  check("a request against a spent pool is an honest 503", dry.status === 503, String(dry.status))
  check("it tells the client when to retry", Number(dry.headers.get("retry-after")) > 0, String(dry.headers.get("retry-after")))
  check("it never pretends a provider answered", !dry.headers.get("x-brain-provider"))
  check("the message names the exhausted budget", /daily (requests|tokens)/.test(JSON.stringify(dryBody)), JSON.stringify(dryBody).slice(0, 400))

  const afterDry = await store.readUsage(geminiKey.id, "1d", dayBucket())
  check("a failed request does not spend the exhausted key", afterDry.req === 380, String(afterDry.req))

  console.log("\nconcurrent requests cannot race past the cap")
  const raceHome = mkdtempSync(join(tmpdir(), "brain-race-"))
  const raceStore = await seeded(raceHome, [["gemini", "test-gemini-ok"]])
  const raceKey = (await raceStore.listKeys("gemini"))[0]
  await raceStore.bumpUsage(raceKey.id, "1d", dayBucket(), 378, 0)
  const raceApp = createApp({ store: raceStore, vault: plainVault, token: TOKEN })
  const responses = await Promise.all(Array.from({ length: 6 }, () => chat(raceApp)))
  const statuses = responses.map((res) => res.status)
  check("exactly the remaining two requests succeed", statuses.filter((s) => s === 200).length === 2, statuses.join(","))
  check("the rest are refused, not silently dropped", statuses.filter((s) => s === 503).length === 4, statuses.join(","))
  const raceUsage = await raceStore.readUsage(raceKey.id, "1d", dayBucket())
  check("usage stops exactly at the daily cap", raceUsage.req === 380, String(raceUsage.req))

  console.log("\nwindows reopen without a restart")
  const limits = await raceStore.getLimits("gemini", { rpm: 12, rpd: 380, tpd: 900_000, tpm: 250_000 })
  const now = Date.now()
  const blocked = await raceStore.reserve(raceKey.id, limits, 10, now)
  check("a full day is refused at the boundary", !blocked.ok && /daily requests/.test(blocked.reason), JSON.stringify(blocked))
  if (!blocked.ok) check("the retry lands in the next day", blocked.retryAt >= (dayBucket(now) + 1) * DAY)

  const future = now + 2 * DAY

  await raceStore.bumpUsage(raceKey.id, "1m", minuteBucket(future), limits.rpm, 0)
  const minuteBlocked = await raceStore.reserve(raceKey.id, limits, 10, future)
  check("a full minute is refused at the boundary", !minuteBlocked.ok && /minute budget/.test(minuteBlocked.reason), JSON.stringify(minuteBlocked))
  const zeroCap = await raceStore.reserve(raceKey.id, { rpm: 0, rpd: 0, tpd: 1000 }, 10, future)
  check("a zero request cap admits nothing", !zeroCap.ok, JSON.stringify(zeroCap))
  const rolledBack = await raceStore.readUsage(raceKey.id, "1d", dayBucket(future))
  check("a failed minute leaves no day reservation behind", rolledBack.req === 0, String(rolledBack.req))

  const reopened = await raceStore.reserve(raceKey.id, limits, 10, future + MINUTE)
  check("the next minute accepts again", reopened.ok)
  if (reopened.ok) {
    await raceStore.release(reopened.lease)
    const afterRelease = await raceStore.readUsage(raceKey.id, "1d", dayBucket(future + MINUTE))
    check("releasing a failed attempt gives the slot back", afterRelease.req === 0, String(afterRelease.req))
  }

  console.log("\nthe token cap reserves the requested output")
  const tokenHome = mkdtempSync(join(tmpdir(), "brain-token-cap-"))
  const tokenStore = await seeded(tokenHome, [["gemini", "test-gemini-ok"]])
  const tokenKey = (await tokenStore.listKeys())[0]
  await tokenStore.bumpUsage(tokenKey.id, "1d", dayBucket(), 0, 899_900)
  const tokenApp = createApp({ store: tokenStore, vault: plainVault, token: TOKEN })
  const tokenDry = await chat(tokenApp)
  const tokenBody = (await tokenDry.json()) as any
  check(
    "a request whose output would cross tpd is refused before the call",
    tokenDry.status === 503 && /daily tokens/.test(JSON.stringify(tokenBody)),
    `${tokenDry.status} ${JSON.stringify(tokenBody).slice(0, 300)}`,
  )
  check("the refusal spends no tokens", (await tokenStore.readUsage(tokenKey.id, "1d", dayBucket())).tok === 899_900)

  const coldHome = mkdtempSync(join(tmpdir(), "brain-cold-token-"))
  const coldStore = await seeded(coldHome, [["gemini", "test-gemini-ok"]])
  const coldKey = (await coldStore.listKeys())[0]
  const coldLimits = { rpm: 12, rpd: 380, tpd: 100 }
  const cold = await coldStore.reserve(coldKey.id, coldLimits, 500, Date.now())
  check("the first call of a day cannot reserve past tpd", !cold.ok && /daily tokens/.test(cold.reason), JSON.stringify(cold))
  const coldUsage = await coldStore.readUsage(coldKey.id, "1d", dayBucket())
  check("a refused first call writes nothing", coldUsage.req === 0 && coldUsage.tok === 0, JSON.stringify(coldUsage))

  const coldMinute = await coldStore.reserve(coldKey.id, { rpm: 1, rpd: 380, tpd: 1_000_000, tpm: 50 }, 500, Date.now())
  check("the first call of a minute cannot reserve past tpm", !coldMinute.ok && /minute tokens/.test(coldMinute.reason), JSON.stringify(coldMinute))

  console.log("\nbreaker-open keys do not count as capacity")
  const breakerHome = mkdtempSync(join(tmpdir(), "brain-breaker-"))
  const breakerStore = await seeded(breakerHome, [["gemini", "test-gemini-ok"]])
  const breakerKey = (await breakerStore.listKeys())[0]
  await breakerStore.recordFail(breakerKey.id)
  await breakerStore.recordFail(breakerKey.id)
  await breakerStore.recordFail(breakerKey.id)
  const breakerCap = await capacityReport(breakerStore)
  check(
    "an open breaker removes the key's headroom",
    breakerCap.requestsLeft === 0 && breakerCap.usableKeys === 0 && breakerCap.aliases.every((a) => !a.ready),
    JSON.stringify({ requestsLeft: breakerCap.requestsLeft, usableKeys: breakerCap.usableKeys }),
  )

  console.log("\nfailed attempts still count against the request cap")
  const failHome = mkdtempSync(join(tmpdir(), "brain-fail-cap-"))
  const failStore = await seeded(failHome, [["gemini", "test-flaky-ok"]])
  const failKey = (await failStore.listKeys())[0]
  await failStore.bumpUsage(failKey.id, "1d", dayBucket(), 379, 0)
  const failApp = createApp({ store: failStore, vault: plainVault, token: TOKEN })
  const failRes = await chat(failApp)
  const failUsage = await failStore.readUsage(failKey.id, "1d", dayBucket())
  check("a provider 500 becomes an honest 503", failRes.status === 503, String(failRes.status))
  check("the failed attempt keeps its request slot", failUsage.req === 380, JSON.stringify(failUsage))
  const afterFail = await chat(failApp)
  const afterFailUsage = await failStore.readUsage(failKey.id, "1d", dayBucket())
  check(
    "the spent window refuses the next call without spending another slot",
    afterFail.status === 503 && afterFailUsage.req === 380,
    JSON.stringify({ status: afterFail.status, usage: afterFailUsage }),
  )

  console.log("\na 400 retry pays for its own request slot")
  const retryHome = mkdtempSync(join(tmpdir(), "brain-retry-cap-"))
  const retryStore = await seeded(retryHome, [["gemini", "test-gemini-ok"]])
  const retryKey = (await retryStore.listKeys())[0]
  await retryStore.upsertModel({ provider: "gemini", id: "minimalretry", tier: "mid", vision: 0, embed: 0 })
  const retryApp = createApp({ store: retryStore, vault: plainVault, token: TOKEN })
  const retryChat = () =>
    retryApp.fetch(
      new Request("http://brain.test/v1/chat/completions", {
        method: "POST",
        headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
        body: JSON.stringify({
          model: "gemini/minimalretry",
          messages: [{ role: "user", content: "retry" }],
          temperature: 0.2,
        }),
      }),
    )

  const retried = await retryChat()
  const retriedUsage = await retryStore.readUsage(retryKey.id, "1d", dayBucket())
  check("the minimal-body retry still answers", retried.status === 200, String(retried.status))
  check("the provider's 400 plus the retry spend two request slots", retriedUsage.req === 2, JSON.stringify(retriedUsage))
  check("the retry adds no second token bundle", retriedUsage.tok === 18, JSON.stringify(retriedUsage))

  const beforeNoSlot = await retryStore.readUsage(retryKey.id, "1d", dayBucket())
  await retryStore.bumpUsage(retryKey.id, "1d", dayBucket(), 379 - beforeNoSlot.req, 0)
  const noSlot = await retryChat()
  const noSlotUsage = await retryStore.readUsage(retryKey.id, "1d", dayBucket())
  check(
    "with one slot left the retry is dropped, not hidden",
    noSlot.status === 503 && noSlotUsage.req === 380,
    JSON.stringify({ status: noSlot.status, usage: noSlotUsage }),
  )
  check(
    "the refusal names the closed day, not a 30s wait",
    Math.abs(Number(noSlot.headers.get("retry-after")) - secondsToDayReset()) <= 60,
    String(noSlot.headers.get("retry-after")),
  )

  console.log("\na retry burst cannot buy slots past the cap")
  const burstHome = mkdtempSync(join(tmpdir(), "brain-retry-burst-"))
  const burstStore = await seeded(burstHome, [["gemini", "test-gemini-ok"]])
  const burstKey = (await burstStore.listKeys())[0]
  await burstStore.upsertModel({ provider: "gemini", id: "minimalretry", tier: "mid", vision: 0, embed: 0 })
  const burstApp = createApp({ store: burstStore, vault: plainVault, token: TOKEN })
  await burstStore.bumpUsage(burstKey.id, "1d", dayBucket(), 378, 0)
  const burstChat = () =>
    burstApp.fetch(
      new Request("http://brain.test/v1/chat/completions", {
        method: "POST",
        headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
        body: JSON.stringify({
          model: "gemini/minimalretry",
          messages: [{ role: "user", content: "burst" }],
          temperature: 0.2,
        }),
      }),
    )
  const burst = await Promise.all(Array.from({ length: 4 }, burstChat))
  const burstStatuses = burst.map((res) => res.status)
  const burstUsage = await burstStore.readUsage(burstKey.id, "1d", dayBucket())
  check("four concurrent retry requests stop exactly at the cap", burstUsage.req === 380, JSON.stringify(burstUsage))
  check(
    "at most one of them can pay for both its calls",
    burstStatuses.filter((s) => s === 200).length <= 1 && burstStatuses.every((s) => s === 200 || s === 503),
    burstStatuses.join(","),
  )

  console.log("\na 400 a resend cannot fix spends only one slot")
  const plainHome = mkdtempSync(join(tmpdir(), "brain-retry-plain-"))
  const plainStore = await seeded(plainHome, [["gemini", "test-gemini-ok"]])
  const plainKey = (await plainStore.listKeys())[0]
  await plainStore.upsertModel({ provider: "gemini", id: "badbody", tier: "mid", vision: 0, embed: 0 })
  await plainStore.upsertModel({ provider: "gemini", id: "cannotchat", tier: "mid", vision: 0, embed: 0 })
  const plainApp = createApp({ store: plainStore, vault: plainVault, token: TOKEN })
  const plainChat = (model: string) =>
    plainApp.fetch(
      new Request("http://brain.test/v1/chat/completions", {
        method: "POST",
        headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
        body: JSON.stringify({ model, messages: [{ role: "user", content: "plain" }] }),
      }),
    )
  const identical = await plainChat("gemini/badbody")
  const identicalUsage = await plainStore.readUsage(plainKey.id, "1d", dayBucket())
  check(
    "an identical resend is not retried",
    identical.status === 503 && identicalUsage.req === 1,
    JSON.stringify({ status: identical.status, usage: identicalUsage }),
  )
  const incapable = await plainChat("gemini/cannotchat")
  const incapableUsage = await plainStore.readUsage(plainKey.id, "1d", dayBucket())
  check(
    "a model that cannot chat is not retried",
    incapable.status === 503 && incapableUsage.req === 2,
    JSON.stringify({ status: incapable.status, usage: incapableUsage }),
  )

  console.log("\nan app has its own daily ceiling")
  const appHome = mkdtempSync(join(tmpdir(), "brain-app-cap-"))
  const appStore = await seeded(appHome, [["gemini", "test-gemini-ok"]])
  const appKey = (await appStore.listKeys())[0]
  const appCapApp = createApp({ store: appStore, vault: plainVault, token: TOKEN })
  process.env.BRAIN_APP_RPD = "2"
  try {
    const first = await chat(appCapApp)
    const second = await chat(appCapApp)
    const third = await chat(appCapApp)
    const thirdBody = (await third.json()) as any
    check("two requests fit under a two-request day", first.status === 200 && second.status === 200, `${first.status},${second.status}`)
    check(
      "the third is a 429 naming the daily ceiling",
      third.status === 429 && /daily requests 2\/2/.test(JSON.stringify(thirdBody)),
      `${third.status} ${JSON.stringify(thirdBody).slice(0, 300)}`,
    )
    check(
      "it says when the app window reopens",
      Math.abs(Number(third.headers.get("retry-after")) - secondsToDayReset()) <= 60,
      String(third.headers.get("retry-after")),
    )
    check("the refused request never reached a provider", (await appStore.readUsage(appKey.id, "1d", dayBucket())).req === 2, JSON.stringify(await appStore.readUsage(appKey.id, "1d", dayBucket())))
  } finally {
    delete process.env.BRAIN_APP_RPD
  }

  process.env.BRAIN_APP_TPD = "100"
  try {
    const tokenHome = mkdtempSync(join(tmpdir(), "brain-app-tok-"))
    const tokenAppStore = await seeded(tokenHome, [["gemini", "test-gemini-ok"]])
    const tokenAppKey = (await tokenAppStore.listKeys())[0]
    const tokenCapApp = createApp({ store: tokenAppStore, vault: plainVault, token: TOKEN })
    const refused = await chat(tokenCapApp)
    const refusedBody = (await refused.json()) as any
    check(
      "an app token ceiling refuses before the call",
      refused.status === 429 && /daily tokens/.test(JSON.stringify(refusedBody)),
      `${refused.status} ${JSON.stringify(refusedBody).slice(0, 300)}`,
    )
    check("the refused app spends no provider slot", (await tokenAppStore.readUsage(tokenAppKey.id, "1d", dayBucket())).req === 0)
  } finally {
    delete process.env.BRAIN_APP_TPD
  }

  process.env.BRAIN_APP_RPD = "0"
  process.env.BRAIN_APP_TPD = "0"
  try {
    const zeroHome = mkdtempSync(join(tmpdir(), "brain-app-zero-"))
    const zeroStore = await seeded(zeroHome, [["gemini", "test-gemini-ok"]])
    const zeroApp = createApp({ store: zeroStore, vault: plainVault, token: TOKEN })
    const first = await chat(zeroApp)
    const second = await chat(zeroApp)
    check("0 disables both app day ceilings", first.status === 200 && second.status === 200, `${first.status},${second.status}`)
  } finally {
    delete process.env.BRAIN_APP_RPD
    delete process.env.BRAIN_APP_TPD
  }

  console.log("\nan app minute is atomic")
  process.env.BRAIN_APP_RPM = "2"
  try {
    const burstHome = mkdtempSync(join(tmpdir(), "brain-app-burst-"))
    const burstStore = await seeded(burstHome, [["gemini", "test-gemini-ok"]])
    const burstApp = createApp({ store: burstStore, vault: plainVault, token: TOKEN })
    const burst = await Promise.all(Array.from({ length: 10 }, () => chat(burstApp)))
    const allowed = burst.filter((r) => r.status === 200).length
    const denied = burst.filter((r) => r.status === 429).length
    check("ten concurrent calls admit exactly the minute cap", allowed === 2 && denied === 8, `${allowed} allowed, ${denied} denied`)
    const minute = await burstStore.appUsage("unlabelled", minuteBucket())
    check("the minute counter counts attempts, not replies", minute.req === 2, JSON.stringify(minute))
  } finally {
    delete process.env.BRAIN_APP_RPM
  }

  console.log("\nbody and concurrency are bounded")
  const limitHome = mkdtempSync(join(tmpdir(), "brain-body-cap-"))
  const limitStore = await seeded(limitHome, [["gemini", "test-gemini-ok"]])
  const smallApp = createApp({ store: limitStore, vault: plainVault, token: TOKEN, maxBody: 512 })
  const bigRes = await smallApp.fetch(
    new Request("http://brain.test/v1/chat/completions", {
      method: "POST",
      headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
      body: JSON.stringify({ model: "brain/standard", messages: [{ role: "user", content: "x".repeat(2_000) }] }),
    }),
  )
  const bigBody = (await bigRes.json()) as any
  check(
    "an oversized body is refused before parsing",
    bigRes.status === 413 && /BRAIN_MAX_BODY/.test(JSON.stringify(bigBody)),
    `${bigRes.status} ${JSON.stringify(bigBody).slice(0, 200)}`,
  )
  check("the refusal spends nothing", (await limitStore.readUsage((await limitStore.listKeys())[0].id, "1d", dayBucket())).req === 0)

  const gate = new UpstreamGate(2)
  const g1 = await gate.acquire(0)
  const g2 = await gate.acquire(0)
  const g3 = await gate.acquire(20)
  check("the upstream gate refuses beyond its limit", Boolean(g1) && Boolean(g2) && g3 === null, `${Boolean(g1)},${Boolean(g2)},${g3}`)
  g1?.()
  const g4 = await gate.acquire(20)
  check("releasing a slot lets the next attempt in", Boolean(g4) && gate.inFlight === 2, `${Boolean(g4)} ${gate.inFlight}`)
  g2?.()
  g4?.()

  console.log("\nrequest ids and the hosted log")
  const logHome = mkdtempSync(join(tmpdir(), "brain-log-"))
  const logStore = await seeded(logHome, [["gemini", "test-gemini-ok"]])
  const logApp = createApp({ store: logStore, vault: plainVault, token: TOKEN, debug: true })
  const logged = await chat(logApp)
  const requestId = logged.headers.get("x-brain-request-id") ?? ""
  check("every API response carries a request id", /^[0-9a-f-]{36}$/.test(requestId), requestId)
  const events = await logStore.recentEvents(20)
  const requestEvent = events.find((e) => e.msg === "request")
  check("a debug deployment records the outcome", Boolean(requestEvent && requestEvent.data?.includes(requestId)), JSON.stringify(events.slice(0, 3)))
  const logs = await logApp.fetch(new Request("http://brain.test/v1/logs", { headers: { authorization: `Bearer ${TOKEN}` } }))
  const logsJson = (await logs.json()) as any
  check(
    "GET /v1/logs lists the same event",
    logs.status === 200 && logsJson.data?.some((e: any) => e.data?.requestId === requestId),
    JSON.stringify(logsJson).slice(0, 400),
  )
  const noLogs = await logApp.fetch(new Request("http://brain.test/v1/logs"))
  check("the log needs the token", noLogs.status === 401, String(noLogs.status))
  check("even a 401 has a request id", Boolean(noLogs.headers.get("x-brain-request-id")), String(noLogs.headers.get("x-brain-request-id")))

  console.log("\na warm boot skips the schema")
  const schemaHome = mkdtempSync(join(tmpdir(), "brain-schema-"))
  const schemaDb = sqliteDb(join(schemaHome, "brain.db"))
  let schemaOps = 0
  const countedDb = {
    async all<T>(sql: string, params: (string | number | null)[] = []) {
      schemaOps += 1
      return schemaDb.all<T>(sql, params)
    },
    async get<T>(sql: string, params: (string | number | null)[] = []) {
      schemaOps += 1
      return schemaDb.get<T>(sql, params)
    },
    async run(sql: string, params: (string | number | null)[] = []) {
      schemaOps += 1
      return schemaDb.run(sql, params)
    },
    async batch(items: Parameters<typeof schemaDb.batch>[0]) {
      return schemaDb.batch(items)
    },
  }
  await makeStore(countedDb)
  const firstBootOps = schemaOps
  const firstTables = (await schemaDb.all<{ name: string }>("select name from sqlite_master where type = 'table' order by name")).map((t) => t.name)
  schemaOps = 0
  await makeStore(countedDb)
  const warmBootOps = schemaOps
  const warmTables = (await countedDb.all<{ name: string }>("select name from sqlite_master where type = 'table' order by name")).map((t) => t.name)
  check("the first boot applies the full schema", firstBootOps > 10, String(firstBootOps))
  check("a second boot only checks the version", warmBootOps <= 3, String(warmBootOps))
  check(
    "a warm boot keeps every table",
    firstTables.length >= 8 && warmTables.join() === firstTables.join(),
    `${firstTables.length} -> ${warmTables.length}`,
  )
  await schemaDb.run("drop table models")
  await makeStore(countedDb)
  const restored = await countedDb.get<{ n: number }>("select count(*) as n from models")
  check("a missing table is restored on the next boot", restored?.n === 0, JSON.stringify(restored))

  console.log("\nmaintenance runs at most once per window")
  const metaHome = mkdtempSync(join(tmpdir(), "brain-meta-"))
  const metaStore = await seeded(metaHome, [["gemini", "test-gemini-ok"]])
  const firstSweep = await metaStore.pruneIfDue()
  const secondSweep = await metaStore.pruneIfDue()
  const laterSweep = await metaStore.pruneIfDue(Date.now() + 7 * 3600_000)
  check("a cold boot claims the first sweep", firstSweep === true, String(firstSweep))
  check("a second isolate in the window does not sweep again", secondSweep === false, String(secondSweep))
  check("the next window is claimed", laterSweep === true, String(laterSweep))

  const liveHome = mkdtempSync(join(tmpdir(), "brain-prune-live-"))
  const liveStore = await seeded(liveHome, [["gemini", "test-gemini-ok"]])
  const liveKey = (await liveStore.listKeys())[0]
  await liveStore.reserve(liveKey.id, { rpm: 12, rpd: 380, tpd: 900_000 }, 5_000, Date.now())
  await liveStore.reserveApp("day-app", { rpd: 1, tpd: 20_000 }, 1_000)
  await liveStore.bumpApp("old-minute", minuteBucket() - 60 * 72, 3, 9)
  await liveStore.prune()
  const liveDay = await liveStore.readUsage(liveKey.id, "1d", dayBucket())
  check("prune keeps a live daily reservation", liveDay.req === 1 && liveDay.tok === 5_000, JSON.stringify(liveDay))
  check("prune drops only the expired minute row", (await liveStore.appUsage("old-minute", minuteBucket() - 60 * 72)).req === 0)
  const appAfterPrune = await liveStore.reserveApp("day-app", { rpd: 1, tpd: 20_000 }, 1_000)
  check("prune keeps the app daily ceiling", !appAfterPrune.ok && /daily requests/.test(appAfterPrune.reason), JSON.stringify(appAfterPrune))
  await liveStore.pruneIfDue(Date.now(), 0)
  check("a boot sweep keeps the live reservation", (await liveStore.readUsage(liveKey.id, "1d", dayBucket())).req === 1)

  console.log("\ndoctor reports the same truth")
  const healthyHome = mkdtempSync(join(tmpdir(), "brain-doctor-ok-"))
  await seeded(healthyHome, [["gemini", "test-gemini-ok"]])
  const healthy = await cli(["doctor", "--json"], { BRAIN_HOME: healthyHome, BRAIN_DB: join(healthyHome, "brain.db") })
  let healthyJson: any = null
  try {
    healthyJson = JSON.parse(healthy.out)
  } catch {
    healthyJson = null
  }
  check("doctor exits zero for a healthy pool", healthy.code === 0 && healthyJson?.ok === true, healthy.err || healthy.out.slice(0, 500))
  check("doctor reports the remaining daily requests", healthyJson?.capacity?.requestsLeft === 380, JSON.stringify(healthyJson?.capacity?.requestsLeft))
  check("doctor shows the standard alias ready", healthyJson?.checks?.some((c: any) => c.name === "aliases" && c.ok))

  const spentHome = mkdtempSync(join(tmpdir(), "brain-doctor-dry-"))
  const spentStore = await seeded(spentHome, [["gemini", "test-gemini-ok"]])
  await spentStore.bumpUsage((await spentStore.listKeys())[0].id, "1d", dayBucket(), 380, 0)
  const spentRun = await cli(["doctor", "--json"], { BRAIN_HOME: spentHome, BRAIN_DB: join(spentHome, "brain.db") })
  let spentJson: any = null
  try {
    spentJson = JSON.parse(spentRun.out)
  } catch {
    spentJson = null
  }
  check("doctor fails a spent pool", spentRun.code === 1 && spentJson?.ok === false, spentRun.err || spentRun.out.slice(0, 500))
  check("doctor names headroom as the failed check", spentJson?.checks?.some((c: any) => c.name === "headroom" && !c.ok))

  let fakeUsage = { requestsLeft: 120, tokensLeft: 500_000, aliases: [{ alias: "brain/standard", ready: true }] }
  const fake = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      const url = new URL(req.url)
      if (url.pathname === "/health") return Response.json({ ok: true, service: "brain" })
      if (url.pathname === "/v1/models") {
        return req.headers.get("authorization")
          ? Response.json({ object: "list", data: [{ id: "brain/fast" }] })
          : new Response("{}", { status: 401 })
      }
      if (url.pathname === "/v1/usage") {
        return req.headers.get("authorization")
          ? Response.json({ object: "usage", ...fakeUsage })
          : new Response("{}", { status: 401 })
      }
      return new Response("{}", { status: 404 })
    },
  })
  const remote = await cli(["doctor", "--json", "--url", `http://127.0.0.1:${fake.port}`, "--token", TOKEN], {
    BRAIN_HOME: healthyHome,
    BRAIN_DB: join(healthyHome, "brain.db"),
  })
  let remoteJson: any = null
  try {
    remoteJson = JSON.parse(remote.out)
  } catch {
    remoteJson = null
  }
  check("doctor checks a hosted URL end to end", remote.code === 0 && remoteJson?.ok === true, remote.err || remote.out.slice(0, 500))

  const emptyHome = mkdtempSync(join(tmpdir(), "brain-doctor-empty-"))
  const remoteEmpty = await cli(["doctor", "--json", "--url", `http://127.0.0.1:${fake.port}`, "--token", TOKEN], {
    BRAIN_HOME: emptyHome,
    BRAIN_DB: join(emptyHome, "brain.db"),
  })
  let emptyJson: any = null
  try {
    emptyJson = JSON.parse(remoteEmpty.out)
  } catch {
    emptyJson = null
  }
  const emptyFails = (emptyJson?.checks ?? []).filter((c: any) => !c.ok && !c.warn).map((c: any) => c.name).join(",")
  check(
    "a clean machine can gate on a remote host",
    remoteEmpty.code === 0 && emptyJson?.ok === true && emptyJson?.capacity?.usableKeys === 0,
    `exit ${remoteEmpty.code} ok ${emptyJson?.ok} usable ${emptyJson?.capacity?.usableKeys} fails [${emptyFails}]`,
  )
  fakeUsage = { requestsLeft: 0, tokensLeft: 0, aliases: [{ alias: "brain/standard", ready: false }] }
  const dryRemote = await cli(["doctor", "--json", "--url", `http://127.0.0.1:${fake.port}`, "--token", TOKEN], {
    BRAIN_HOME: healthyHome,
    BRAIN_DB: join(healthyHome, "brain.db"),
  })
  let dryRemoteJson: any = null
  try {
    dryRemoteJson = JSON.parse(dryRemote.out)
  } catch {
    dryRemoteJson = null
  }
  check(
    "doctor fails closed when the host reports zero headroom",
    dryRemote.code === 1 && dryRemoteJson?.ok === false && dryRemoteJson?.checks?.some((c: any) => c.name === "remote capacity" && !c.ok && !c.warn),
    dryRemote.err || dryRemote.out.slice(0, 500),
  )
  fake.stop(true)

  check(
    "doctor proves the remote 401 and authenticated list",
    remoteJson?.checks?.some((c: any) => c.name === "remote auth" && c.ok) &&
      remoteJson?.checks?.some((c: any) => c.name === "remote models" && c.ok) &&
      remoteJson?.checks?.some((c: any) => c.name === "remote capacity" && c.ok),
  )

  console.log("\nno automated signup or key generation")
  let source = ""
  for await (const file of new Bun.Glob("src/**/*.ts").scan(".")) source += `${await Bun.file(file).text()}\n`
  // Whole-source, not line-by-line: a fetch split across lines must not slip by.
  check("no fetch call can target a signup URL", !/fetch\s*\([^)]{0,600}signup/is.test(source))

  mock.stop(true)
  console.log(`\n${pass} passed, ${fail} failed`)
  if (fail > 0) process.exit(1)
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
