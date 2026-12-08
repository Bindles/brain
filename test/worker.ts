/**
 * The Cloudflare Worker under workerd, in the normal test run.
 *
 * This does not run the TypeScript source: it builds the exact ESM bundle that
 * `sites deploy` uploads, then boots it in workerd through `wrangler dev` with a
 * local D1. That is the only check that can catch a runtime the Bun test runner
 * hides: a stray `node:` import, a `Bun.` global, a `process` assumption, or a
 * D1 statement workerd refuses.
 *
 * First run downloads wrangler and workerd through `bun x`, so it needs network
 * once; after that it is offline and takes a few seconds.
 *
 * Run with `bun test/worker.ts`.
 */
import { closeSync, copyFileSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { startMock } from "./mock"

const MOCK_PORT = 9913
const BASE = `http://127.0.0.1:${MOCK_PORT}/gemini/v1beta/openai`
const TOKEN = "sk-workerd-test-0123456789abcdef"

process.env.NO_COLOR = "1"

let pass = 0
let fail = 0

function check(name: string, condition: boolean, detail?: string): void {
  if (condition) {
    pass += 1
    console.log(`  ok   ${name}`)
    return
  }
  fail += 1
  console.log(`  FAIL ${name}${detail ? `\n       ${detail.slice(0, 600)}` : ""}`)
}

/** A free loopback port, released again before wrangler binds it. */
function freePort(): number {
  const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("") })
  const port = probe.port ?? 0
  probe.stop(true)
  return port
}

async function waitForHealth(url: string, timeoutMs: number): Promise<{ ok: boolean; detail: string }> {
  const deadline = Date.now() + timeoutMs
  let detail = "no response"
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(2_000) })
      const text = await res.text()
      if (res.ok && text.includes('"service":"brain"')) return { ok: true, detail: text }
      detail = `${res.status} ${text.slice(0, 200)}`
    } catch (err) {
      detail = (err as Error).message
    }
    await Bun.sleep(500)
  }
  return { ok: false, detail }
}

function killTree(pid: number): void {
  try {
    if (process.platform === "win32") {
      Bun.spawnSync({ cmd: ["taskkill", "/pid", String(pid), "/t", "/f"], stdout: "ignore", stderr: "ignore" })
    } else {
      process.kill(-pid, "SIGKILL")
    }
  } catch {
    // Already gone.
  }
}

