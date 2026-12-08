import { homedir } from "node:os"
import { join } from "node:path"

export { VERSION } from "./version"

/** Everything the brain owns lives here. Overridable so tests never touch the real home. */
export const BRAIN_HOME = process.env.BRAIN_HOME || join(homedir(), ".brain")
export const DB_PATH = process.env.BRAIN_DB || join(BRAIN_HOME, "brain.db")
export const MASTER_KEY_PATH = join(BRAIN_HOME, "master.key")

export const DEFAULT_HOST = process.env.BRAIN_HOST || "127.0.0.1"
const rawPort = Number(process.env.BRAIN_PORT ?? 8787)
export const DEFAULT_PORT = Number.isFinite(rawPort) && rawPort > 0 ? rawPort : 8787
export const DEFAULT_TOKEN = "sk-brain-local"

/** Local-only default. Anything public must set BRAIN_TOKEN to something else. */
export function resolveToken(): string {
  const t = process.env.BRAIN_TOKEN
  if (t && t.length >= 8) return t
  return DEFAULT_TOKEN
}

export function isLoopbackHost(host: string): boolean {
  return host === "127.0.0.1" || host === "localhost" || host === "::1"
}

/** `http://host:port`, bracketing IPv6 literals and showing a wildcard as loopback. */
export function originFor(host: string, port: number): string {
  const shown = host === "0.0.0.0" ? "127.0.0.1" : host === "::" ? "::1" : host
  const literal = shown.includes(":") && !shown.startsWith("[") ? `[${shown}]` : shown
  return `http://${literal}:${port}`
}
