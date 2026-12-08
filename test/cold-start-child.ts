/**
 * One fresh Worker isolate. The parent points BRAIN_BASE_GEMINI at a proxy
 * whose /models is slow, so the first /health proves discovery is off the
 * critical path and the first chat proves inference still waits for it.
 *
 * Started by test/startup.ts; not a test file on its own.
 */
import worker, { type Env } from "../src/worker"
import { d1Shim } from "./d1-shim"

const [dbFile, token, base] = process.argv.slice(2)
const { d1 } = d1Shim(dbFile)
const env = {
  DB: d1,
  BRAIN_TOKEN: token,
  BRAIN_KEYS: JSON.stringify([{ provider: "gemini", key: "test-gemini-ok" }]),
  BRAIN_BASE_GEMINI: base,
} as unknown as Env

const healthAt = performance.now()
const health = await worker.fetch(new Request("https://brain.example/health"), env, {})
const healthMs = performance.now() - healthAt
await health.text()

const chatAt = performance.now()
const chat = await worker.fetch(
  new Request("https://brain.example/v1/chat/completions", {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ model: "brain/fast", messages: [{ role: "user", content: "cold" }] }),
  }),
  env,
  {},
)
const chatMs = performance.now() - chatAt
const body = (await chat.json()) as any

console.log(
  JSON.stringify({
    healthMs: Number(healthMs.toFixed(0)),
    chatMs: Number(chatMs.toFixed(0)),
    status: chat.status,
    content: body?.choices?.[0]?.message?.content ?? null,
  }),
)
