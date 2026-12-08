/**
 * Smoke-test a deployed brain (local, preview or production).
 *
 *   bun run smoke https://host [token-file] [--chat]
 *
 * Without `--chat` it spends no provider quota: it checks /health, the 401
 * path, and the authenticated model list. `--chat` sends one 8-token request
 * through the real ladder. The token is read from a file so it never lands in
 * shell history or process lists.
 */
import { readFileSync } from "node:fs"

const [urlArg, tokenFile, ...flags] = process.argv.slice(2)
if (!urlArg || !tokenFile) {
  console.error("usage: bun run smoke <url> <token-file> [--chat]")
  process.exit(2)
}
const base = urlArg.replace(/\/+$/, "")
const token = readFileSync(tokenFile, "utf8").trim()
if (!token) {
  console.error("token file is empty")
  process.exit(2)
}

let failed = 0
function check(name: string, ok: boolean, detail = ""): void {
  console.log(`  ${ok ? "ok  " : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`)
  if (!ok) failed += 1
}

const health = await fetch(`${base}/health`, { signal: AbortSignal.timeout(30_000) })
const healthBody = (await health.json().catch(() => ({}))) as any
check("health is public and belongs to brain", health.status === 200 && healthBody.service === "brain")

const denied = await fetch(`${base}/v1/models`, { signal: AbortSignal.timeout(30_000) })
check("the model list rejects a request without the token", denied.status === 401, String(denied.status))

const modelsRes = await fetch(`${base}/v1/models`, {
  headers: { authorization: `Bearer ${token}` },
  signal: AbortSignal.timeout(60_000),
})
const models = (await modelsRes.json().catch(() => ({}))) as any
check(
  "the token lists models",
  modelsRes.status === 200 && Array.isArray(models.data) && models.data.length > 0,
  String(modelsRes.status),
)

if (flags.includes("--chat")) {
  const started = Date.now()
  const chat = await fetch(`${base}/v1/chat/completions`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({
      model: "brain/fast",
      messages: [{ role: "user", content: "Reply with exactly: ok" }],
      max_tokens: 8,
    }),
    signal: AbortSignal.timeout(120_000),
  })
  const body = (await chat.json().catch(() => ({}))) as any
  const content = body.choices?.[0]?.message?.content ?? ""
  check("one real chat succeeds", chat.status === 200 && typeof content === "string" && content.length > 0, `${chat.status}, ${Date.now() - started} ms`)
  if (chat.status === 200) {
    console.log(
      `       ${chat.headers.get("x-brain-provider")} / ${chat.headers.get("x-brain-model")} (attempts ${chat.headers.get("x-brain-attempts")})`,
    )
  }
}

console.log(failed === 0 ? "\nsmoke passed" : `\n${failed} smoke check(s) failed`)
if (failed > 0) process.exit(1)
