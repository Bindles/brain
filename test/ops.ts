/**
 * Real daemon lifecycle checks: `brain serve` on a non-default port with a
 * custom token, then `brain stop` and `brain restart` against that record.
 *
 * Everything is isolated in a temp BRAIN_HOME and an ephemeral loopback port.
 * The server is started with --no-warm and an empty pool, so no provider is
 * contacted; the custom token is the only credential in play.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { looksLikeKey } from "../src/commands/key-input"

const ROOT = join(import.meta.dir, "..")
const HOME = mkdtempSync(join(tmpdir(), "brain-ops-"))
const SERVE_FILE = join(HOME, "serve.json")
const TOKEN = "sk-ops-custom-token-987654321"
const PORT = await freePort()

let pass = 0
let fail = 0

function check(name: string, condition: boolean, detail?: string): void {
  if (condition) {
    pass += 1
    console.log(`  ok   ${name}`)
    return
  }
  fail += 1
  console.log(`  FAIL ${name}${detail ? `\n       ${detail.slice(0, 500)}` : ""}`)
}

console.log("\nkey-shaped clipboard values")
check("a token-shaped value is accepted", looksLikeKey("rq_live_0123456789abcdef"))
check("a signup URL is rejected", !looksLikeKey("https://app.requesty.ai/sign-up"))
check("a short value is rejected", !looksLikeKey("sk-brain"))

function env(extra: Record<string, string> = {}): Record<string, string> {
  const out = { ...process.env, BRAIN_HOME: HOME, BRAIN_DB: join(HOME, "brain.db"), NO_COLOR: "1" } as Record<string, string>
  // A custom token must be explicit; an inherited BRAIN_TOKEN would hide the
  // refusal path this test is here to prove. Callers that are testing the
  // environment-token path pass it back in explicitly.
  delete out.BRAIN_TOKEN
  return { ...out, ...extra }
}

async function freePort(): Promise<number> {
  const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("") })
  const port = probe.port ?? 0
  probe.stop(true)
  return port
}

async function cli(args: string[], extraEnv: Record<string, string> = {}, timeoutMs = 20_000): Promise<{ code: number; out: string; err: string }> {
  const proc = Bun.spawn({
    cmd: [process.execPath, "bin/brain.ts", ...args],
    cwd: ROOT,
    env: env(extraEnv),
    stdout: "pipe",
    stderr: "pipe",
    timeout: timeoutMs,
  })
  const outP = new Response(proc.stdout).text()
  const errP = new Response(proc.stderr).text()
  const code = await proc.exited
  return { code, out: await outP, err: await errP }
}

type Recorded = { url: string; port: number; pid: number; customToken?: boolean; tokenHash?: string }

function recorded(): Recorded | null {
  try {
    if (!existsSync(SERVE_FILE)) return null
    return JSON.parse(readFileSync(SERVE_FILE, "utf8")) as Recorded
  } catch {
    return null
  }
}

async function healthy(port = PORT): Promise<boolean> {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(500) })
    const body = (await res.json()) as { service?: string }
    return res.ok && body.service === "brain"
  } catch {
    return false
  }
}

async function waitFor(fn: () => Promise<boolean> | boolean, timeoutMs: number): Promise<boolean> {
  const until = Date.now() + timeoutMs
  while (Date.now() < until) {
    if (await fn()) return true
    await Bun.sleep(100)
  }
  return false
}

type Daemon = { child: ReturnType<typeof Bun.spawn>; stderr: Promise<string> }

async function startDaemon(useEnvToken = false): Promise<Daemon> {
  const args = ["serve", "--port", String(PORT), "--no-warm"]
  if (!useEnvToken) args.push("--token", TOKEN)
  const child = Bun.spawn({
    cmd: [process.execPath, "bin/brain.ts", ...args],
    cwd: ROOT,
    env: env(useEnvToken ? { BRAIN_TOKEN: TOKEN } : {}),
    stdout: "pipe",
    stderr: "pipe",
  })
  // Drain both pipes so a chatty boot cannot stall the daemon.
  void new Response(child.stdout).text()
  const stderr = new Response(child.stderr).text()
  const ready = await waitFor(async () => (await healthy()) && recorded()?.port === PORT, 10_000)
  if (!ready) {
    child.kill()
    await Promise.race([child.exited, Bun.sleep(2_000)])
    throw new Error(`daemon did not become healthy on ${PORT}: ${(await stderr).slice(0, 800)}`)
  }
  return { child, stderr }
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== "ESRCH"
  }
}

async function stopPid(pid: number | undefined): Promise<void> {
  if (!pid) return
  try {
    process.kill(pid)
  } catch {
    return
  }
  await waitFor(() => !alive(pid), 3_000)
}

async function main(): Promise<void> {
  let daemon: Daemon | null = null
  let restarted: Recorded | null = null
  try {
    console.log("\na daemon on a custom port with a custom token")
    daemon = await startDaemon()
    const first = recorded()
    check("serve records the requested custom port", first?.port === PORT && first?.url === `http://127.0.0.1:${PORT}`, JSON.stringify(first))
    check("serve records that its token is custom", first?.customToken === true, JSON.stringify(first))
    check("serve records its own pid", first?.pid === daemon.child.pid, `${first?.pid} vs ${daemon.child.pid}`)

    const unauth = await fetch(`http://127.0.0.1:${PORT}/v1/models`, { signal: AbortSignal.timeout(1_000) })
    const auth = await fetch(`http://127.0.0.1:${PORT}/v1/models`, {
      headers: { authorization: `Bearer ${TOKEN}` },
      signal: AbortSignal.timeout(1_000),
    })
    check("the custom token rejects an unauthenticated models request", unauth.status === 401, `${unauth.status}`)
    check("the custom token authenticates the models request", auth.status === 200, `${auth.status}`)

    console.log("\nstop the custom-port daemon")
    const stopped = await cli(["stop", "--json"])
    let stoppedJson: any = null
    try {
      stoppedJson = JSON.parse(stopped.out)
    } catch {
      stoppedJson = null
    }
    check("stop exits successfully", stopped.code === 0, stopped.err || stopped.out)
    check("stop reports the daemon it stopped", stoppedJson?.ok === true && stoppedJson?.running === false && stoppedJson?.pid === first?.pid, JSON.stringify(stoppedJson))
    check("stop clears the serve record", !existsSync(SERVE_FILE), String(recorded()))
    check("stop closes the custom port", await waitFor(async () => !(await healthy()), 3_000))
    await Promise.race([daemon.child.exited, Bun.sleep(2_000)])

    console.log("\nrestart requires the custom token")
    daemon = await startDaemon()
    const beforeRefusal = recorded()
    const refused = await cli(["restart", "--json"])
    check("restart without the custom token exits nonzero", refused.code !== 0, refused.err || refused.out)
    check("the refusal names the missing token", /same token|--token/i.test(refused.err + refused.out), refused.err || refused.out)
    check("the refusal leaves the daemon running", await healthy(), "health stopped answering")
    check("the refusal leaves the recorded pid alone", recorded()?.pid === beforeRefusal?.pid, `${recorded()?.pid} vs ${beforeRefusal?.pid}`)

    // A record written by an older build has no fingerprint. It must fail
    // closed, not accept whichever bearer can read /v1/models.
    const savedRecord = readFileSync(SERVE_FILE, "utf8")
    try {
      const legacyRecord = JSON.parse(savedRecord)
      delete legacyRecord.tokenHash
      writeFileSync(SERVE_FILE, `${JSON.stringify(legacyRecord)}\n`)
      const legacyRestart = await cli(["restart", "--token", TOKEN])
      check("a hash-less record refuses a token-based restart", legacyRestart.code !== 0, legacyRestart.err || legacyRestart.out)
      check("a hash-less refusal leaves the daemon running", await healthy() && recorded()?.pid === beforeRefusal?.pid, `${recorded()?.pid} vs ${beforeRefusal?.pid}`)
      const legacyCustom = await fetch(`http://127.0.0.1:${PORT}/v1/models`, {
        headers: { authorization: `Bearer ${TOKEN}` },
        signal: AbortSignal.timeout(1_000),
      })
      check("a hash-less refusal keeps the custom token authoritative", legacyCustom.status === 200, `${legacyCustom.status}`)
    } finally {
      writeFileSync(SERVE_FILE, savedRecord)
    }

    const wrongToken = await cli(["restart", "--token", "sk-brain-local"])
    check("restart with a different token exits nonzero", wrongToken.code !== 0, wrongToken.err || wrongToken.out)
    check("a wrong-token restart leaves the daemon running", await healthy() && recorded()?.pid === beforeRefusal?.pid, `${recorded()?.pid} vs ${beforeRefusal?.pid}`)
    const stillCustom = await fetch(`http://127.0.0.1:${PORT}/v1/models`, {
      headers: { authorization: `Bearer ${TOKEN}` },
      signal: AbortSignal.timeout(1_000),
    })
    const stillDefault = await fetch(`http://127.0.0.1:${PORT}/v1/models`, {
      headers: { authorization: "Bearer sk-brain-local" },
      signal: AbortSignal.timeout(1_000),
    })
    check("a wrong-token restart does not replace the custom token", stillCustom.status === 200 && stillDefault.status === 401, `${stillCustom.status}/${stillDefault.status}`)

    console.log("\nrestart with the custom token")
    const oldPid = beforeRefusal?.pid ?? 0
    const restartedResult = await cli(["restart", "--token", TOKEN])
    check("restart exits successfully", restartedResult.code === 0, restartedResult.err || restartedResult.out)
    const ready = await waitFor(async () => {
      const info = recorded()
      return Boolean(info && info.pid !== oldPid && (await healthy()))
    }, 8_000)
    restarted = recorded()
    check("restart starts a different pid", ready && restarted?.pid !== oldPid, JSON.stringify(restarted))
    check("restart preserves the custom port", restarted?.port === PORT, JSON.stringify(restarted))
    check("restart preserves the custom-token record", restarted?.customToken === true, JSON.stringify(restarted))
    check("restart stores a token fingerprint, not the token", typeof restarted?.tokenHash === "string" && restarted.tokenHash !== TOKEN, JSON.stringify(restarted))
    check("restart stops the old daemon", !alive(oldPid), `pid ${oldPid} still alive`)
    const afterAuth = await fetch(`http://127.0.0.1:${PORT}/v1/models`, {
      headers: { authorization: `Bearer ${TOKEN}` },
      signal: AbortSignal.timeout(1_000),
    })
    const afterUnauth = await fetch(`http://127.0.0.1:${PORT}/v1/models`, { signal: AbortSignal.timeout(1_000) })
    const afterDefault = await fetch(`http://127.0.0.1:${PORT}/v1/models`, {
      headers: { authorization: "Bearer sk-brain-local" },
      signal: AbortSignal.timeout(1_000),
    })
    check("the restarted daemon accepts the same custom token", afterAuth.status === 200, `${afterAuth.status}`)
    check("the restarted daemon still rejects no token", afterUnauth.status === 401, `${afterUnauth.status}`)
    check("the restarted daemon rejects the default token", afterDefault.status === 401, `${afterDefault.status}`)

    console.log("\nstop the restarted daemon")
    const stoppedAgain = await cli(["stop", "--json"])
    let againJson: any = null
    try {
      againJson = JSON.parse(stoppedAgain.out)
    } catch {
      againJson = null
    }
    check("the second stop exits successfully", stoppedAgain.code === 0, stoppedAgain.err || stoppedAgain.out)
    check("the second stop reports the restarted pid", againJson?.ok === true && againJson?.pid === restarted?.pid, JSON.stringify(againJson))
    check("the second stop clears the record", !existsSync(SERVE_FILE), String(recorded()))
    check("the custom port is free again", await waitFor(async () => !(await healthy()), 3_000))

    console.log("\na daemon started with BRAIN_TOKEN records a custom token too")
    daemon = await startDaemon(true)
    const envFirst = recorded()
    check("serve records an environment token as custom", envFirst?.customToken === true, JSON.stringify(envFirst))
    const envRefused = await cli(["restart", "--json"])
    check("restart refuses without the environment token", envRefused.code !== 0, envRefused.err || envRefused.out)
    check("the environment-token refusal leaves it running", await healthy() && recorded()?.pid === envFirst?.pid, `${recorded()?.pid} vs ${envFirst?.pid}`)
    const envWrong = await cli(["restart"], { BRAIN_TOKEN: "sk-brain-local" })
    check("restart refuses BRAIN_TOKEN=sk-brain-local for a custom daemon", envWrong.code !== 0, envWrong.err || envWrong.out)
    check("the default-token refusal leaves it running", await healthy() && recorded()?.pid === envFirst?.pid, `${recorded()?.pid} vs ${envFirst?.pid}`)
    const envOldPid = envFirst?.pid ?? 0
    const envRestarted = await cli(["restart"], { BRAIN_TOKEN: TOKEN })
    check("restart accepts BRAIN_TOKEN from the environment", envRestarted.code === 0, envRestarted.err || envRestarted.out)
    const envReady = await waitFor(async () => {
      const info = recorded()
      return Boolean(info && info.pid !== envOldPid && (await healthy()))
    }, 8_000)
    restarted = recorded()
    check("the environment-token restart has a new pid", envReady && restarted?.pid !== envOldPid, JSON.stringify(restarted))
    check("the environment-token restart still records a custom token", restarted?.customToken === true && typeof restarted?.tokenHash === "string", JSON.stringify(restarted))
    const envCustomAuth = await fetch(`http://127.0.0.1:${PORT}/v1/models`, {
      headers: { authorization: `Bearer ${TOKEN}` },
      signal: AbortSignal.timeout(1_000),
    })
    const envDefaultAuth = await fetch(`http://127.0.0.1:${PORT}/v1/models`, {
      headers: { authorization: "Bearer sk-brain-local" },
      signal: AbortSignal.timeout(1_000),
    })
    check("the environment-token restart keeps the custom token authoritative", envCustomAuth.status === 200 && envDefaultAuth.status === 401, `${envCustomAuth.status}/${envDefaultAuth.status}`)
    const envStop = await cli(["stop", "--json"])
    check("the environment-token daemon stops", envStop.code === 0 && !existsSync(SERVE_FILE), envStop.err || envStop.out)
  } finally {
    const live = recorded()
    if (live?.pid && live.pid !== daemon?.child.pid) await stopPid(live.pid)
    if (daemon) {
      daemon.child.kill()
      await Promise.race([daemon.child.exited, Bun.sleep(2_000)])
    }
    if (restarted?.pid) await stopPid(restarted.pid)
    try {
      rmSync(HOME, { recursive: true, force: true })
    } catch {
      /* the OS releases the temp directory eventually */
    }
  }

  console.log(`\n${pass} passed, ${fail} failed`)
  process.exit(fail ? 1 : 0)
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
