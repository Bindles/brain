/**
 * Feature checks for the follow-up roadmap: per-client tokens, replay/cache,
 * capability facts, headroom, token counting, audio and stats.
 * All providers are the local mock; no key or real quota is touched.
 */
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { startMock } from "./mock"
import { createApp } from "../src/app"
import { allowsModel, clearAuthCache, issueClientToken, resolveAuth, seedClientTokens } from "../src/auth"
import { runEval } from "../src/eval"
import { registerAlias } from "../src/providers/catalog"
import { plainVault } from "../src/crypto/vault"
import { addCredential } from "../src/keys/pool"
import { headroomBonus, noteExhausted, noteHeadroom, resetHeadroom } from "../src/router/headroom"
import { resolveChoices, syncAllSeeds } from "../src/router/ladder"
import { sqliteDb } from "../src/store/db-sqlite"
import { makeStore, minuteBucket } from "../src/store/store"

process.env.NO_COLOR = "1"
const HOME = mkdtempSync(join(tmpdir(), "brain-features-"))
process.env.BRAIN_HOME = HOME
process.env.BRAIN_DB = join(HOME, "brain.db")
process.env.BRAIN_BASE_GROQ = "http://127.0.0.1:9921/groq/v1"
process.env.BRAIN_BASE_GEMINI = "http://127.0.0.1:9921/gemini/v1beta/openai"

const TOKEN = "sk-feature-master-1234"
let pass = 0
let fail = 0

async function freePort(): Promise<number> {
  const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("") })
  const port = probe.port ?? 0
  probe.stop(true)
  return port
}

