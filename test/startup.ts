/**
 * Cold-start and memory benchmark against a real `brain serve` process.
 *
 * This runs the **shipped artifact** (`dist/brain.exe`), not the TypeScript
 * entry point. The Bun CLI keeps its transpiler, bundler and installer resident
 * (~70 MB measured on the reference host); the compiled binary does not, and
 * that difference is the daemon's resident footprint. Gating the dev runner
 * would hide exactly the regression this check exists to catch.
 *
 * Discovery is deliberately slow (1.5s for /models): the daemon must open the
 * port and answer its first chat from seeds while discovery finishes behind it,
 * instead of holding every request for the whole network budget.
 *
 * Run with `bun test/startup.ts` after `bun run build`.
 */
import { Database } from "bun:sqlite"
import { mkdtempSync, rmSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { startMock } from "./mock"

const MOCK_PORT = 9917
const TOKEN = "sk-startup-token-0123456789"
const DEV = join(import.meta.dir, "..", "bin", "brain.ts")
const BIN = join(import.meta.dir, "..", "dist", "brain.exe")
const DISCOVERY_DELAY_MS = 1_500
const MAX_HEALTH_MS = 1_000
const MAX_FIRST_CHAT_MS = 100
// Measured 31-33 MB at boot and 44-48 MB after a few hundred chats. The gates
// leave room for a different host or allocator but not for the Bun CLI's
// ~100 MB to creep back in.
const MAX_RSS_MB = 45
const MAX_LOADED_RSS_MB = 70
// A daemon that is lean at rest but climbs under concurrency has not solved
// the problem. 100 sequential chats, then 50 at once, then 150 more. The burst
// raises the resident set once (stream buffers, connection pools); after it,
// sustained work must be flat. Growth is measured from the burst peak, with a
// looser ceiling from the 100-chat reading so a noisy host is not a red build.
const MAX_SOAK_GROWTH_MB = 5
// Observed 5.4-9.2 MB across runs (JSC heap, host noise). The same number
// without the burst is the gate above; this one only catches a real climb.
const MAX_TOTAL_GROWTH_MB = 15
const LOAD_CHATS = 100
const BURST_CHATS = 50
const SOAK_CHATS = 150

const mock = startMock(MOCK_PORT)
let slowModelRequests = 0
const slow = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(req) {
    const url = new URL(req.url)
    // Only the model list is slow; a chat must stay fast. Count before the
    // sleep so the test proves discovery really called this endpoint.
    if (url.pathname.endsWith("/models")) {
      slowModelRequests += 1
      await Bun.sleep(DISCOVERY_DELAY_MS)
    }
    const target = `http://127.0.0.1:${MOCK_PORT}${url.pathname}${url.search}`
    return fetch(target, {
      method: req.method,
      headers: req.headers,
      body: req.method === "GET" || req.method === "HEAD" ? undefined : await req.arrayBuffer(),
    })
  },
})

const home = mkdtempSync(join(tmpdir(), "brain-startup-"))
const dbPath = join(home, "brain.db")
const base = `http://127.0.0.1:${slow.port}/gemini/v1beta/openai`
const env = {
  ...process.env,
  BRAIN_HOME: home,
  BRAIN_DB: dbPath,
  BRAIN_BASE_GEMINI: base,
  // The load gate is about memory; the per-app brake would cap 300 chats in a
  // minute and turn a memory test into a 429 test. Provider windows are raised
  // in the seeded database below.
  BRAIN_APP_RPM: "100000",
  BRAIN_APP_RPD: "1000000",
  BRAIN_APP_TPD: "1000000000",
  NO_COLOR: "1",
} as Record<string, string>

async function freePort(): Promise<number> {
  const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("") })
  const port = probe.port ?? 0
  probe.stop(true)
  return port
}

function childRssMb(pid: number): number | null {
  try {
    if (process.platform === "win32") {
      const out = Bun.spawnSync({ cmd: ["tasklist", "/FI", `PID eq ${pid}`, "/FO", "CSV", "/NH"] }).stdout.toString()
      const match = out.match(/"([\d,]+) K"/)
      return match ? Number(match[1].replace(/,/g, "")) / 1024 : null
    }
    const out = Bun.spawnSync({ cmd: ["ps", "-o", "rss=", "-p", String(pid)] }).stdout.toString().trim()
    return out ? Number(out) / 1024 : null
  } catch {
    return null
  }
}

