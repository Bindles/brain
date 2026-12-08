/**
 * One scheduled check of a published brain. No provider quota is spent unless
 * `--chat` is passed.
 *
 *   bun scripts/uptime.ts <url> <token-file> [--chat]
 *
 * The token is read from the file and never printed. Exit 1 on any failure, so
 * a cron job or GitHub Action can alert on it.
 */
import { readFileSync } from "node:fs"

type Check = { ok: boolean; detail: string; status?: number }

const args = process.argv.slice(2)
const positional = args.filter((arg) => !arg.startsWith("--"))
const chat = args.includes("--chat")
const url = positional[0]?.replace(/\/+$/, "")
const tokenFile = positional[1]

if (!url || !tokenFile) {
  console.error("usage: bun scripts/uptime.ts <url> <token-file> [--chat]")
  process.exit(2)
}

let token = ""
try {
  token = readFileSync(tokenFile, "utf8").trim()
} catch (err) {
  console.error(`could not read the token file: ${(err as Error).message}`)
  process.exit(2)
}
if (!token) {
  console.error("the token file is empty")
  process.exit(2)
}

const started = Date.now()
const checks: Record<string, Check> = {}

async function timedFetch(path: string, init: RequestInit = {}, timeoutMs = 15_000): Promise<Response> {
  return fetch(`${url}${path}`, { ...init, signal: AbortSignal.timeout(timeoutMs) })
}

try {
  const res = await timedFetch("/health")
  const body = (await res.json().catch(() => ({}))) as { ok?: boolean; service?: string; version?: string; uptime?: number }
  checks.health = {
    ok: res.ok && body.ok === true && body.service === "brain",
    detail: `${res.status}${body.version ? ` v${body.version}` : ""}${typeof body.uptime === "number" ? ` up ${body.uptime}s` : ""}`,
    status: res.status,
  }
} catch (err) {
  checks.health = { ok: false, detail: (err as Error).message.slice(0, 160) }
}

try {
  const res = await timedFetch("/v1/models")
  checks.auth = { ok: res.status === 401, detail: `without token -> ${res.status}`, status: res.status }
} catch (err) {
  checks.auth = { ok: false, detail: (err as Error).message.slice(0, 160) }
}

try {
  const res = await timedFetch("/v1/models", { headers: { authorization: `Bearer ${token}` } })
  const body = (await res.json().catch(() => ({}))) as { data?: unknown[] }
  const count = Array.isArray(body.data) ? body.data.length : 0
  checks.models = {
    ok: res.status === 200 && count > 0,
    detail: `with token -> ${res.status}, ${count} models`,
    status: res.status,
  }
} catch (err) {
  checks.models = { ok: false, detail: (err as Error).message.slice(0, 160) }
}

if (chat) {
  try {
    const res = await timedFetch(
      "/v1/chat/completions",
      {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({
          model: "brain/fast",
          messages: [{ role: "user", content: "Reply with the single word PONG." }],
          max_tokens: 8,
        }),
      },
      60_000,
    )
    const body = (await res.json().catch(() => ({}))) as { choices?: Array<{ message?: { content?: string } }> }
    const text = String(body.choices?.[0]?.message?.content ?? "").slice(0, 40)
    checks.chat = { ok: res.status === 200 && text.length > 0, detail: `${res.status} ${JSON.stringify(text)}`, status: res.status }
  } catch (err) {
    checks.chat = { ok: false, detail: (err as Error).message.slice(0, 160) }
  }
}

const ok = Object.values(checks).every((check) => check.ok)
console.log(JSON.stringify({ url, ok, ms: Date.now() - started, checks }, null, 2))
if (!ok) process.exit(1)
