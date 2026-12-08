/**
 * One Worker request in a fresh process: a cold isolate.
 *
 * Spawned by `test/worker-e2e.ts`. With no `BRAIN_KEYS`, the key can only come
 * from D1. Prints one JSON line for the parent to assert on.
 *
 *   bun test/cold-isolate.ts <db> <token> <gemini-base> [keys-json]
 *
 * An optional `keys-json` simulates a rotation: that isolate sees the new
 * BRAIN_KEYS and retires anything the list no longer contains.
 */
import { d1Shim } from "./d1-shim"
import worker from "../src/worker"

const [dbFile, token, base, keys] = process.argv.slice(2)
if (!dbFile || !token || !base) {
  console.error("usage: bun test/cold-isolate.ts <db> <token> <gemini-base> [keys-json]")
  process.exit(2)
}

const { d1 } = d1Shim(dbFile)
const res = await worker.fetch(
  new Request("https://brain.example/v1/chat/completions", {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ model: "brain/fast", messages: [{ role: "user", content: "cold" }] }),
  }),
  { DB: d1, BRAIN_TOKEN: token, BRAIN_BASE_GEMINI: base, ...(keys ? { BRAIN_KEYS: keys } : {}) },
  {},
)
const body = (await res.json().catch(() => ({}))) as any
console.log(JSON.stringify({ status: res.status, content: body.choices?.[0]?.message?.content ?? null, error: body.error ?? null }))