type Booted = { child: ReturnType<typeof Bun.spawn>; healthMs: number; stderr: Promise<string> }

/** Start the binary and wait for /health; the caller owns shutdown. */
async function boot(port: number, extra: string[] = []): Promise<Booted> {
  const at = performance.now()
  const child = Bun.spawn({
    cmd: [BIN, "serve", "--port", String(port), "--token", TOKEN, ...extra],
    env,
    stdout: "pipe",
    stderr: "pipe",
    timeout: 30_000,
  })
  const stderr = new Response(child.stderr).text()
  // Drain stdout so a full pipe can never stall the daemon during the check.
  const stdout = new Response(child.stdout).text()
  void stdout
  const origin = `http://127.0.0.1:${port}`
  let healthMs = -1
  const deadline = Date.now() + 8_000
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${origin}/health`)
      if (res.ok) {
        healthMs = performance.now() - at
        await res.arrayBuffer()
        break
      }
    } catch {
      /* not listening yet */
    }
    await Bun.sleep(20)
  }
  return { child, healthMs, stderr }
}

async function chat(port: number, prompt: string): Promise<{ ms: number; ok: boolean; detail: string }> {
  const at = performance.now()
  try {
    const res = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
      method: "POST",
      headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
      body: JSON.stringify({ model: "brain/standard", messages: [{ role: "user", content: prompt }] }),
    })
    const ms = performance.now() - at
    const text = await res.text()
    let body: any = null
    try {
      body = JSON.parse(text)
    } catch {
      body = null
    }
    const ok = res.status === 200 && typeof body?.choices?.[0]?.message?.content === "string"
    return { ms, ok, detail: `${res.status} ${text.slice(0, 200)}` }
  } catch (err) {
    return { ms: performance.now() - at, ok: false, detail: (err as Error).message }
  }
}

async function stop(server: Booted): Promise<void> {
  server.child.kill()
  await Promise.race([server.child.exited, Bun.sleep(2_000)])
}

/** Sequential load; returns the number of failed chats. */
async function runChats(port: number, count: number, tag: string): Promise<number> {
  let failed = 0
  for (let i = 0; i < count; i++) if (!(await chat(port, `${tag} ${i}`)).ok) failed += 1
  return failed
}

/** All at once; returns the number of failed chats. */
async function runBurst(port: number, count: number, tag: string): Promise<number> {
  const results = await Promise.all(Array.from({ length: count }, (_, i) => chat(port, `${tag} ${i}`)))
  return results.filter((one) => !one.ok).length
}

/** Newest mtime across the sources the binary is built from. */
function newestSourceMs(root: string): number {
  let newest = 0
  for (const pattern of ["src/**/*.ts", "bin/*.ts"]) {
    for (const rel of new Bun.Glob(pattern).scanSync({ cwd: root })) {
      try {
        const at = statSync(join(root, rel)).mtimeMs
        if (at > newest) newest = at
      } catch {
        /* raced with an editor; ignore */
      }
    }
  }
  return newest
}

async function run(): Promise<number> {
  if (!(await Bun.file(BIN).exists())) {
    console.log(`  FAIL ${BIN} is missing — run bun run build before this gate`)
    return 1
  }
  // A stale binary would measure old code and pass. One second of slack for
  // filesystem timestamp granularity; verify builds immediately before this.
  const root = join(import.meta.dir, "..")
  const staleMs = newestSourceMs(root) - statSync(BIN).mtimeMs
  if (staleMs > 1_000) {
    console.log(`  FAIL ${BIN} is ${Math.round(staleMs / 1000)}s older than the sources — run bun run build`)
    return 1
  }

  // Seed the pool before timing: this is the state a returning user has.
  const seed = Bun.spawn({
    cmd: [process.execPath, DEV, "add", "gemini", "--key", "test-gemini-ok"],
    env: { ...env, BRAIN_BASE_GEMINI: `http://127.0.0.1:${MOCK_PORT}/gemini/v1beta/openai` },
    stdout: "pipe",
    stderr: "pipe",
    timeout: 30_000,
  })
  const seedErr = new Response(seed.stderr).text()
  const seedCode = await seed.exited
  if (seedCode !== 0) {
    console.log(`  FAIL seeding the pool exited ${seedCode}: ${(await seedErr).slice(0, 400)}`)
    return 1
  }

  // `brain add` validates the key and stores a fresh model list, so serve's
  // stale check would skip discovery. Make the discovery genuinely stale:
  // the slow /models proxy must be called, and the first chat must not wait.
  const seedDb = new Database(dbPath)
  seedDb.run("update providers set models_at = 0")
  // The load check is about memory, not Gemini's free 12/min wall. Caps and
  // their own tests live in test/capacity.ts; this window is test-only.
  seedDb.run(
    `insert into providers (id, rpm, rpd, tpd, limits_at) values ('gemini', 100000, 1000000, 1000000000, ?)
     on conflict(id) do update set rpm = excluded.rpm, rpd = excluded.rpd, tpd = excluded.tpd, limits_at = excluded.limits_at`,
    [Date.now()],
  )
  seedDb.close()

  const port = await freePort()
  const server = await boot(port)
  const healthMs = server.healthMs
  let firstChatMs = -1
  let chatOk = false
  let chatDetail = ""
  if (healthMs >= 0) {
    const first = await chat(port, "startup")
    firstChatMs = first.ms
    chatOk = first.ok
    chatDetail = first.detail
  }
  const rssMb = healthMs >= 0 ? childRssMb(server.child.pid) : null

  // A daemon that boots lean and climbs under load has not solved the problem.
  // Counted only when they actually ran, so a failure message cannot claim 300
  // chats after a boot that never answered one.
  let loadChats = 0
  let burstChats = 0
  let soakChats = 0
  let loadFailures = 0
  let burstFailures = 0
  let soakFailures = 0
  let loadedRssMb: number | null = null
  let burstRssMb: number | null = null
  let soakRssMb: number | null = null
  if (chatOk) {
    loadFailures = await runChats(port, LOAD_CHATS, "load")
    loadChats = LOAD_CHATS
    loadedRssMb = childRssMb(server.child.pid)

    burstFailures = await runBurst(port, BURST_CHATS, "burst")
    burstChats = BURST_CHATS
    burstRssMb = childRssMb(server.child.pid)

    soakFailures = await runChats(port, SOAK_CHATS, "soak")
    soakChats = SOAK_CHATS
    soakRssMb = childRssMb(server.child.pid)
  }
  const stderrText = await (async () => {
    await Bun.sleep(50)
    await stop(server)
    return server.stderr
  })()

  // The same binary with --no-warm: no probe ever resolves an alias gate, so
  // the first chat must not wait for one. Before this was gated, a --no-warm
  // daemon held its first chat for the full 12s ready budget.
  const calmPort = await freePort()
  const calm = await boot(calmPort, ["--no-warm"])
  let calmChatMs = -1
  let calmOk = false
  let calmDetail = ""
  let calmRssMb: number | null = null
  const calmHealthMs = calm.healthMs
  if (calm.healthMs >= 0) {
    const first = await chat(calmPort, "startup")
    calmChatMs = first.ms
    calmOk = first.ok
    calmDetail = first.detail
    calmRssMb = childRssMb(calm.child.pid)
  }
  await stop(calm)

  const summary = {
    discoveryDelayMs: DISCOVERY_DELAY_MS,
    slowModelRequests,
    healthMs: healthMs >= 0 ? Number(healthMs.toFixed(0)) : -1,
    firstChatMs: firstChatMs >= 0 ? Number(firstChatMs.toFixed(0)) : -1,
    chatOk,
    rssMb: rssMb === null ? null : Number(rssMb.toFixed(1)),
    loaded: {
      chats: loadChats + burstChats + soakChats,
      failures: loadFailures + burstFailures + soakFailures,
      rssMb: loadedRssMb === null ? null : Number(loadedRssMb.toFixed(1)),
      burstRssMb: burstRssMb === null ? null : Number(burstRssMb.toFixed(1)),
      soakRssMb: soakRssMb === null ? null : Number(soakRssMb.toFixed(1)),
      growthMb: loadedRssMb !== null && soakRssMb !== null ? Number((soakRssMb - loadedRssMb).toFixed(1)) : null,
      steadyMb: burstRssMb !== null && soakRssMb !== null ? Number((soakRssMb - burstRssMb).toFixed(1)) : null,
    },
    noWarm: {
      healthMs: calmHealthMs >= 0 ? Number(calmHealthMs.toFixed(0)) : -1,
      firstChatMs: calmChatMs >= 0 ? Number(calmChatMs.toFixed(0)) : -1,
      chatOk: calmOk,
      rssMb: calmRssMb === null ? null : Number(calmRssMb.toFixed(1)),
    },
  }
  console.log(JSON.stringify(summary, null, 2))

  // A separate process is a separate Worker isolate: its module-level boot is
  // cold even though this parent already ran one.
  const coldHome = mkdtempSync(join(tmpdir(), "brain-worker-cold-"))
  const cold = Bun.spawn({
    cmd: [process.execPath, join(import.meta.dir, "cold-start-child.ts"), join(coldHome, "d1.db"), TOKEN, base],
    env: { ...process.env, NO_COLOR: "1" } as Record<string, string>,
    stdout: "pipe",
    stderr: "pipe",
    timeout: 30_000,
  })
  const coldOut = await new Response(cold.stdout).text()
  const coldErr = await new Response(cold.stderr).text()
  const coldCode = await cold.exited
  let workerTiming: any = null
  try {
    workerTiming = JSON.parse(coldOut.trim().split("\n").pop() ?? "")
  } catch {
    workerTiming = null
  }

  let failures = 0
  if (healthMs < 0 || healthMs > MAX_HEALTH_MS) {
    console.log(`  FAIL health in ${summary.healthMs}ms (expected <= ${MAX_HEALTH_MS}ms)${stderrText ? `\n       ${stderrText.slice(0, 400)}` : ""}`)
    failures += 1
  } else {
    console.log(`  ok   health in ${summary.healthMs}ms <= ${MAX_HEALTH_MS}ms`)
  }
  if (slowModelRequests < 1) {
    console.log("  FAIL discovery never called the slow /models endpoint — the startup check proved nothing")
    failures += 1
  } else {
    console.log(`  ok   discovery called the slow /models endpoint ${slowModelRequests} time(s)`)
  }
  if (!chatOk || firstChatMs < 0 || firstChatMs > MAX_FIRST_CHAT_MS) {
    console.log(
      `  FAIL first chat in ${summary.firstChatMs}ms (expected <= ${MAX_FIRST_CHAT_MS}ms): ${chatDetail}${stderrText ? `\n       ${stderrText.slice(0, 400)}` : ""}`,
    )
    failures += 1
  } else {
    console.log(`  ok   first chat in ${summary.firstChatMs}ms <= ${MAX_FIRST_CHAT_MS}ms (discovery still delayed ${DISCOVERY_DELAY_MS}ms)`)
  }
  if (summary.rssMb === null) {
    console.log("  FAIL resident memory could not be measured — the memory gate is not optional")
    failures += 1
  } else if (summary.rssMb > MAX_RSS_MB) {
    console.log(`  FAIL resident memory ${summary.rssMb}MB > ${MAX_RSS_MB}MB (is this the compiled binary?)`)
    failures += 1
  } else {
    console.log(`  ok   resident memory ${summary.rssMb}MB <= ${MAX_RSS_MB}MB (compiled binary)`)
  }
  if (summary.loaded.failures > 0) {
    console.log(
      `  FAIL ${summary.loaded.failures} of ${summary.loaded.chats} load chats failed ` +
        `(sequential ${loadFailures}, burst ${burstFailures}, soak ${soakFailures}); the memory number would be meaningless`,
    )
    failures += 1
  }
  if (summary.loaded.rssMb === null) {
    console.log("  FAIL loaded resident memory could not be measured")
    failures += 1
  } else if (summary.loaded.rssMb > MAX_LOADED_RSS_MB) {
    console.log(`  FAIL resident memory after ${loadChats} chats ${summary.loaded.rssMb}MB > ${MAX_LOADED_RSS_MB}MB`)
    failures += 1
  } else {
    console.log(`  ok   resident memory after ${loadChats} chats ${summary.loaded.rssMb}MB <= ${MAX_LOADED_RSS_MB}MB`)
  }
  if (summary.loaded.burstRssMb === null || summary.loaded.burstRssMb > MAX_LOADED_RSS_MB) {
    console.log(`  FAIL resident memory after a ${BURST_CHATS}-way burst ${summary.loaded.burstRssMb ?? "unmeasured"}MB > ${MAX_LOADED_RSS_MB}MB`)
    failures += 1
  } else {
    console.log(`  ok   resident memory after a ${BURST_CHATS}-way burst ${summary.loaded.burstRssMb}MB <= ${MAX_LOADED_RSS_MB}MB`)
  }
  if (summary.loaded.steadyMb === null || summary.loaded.steadyMb > MAX_SOAK_GROWTH_MB) {
    console.log(
      `  FAIL resident memory grew ${summary.loaded.steadyMb ?? "unmeasured"}MB after the burst (${loadChats + BURST_CHATS} -> ${loadChats + BURST_CHATS + SOAK_CHATS} chats, limit ${MAX_SOAK_GROWTH_MB}MB)`,
    )
    failures += 1
  } else {
    console.log(
      `  ok   resident memory stayed flat after the burst (${summary.loaded.steadyMb}MB growth over ${SOAK_CHATS} chats <= ${MAX_SOAK_GROWTH_MB}MB)`,
    )
  }
  if (summary.loaded.growthMb === null || summary.loaded.growthMb > MAX_TOTAL_GROWTH_MB) {
    console.log(
      `  FAIL resident memory grew ${summary.loaded.growthMb ?? "unmeasured"}MB from ${loadChats} to ${loadChats + BURST_CHATS + SOAK_CHATS} chats (limit ${MAX_TOTAL_GROWTH_MB}MB)`,
    )
    failures += 1
  } else {
    console.log(
      `  ok   resident memory grew ${summary.loaded.growthMb}MB from ${loadChats} to ${loadChats + BURST_CHATS + SOAK_CHATS} chats <= ${MAX_TOTAL_GROWTH_MB}MB`,
    )
  }
  if (!calmOk || calmChatMs < 0 || calmChatMs > MAX_FIRST_CHAT_MS) {
    console.log(`  FAIL --no-warm first chat in ${summary.noWarm.firstChatMs}ms (expected <= ${MAX_FIRST_CHAT_MS}ms): ${calmDetail}`)
    failures += 1
  } else {
    console.log(`  ok   --no-warm first chat in ${summary.noWarm.firstChatMs}ms <= ${MAX_FIRST_CHAT_MS}ms (no gate to wait on)`)
  }
  if (summary.noWarm.rssMb === null || summary.noWarm.rssMb > MAX_RSS_MB) {
    console.log(`  FAIL --no-warm resident memory ${summary.noWarm.rssMb ?? "unmeasured"}MB > ${MAX_RSS_MB}MB`)
    failures += 1
  } else {
    console.log(`  ok   --no-warm resident memory ${summary.noWarm.rssMb}MB <= ${MAX_RSS_MB}MB`)
  }

  // The install recipe says the compiled build is the whole CLI, not just the
  // server. Prove it here, or a regression could leave only `serve` working.
  const statusRun = Bun.spawnSync({ cmd: [BIN, "status", "--json"], env })
  let statusOk = false
  try {
    const parsed = JSON.parse(statusRun.stdout.toString())
    statusOk = statusRun.exitCode === 0 && parsed !== null && typeof parsed === "object"
  } catch {
    statusOk = false
  }
  if (!statusOk) {
    console.log(`  FAIL the compiled binary could not run 'status --json' (exit ${statusRun.exitCode}): ${statusRun.stderr.toString().slice(0, 300)}`)
    failures += 1
  } else {
    console.log("  ok   the compiled binary is the full CLI ('status --json')")
  }

  const workerHealth = Number(workerTiming?.healthMs ?? -1)
  const workerChatMs = Number(workerTiming?.chatMs ?? -1)
  const workerChatOk = workerTiming?.status === 200 && typeof workerTiming?.content === "string"
  // The chat starts right after health, so it must actually wait out the 1.5s
  // discovery. Without this, a missing ready gate would look like a fast pass.
  if (coldCode !== 0 || workerHealth < 0 || workerHealth > 600 || !workerChatOk || workerChatMs < 1_000) {
    console.log(
      `  FAIL Worker cold health ${workerHealth}ms (expected <= 600ms), chat ${workerTiming?.status ?? "none"} in ${workerChatMs}ms (expected >= 1000ms): ${(coldErr || coldOut).slice(0, 400)}`,
    )
    failures += 1
  } else {
    console.log(`  ok   Worker cold /health in ${workerHealth}ms; first chat waited ${workerChatMs}ms for discovery and returned 200`)
  }
  rmSync(coldHome, { recursive: true, force: true })
  return failures
}

const failures = await run()
slow.stop(true)
mock.stop(true)
rmSync(home, { recursive: true, force: true })
if (failures) process.exit(1)
