/**
 * The Cloudflare Worker path in the normal test run.
 *
 * `test/e2e.ts` proves the router against a local SQLite store. This file drives
 * the real `src/worker.ts` handler with a D1-shaped store over `bun:sqlite`, so
 * the pieces only the Worker has are covered too: the public-deployment token
 * guard, boot from D1, `BRAIN_KEYS` seeding, and the D1 adapter itself.
 *
 * The last section starts a brand-new process against the same database with no
 * `BRAIN_KEYS` at all. That is a cold isolate: if the chat still works, state
 * really lives in D1 rather than in the first isolate's memory.
 *
 * Run with `bun test/worker-e2e.ts`.
 */
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import worker, { type Env } from "../src/worker"
import { d1Shim } from "./d1-shim"
import { startMock } from "./mock"

const MOCK_PORT = 9912
const BASE = `http://127.0.0.1:${MOCK_PORT}/gemini/v1beta/openai`
const TOKEN = "sk-worker-test-0123456789abcdef"

process.env.NO_COLOR = "1"
process.env.BRAIN_BASE_GEMINI = BASE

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

async function main(): Promise<void> {
  const mock = startMock(MOCK_PORT)
  const home = mkdtempSync(join(tmpdir(), "brain-worker-"))
  const dbFile = join(home, "d1.db")
  const { d1, raw } = d1Shim(dbFile)

  const env = {
    DB: d1,
    BRAIN_TOKEN: TOKEN,
    BRAIN_KEYS: JSON.stringify([
      { provider: "gemini", key: "test-gemini-ok" },
      { provider: "gemini", key: "test-gemini-second" },
    ]),
    BRAIN_BASE_GEMINI: BASE,
  } as unknown as Env

  const call = (path: string, init?: RequestInit) =>
    worker.fetch(new Request(`https://brain.example${path}`, init), env, {})
  const authed = (path: string, body: unknown) =>
    call(path, {
      method: "POST",
      headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
      body: JSON.stringify(body),
    })

  console.log("\nworker token guard")
  const noToken = await worker.fetch(new Request("https://brain.example/health"), { DB: d1 } as unknown as Env, {})
  check(
    "a Worker with no BRAIN_TOKEN refuses to serve",
    noToken.status === 500 && ((await noToken.json()) as any).error?.type === "misconfigured",
  )
  const shortToken = await worker.fetch(new Request("https://brain.example/health"), { DB: d1, BRAIN_TOKEN: "short" } as unknown as Env, {})
  check("a short BRAIN_TOKEN is refused", shortToken.status === 500)
  const defaultToken = await worker.fetch(
    new Request("https://brain.example/health"),
    { DB: d1, BRAIN_TOKEN: "sk-brain-local" } as unknown as Env,
    {},
  )
  check("the local default token is refused on the edge", defaultToken.status === 500)

  console.log("\nworker boot over D1")
  const health = await call("/health")
  const healthJson = (await health.json()) as any
  check("the Worker serves health from D1", health.status === 200 && healthJson.service === "brain", JSON.stringify(healthJson))

  const unauth = await call("/v1/models")
  check("the Worker requires the deployment token", unauth.status === 401)

  const modelsRes = await call("/v1/models", { headers: { authorization: `Bearer ${TOKEN}` } })
  const models = (await modelsRes.json()) as any
  check(
    "the Worker lists the same aliases as the local binary",
    modelsRes.status === 200 && models.data?.some((m: any) => m.id === "brain/fast"),
    JSON.stringify(models),
  )

  const chat = await authed("/v1/chat/completions", { model: "brain/fast", messages: [{ role: "user", content: "edge" }] })
  const chatJson = (await chat.json()) as any
  check("a Worker chat completes", chat.status === 200 && chatJson.choices?.[0]?.message?.content === "mock:edge", JSON.stringify(chatJson))
  check("the Worker routed to the seeded provider", chat.headers.get("x-brain-provider") === "gemini")

  // Settlement must replace the reservation estimate with what the provider
  // reported, in both windows. A row existing is not enough.
  const reportedTokens = Number(chatJson.usage?.total_tokens ?? 18)
  const dayRow = raw.query("select req, tok from usage where win = '1d' order by bucket desc limit 1").get() as
    | { req: number; tok: number }
    | null
  const minuteRow = raw.query("select req, tok from usage where win = '1m' order by bucket desc limit 1").get() as
    | { req: number; tok: number }
    | null
  check(
    "the Worker settles the day window exactly",
    dayRow?.req === 1 && dayRow?.tok === reportedTokens,
    JSON.stringify({ dayRow, reportedTokens }),
  )
  check(
    "the Worker settles the minute window exactly",
    minuteRow?.req === 1 && minuteRow?.tok === reportedTokens,
    JSON.stringify({ minuteRow, reportedTokens }),
  )

  const usageDenied = await call("/v1/usage")
  check("the usage view requires the deployment token", usageDenied.status === 401)
  const usageRes = await call("/v1/usage", { headers: { authorization: `Bearer ${TOKEN}` } })
  const usageJson = (await usageRes.json()) as any
  check(
    "the Worker reports its own remaining capacity",
    usageRes.status === 200 && usageJson.requestsLeft > 0 && Array.isArray(usageJson.aliases),
    JSON.stringify(usageJson).slice(0, 400),
  )

  const messages = await authed("/v1/messages", {
    model: "brain/fast",
    max_tokens: 16,
    messages: [{ role: "user", content: "edge" }],
  })
  const messagesJson = (await messages.json()) as any
  check(
    "the Anthropic dialect works on the Worker",
    messages.status === 200 && messagesJson.content?.[0]?.text === "mock:edge",
    JSON.stringify(messagesJson),
  )

  const embeddings = await authed("/v1/embeddings", { model: "brain/embed", input: "edge" })
  const embeddingsJson = (await embeddings.json()) as any
  check(
    "the Worker serves embeddings",
    embeddings.status === 200 && embeddingsJson.data?.[0]?.embedding?.length === 3,
    JSON.stringify(embeddingsJson),
  )

  console.log("\nworker state lives in D1")
  const keys = raw.query("select count(*) as n from keys").get() as { n: number }
  check("every BRAIN_KEYS entry is seeded into D1", keys.n === 2, String(keys.n))
  const modelsStored = raw.query("select count(*) as n from models").get() as { n: number }
  check("boot discovery wrote models into D1", modelsStored.n > 0, String(modelsStored.n))
  const usage = raw.query("select count(*) as n from usage").get() as { n: number }
  check("requests record usage in D1", usage.n > 0, String(usage.n))

  const again = await authed("/v1/chat/completions", { model: "brain/fast", messages: [{ role: "user", content: "again" }] })
  const keysAgain = raw.query("select count(*) as n from keys").get() as { n: number }
  check(
    "a second request reuses the seeded keys",
    again.status === 200 && keysAgain.n === 2,
    `${again.status} / ${keysAgain.n}`,
  )

  // A fresh process is a fresh isolate; an extra argument simulates a rotation.
  const cold = async (keysJson?: string) => {
    const child = Bun.spawn({
      cmd: [process.execPath, join(import.meta.dir, "cold-isolate.ts"), dbFile, TOKEN, BASE, ...(keysJson ? [keysJson] : [])],
      cwd: process.cwd(),
      env: { ...process.env } as Record<string, string>,
      stdout: "pipe",
      stderr: "pipe",
      timeout: 30_000,
    })
    const outP = new Response(child.stdout).text()
    const errP = new Response(child.stderr).text()
    const code = await child.exited
    const out = await outP
    const err = await errP
    let body: any = null
    try {
      body = JSON.parse(out.trim().split("\n").pop() ?? "")
    } catch {
      body = null
    }
    return { code, out, err, body }
  }

  const noKeys = await cold()
  check(
    "a cold isolate with no BRAIN_KEYS serves from D1",
    noKeys.code === 0 && noKeys.body?.status === 200 && noKeys.body?.content === "mock:cold",
    noKeys.err || noKeys.out.slice(-400),
  )
  check("the cold isolate did not reseed anything", (raw.query("select count(*) as n from keys").get() as { n: number }).n === 2)

  const rotated = await cold(JSON.stringify([{ provider: "gemini", key: "test-gemini-ok" }]))
  const left = raw.query("select secret from keys").all() as { secret: string }[]
  check(
    "a rotated BRAIN_KEYS retires the key it no longer lists",
    rotated.code === 0 && rotated.body?.status === 200 && left.length === 1 && left[0].secret.includes("test-gemini-ok"),
    `${rotated.code} / ${left.length} / ${rotated.err || rotated.out.slice(-300)}`,
  )

  raw.close()
  mock.stop(true)
  rmSync(home, { recursive: true, force: true })

  console.log(`\n${pass} passed, ${fail} failed`)
  if (fail > 0) process.exit(1)
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