async function main(): Promise<void> {
  const mock = startMock(MOCK_PORT)
  const home = mkdtempSync(join(tmpdir(), "brain-workerd-"))
  const configPath = join(home, "wrangler.jsonc")
  const logPath = join(home, "wrangler.log")
  const persist = join(home, "state")

  // One build implementation: the script that produces the deploy artifact.
  const build = Bun.spawnSync({
    cmd: [process.execPath, "scripts/build-site.ts"],
    cwd: process.cwd(),
    stdout: "pipe",
    stderr: "pipe",
  })
  const buildOut = `${new TextDecoder().decode(build.stdout)}${new TextDecoder().decode(build.stderr)}`
  check("the deploy bundle builds", build.exitCode === 0, buildOut)
  if (build.exitCode !== 0) {
    mock.stop(true)
    rmSync(home, { recursive: true, force: true })
    process.exit(1)
  }
  copyFileSync(join(process.cwd(), "dist", "site", "index.js"), join(home, "index.js"))

  const compatibilityDate = (JSON.parse(readFileSync("wrangler.jsonc", "utf8")) as { compatibility_date: string }).compatibility_date
  writeFileSync(
    configPath,
    JSON.stringify(
      {
        name: "brain-workerd-test",
        main: "./index.js",
        compatibility_date: compatibilityDate,
        d1_databases: [
          { binding: "DB", database_name: "brain-workerd-test", database_id: "00000000-0000-0000-0000-000000000000" },
        ],
      },
      null,
      2,
    ),
  )

  const port = freePort()
  const inspectorPort = freePort()
  const logFd = openSync(logPath, "w")
  const proc = Bun.spawn({
    cmd: [
      process.execPath,
      "x",
      "wrangler",
      "dev",
      "--config",
      configPath,
      "--local",
      "--ip",
      "127.0.0.1",
      "--port",
      String(port),
      "--inspector-port",
      String(inspectorPort),
      "--persist-to",
      persist,
      "--var",
      `BRAIN_TOKEN:${TOKEN}`,
      "--var",
      `BRAIN_KEYS:${JSON.stringify([{ provider: "gemini", key: "test-gemini-ok" }])}`,
      "--var",
      `BRAIN_BASE_GEMINI:${BASE}`,
    ],
    cwd: process.cwd(),
    env: { ...process.env, CI: "1", WRANGLER_SEND_METRICS: "false", NO_COLOR: "1" } as Record<string, string>,
    stdout: logFd,
    stderr: logFd,
    detached: process.platform !== "win32",
  })

  const origin = `http://127.0.0.1:${port}`
  try {
    const ready = await waitForHealth(`${origin}/health`, 90_000)
    check("workerd serves /health from the bundled Worker", ready.ok, `${ready.detail}\n${readFileSync(logPath, "utf8").slice(-1200)}`)
    if (!ready.ok) throw new Error("wrangler dev did not become ready")

    const unauth = await fetch(`${origin}/v1/models`)
    check("the deployed Worker requires the token", unauth.status === 401, String(unauth.status))

    const modelsRes = await fetch(`${origin}/v1/models`, { headers: { authorization: `Bearer ${TOKEN}` } })
    const models = (await modelsRes.json()) as any
    check(
      "workerd lists the aliases",
      modelsRes.status === 200 && models.data?.some((m: any) => m.id === "brain/fast"),
      JSON.stringify(models).slice(0, 400),
    )

    const chat = await fetch(`${origin}/v1/chat/completions`, {
      method: "POST",
      headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
      body: JSON.stringify({ model: "brain/fast", messages: [{ role: "user", content: "workerd" }] }),
    })
    const chatJson = (await chat.json()) as any
    check(
      "a chat runs end to end in workerd over D1",
      chat.status === 200 && chatJson.choices?.[0]?.message?.content === "mock:workerd",
      JSON.stringify(chatJson).slice(0, 600),
    )
    check("workerd reports the provider header", chat.headers.get("x-brain-provider") === "gemini", String(chat.headers.get("x-brain-provider")))
    check("workerd echoes a request id", /^[0-9a-f-]{36}$/.test(chat.headers.get("x-brain-request-id") ?? ""), String(chat.headers.get("x-brain-request-id")))

    const noLogs = await fetch(`${origin}/v1/logs`)
    check("the hosted log needs the token", noLogs.status === 401, String(noLogs.status))
    const logs = await fetch(`${origin}/v1/logs?limit=5`, { headers: { authorization: `Bearer ${TOKEN}` } })
    const logsJson = (await logs.json()) as any
    check("the hosted log answers in workerd", logs.status === 200 && Array.isArray(logsJson.data), JSON.stringify(logsJson).slice(0, 300))

    const stream = await fetch(`${origin}/v1/chat/completions`, {
      method: "POST",
      headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
      body: JSON.stringify({ model: "brain/fast", stream: true, messages: [{ role: "user", content: "workerd" }] }),
    })
    const streamText = await stream.text()
    check(
      "streaming survives workerd",
      stream.status === 200 && (stream.headers.get("content-type") ?? "").includes("text/event-stream") && streamText.includes("mock:") && streamText.includes("[DONE]"),
      streamText.slice(0, 600),
    )

    const usage = await fetch(`${origin}/v1/usage`, { headers: { authorization: `Bearer ${TOKEN}` } })
    const usageJson = (await usage.json()) as any
    check(
      "the hosted capacity view answers in workerd",
      usage.status === 200 && typeof usageJson.requestsLeft === "number",
      JSON.stringify(usageJson).slice(0, 400),
    )

    const messages = await fetch(`${origin}/v1/messages`, {
      method: "POST",
      headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
      body: JSON.stringify({ model: "brain/fast", max_tokens: 16, messages: [{ role: "user", content: "workerd" }] }),
    })
    const messagesJson = (await messages.json()) as any
    check(
      "the Anthropic dialect runs in workerd",
      messages.status === 200 && messagesJson.content?.[0]?.text === "mock:workerd",
      JSON.stringify(messagesJson).slice(0, 600),
    )
  } finally {
    killTree(proc.pid)
    await proc.exited.catch(() => {})
    closeSync(logFd)
    mock.stop(true)
    // Windows keeps the D1 file open for a moment after workerd exits.
    await Bun.sleep(1_000)
    try {
      rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 })
    } catch {
      // A leftover temp directory is harmless; never fail the run over cleanup.
    }
  }

  console.log(`\n${pass} passed, ${fail} failed`)
  if (fail > 0) process.exit(1)
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
