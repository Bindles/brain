import { createHash } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { BRAIN_HOME } from "./config"

/** What `brain serve` records so `status` and `point` find the right port. */
export type ServeInfo = {
  url: string
  port: number
  pid: number
  /** The daemon was started with a non-default token. */
  customToken?: boolean
  /** SHA-256 of the effective token; lets restart verify identity, never reveal it. */
  tokenHash?: string
  /** Restart should preserve these terminal flags. */
  warm?: boolean
  debug?: boolean
}

const FILE = join(BRAIN_HOME, "serve.json")

function raw(): ServeInfo | null {
  try {
    if (!existsSync(FILE)) return null
    const info = JSON.parse(readFileSync(FILE, "utf8")) as ServeInfo
    if (!info || typeof info.pid !== "number" || typeof info.port !== "number" || typeof info.url !== "string") return null
    return info
  } catch {
    return null
  }
}

/** ESRCH means the process is gone; anything else is conservatively "alive". */
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== "ESRCH"
  }
}

/** The recorded address while its process is alive. Might be a recycled pid. */
export function readServeInfo(): ServeInfo | null {
  const info = raw()
  return info && alive(info.pid) ? info : null
}

/**
 * The recorded address only when a brain actually answers there. This is what
 * callers that write a config should trust: pids get recycled, `/health` does
 * not.
 */
export async function verifiedServe(timeoutMs = 500): Promise<ServeInfo | null> {
  const info = readServeInfo()
  if (!info) return null
  try {
    const res = await fetch(`${info.url}/health`, { signal: AbortSignal.timeout(timeoutMs) })
    if (!res.ok) return null
    const body = (await res.json()) as { service?: string }
    return body.service === "brain" ? info : null
  } catch {
    return null
  }
}

export function tokenFingerprint(token: string): string {
  return createHash("sha256").update(token).digest("hex")
}

/** Metadata must never take a serving daemon down; write atomically anyway. */
export function writeServeInfo(info: ServeInfo): void {
  try {
    mkdirSync(BRAIN_HOME, { recursive: true })
    const tmp = `${FILE}.tmp`
    writeFileSync(tmp, `${JSON.stringify(info)}\n`)
    renameSync(tmp, FILE)
  } catch {
    /* status falls back to the default port; the gateway keeps serving */
  }
}

/** Only the process that wrote the file may remove it. */
export function clearServeInfo(pid: number): void {
  if (raw()?.pid !== pid) return
  try {
    unlinkSync(FILE)
  } catch {
    /* a stale file is ignored by readServeInfo anyway */
  }
}
