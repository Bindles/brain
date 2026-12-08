import { existsSync, unlinkSync } from "node:fs"
import { join } from "node:path"
import { BRAIN_HOME, resolveToken } from "../config"
import { clearServeInfo, readServeInfo, tokenFingerprint, verifiedServe } from "../serve-info"
import { paint } from "./format"

export type StopOptions = { json?: boolean; token?: string }

const FILE = join(BRAIN_HOME, "serve.json")

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== "ESRCH"
  }
}

/** readServeInfo hides a dead record; stop still needs to remove it. */
function staleFile(): void {
  try {
    if (existsSync(FILE)) unlinkSync(FILE)
  } catch {
    /* the next serve overwrites it */
  }
}

async function waitGone(pid: number, timeoutMs: number): Promise<boolean> {
  const until = Date.now() + timeoutMs
  while (Date.now() < until) {
    if (!alive(pid)) return true
    await Bun.sleep(100)
  }
  return !alive(pid)
}

function serveCommand(port: number, host?: string, token?: string, warm = true, debug = false): string[] {
  const exe = process.execPath
  const name = exe.replace(/\\/g, "/").split("/").pop()?.toLowerCase() ?? ""
  const args = name === "bun" || name === "bun.exe" ? [process.argv[1] ?? "bin/brain.ts", "serve"] : ["serve"]
  args.push("--port", String(port))
  if (host && host !== "127.0.0.1" && host !== "localhost" && host !== "::1") args.push("--host", host)
  if (token) args.push("--token", token)
  if (!warm) args.push("--no-warm")
  if (debug) args.push("--debug")
  return [exe, ...args]
}

export async function stopCommand(opts: StopOptions): Promise<void> {
  const info = readServeInfo()
  if (!info) {
    staleFile()
    if (opts.json) console.log(JSON.stringify({ ok: true, running: false, detail: "not running" }))
    else console.log("brain is not running.")
    return
  }
  if (!(await verifiedServe(1_000))) {
    const message = `pid ${info.pid} is recorded at ${info.url} but does not answer /health; refusing to kill a possibly recycled pid`
    if (opts.json) console.log(JSON.stringify({ ok: false, running: false, pid: info.pid, detail: message }))
    else console.log(paint.yellow(message))
    process.exit(1)
  }
  try {
    process.kill(info.pid)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ESRCH") throw err
  }
  const stopped = await waitGone(info.pid, 3_000)
  if (stopped) clearServeInfo(info.pid)
  if (opts.json) {
    console.log(JSON.stringify({ ok: stopped, running: !stopped, pid: info.pid, url: info.url }, null, 2))
  } else {
    console.log(stopped ? `stopped brain (pid ${info.pid}) at ${info.url}` : `brain is still running (pid ${info.pid}); it did not exit within 3s`)
  }
  if (!stopped) process.exit(1)
}

export async function restartCommand(opts: StopOptions): Promise<void> {
  const info = readServeInfo()
  if (!info) {
    // Nothing recorded: start where BRAIN_PORT says and check that same port.
    const port = Number(process.env.BRAIN_PORT ?? 8787)
    const token = opts.token ?? process.env.BRAIN_TOKEN
    await startAndCheck(serveCommand(port, undefined, token), port)
    return
  }
  const host = (() => {
    try {
      return new URL(info.url).hostname
    } catch {
      return undefined
    }
  })()
  const supplied = opts.token ?? process.env.BRAIN_TOKEN
  const token = supplied ?? resolveToken()
  if (info.customToken && !supplied) {
    console.log(paint.yellow("this daemon was started with a --token that is not recoverable from disk."))
    console.log(paint.dim("restart with the same token:  brain restart --token <token>"))
    process.exit(1)
  }
  if (info.tokenHash) {
    // A restart must not silently replace a custom token with whatever happens
    // to be in this shell's environment.
    if (tokenFingerprint(token) !== info.tokenHash) {
      console.log(paint.yellow("the token supplied for restart does not match the running daemon."))
      console.log(paint.dim("use the original token, or stop it and serve with the new token."))
      process.exit(1)
    }
  } else if (info.customToken || supplied) {
    // A hash-less record cannot prove master identity safely: /v1/models also
    // accepts scoped client tokens. Fail closed rather than let a client token
    // restart the daemon as its master.
    console.log(paint.yellow("this daemon's record has no token fingerprint (it predates this build)."))
    console.log(paint.dim("stop it, then start it again with the same token:  brain stop && brain serve --token <token>"))
    process.exit(1)
  }
  if (!(await verifiedServe(1_000))) {
    console.log(paint.yellow(`pid ${info.pid} is recorded at ${info.url} but does not answer /health; refusing to kill a possibly recycled pid`))
    process.exit(1)
  }
  try {
    process.kill(info.pid)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ESRCH") throw err
  }
  const stopped = await waitGone(info.pid, 3_000)
  if (!stopped) throw new Error(`pid ${info.pid} did not stop; not starting a second daemon`)
  clearServeInfo(info.pid)
  await startAndCheck(serveCommand(info.port, host, token, info.warm !== false, Boolean(info.debug)), info.port)
}

async function startAndCheck(cmd: string[], port: number): Promise<void> {
  const child = Bun.spawn(cmd, { detached: true, stdio: ["ignore", "ignore", "ignore"] })
  ;(child as { unref?: () => void }).unref?.()
  let up = false
  // Five seconds, not two: a cold SQLite open plus model seeding on a slow
  // Windows host can legitimately outlive two seconds, and reporting a failed
  // restart while the daemon is still starting is worse than waiting.
  for (let i = 0; i < 25; i++) {
    await Bun.sleep(200)
    try {
      const res = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(500) })
      const body = (await res.json()) as { service?: string }
      if (res.ok && body.service === "brain") {
        up = true
        break
      }
    } catch {
      /* keep polling */
    }
  }
  if (up) {
    console.log(`brain restarted on http://127.0.0.1:${port}`)
    return
  }
  // A detached child on Windows can be tied to the parent's job object; do not
  // claim a restart that did not answer /health.
  console.log(paint.yellow("the daemon did not answer /health after 5s."))
  console.log(paint.dim("run it in a terminal so it survives this shell:"))
  console.log(`  ${cmd.map((part) => (/\s/.test(part) ? `"${part}"` : part)).join(" ")}`)
  if (process.platform === "win32") {
    console.log(paint.dim("Windows may terminate a detached child with its parent; `brain service install` avoids that."))
  }
  process.exit(1)
}
