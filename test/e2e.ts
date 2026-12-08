/**
 * End-to-end checks for the gateway against test/mock.ts.
 *
 * Run with `bun test/e2e.ts`. Nothing here touches a real provider, a real key
 * or your real ~/.brain: the database lives in a temp directory.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { startMock } from "./mock"
import { createApp, readyGate } from "../src/app"
import { originFor } from "../src/config"
import { plainVault } from "../src/crypto/vault"
import { addCredential, removeCredential, warmVault } from "../src/keys/pool"
import { resolveChoices, syncAllSeeds } from "../src/router/ladder"
import { warmAliases } from "../src/router/warmup"
import { sqliteDb } from "../src/store/db-sqlite"
import { SCHEMA, dayBucket, makeStore, minuteBucket } from "../src/store/store"
import { CachedVault } from "../src/crypto/seal"
import { applyModelList, refreshStaleModels } from "../src/providers/refresh"
import { extractModelIds } from "../src/providers/discover"
import { providerById } from "../src/providers/catalog"

const HOME = mkdtempSync(join(tmpdir(), "brain-e2e-"))
const DB = join(HOME, "brain.db")
process.env.BRAIN_HOME = HOME
process.env.BRAIN_DB = DB
process.env.BRAIN_BASE_GROQ = "http://127.0.0.1:9911/groq/v1"
process.env.BRAIN_BASE_GEMINI = "http://127.0.0.1:9911/gemini/v1beta/openai"
process.env.BRAIN_BASE_OPENROUTER = "http://127.0.0.1:9911/openrouter/api/v1"
process.env.BRAIN_BASE_OPENAI = "http://127.0.0.1:9911/openai/v1"
process.env.NO_COLOR = "1"

const TOKEN = "sk-test-token-1234"

let pass = 0
let fail = 0

function check(name: string, condition: boolean, detail?: string): void {
  if (condition) {
    pass += 1
    console.log(`  ok   ${name}`)
    return
  }
  fail += 1
  console.log(`  FAIL ${name}${detail ? `\n       ${detail.slice(0, 400)}` : ""}`)
}

function parseSSE(text: string): { event?: string; data: string }[] {
  return text
    .split("\n\n")
    .filter((frame) => frame.trim())
    .map((frame) => {
      const lines = frame.split("\n")
      const event = lines.find((l) => l.startsWith("event:"))?.slice(6).trim()
      const data = lines
        .filter((l) => l.startsWith("data:"))
        .map((l) => l.slice(5).trim())
        .join("\n")
      return { event, data }
    })
    .filter((f) => f.data)
}

async function cli(args: string[], env: Record<string, string>, timeoutMs = 20_000): Promise<{ code: number; out: string; err: string }> {
  const proc = Bun.spawn({
    cmd: [process.execPath, "bin/brain.ts", ...args],
    cwd: process.cwd(),
    env: { ...process.env, ...env } as Record<string, string>,
    stdout: "pipe",
    stderr: "pipe",
    timeout: timeoutMs,
  })
  const outP = new Response(proc.stdout).text()
  const errP = new Response(proc.stderr).text()
  const code = await proc.exited
  return { code, out: await outP, err: await errP }
}

async function main(): Promise<void> {
  const server = startMock(9911)
  const store = await makeStore(sqliteDb(DB))
  await syncAllSeeds(store)
  const vault = plainVault
  const app = createApp({ store, vault, token: TOKEN })

  const request = (path: string, body: unknown, token: string | null = TOKEN) => {
    const headers: Record<string, string> = { "content-type": "application/json" }
    if (token) headers.authorization = `Bearer ${token}`
    return app.fetch(
      new Request(`http://brain.test${path}`, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
      }),
    )
  }

  await addCredential(store, vault, "groq", { key: "test-groq-ok" }, { validate: true })
  await addCredential(store, vault, "gemini", { key: "test-gemini-ok" }, { validate: true })

  console.log("\nauth")
  const unauth = await app.fetch(
    new Request("http://brain.test/v1/chat/completions", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" }),
  )
  check("no token is rejected", unauth.status === 401)
  const wrong = await request("/v1/chat/completions", { model: "brain/fast", messages: [] }, "nope")
  check("wrong token is rejected", wrong.status === 401)
  const modelsRes = await app.fetch(new Request("http://brain.test/v1/models", { headers: { authorization: `Bearer ${TOKEN}` } }))
  const modelsJson = (await modelsRes.json()) as any
  check("model list exposes aliases", modelsJson.data.some((m: any) => m.id === "brain/fast"))

  console.log("\nopenai dialect")
  const openaiRes = await request("/v1/chat/completions", { model: "brain/standard", messages: [{ role: "user", content: "hello" }] })
  const openaiJson = (await openaiRes.json()) as any
  check("200", openaiRes.status === 200, JSON.stringify(openaiJson))
  check("content round-trips", openaiJson.choices?.[0]?.message?.content === "mock:hello", JSON.stringify(openaiJson))
  check("routed to groq", openaiRes.headers.get("x-brain-provider") === "groq")
  check("usage reported", openaiJson.usage?.total_tokens === 18)

  const openaiStream = await request("/v1/chat/completions", { model: "brain/standard", messages: [{ role: "user", content: "hello" }], stream: true })
  const openaiFrames = parseSSE(await openaiStream.text())
  const openaiText = openaiFrames
    .filter((f) => f.data !== "[DONE]")
    .map((f) => JSON.parse(f.data).choices?.[0]?.delta?.content ?? "")
    .join("")
  check("stream terminates with [DONE]", openaiFrames.some((f) => f.data === "[DONE]"))
  check("stream text round-trips", openaiText === "mock:hello", JSON.stringify(openaiText))
  check("stream sends finish_reason", openaiFrames.some((f) => f.data !== "[DONE]" && JSON.parse(f.data).choices?.[0]?.finish_reason === "stop"))

  console.log("\nanthropic dialect")
  const anthropicRes = await request("/v1/messages", {
    model: "brain/best",
    max_tokens: 64,
    system: "be terse",
    messages: [{ role: "user", content: "claude" }],
  })
  const anthropicJson = (await anthropicRes.json()) as any
  check("200", anthropicRes.status === 200, JSON.stringify(anthropicJson))
  check("message shape", anthropicJson.type === "message" && anthropicJson.role === "assistant")
  check("text block", anthropicJson.content?.[0]?.text === "mock:claude", JSON.stringify(anthropicJson))
  check("stop_reason", anthropicJson.stop_reason === "end_turn")
  check("usage mapped", anthropicJson.usage?.input_tokens === 11 && anthropicJson.usage?.output_tokens === 7)

  const anthropicStream = await request("/v1/messages", {
    model: "brain/best",
    max_tokens: 64,
    messages: [{ role: "user", content: "claude" }],
    stream: true,
  })
  const anthropicFrames = parseSSE(await anthropicStream.text())
  const anthropicText = anthropicFrames
    .filter((f) => f.event === "content_block_delta")
    .map((f) => JSON.parse(f.data).delta?.text ?? "")
    .join("")
  check("message_start", anthropicFrames.some((f) => f.event === "message_start"))
  check("text deltas", anthropicText === "mock:claude", JSON.stringify(anthropicText))
  check("message_stop", anthropicFrames.some((f) => f.event === "message_stop"))
  check("message_delta carries usage", anthropicFrames.some((f) => f.event === "message_delta" && JSON.parse(f.data).usage?.output_tokens === 7))

  console.log("\nresponses dialect")
  const responsesRes = await request("/v1/responses", { model: "brain/fast", input: "codex" })
  const responsesJson = (await responsesRes.json()) as any
  check("200", responsesRes.status === 200, JSON.stringify(responsesJson))
  check("response object", responsesJson.object === "response" && responsesJson.status === "completed")
  check("output_text", responsesJson.output?.[0]?.content?.[0]?.text === "mock:codex", JSON.stringify(responsesJson))
  check("usage", responsesJson.usage?.total_tokens === 18)

  const responsesStream = await request("/v1/responses", { model: "brain/fast", input: "codex", stream: true })
  const responsesFrames = parseSSE(await responsesStream.text())
  const completed = responsesFrames.find((f) => f.event === "response.completed")
  check("response.completed", Boolean(completed))
  check("completed payload has text", JSON.parse(completed?.data ?? "{}").response?.output?.[0]?.content?.[0]?.text === "mock:codex")
  check("text delta events", responsesFrames.some((f) => f.event === "response.output_text.delta"))

  console.log("\ntools and images")
  const tools = [{ type: "function", function: { name: "get_weather", description: "weather", parameters: { type: "object", properties: {} } } }]
  const toolJson = (await (
    await request("/v1/chat/completions", { model: "brain/standard", messages: [{ role: "user", content: "TOOL please" }], tools })
  ).json()) as any
  check("openai tool_calls", toolJson.choices?.[0]?.message?.tool_calls?.[0]?.function?.name === "get_weather", JSON.stringify(toolJson))
  check("finish_reason tool_calls", toolJson.choices?.[0]?.finish_reason === "tool_calls")

  const anthropicTool = (await (
    await request("/v1/messages", {
      model: "brain/standard",
      max_tokens: 64,
      messages: [{ role: "user", content: "TOOL please" }],
      tools: [{ name: "get_weather", input_schema: { type: "object", properties: {} } }],
    })
  ).json()) as any
  check("anthropic tool_use block", anthropicTool.content?.some((b: any) => b.type === "tool_use" && b.name === "get_weather"), JSON.stringify(anthropicTool))
  check("anthropic stop_reason tool_use", anthropicTool.stop_reason === "tool_use")

  const visionChoices = await resolveChoices(store, "brain/vision", {})
  check("vision alias only offers vision models", visionChoices.length > 0 && visionChoices.every((c) => c.vision))

  console.log("\nembeddings")
  const embedRes = await request("/v1/embeddings", { model: "brain/embed", input: "hi" })
  const embedJson = (await embedRes.json()) as any
  check("200", embedRes.status === 200, JSON.stringify(embedJson))
  check("vector returned", Array.isArray(embedJson.data?.[0]?.embedding))

  const embedHome = mkdtempSync(join(tmpdir(), "brain-embed-"))
  const embedStore = await makeStore(sqliteDb(join(embedHome, "brain.db")))
  await syncAllSeeds(embedStore)
  const embedApp = createApp({ store: embedStore, vault: plainVault, token: TOKEN })
  await addCredential(embedStore, plainVault, "gemini", { key: "test-gemini-ok" }, { validate: true })
  await embedStore.upsertModel({ provider: "gemini", id: "text-embedding-ratelimited", tier: "mid", vision: 0, embed: 1 })
  const embedLimited = await embedApp.fetch(
    new Request("http://brain.test/v1/embeddings", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${TOKEN}` },
      body: JSON.stringify({ model: "gemini/text-embedding-ratelimited", input: "hi" }),
    }),
  )
  check(
    "an embeddings 429 retires the model, not the key",
    embedLimited.status === 503 &&
      (await embedStore.listKeys("gemini")).every((k) => k.cooldown_until === 0) &&
      (await embedStore.listModels("gemini")).some((m) => m.id === "text-embedding-ratelimited" && m.gone_until > Date.now()),
    `${embedLimited.status}`,
  )
  check("served by gemini", embedRes.headers.get("x-brain-provider") === "gemini")

  console.log("\nbudget")
  const groqKeys = await store.listKeys("groq")
  const usage = await store.readUsage(groqKeys[0].id, "1d", dayBucket())
  check("daily usage recorded", usage.req >= 1 && usage.tok > 0, JSON.stringify(usage))
  const appUsage = await store.appUsage("unlabelled", Math.floor(Date.now() / 60000))
  check("per-app usage recorded", appUsage.req >= 1)

  console.log("\nopenrouter free shelf")
  await addCredential(store, vault, "openrouter", { key: "test-openrouter-ok" }, { validate: true })
  const orModels = await store.listModels("openrouter")
  check("free models discovered", orModels.some((m) => m.id.endsWith(":free")))
  check("paid models excluded", orModels.every((m) => m.id.endsWith(":free")))

  console.log("\nbounded discovery")
  const refreshHome = mkdtempSync(join(tmpdir(), "brain-refresh-"))
  const refreshStore = await makeStore(sqliteDb(join(refreshHome, "brain.db")))
  await syncAllSeeds(refreshStore)
  const slowBase = "http://127.0.0.1:9911/slow/v1"
  const fastBase = "http://127.0.0.1:9911/other/v1"
  const previousOpenrouter = process.env.BRAIN_BASE_OPENROUTER
  process.env.BRAIN_BASE_OPENROUTER = slowBase
  process.env.BRAIN_BASE_CEREBRAS = fastBase
  try {
    await addCredential(refreshStore, plainVault, "openrouter", { key: "test-openrouter-ok" }, { validate: false })
    await addCredential(refreshStore, plainVault, "cerebras", { key: "test-cerebras-ok" }, { validate: false })
    const discoverStart = Date.now()
    const bounded = await refreshStaleModels(refreshStore, plainVault, { budgetMs: 300 })
    const discoverMs = Date.now() - discoverStart
    check("a stalled provider cannot hold discovery past the budget", discoverMs < 1_500, `took ${discoverMs}ms`)
    check(
      "the provider that answered is stored",
      (await refreshStore.modelsFetchedAt("cerebras")) > 0 && (await refreshStore.listModels("cerebras")).length > 0,
    )
    check("the provider that stalled wrote nothing", (await refreshStore.modelsFetchedAt("openrouter")) === 0)
    check("the stalled provider is reported for a retry", bounded.pending === 1, JSON.stringify(bounded))
  } finally {
    if (previousOpenrouter) process.env.BRAIN_BASE_OPENROUTER = previousOpenrouter
    delete process.env.BRAIN_BASE_CEREBRAS
  }

  console.log("\na revoked key does not hide the working one")
  const revokedHome = mkdtempSync(join(tmpdir(), "brain-revoked-"))
  const revokedStore = await makeStore(sqliteDb(join(revokedHome, "brain.db")))
  await syncAllSeeds(revokedStore)
  await addCredential(revokedStore, plainVault, "openrouter", { key: "test-bad-key-000" }, { validate: false })
  await Bun.sleep(5) // listKeys orders by created_at
  await addCredential(revokedStore, plainVault, "openrouter", { key: "test-openrouter-ok" }, { validate: false })
  const revokedResult = await refreshStaleModels(revokedStore, plainVault, { budgetMs: 5_000 })
  check(
    "discovery moves on to the next key",
    revokedResult.models > 0 && (await revokedStore.listModels("openrouter")).some((m) => m.id.endsWith(":free")),
    JSON.stringify(revokedResult),
  )
  check("the rejected key is marked invalid", (await revokedStore.listKeys("openrouter")).filter((k) => k.status === "invalid").length === 1)

  console.log("\na mirror without /models is not re-fetched every boot")
  const mirrorHome = mkdtempSync(join(tmpdir(), "brain-mirror-"))
  const mirrorStore = await makeStore(sqliteDb(join(mirrorHome, "brain.db")))
  await syncAllSeeds(mirrorStore)
  process.env.BRAIN_BASE_NVIDIA = "http://127.0.0.1:9911/chatonly/v1"
  try {
    await addCredential(mirrorStore, plainVault, "nvidia", { key: "test-nvidia-ok" }, { validate: false })
    const first = await refreshStaleModels(mirrorStore, plainVault, { budgetMs: 500 })
    const second = await refreshStaleModels(mirrorStore, plainVault, { budgetMs: 500 })
    check("a 404 model list still counts as an answer", first.pending === 0 && (await mirrorStore.modelsFetchedAt("nvidia")) > 0, JSON.stringify(first))
    check("the next pass skips it", second.pending === 0 && second.models === 0)
  } finally {
    delete process.env.BRAIN_BASE_NVIDIA
  }

  console.log("\nschema")
  const schemaText = await Bun.file("src/store/schema.sql").text()
  const norm = (s: string) => s.replace(/\s+/g, " ").trim()
  check("schema.sql matches the embedded schema", norm(schemaText) === norm(SCHEMA))

  console.log("\nprovider pinning and the free ladder")
  const groqOnly = await resolveChoices(store, "groq", {})
  check("a bare provider id pins that provider", groqOnly.length > 0 && groqOnly.every((c) => c.provider.id === "groq"))
  await addCredential(store, vault, "openai", { key: "test-openai-ok" }, { validate: true })
  const ladder = await resolveChoices(store, "brain/standard", {})
  check("a bring-your-own provider never joins an alias ladder", ladder.every((c) => c.provider.kind === "free"))
  const pinned = await resolveChoices(store, "openai/mock/model", {})
  check("a bring-your-own provider is still reachable when pinned", pinned.some((c) => c.provider.id === "openai"))

  console.log("\nlearned limits")
  const published = { rpm: 10, rpd: 100, tpd: 100_000 }
  const once = await store.tightenLimits("groq", published, published, 0.8)
  check("a 429 tightens the window", once.rpm === 8, JSON.stringify(once))
  const twice = await store.tightenLimits("groq", once, published, 0.8)
  check("tightening never collapses capacity", twice.rpm >= 3, JSON.stringify(twice))
  const again = await store.tightenLimits("groq", twice, published, 0.8)
  check("a burst of 429s cannot ratchet the key twice in ten minutes", again.rpm === twice.rpm, JSON.stringify(again))

  console.log("\nsecret containment")
  const openaiKey = (await store.listKeys("openai"))[0]
  await store.setKeySecret(openaiKey.id, "dpapi:AAAA", "...bad", openaiKey.fingerprint)
  let startupOk = true
  try {
    const strict = new CachedVault({
      kind: "test",
      seal: async (s: string) => s,
      unseal: async (s: string) => {
        if (s.startsWith("dpapi:")) throw new Error("cannot decrypt this blob")
        return s
      },
    })
    await warmVault(store, strict)
  } catch {
    startupOk = false
  }
  check("one unreadable secret does not block startup", startupOk)

  console.log("\nfailover")
  for (const key of await store.listKeys("groq")) await removeCredential(store, key.id)
  await addCredential(store, vault, "groq", { key: "test-groq-limit" }, { validate: true })
  const failoverRes = await request("/v1/chat/completions", { model: "brain/standard", messages: [{ role: "user", content: "failover" }] })
  const failoverJson = (await failoverRes.json()) as any
  check("still answers after a 429", failoverRes.status === 200, JSON.stringify(failoverJson))
  check(
    "fell through to gemini",
    failoverRes.headers.get("x-brain-provider") === "gemini",
    `provider=${failoverRes.headers.get("x-brain-provider")} attempts=${failoverRes.headers.get("x-brain-attempts")} body=${JSON.stringify(failoverJson)}`,
  )
  check("content survived failover", failoverJson.choices?.[0]?.message?.content === "mock:failover")

  const limited = await store.listKeys("groq")
  const limitedModels = await store.listModels("groq")
  check(
    "429 retires the model, not the key",
    limited.every((k) => k.cooldown_until === 0) && limitedModels.some((m) => m.gone_until > Date.now()),
    JSON.stringify({ cooldowns: limited.map((k) => k.cooldown_until), gone: limitedModels.filter((m) => m.gone_until > Date.now()).map((m) => m.id) }),
  )
  const cooled = await request("/v1/chat/completions", { model: "brain/standard", messages: [{ role: "user", content: "again" }] })
  check("the next request still answers from another provider", cooled.headers.get("x-brain-provider") === "gemini")

  console.log("\nexhaustion")
  for (const key of await store.listKeys("gemini")) await removeCredential(store, key.id)
  for (const key of await store.listKeys("openrouter")) await removeCredential(store, key.id)
  for (const key of await store.listKeys("groq")) await removeCredential(store, key.id)
  await addCredential(store, vault, "groq", { key: "test-groq-flaky" }, { validate: true })
  const deadRes = await request("/v1/chat/completions", { model: "brain/best", messages: [{ role: "user", content: "nope" }] })
  const deadJson = (await deadRes.json()) as any
  check("503 when every pool fails", deadRes.status === 503, JSON.stringify(deadJson))
  check("retry-after set", Boolean(deadRes.headers.get("retry-after")))
  check("explains what to add", /brain add/.test(deadJson.error?.message ?? ""), JSON.stringify(deadJson))
  check("clarifies it is not a key bug", /grown|busy|spent|rejected|exploded/i.test(deadJson.error?.message ?? ""))

  console.log("\na degraded provider cannot starve a healthy one")
  const starveHome = mkdtempSync(join(tmpdir(), "brain-starve-"))
  const starveStore = await makeStore(sqliteDb(join(starveHome, "brain.db")))
  await syncAllSeeds(starveStore)
  const starveApp = createApp({ store: starveStore, vault: plainVault, token: TOKEN })
  await addCredential(starveStore, plainVault, "groq", { key: "test-groq-flaky" }, { validate: true })
  await addCredential(starveStore, plainVault, "openrouter", { key: "test-openrouter-ok" }, { validate: true })
  // One provider with many models is the case that used to eat every attempt.
  for (let i = 0; i < 10; i += 1) {
    await starveStore.upsertModel({ provider: "groq", id: `filler-${i}`, tier: "mid", vision: 0, embed: 0 })
  }
  const starveRes = await starveApp.fetch(
    new Request("http://brain.test/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${TOKEN}` },
      body: JSON.stringify({ model: "brain/standard", messages: [{ role: "user", content: "starve" }] }),
    }),
  )
  const starveProvider = starveRes.headers.get("x-brain-provider")
  const starveAttempts = Number(starveRes.headers.get("x-brain-attempts") ?? 0)
  check(
    "one failure retires the key and the next provider answers",
    starveRes.status === 200 && starveProvider === "openrouter" && starveAttempts <= 3,
    `status=${starveRes.status} provider=${starveProvider} attempts=${starveAttempts}`,
  )

  console.log("\na model-level 5xx keeps the key in play")
  const modelHome = mkdtempSync(join(tmpdir(), "brain-model-"))
  const modelStore = await makeStore(sqliteDb(join(modelHome, "brain.db")))
  await syncAllSeeds(modelStore)
  const modelApp = createApp({ store: modelStore, vault: plainVault, token: TOKEN })
  await addCredential(modelStore, plainVault, "groq", { key: "test-groq-ok" }, { validate: true })
  // Sorts first among groq's mid models, so it is the candidate that fails.
  await modelStore.upsertModel({ provider: "groq", id: "aaa-overloaded", tier: "mid", vision: 0, embed: 0 })
  const modelRes = await modelApp.fetch(
    new Request("http://brain.test/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${TOKEN}` },
      body: JSON.stringify({ model: "brain/standard", messages: [{ role: "user", content: "model" }] }),
    }),
  )
  check(
    "the next model on the same key answers",
    modelRes.status === 200 && modelRes.headers.get("x-brain-provider") === "groq" && modelRes.headers.get("x-brain-model") !== "aaa-overloaded",
    `status=${modelRes.status} model=${modelRes.headers.get("x-brain-model")} attempts=${modelRes.headers.get("x-brain-attempts")}`,
  )

  console.log("\na per-model 429 does not retire the key")
  const quotaHome = mkdtempSync(join(tmpdir(), "brain-quota-"))
  const quotaStore = await makeStore(sqliteDb(join(quotaHome, "brain.db")))
  await syncAllSeeds(quotaStore)
  const quotaApp = createApp({ store: quotaStore, vault: plainVault, token: TOKEN })
  await addCredential(quotaStore, plainVault, "groq", { key: "test-groq-ok" }, { validate: true })
  await quotaStore.upsertModel({ provider: "groq", id: "aaa-ratelimited", tier: "mid", vision: 0, embed: 0 })
  const quotaRes = await quotaApp.fetch(
    new Request("http://brain.test/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${TOKEN}` },
      body: JSON.stringify({ model: "brain/standard", messages: [{ role: "user", content: "quota" }] }),
    }),
  )
  check(
    "a per-model quota error leaves the rest of the key usable",
    quotaRes.status === 200 && quotaRes.headers.get("x-brain-model") !== "aaa-ratelimited",
    `status=${quotaRes.status} model=${quotaRes.headers.get("x-brain-model")}`,
  )

  console.log("\ndiscovered ids are cleaned up")
  const cleanHome = mkdtempSync(join(tmpdir(), "brain-clean-"))
  const cleanStore = await makeStore(sqliteDb(join(cleanHome, "brain.db")))
  const listed = extractModelIds(
    JSON.stringify({
      data: [
        { id: "models/gemini-3.8-flash" },
        { id: "models/aqa" },
        { id: "models/gemini-2.5-flash-image" },
        { id: "models/gemini-2.5-flash-preview-tts" },
        { id: "models/antigravity-preview-latest" },
        { id: "models/gemini-4-live" },
        { id: "models/gemini-3.8-live" },
        { id: "models/gemini-omni-1.2-flash" },
        { id: "gpt-4o-realtime-preview" },
        { id: "whisper-1" },
        { id: "models/gemini-embedding-001" },
      ],
    }),
  )
  await cleanStore.upsertModel({ provider: "gemini", id: "gemini-2.0-flash", tier: "mid", vision: 0, embed: 0 })
  await applyModelList(cleanStore, providerById("gemini")!, listed)
  const cleanRows = await cleanStore.listModels("gemini")
  const cleanIds = cleanRows.filter((m) => m.gone_until === 0).map((m) => m.id).sort()
  check("models/ prefix stripped and non-chat models dropped", cleanIds.join(",") === "gemini-3.8-flash,gemini-embedding-001", cleanIds.join(","))
  check(
    "a model the provider no longer lists is retired",
    cleanRows.some((m) => m.id === "gemini-2.0-flash" && m.gone_until > Date.now()),
    JSON.stringify(cleanRows.map((m) => [m.id, m.gone_until])),
  )
  await cleanStore.upsertModel({ provider: "gemini", id: "gemini-2.0-flash", tier: "mid", vision: 0, embed: 0 })
  check(
    "a refresh does not resurrect a retired model",
    (await cleanStore.listModels("gemini")).some((m) => m.id === "gemini-2.0-flash" && m.gone_until > Date.now()),
  )
  check("extractModelIds strips models/", extractModelIds('{"data":[{"id":"models/aqa"}]}')[0] === "aqa")

  const refreshKeyHome = mkdtempSync(join(tmpdir(), "brain-refresh-key-"))
  const refreshKeyStore = await makeStore(sqliteDb(join(refreshKeyHome, "brain.db")))
  await addCredential(refreshKeyStore, plainVault, "gemini", { key: "test-gemini-ok" }, { validate: false })
  const beforeRefresh = (await refreshKeyStore.listModels("gemini")).length
  const refreshed = await addCredential(refreshKeyStore, plainVault, "gemini", { key: "test-gemini-ok" }, { validate: true })
  console.log("\na model the provider cannot serve chat is retired")
  const capHome = mkdtempSync(join(tmpdir(), "brain-cap-"))
  const capStore = await makeStore(sqliteDb(join(capHome, "brain.db")))
  await syncAllSeeds(capStore)
  const capApp = createApp({ store: capStore, vault: plainVault, token: TOKEN })
  await addCredential(capStore, plainVault, "groq", { key: "test-groq-ok" }, { validate: true })
  // Only the three models below are live, so the good one is reached last.
  await capStore.markModelsGone("groq", (await capStore.listModels("groq")).map((m) => m.id))
  await capStore.upsertModel({ provider: "groq", id: "aaa-cannotchat", tier: "mid", vision: 0, embed: 0 })
  await capStore.upsertModel({ provider: "groq", id: "aab-cannotchat", tier: "mid", vision: 0, embed: 0 })
  await capStore.upsertModel({ provider: "groq", id: "zzz-ok", tier: "mid", vision: 0, embed: 0 })
  const capRes = await capApp.fetch(
    new Request("http://brain.test/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${TOKEN}` },
      body: JSON.stringify({ model: "brain/standard", messages: [{ role: "user", content: "chat" }] }),
    }),
  )
  check(
    "two chat-incapable models do not retire the key",
    capRes.status === 200 && capRes.headers.get("x-brain-model") === "zzz-ok",
    `status=${capRes.status} model=${capRes.headers.get("x-brain-model")}`,
  )
  check(
    "both chat-incapable models are marked gone",
    (await capStore.listModels("groq")).filter((m) => m.id.endsWith("cannotchat") && m.gone_until > Date.now()).length === 2,
  )

  console.log("\na malformed request does not retire the model")
  const bodyHome = mkdtempSync(join(tmpdir(), "brain-body-"))
  const bodyStore = await makeStore(sqliteDb(join(bodyHome, "brain.db")))
  await syncAllSeeds(bodyStore)
  const bodyApp = createApp({ store: bodyStore, vault: plainVault, token: TOKEN })
  await addCredential(bodyStore, plainVault, "groq", { key: "test-groq-ok" }, { validate: true })
  await bodyStore.upsertModel({ provider: "groq", id: "bbb-badbody", tier: "mid", vision: 0, embed: 0 })
  const bodyRes = await bodyApp.fetch(
    new Request("http://brain.test/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${TOKEN}` },
      body: JSON.stringify({ model: "groq/bbb-badbody", messages: [{ role: "user", content: "chat" }] }),
    }),
  )
  check(
    "a body-level 400 leaves the model live",
    bodyRes.status === 503 && (await bodyStore.listModels("groq")).some((m) => m.id === "bbb-badbody" && m.gone_until === 0),
    `${bodyRes.status}`,
  )

  console.log("\nstartup warm-up proves each alias head")
  const warmHome = mkdtempSync(join(tmpdir(), "brain-warm-"))
  const warmStore = await makeStore(sqliteDb(join(warmHome, "brain.db")))
  await syncAllSeeds(warmStore)
  await addCredential(warmStore, plainVault, "groq", { key: "test-groq-ok" }, { validate: true })
  await warmStore.markModelsGone("groq", (await warmStore.listModels("groq")).map((m) => m.id))
  await warmStore.upsertModel({ provider: "groq", id: "aaa-cannotchat", tier: "mid", vision: 0, embed: 0 })
  await warmStore.upsertModel({ provider: "groq", id: "zzz-ok", tier: "mid", vision: 0, embed: 0 })
  const warm = await warmAliases({ store: warmStore, vault: plainVault })
  check(
    "the head that cannot chat is retired before the port opens",
    warm.retired.includes("groq/aaa-cannotchat") &&
      (await warmStore.listModels("groq")).some((m) => m.id === "aaa-cannotchat" && m.gone_until > Date.now()),
    JSON.stringify(warm),
  )
  const warmApp = createApp({ store: warmStore, vault: plainVault, token: TOKEN })
  const warmRes = await warmApp.fetch(
    new Request("http://brain.test/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${TOKEN}` },
      body: JSON.stringify({ model: "brain/standard", messages: [{ role: "user", content: "first try" }] }),
    }),
  )
  check("a probe is one live call per model", warm.checked === 2, JSON.stringify(warm))
  check(
    "the first real request after warm-up answers first try",
    warmRes.status === 200 && warmRes.headers.get("x-brain-attempts") === "1" && warmRes.headers.get("x-brain-model") === "zzz-ok",
    `status=${warmRes.status} model=${warmRes.headers.get("x-brain-model")} attempts=${warmRes.headers.get("x-brain-attempts")}`,
  )

  console.log("\nconcurrent alias heads cannot overdraw the minute")
  const capWarmHome = mkdtempSync(join(tmpdir(), "brain-warm-cap-"))
  const capWarmStore = await makeStore(sqliteDb(join(capWarmHome, "brain.db")))
  await syncAllSeeds(capWarmStore)
  await addCredential(capWarmStore, plainVault, "groq", { key: "test-groq-ok" }, { validate: true })
  await capWarmStore.markModelsGone("groq", (await capWarmStore.listModels("groq")).map((m) => m.id))
  for (const [id, tier] of [
    ["aaa-cannotchat-fast", "small"],
    ["aaa-cannotchat", "mid"],
    ["aaa-cannotchat-best", "large"],
    ["zzz-ok-fast", "small"],
    ["zzz-ok", "mid"],
    ["zzz-ok-best", "large"],
  ] as const) {
    await capWarmStore.upsertModel({ provider: "groq", id, tier, vision: 0, embed: 0 })
  }
  const capWarmKey = (await capWarmStore.listKeys("groq"))[0]!
  const capRpm = providerById("groq")!.limits.rpm
  const capMinute = minuteBucket(Date.now())
  await capWarmStore.bumpUsage(capWarmKey.id, "1m", capMinute, capRpm - 2, 0)
  const cappedWarm = await warmAliases({ store: capWarmStore, vault: plainVault })
  const capAfter = await capWarmStore.readUsage(capWarmKey.id, "1m", capMinute)
  check(
    "three heads starting at once reserve only one slot",
    capAfter.req === capRpm - 1 && cappedWarm.checked === 1 && cappedWarm.overBudget >= 1,
    JSON.stringify({ after: capAfter.req, rpm: capRpm, warm: cappedWarm }),
  )

  console.log("\nthe vision alias really sends an image")
  const visHome = mkdtempSync(join(tmpdir(), "brain-warm-vis-"))
  const visStore = await makeStore(sqliteDb(join(visHome, "brain.db")))
  await syncAllSeeds(visStore)
  await addCredential(visStore, plainVault, "groq", { key: "test-groq-ok" }, { validate: true })
  await visStore.markModelsGone("groq", (await visStore.listModels("groq")).map((m) => m.id))
  await visStore.upsertModel({ provider: "groq", id: "aaa-textonly-large", tier: "large", vision: 1, embed: 0 })
  const visWarm = await warmAliases({ store: visStore, vault: plainVault })
  // fast, standard and best all widen to this one large model and share a
  // single text probe; vision must make its own image call, which fails, so
  // only three aliases verify and the pass spends two calls.
  check(
    "a text pass does not vouch for the vision alias",
    visWarm.checked === 2 && visWarm.verified === 3,
    JSON.stringify(visWarm),
  )

  console.log("\na busy head is benched so the first request does not meet it")
  const busyHome = mkdtempSync(join(tmpdir(), "brain-warm-busy-"))
  const busyStore = await makeStore(sqliteDb(join(busyHome, "brain.db")))
  await syncAllSeeds(busyStore)
  await addCredential(busyStore, plainVault, "groq", { key: "test-groq-ok" }, { validate: true })
  await busyStore.markModelsGone("groq", (await busyStore.listModels("groq")).map((m) => m.id))
  await busyStore.upsertModel({ provider: "groq", id: "aaa-overloaded", tier: "mid", vision: 0, embed: 0 })
  await busyStore.upsertModel({ provider: "groq", id: "zzz-ok", tier: "mid", vision: 0, embed: 0 })
  const busyWarm = await warmAliases({ store: busyStore, vault: plainVault })
  const busyApp = createApp({ store: busyStore, vault: plainVault, token: TOKEN })
  const busyRes = await busyApp.fetch(
    new Request("http://brain.test/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${TOKEN}` },
      body: JSON.stringify({ model: "brain/standard", messages: [{ role: "user", content: "first try" }] }),
    }),
  )
  const busyHead = (await busyStore.listModels("groq")).find((m) => m.id === "aaa-overloaded")
  check(
    "a 503 head is benched and the request answers first try",
    busyWarm.verified >= 1 &&
      !!busyHead &&
      busyHead.gone_until > Date.now() &&
      busyHead.gone_until < Date.now() + 5 * 60_000 &&
      busyRes.status === 200 &&
      busyRes.headers.get("x-brain-attempts") === "1" &&
      busyRes.headers.get("x-brain-model") === "zzz-ok",
    JSON.stringify({ warm: busyWarm, status: busyRes.status, model: busyRes.headers.get("x-brain-model"), attempts: busyRes.headers.get("x-brain-attempts") }),
  )

  console.log("\na rate-limited head is retired for a minute and skipped")
  const rateHome = mkdtempSync(join(tmpdir(), "brain-warm-rate-"))
  const rateStore = await makeStore(sqliteDb(join(rateHome, "brain.db")))
  await syncAllSeeds(rateStore)
  await addCredential(rateStore, plainVault, "groq", { key: "test-groq-ok" }, { validate: true })
  await rateStore.markModelsGone("groq", (await rateStore.listModels("groq")).map((m) => m.id))
  await rateStore.upsertModel({ provider: "groq", id: "aaa-ratelimited", tier: "mid", vision: 0, embed: 0 })
  await rateStore.upsertModel({ provider: "groq", id: "zzz-ok", tier: "mid", vision: 0, embed: 0 })
  const rateWarm = await warmAliases({ store: rateStore, vault: plainVault })
  const rateHead = (await rateStore.listModels("groq")).find((m) => m.id === "aaa-ratelimited")
  check(
    "a 429 retires the model for a minute and the alias moves on",
    rateWarm.rateLimited >= 1 &&
      rateWarm.verified >= 1 &&
      !!rateHead &&
      rateHead.gone_until > Date.now() &&
      rateHead.gone_until < Date.now() + 5 * 60_000,
    JSON.stringify({ warm: rateWarm, gone: rateHead?.gone_until }),
  )

  console.log("\nthe port opens before the probe finishes")
  // The gate reads this; pin it so an operator's env cannot skew the suite.
  delete process.env.BRAIN_WARM_WAIT_MS
  const gateHome = mkdtempSync(join(tmpdir(), "brain-gate-"))
  const gateStore = await makeStore(sqliteDb(join(gateHome, "brain.db")))
  await syncAllSeeds(gateStore)
  await addCredential(gateStore, plainVault, "groq", { key: "test-groq-ok" }, { validate: true })
  await gateStore.markModelsGone("groq", (await gateStore.listModels("groq")).map((m) => m.id))
  await gateStore.upsertModel({ provider: "groq", id: "aaa-cannotchat", tier: "mid", vision: 0, embed: 0 })
  await gateStore.upsertModel({ provider: "groq", id: "zzz-ok", tier: "mid", vision: 0, embed: 0 })
  let releaseGate!: () => void
  const gateReady = new Promise<void>((resolve) => {
    releaseGate = resolve
  })
  const gateApp = createApp({ store: gateStore, vault: plainVault, token: TOKEN, ready: gateReady })
  const pendingChat = gateApp.fetch(
    new Request("http://brain.test/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${TOKEN}` },
      body: JSON.stringify({ model: "brain/standard", messages: [{ role: "user", content: "gated" }] }),
    }),
  )
  // Long enough that an ungated request would already have failed over.
  await new Promise((resolve) => setTimeout(resolve, 80))
  const healthFast = await gateApp.fetch(new Request("http://brain.test/health"))
  await gateStore.markModelGone("groq", "aaa-cannotchat")
  releaseGate()
  const gated = await pendingChat
  check("health answers while the probe is still running", healthFast.status === 200, `status=${healthFast.status}`)
  check(
    "the first chat waits for the probe and answers first try",
    gated.status === 200 && gated.headers.get("x-brain-attempts") === "1" && gated.headers.get("x-brain-model") === "zzz-ok",
    `status=${gated.status} model=${gated.headers.get("x-brain-model")} attempts=${gated.headers.get("x-brain-attempts")}`,
  )
  const capStart = Date.now()
  await readyGate(new Promise<void>(() => {}), 40)()
  const capMs = Date.now() - capStart
  check("the wait on the probe is capped", capMs >= 30 && capMs < 500, `${capMs}ms`)

  const aborted = new AbortController()
  aborted.abort()
  const abortRes = await gateApp.fetch(
    new Request("http://brain.test/v1/chat/completions", {
      method: "POST",
      signal: aborted.signal,
      headers: { "content-type": "application/json", authorization: `Bearer ${TOKEN}` },
      body: JSON.stringify({ model: "brain/standard", messages: [{ role: "user", content: "gone" }] }),
    }),
  )
  check("an aborted request answers 499 without choosing a model", abortRes.status === 499, `status=${abortRes.status}`)

  const never = () => new Promise<void>(() => {})
  const aliasGateApp = createApp({
    store: gateStore,
    vault: plainVault,
    token: TOKEN,
    ready: never(),
    readyFor: (alias) => (alias === "brain/standard" ? Promise.resolve() : never()),
  })
  const aliasStart = Date.now()
  const aliasRes = await aliasGateApp.fetch(
    new Request("http://brain.test/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${TOKEN}` },
      body: JSON.stringify({ model: "brain/standard", messages: [{ role: "user", content: "mine" }] }),
    }),
  )
  const aliasMs = Date.now() - aliasStart
  check(
    "a standard call waits only for its own ladder",
    aliasRes.status === 200 && aliasMs < 500,
    `status=${aliasRes.status} ${aliasMs}ms`,
  )

  console.log("\nan empty pool warms nothing")
  const idleHome = mkdtempSync(join(tmpdir(), "brain-warm-idle-"))
  const idleStore = await makeStore(sqliteDb(join(idleHome, "brain.db")))
  await syncAllSeeds(idleStore)
  const idleWarm = await warmAliases({ store: idleStore, vault: plainVault })
  check(
    "an empty pool makes no live calls",
    idleWarm.checked === 0 && idleWarm.aliases === 5 && idleWarm.error === undefined,
    JSON.stringify(idleWarm),
  )

  check(
    "re-adding a key refreshes its model list",
    refreshed.replaced && refreshed.models > 0 && (await refreshKeyStore.listModels("gemini")).length > beforeRefresh,
    `${beforeRefresh} -> ${refreshed.models}`,
  )

  console.log("\nexplicit pins fail loudly")
  const pinRes = await request("/v1/chat/completions", { model: "groq/not-a-real-model", messages: [{ role: "user", content: "hi" }] })
  const pinJson = (await pinRes.json()) as any
  check("a pin that cannot be honoured is a 400", pinRes.status === 400, `${pinRes.status} ${JSON.stringify(pinJson)}`)
  check("the 400 names the provider", /groq/i.test(pinJson.error?.message ?? ""), JSON.stringify(pinJson))
  const unkeyedRes = await request("/v1/chat/completions", { model: "gemini/gemini-2.5-flash", messages: [{ role: "user", content: "hi" }] })
  const unkeyedJson = (await unkeyedRes.json()) as any
  check("a known model with no key is a 503, not a 400", unkeyedRes.status === 503 && /no usable key/i.test(unkeyedJson.error?.message ?? ""), `${unkeyedRes.status} ${JSON.stringify(unkeyedJson)}`)

  console.log("\nunknown model falls back to the ladder")
  const unknownRes = await app.fetch(
    new Request("http://brain.test/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${TOKEN}` },
      body: JSON.stringify({ model: "gpt-4o", messages: [{ role: "user", content: "legacy" }] }),
    }),
  )
  check("a hardcoded client model still gets an answer or a clean 503", unknownRes.status === 200 || unknownRes.status === 503)

  console.log("\ncli")
  const cliHome = mkdtempSync(join(tmpdir(), "brain-cli-"))
  const env = {
    BRAIN_HOME: cliHome,
    BRAIN_DB: join(cliHome, "brain.db"),
    BRAIN_BASE_GROQ: "http://127.0.0.1:9911/groq/v1",
    BRAIN_TOKEN: TOKEN,
    NO_COLOR: "1",
  }
  const addOut = await cli(["add", "groq", "--key", "test-groq-ok"], env)
  check("brain add works", addOut.code === 0 && /added/.test(addOut.out), addOut.err || addOut.out)
  const chatAddOut = await cli(["add", "groq", "--key", "test-listok-only", "--chat"], env)
  check(
    "brain add --chat refuses a key the chat endpoint rejects",
    chatAddOut.code !== 0 && /test chat failed/.test(chatAddOut.err + chatAddOut.out),
    chatAddOut.err || chatAddOut.out,
  )
  const statusOut = await cli(["status"], env)
  check("brain status works", statusOut.code === 0 && /pool/.test(statusOut.out), statusOut.err || statusOut.out)
  check("status lists the key", /q-ok/.test(statusOut.out), statusOut.out)
  const pointOut = await cli(["point", "codefield", "--url", "https://brain.example.workers.dev"], env)
  check("brain point writes the public origin", pointOut.code === 0 && pointOut.out.includes("https://brain.example.workers.dev/v1"), pointOut.err || pointOut.out)
  const envOut = await cli(["point", "env", "--write", join(cliHome, "profile.sh")], env)
  check("brain point can write a file", envOut.code === 0 && (await Bun.file(join(cliHome, "profile.sh")).text()).includes("OPENAI_BASE_URL"))
  const undoOut = await cli(["point", "env", "--write", join(cliHome, "profile.sh"), "--undo"], env)
  check("brain point --undo removes it", undoOut.code === 0 && !(await Bun.file(join(cliHome, "profile.sh")).text()).includes("OPENAI_BASE_URL"))
  const contPath = join(cliHome, "continue.yaml")
  writeFileSync(contPath, "name: mine\nversion: 0.0.1\nschema: v1\nmodels:\n  - name: other\n    provider: ollama\n    model: llama3\n")
  const contOut = await cli(["point", "continue", "--write", contPath, "--url", "https://brain.example.workers.dev", "--token", TOKEN], env)
  const contText = await Bun.file(contPath).text()
  check(
    "point writes a Continue model",
    contOut.code === 0 && contText.includes("apiBase: https://brain.example.workers.dev/v1") && contText.includes("- name: brain"),
    contOut.err || contOut.out,
  )
  check("Continue keeps your other models", contText.includes("provider: ollama") && contText.includes("name: mine"))
  const contUndo = await cli(["point", "continue", "--write", contPath, "--undo", "--url", "https://brain.example.workers.dev"], env)
  const contAfter = await Bun.file(contPath).text()
  check(
    "Continue undo removes only the brain entry",
    contUndo.code === 0 && contAfter.includes("provider: ollama") && !contAfter.includes("brain (continue)"),
    contUndo.err || contAfter,
  )
  const freshCont = join(cliHome, "fresh", "continue.yaml")
  const freshContOut = await cli(["point", "continue", "--write", freshCont, "--url", "https://brain.example.workers.dev"], env)
  const freshContUndo = await cli(["point", "continue", "--write", freshCont, "--undo", "--url", "https://brain.example.workers.dev"], env)
  check(
    "Continue undo removes a config it created",
    freshContOut.code === 0 && freshContUndo.code === 0 && !(await Bun.file(freshCont).exists()),
    freshContUndo.err || freshContUndo.out,
  )
  const inlineListPath = join(cliHome, "inline-continue.yaml")
  writeFileSync(inlineListPath, "name: inline\nversion: 0.0.1\nschema: v1\nmodels: [other]\n")
  const inlineListOut = await cli(["point", "continue", "--write", inlineListPath, "--url", "https://brain.example.workers.dev"], env)
  check(
    "Continue refuses an inline models list instead of corrupting it",
    inlineListOut.code !== 0 &&
      (await Bun.file(inlineListPath).text()).includes("models: [other]") &&
      /inline models list/.test(inlineListOut.err + inlineListOut.out),
    inlineListOut.err || inlineListOut.out,
  )
  const emptyListPath = join(cliHome, "empty-continue.yaml")
  writeFileSync(emptyListPath, "name: inline\nversion: 0.0.1\nschema: v1\nmodels: []\n")
  const emptyListOut = await cli(["point", "continue", "--write", emptyListPath, "--url", "https://brain.example.workers.dev"], env)
  const emptyListText = await Bun.file(emptyListPath).text()
  check(
    "Continue replaces an empty inline models list",
    emptyListOut.code === 0 && (emptyListText.match(/^models:/gm) ?? []).length === 1 && emptyListText.includes("- name: brain"),
    emptyListOut.err || emptyListText,
  )

  const zedPath = join(cliHome, "zed-settings.json")
  // Zed's file is JSONC: a comment and a trailing comma must not break pointing.
  writeFileSync(zedPath, `{\n  // my editor\n  "theme": "One Dark",\n}\n`)
  const zedOut = await cli(["point", "zed", "--write", zedPath, "--url", "https://brain.example.workers.dev", "--token", TOKEN], env)
  let zedJson: any = null
  try {
    zedJson = JSON.parse(await Bun.file(zedPath).text())
  } catch {
    zedJson = null
  }
  check(
    "point writes a Zed provider",
    zedOut.code === 0 && zedJson?.language_models?.openai_compatible?.brain?.api_url === "https://brain.example.workers.dev/v1",
    zedOut.err || zedOut.out,
  )
  check("Zed keeps your other settings", zedJson?.theme === "One Dark")
  const zedModels = zedJson?.language_models?.openai_compatible?.brain?.available_models ?? []
  check(
    "Zed gets the vision alias and sends max_tokens",
    zedModels.some((m: any) => m.name === "brain/vision" && m.capabilities?.images === true) &&
      zedModels.every((m: any) => m.capabilities?.max_tokens_parameter === true),
    JSON.stringify(zedModels).slice(0, 400),
  )
  const zedUndo = await cli(["point", "zed", "--write", zedPath, "--undo", "--url", "https://brain.example.workers.dev"], env)
  let zedAfter: any = null
  try {
    zedAfter = JSON.parse(await Bun.file(zedPath).text())
  } catch {
    zedAfter = null
  }
  check(
    "Zed undo removes only the brain provider",
    zedUndo.code === 0 && zedAfter?.theme === "One Dark" && !zedAfter?.language_models,
    zedUndo.err || JSON.stringify(zedAfter),
  )

  const vscodeOut = await cli(["point", "vscode"], env)
  check(
    "point vscode gives Cline/Roo values, not a fake YAML block",
    vscodeOut.code === 0 &&
      /OpenAI Compatible/.test(vscodeOut.out) &&
      vscodeOut.out.includes("brain/standard") &&
      /point continue/.test(vscodeOut.out) &&
      !/^\s*models:/m.test(vscodeOut.out),
    vscodeOut.err || vscodeOut.out,
  )
  const listOut = await cli(["add", "--list"], env)
  check("brain add --list", listOut.code === 0 && listOut.out.includes("Groq"))
  const freshHome = join(mkdtempSync(join(tmpdir(), "brain-fresh-")), "nested", "home")
  const freshOut = await cli(["status"], { BRAIN_HOME: freshHome, BRAIN_DB: join(freshHome, "brain.db"), NO_COLOR: "1" })
  check("first run creates its home directory", freshOut.code === 0 && /pool/i.test(freshOut.out), freshOut.err || freshOut.out)
  const helpOut = await cli(["serve", "--help"], env, 10_000)
  check("serve --help prints usage instead of starting", helpOut.code === 0 && /brain serve/.test(helpOut.out), helpOut.err || helpOut.out)
  const topHelp = await cli(["--help"], env, 10_000)
  check(
    "brain --help is not an unknown command",
    topHelp.code === 0 && /brain serve/.test(topHelp.out) && !/unknown command/.test(topHelp.err),
    topHelp.err || topHelp.out,
  )
  const versionOut = await cli(["--version"], env, 10_000)
  check("brain --version prints the version", versionOut.code === 0 && /^brain \d+\.\d+/.test(versionOut.out.trim()), versionOut.err || versionOut.out)
  const pointHelp = await cli(["point", "--help"], env, 10_000)
  check("brain point --help lists every target", pointHelp.code === 0 && /claude-code/.test(pointHelp.out), pointHelp.err || pointHelp.out)
  const flagFirst = await cli(["point", "--dry-run", "codefield"], env, 10_000)
  check(
    "a switch before the app name does not swallow it",
    flagFirst.code === 0 && /OpenAI-compatible/.test(flagFirst.out),
    flagFirst.err || flagFirst.out,
  )

  check(
    "IPv6 hosts are bracketed in advertised URLs",
    originFor("::1", 8787) === "http://[::1]:8787" && originFor("0.0.0.0", 9000) === "http://127.0.0.1:9000",
  )

  // A daemon on a custom --port records its address; status and point must
  // read it (after /health proves it is this gateway) instead of assuming 8787.
  const serveFile = join(cliHome, "serve.json")
  const fakeBrain = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => Response.json({ service: "brain" }) })
  const fakeUrl = `http://127.0.0.1:${fakeBrain.port}`
  writeFileSync(serveFile, `${JSON.stringify({ url: fakeUrl, port: fakeBrain.port, pid: process.pid })}\n`)
  const recordedStatus = await cli(["status"], env, 10_000)
  check(
    "status uses the port the daemon recorded",
    recordedStatus.code === 0 && recordedStatus.out.includes(`127.0.0.1:${fakeBrain.port}`) && /gateway running/.test(recordedStatus.out),
    recordedStatus.err || recordedStatus.out,
  )
  const recordedPoint = await cli(["point", "codefield"], env, 10_000)
  check(
    "point uses the port the daemon recorded",
    recordedPoint.code === 0 && recordedPoint.out.includes(`${fakeUrl}/v1`),
    recordedPoint.err || recordedPoint.out,
  )
  fakeBrain.stop(true)

  const foreign = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => Response.json({ service: "something-else" }) })
  writeFileSync(serveFile, `${JSON.stringify({ url: `http://127.0.0.1:${foreign.port}`, port: foreign.port, pid: process.pid })}\n`)
  const foreignPoint = await cli(["point", "codefield"], env, 10_000)
  check(
    "a record that is not a brain is not trusted",
    foreignPoint.code === 0 && foreignPoint.out.includes("127.0.0.1:8787/v1"),
    foreignPoint.err || foreignPoint.out,
  )
  foreign.stop(true)

  writeFileSync(serveFile, `${JSON.stringify({ url: "http://127.0.0.1:9124", port: 9124, pid: 999_999 })}\n`)
  const stalePoint = await cli(["point", "codefield"], env, 10_000)
  check(
    "a dead daemon's record is ignored",
    stalePoint.code === 0 && stalePoint.out.includes("127.0.0.1:8787/v1"),
    stalePoint.err || stalePoint.out,
  )
  rmSync(serveFile, { force: true })

  await cli(["add", "groq", "--key", "test-groq-second"], env)
  const removeAll = await cli(["add", "--remove", "groq"], env)
  const emptyStatus = await cli(["status"], env)
  check(
    "removing a provider removes every key it has",
    removeAll.code === 0 && /the pool is empty/.test(emptyStatus.out),
    removeAll.err || emptyStatus.out,
  )

  console.log("\nclaude-code undo keeps your edits")
  const ccHome = mkdtempSync(join(tmpdir(), "brain-cc-"))
  mkdirSync(join(ccHome, ".claude"), { recursive: true })
  const ccPath = join(ccHome, ".claude", "settings.json")
  writeFileSync(ccPath, `${JSON.stringify({ theme: "dark", env: { KEEP: "1" } }, null, 2)}\n`)
  const ccEnv = { ...env, HOME: ccHome, USERPROFILE: ccHome }
  const ccPoint = await cli(["point", "claude-code", "--url", "http://127.0.0.1:8787"], ccEnv)
  const ccAfter = JSON.parse(readFileSync(ccPath, "utf8"))
  check(
    "point writes claude settings and keeps existing ones",
    ccPoint.code === 0 && ccAfter.env?.ANTHROPIC_BASE_URL === "http://127.0.0.1:8787" && ccAfter.env?.KEEP === "1",
    ccPoint.err || ccPoint.out,
  )
  writeFileSync(ccPath, `${JSON.stringify({ ...ccAfter, env: { ...ccAfter.env, KEEP: "2" } }, null, 2)}\n`)
  const ccUndo = await cli(["point", "claude-code", "--undo"], ccEnv)
  const ccFinal = JSON.parse(readFileSync(ccPath, "utf8"))
  check(
    "undo removes only the brain keys",
    ccUndo.code === 0 && ccFinal.env?.KEEP === "2" && !ccFinal.env?.ANTHROPIC_BASE_URL && ccFinal.theme === "dark",
    ccUndo.err || ccUndo.out,
  )

  server.stop(true)

  console.log(`\n${pass} passed, ${fail} failed`)
  if (fail > 0) process.exit(1)
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
