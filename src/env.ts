/**
 * Environment access that is safe in both runtimes.
 *
 * Bun/Node have `process`; Cloudflare Workers do not. The shared modules
 * (catalog, router, app) must never assume one or the other, otherwise the
 * Worker build only breaks at runtime, in production, on the first request.
 *
 * A Worker receives its vars as the `env` argument, not on `process`, so
 * `applyEnv` records that object once at boot. Bun keeps reading process.env
 * for anything not overridden, which is what makes `BRAIN_*` behave the same
 * locally and hosted.
 */
type ProcessLike = { env?: Record<string, string | undefined> }

const overrides = new Map<string, string>()

/** Record a Worker's env bag (or any plain object) as the source of truth. */
export function applyEnv(env: Record<string, unknown>): void {
  for (const [key, value] of Object.entries(env)) {
    if (typeof value === "string") overrides.set(key, value)
    else if (typeof value === "number" || typeof value === "boolean") overrides.set(key, String(value))
  }
}

export function envVar(name: string): string | undefined {
  const local = overrides.get(name)
  if (local !== undefined) return local
  const proc = (globalThis as { process?: ProcessLike }).process
  return proc?.env?.[name]
}

export function envFlag(name: string): boolean {
  const value = envVar(name)
  return value === "1" || value === "true"
}

/** Numeric settings: unset/blank means the fallback; 0 is a real value. */
export function envNumber(name: string, fallback: number, min = 0): number {
  const raw = envVar(name)
  if (raw === undefined || raw.trim() === "") return fallback
  const value = Number(raw)
  if (!Number.isFinite(value) || value < min) return fallback
  return Math.floor(value)
}