async function audioRequest(app: ReturnType<typeof createApp>): Promise<Response> {
  const form = new FormData()
  form.set("file", new File([new Uint8Array([1, 2, 3, 4])], "clip.mp3", { type: "audio/mpeg" }))
  form.set("model", "whisper-large-v3-turbo")
  return await app.fetch(
    new Request("http://brain.test/v1/audio/transcriptions", {
      method: "POST",
      headers: { authorization: `Bearer ${TOKEN}` },
      body: form,
    }),
  )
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

async function main(): Promise<void> {
  const mock = startMock(9921)
  const store = await makeStore(sqliteDb(process.env.BRAIN_DB!))
  await syncAllSeeds(store)
  await addCredential(store, plainVault, "groq", { key: "test-groq-ok" }, { validate: true })
  await addCredential(store, plainVault, "gemini", { key: "test-gemini-ok" }, { validate: true })
  const app = createApp({ store, vault: plainVault, token: TOKEN })

  const post = (path: string, body: unknown, token = TOKEN, extra: Record<string, string> = {}) =>
    app.fetch(
      new Request(`http://brain.test${path}`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${token}`, ...extra },
        body: JSON.stringify(body),
      }),
    )

  console.log("\nper-client tokens")
  const client = await issueClientToken(store, "client-a", { rpm: 20, rpd: 200, tpd: 200_000 })
  const clientChat = await post("/v1/chat/completions", { model: "brain/fast", messages: [{ role: "user", content: "client" }] }, client.secret)
  check("a client token is accepted", clientChat.status === 200, `${clientChat.status}`)
  check("the token label is the app key", (await store.appUsage("client-a", minuteBucket())).req >= 1)
  check("a client token is not admin", (await app.fetch(new Request("http://brain.test/v1/logs", { headers: { authorization: `Bearer ${client.secret}` } }))).status === 403)

  const limited = await issueClientToken(store, "only-fast", { rpm: 20, rpd: 200, tpd: 200_000, models: ["brain/fast"] })
  const denied = await post("/v1/chat/completions", { model: "brain/best", messages: [{ role: "user", content: "no" }] }, limited.secret)
  check("a model allowlist vetoes another alias", denied.status === 403, `${denied.status}`)
  const allowed = await post("/v1/chat/completions", { model: "brain/fast", messages: [{ role: "user", content: "yes" }] }, limited.secret)
  check("the allowlisted alias still answers", allowed.status === 200, `${allowed.status}`)

  await store.revokeToken("client-a")
  clearAuthCache()
  const revoked = await post("/v1/chat/completions", { model: "brain/fast", messages: [{ role: "user", content: "revoked" }] }, client.secret)
  check("revocation takes effect immediately", revoked.status === 401, `${revoked.status}`)

  const rotating = await issueClientToken(store, "rotating", { rpm: 17, rpd: 50, tpd: 1_000, models: ["brain/fast"] })
  await issueClientToken(store, "rotating")
  const rotatedRow = (await store.listTokens()).find((row) => row.label === "rotating")
  check("rotation preserves caps and allowlists", rotatedRow?.rpm === 17 && rotatedRow?.models === "brain/fast", JSON.stringify(rotatedRow))
  const rotatedOld = await post("/v1/chat/completions", { model: "brain/fast", messages: [{ role: "user", content: "old" }] }, rotating.secret)
  check("the old secret stops working after rotation", rotatedOld.status === 401, `${rotatedOld.status}`)

  console.log("\nidempotent retries")
  const idemHeaders = { "idempotency-key": "turn-1", "x-brain-app": "idem-test" }
  const before = mock.calls.chat
  const first = await post("/v1/chat/completions", { model: "brain/fast", messages: [{ role: "user", content: "idem" }] }, TOKEN, idemHeaders)
  const firstBody = await first.text()
  const second = await post("/v1/chat/completions", { model: "brain/fast", messages: [{ role: "user", content: "idem" }] }, TOKEN, idemHeaders)
  const secondBody = await second.text()
  check("the first call runs once", first.status === 200 && mock.calls.chat === before + 1, `${first.status} calls=${mock.calls.chat - before}`)
  check("the retry is replayed", second.status === 200 && second.headers.get("x-brain-idempotent") === "replay", `${second.status}`)
  check("the replay body is identical", firstBody === secondBody)
  check("the retry spends no provider call", mock.calls.chat === before + 1, `calls=${mock.calls.chat - before}`)

  const idemStream = await post("/v1/chat/completions", { model: "brain/fast", messages: [{ role: "user", content: "idem stream" }], stream: true }, TOKEN, { "idempotency-key": "turn-2" })
  check("streaming is not journaled as a body", idemStream.status === 200 && idemStream.headers.get("x-brain-idempotent") === null)
  await idemStream.text()

  console.log("\nopt-in exact cache")
  const cacheHeaders = { "x-brain-cache": "1", "x-brain-app": "cache-test" }
  const cacheBefore = mock.calls.chat
  const cache1 = await post("/v1/chat/completions", { model: "brain/fast", messages: [{ role: "user", content: "cache-me" }] }, TOKEN, cacheHeaders)
  await cache1.text()
  const cache2 = await post("/v1/chat/completions", { model: "brain/fast", messages: [{ role: "user", content: "cache-me" }] }, TOKEN, cacheHeaders)
  const cacheBody = (await cache2.json()) as any
  check("a cached response is a hit", cache2.headers.get("x-brain-cache") === "hit", `${cache2.status}`)
  check("the cached body is the answer", cacheBody.choices?.[0]?.message?.content === "mock:cache-me", JSON.stringify(cacheBody))
  check("the hit spends no provider call", mock.calls.chat === cacheBefore + 1, `calls=${mock.calls.chat - cacheBefore}`)
  const cacheStream = await post("/v1/chat/completions", { model: "brain/fast", messages: [{ role: "user", content: "cache-me" }], stream: true }, TOKEN, cacheHeaders)
  await cacheStream.text()
  check("a stream never reads the cache", cacheStream.headers.get("x-brain-cache") === null)

  // A cached body must not survive a narrowing of the token's model allowlist.
  const policyToken = await issueClientToken(store, "policy-cache", { rpm: 20, rpd: 200, tpd: 200_000, models: ["brain/best"] })
  const policyBody = { model: "brain/best", messages: [{ role: "user", content: "policy-cache" }] }
  const policyWarm = await post("/v1/chat/completions", policyBody, policyToken.secret, cacheHeaders)
  await policyWarm.text()
  const narrowed = await issueClientToken(store, "policy-cache", { models: ["brain/fast"] })
  const policyNarrowed = await post("/v1/chat/completions", policyBody, narrowed.secret, cacheHeaders)
  check("a cached answer cannot bypass a narrowed allowlist", policyNarrowed.status === 403, `${policyNarrowed.status}`)

  // A cache hit is still a request for the client's minute cap.
  const capToken = await issueClientToken(store, "cache-cap", { rpm: 2, rpd: 200, tpd: 200_000, models: ["brain/fast"] })
  const capBody = { model: "brain/fast", messages: [{ role: "user", content: "cache-cap" }] }
  const capWarm = await post("/v1/chat/completions", capBody, capToken.secret, cacheHeaders)
  await capWarm.text()
  const capHit = await post("/v1/chat/completions", capBody, capToken.secret, cacheHeaders)
  await capHit.text()
  const capThird = await post("/v1/chat/completions", capBody, capToken.secret, cacheHeaders)
  await capThird.text()
  check("a cache hit counts toward the app minute cap", (await store.appUsage("cache-cap", minuteBucket())).req === 2, JSON.stringify(await store.appUsage("cache-cap", minuteBucket())))
  check("the third cache hit is refused by the cap", capThird.status === 429, `${capThird.status}`)

  // A cache entry is dialect-specific: the same JSON is a different response
  // shape on /v1/messages, and returning the OpenAI object there is corruption.
  const crossBody = { model: "brain/fast", messages: [{ role: "user", content: "cross-dialect" }], max_tokens: 32 }
  const crossOpen = await post("/v1/chat/completions", crossBody, TOKEN, cacheHeaders)
  await crossOpen.text()
  const crossAnth = await post("/v1/messages", crossBody, TOKEN, cacheHeaders)
  const crossJson = (await crossAnth.json()) as any
  check("a cached OpenAI body is not replayed to Anthropic", crossAnth.headers.get("x-brain-cache") === null && crossJson.type === "message", `${crossAnth.headers.get("x-brain-cache")} ${JSON.stringify(crossJson).slice(0, 120)}`)

  console.log("\ncustom aliases are first-class models")
  registerAlias("brain/feature", "brain/fast")
  const modelList = (await (await app.fetch(new Request("http://brain.test/v1/models", { headers: { authorization: `Bearer ${TOKEN}` } }))).json()) as any
  check("a custom alias appears in /v1/models", modelList.data.some((model: any) => model.id === "brain/feature"))
  const customRes = await post("/v1/chat/completions", { model: "brain/feature", messages: [{ role: "user", content: "custom" }] }, TOKEN)
  check("a custom alias answers chat", customRes.status === 200, `${customRes.status}`)
  const aliasToken = await issueClientToken(store, "alias-scope", { rpm: 20, rpd: 200, tpd: 200_000, models: ["brain/feature"] })
  const aliasScoped = await post("/v1/chat/completions", { model: "brain/feature", messages: [{ role: "user", content: "scoped" }] }, aliasToken.secret)
  check("a token scoped to a custom alias can use it", aliasScoped.status === 200, `${aliasScoped.status}`)
  check("a provider wildcard covers the bare pin", allowsModel(["groq/*"], "groq"))

  console.log("\ncapability facts")
  await store.upsertModel({ provider: "groq", id: "tools-off", tier: "mid", vision: 0, embed: 0, caps: JSON.stringify({ tools: false, context: 4096 }) })
  const keys = await store.listKeys("groq")
  const toolBlocked = await resolveChoices(store, "groq/tools-off", { tools: true }, keys)
  const plainOk = await resolveChoices(store, "groq/tools-off", {}, keys)
  const tooLong = await resolveChoices(store, "groq/tools-off", { tokens: 9000 }, keys)
  check("a known tools:false model is skipped for a tool turn", toolBlocked.length === 0)
  check("the same model still serves a plain turn", plainOk.length === 1)
  check("a request larger than the known context skips the model", tooLong.length === 0)

  console.log("\nheadroom")
  resetHeadroom()
  noteHeadroom("k1", { rpm: 10, remainingRequests: 9 })
  check("a full window earns a positive bonus", headroomBonus("k1") > 0)
  noteExhausted("k1")
  check("a 429 zeroes the bonus", headroomBonus("k1") === 0)

  console.log("\nttfb and status counters")
  const groqKey = (await store.listKeys("groq"))[0]
  await store.recordOk(groqKey.id, 1, 123)
  await store.noteStatus(groqKey.id, 429)
  await store.noteStatus(groqKey.id, 401)
  const stat = (await store.stats()).get(groqKey.id)
  check("ttfb is recorded", (stat?.ttfb_ms ?? 0) > 0, JSON.stringify(stat))
  check("429/401 counters are recorded", stat?.n429 === 1 && stat?.n401 === 1, JSON.stringify(stat))

  console.log("\nprovider-backed token counting")
  const countRes = await post("/v1/messages/count_tokens", { model: "gemini/gemini-2.5-flash", messages: [{ role: "user", content: "count me" }] })
  const countJson = (await countRes.json()) as any
  check("gemini countTokens is used", countRes.headers.get("x-brain-count") === "gemini", `${countRes.headers.get("x-brain-count")}`)
  check("the provider number is returned", countJson.input_tokens === 42, JSON.stringify(countJson))
  const estimateRes = await post("/v1/messages/count_tokens", { model: "groq/openai/gpt-oss-20b", messages: [{ role: "user", content: "count me" }] })
  check("other providers fall back to the estimate", estimateRes.headers.get("x-brain-count") === "estimate")
  await estimateRes.text()
  const countDenied = await post("/v1/messages/count_tokens", { model: "gemini/gemini-2.5-flash", messages: [{ role: "user", content: "count" }] }, limited.secret)
  check("count_tokens honours the model allowlist", countDenied.status === 403, `${countDenied.status}`)

  console.log("\neval pays one request per probe")
  const evalUsageBefore = (await store.readUsage(groqKey.id, "1d", Math.floor(Date.now() / 86_400_000))).req
  const evalBefore = mock.calls.chat
  const evalSummary = await runEval(store, plainVault, { provider: "groq", model: "openai/gpt-oss-20b", limit: 1, force: true })
  const evalUsageAfter = (await store.readUsage(groqKey.id, "1d", Math.floor(Date.now() / 86_400_000))).req
  check("four probes make four upstream calls", evalSummary.models.length === 1 && mock.calls.chat - evalBefore === 4, `${mock.calls.chat - evalBefore}`)
  check("four probes reserve four request slots", evalUsageAfter - evalUsageBefore === 4, `${evalUsageAfter - evalUsageBefore}`)

  console.log("\naudio transcription")
  const form = new FormData()
  form.set("file", new File([new Uint8Array([1, 2, 3, 4])], "clip.mp3", { type: "audio/mpeg" }))
  form.set("model", "whisper-large-v3-turbo")
  const audioRes = await app.fetch(
    new Request("http://brain.test/v1/audio/transcriptions", { method: "POST", headers: { authorization: `Bearer ${TOKEN}` }, body: form }),
  )
  const audioJson = (await audioRes.json()) as any
  check("audio answers through groq", audioRes.status === 200 && audioRes.headers.get("x-brain-provider") === "groq", `${audioRes.status}`)
  check("the transcript round-trips", audioJson.text === "mock transcription", JSON.stringify(audioJson))
  check("the audio call is counted", mock.calls.audio === 1, `${mock.calls.audio}`)

  console.log("\naudio 5xx and network failures cool the key")
  const originalGroqBase = process.env.BRAIN_BASE_GROQ!
  const audioHome = mkdtempSync(join(tmpdir(), "brain-audio-fail-"))
  const audioDb = sqliteDb(join(audioHome, "brain.db"))
  const audioStore = await makeStore(audioDb)
  await syncAllSeeds(audioStore)
  await addCredential(audioStore, plainVault, "groq", { key: "test-groq-audio-500" }, { validate: false })
  const audioApp = createApp({ store: audioStore, vault: plainVault, token: TOKEN })
  let audioHits = 0
  const failing = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      if (req.url.endsWith("/audio/transcriptions")) {
        audioHits += 1
        return Response.json({ error: { message: "upstream exploded" } }, { status: 500 })
      }
      return new Response("not found", { status: 404 })
    },
  })
  try {
    process.env.BRAIN_BASE_GROQ = `http://127.0.0.1:${failing.port}/groq/v1`
    const failed = await audioRequest(audioApp)
    check("a 5xx audio response becomes a 503", failed.status === 503, `${failed.status}`)
    await failed.text()
    const cooled = (await audioStore.listKeys("groq"))[0]
    const afterFiveHundred = Date.now()
    check(
      "a 5xx audio response puts the key on a 60s cooldown",
      (cooled?.cooldown_until ?? 0) >= afterFiveHundred + 50_000 &&
        (cooled?.cooldown_until ?? 0) <= afterFiveHundred + 70_000 &&
        cooled?.last_error === "audio HTTP 500",
      JSON.stringify(cooled),
    )
    const failStat = (await audioStore.stats()).get(cooled!.id)
    check("a 5xx audio response records a breaker failure", failStat?.fail === 1 && failStat?.open_until === 0, JSON.stringify(failStat))
    const skipped = await audioRequest(audioApp)
    check("a cooled key is not retried for audio", skipped.status === 503 && audioHits === 1, `${skipped.status} hits=${audioHits}`)
    await skipped.text()

    // Clear only the cooldown, not the breaker stats: three real provider 5xxs
    // must open the circuit even though production would wait 60s between them.
    await audioStore.cooldown(cooled!.id, 0, "")
    const secondFive = await audioRequest(audioApp)
    await secondFive.text()
    await audioStore.cooldown(cooled!.id, 0, "")
    const thirdFive = await audioRequest(audioApp)
    await thirdFive.text()
    const openStat = (await audioStore.stats()).get(cooled!.id)
    check("three 5xx audio responses open the breaker", openStat?.fail === 3 && (openStat?.open_until ?? 0) > Date.now(), JSON.stringify(openStat))
    await audioStore.cooldown(cooled!.id, 0, "")
    const openSkipped = await audioRequest(audioApp)
    await openSkipped.text()
    check("an open audio breaker is not retried", openSkipped.status === 503 && audioHits === 3, `${openSkipped.status} hits=${audioHits}`)
  } finally {
    failing.stop(true)
    process.env.BRAIN_BASE_GROQ = originalGroqBase
    try {
      audioDb.close?.()
      rmSync(audioHome, { recursive: true, force: true })
    } catch {
      /* a locked temp file is not a test failure */
    }
  }

  const netHome = mkdtempSync(join(tmpdir(), "brain-audio-net-"))
  const netDb = sqliteDb(join(netHome, "brain.db"))
  const netStore = await makeStore(netDb)
  await syncAllSeeds(netStore)
  await addCredential(netStore, plainVault, "groq", { key: "test-groq-audio-net" }, { validate: false })
  const netApp = createApp({ store: netStore, vault: plainVault, token: TOKEN })
  const closedPort = await freePort()
  try {
    process.env.BRAIN_BASE_GROQ = `http://127.0.0.1:${closedPort}/groq/v1`
    const network = await audioRequest(netApp)
    check("a network audio failure becomes a 503", network.status === 503, `${network.status}`)
    await network.text()
    const netKey = (await netStore.listKeys("groq"))[0]
    const afterNetwork = Date.now()
    check(
      "a network audio failure also cools the key",
      (netKey?.cooldown_until ?? 0) >= afterNetwork + 50_000 &&
        (netKey?.cooldown_until ?? 0) <= afterNetwork + 70_000 &&
        /^audio:/.test(netKey?.last_error ?? ""),
      JSON.stringify(netKey),
    )
    const netStat = (await netStore.stats()).get(netKey!.id)
    check("a network audio failure records a breaker failure", netStat?.fail === 1, JSON.stringify(netStat))
    const netAgain = await audioRequest(netApp)
    check("the network-cooled key is skipped", netAgain.status === 503, `${netAgain.status}`)
    await netAgain.text()
    const netSkippedStat = (await netStore.stats()).get(netKey!.id)
    check("the skipped network request spends no second breaker failure", netSkippedStat?.fail === 1, JSON.stringify(netSkippedStat))
  } finally {
    process.env.BRAIN_BASE_GROQ = originalGroqBase
    try {
      netDb.close?.()
      rmSync(netHome, { recursive: true, force: true })
    } catch {
      /* a locked temp file is not a test failure */
    }
  }

  console.log("\nstats")
  const statsRes = await app.fetch(new Request("http://brain.test/v1/stats", { headers: { authorization: `Bearer ${TOKEN}` } }))
  const statsJson = (await statsRes.json()) as any
  check("admin can read stats", statsRes.status === 200, `${statsRes.status}`)
  check("stats list each key without secrets", Array.isArray(statsJson.keys) && statsJson.keys.length >= 2 && !JSON.stringify(statsJson).includes("test-groq-ok"))
  const clientStats = await app.fetch(new Request("http://brain.test/v1/stats", { headers: { authorization: `Bearer ${limited.secret}` } }))
  check("a client token cannot read stats", clientStats.status === 403, `${clientStats.status}`)
  const clientUsage = await app.fetch(new Request("http://brain.test/v1/usage", { headers: { authorization: `Bearer ${limited.secret}` } }))
  check("a client token cannot read the global pool", clientUsage.status === 403, `${clientUsage.status}`)

  console.log("\nhosted token reconciliation")
  const seedHome = mkdtempSync(join(tmpdir(), "brain-seed-"))
  const seedStore = await makeStore(sqliteDb(join(seedHome, "brain.db")))
  await seedClientTokens(seedStore, JSON.stringify([{ label: "seed", token: "seed-secret-1111111111", rpm: 5, models: ["brain/fast"] }]))
  const firstSeed = await resolveAuth(seedStore, "seed-secret-1111111111", TOKEN)
  check("a seeded secret resolves", firstSeed?.label === "seed", JSON.stringify(firstSeed))
  await seedClientTokens(seedStore, JSON.stringify([{ label: "seed", token: "seed-secret-2222222222", rpm: 5 }]))
  const oldSeed = await resolveAuth(seedStore, "seed-secret-1111111111", TOKEN)
  const newSeed = await resolveAuth(seedStore, "seed-secret-2222222222", TOKEN)
  check("a re-seed rotates the secret instead of adding a second row", oldSeed === null && newSeed?.label === "seed", JSON.stringify({ oldSeed, newSeed }))
  check("only one active row remains for the label", (await seedStore.listTokens()).filter((row) => row.label === "seed" && row.revoked_at === 0).length === 1)
  await seedClientTokens(seedStore, JSON.stringify([
    { label: "dup", token: "dup-secret-1111111111", rpm: 5 },
    { label: "dup", token: "dup-secret-2222222222", rpm: 5 },
  ]))
  const dupOld = await resolveAuth(seedStore, "dup-secret-1111111111", TOKEN)
  const dupNew = await resolveAuth(seedStore, "dup-secret-2222222222", TOKEN)
  check("duplicate seed labels leave one working secret", dupOld === null && dupNew?.label === "dup", JSON.stringify({ dupOld, dupNew }))
  check("duplicate seed labels leave one active row", (await seedStore.listTokens()).filter((row) => row.label === "dup" && row.revoked_at === 0).length === 1)
  await seedClientTokens(seedStore, "[]")
  const removedSeed = await resolveAuth(seedStore, "seed-secret-2222222222", TOKEN)
  check("an empty seed list revokes every client secret", removedSeed === null, JSON.stringify(removedSeed))

  mock.stop(true)
  console.log(`\n${pass} passed, ${fail} failed`)
  process.exit(fail ? 1 : 0)
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
