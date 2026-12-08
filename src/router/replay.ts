import { fingerprintAsync } from "../keys/cred"
import type { Store } from "../store/store"

/**
 * Retry identity and the opt-in exact-response cache.
 *
 * An agent that times out on a slow free provider retries the same turn; without
 * an idempotency contract that spends a second reservation and can return a
 * different answer. The cache is a deliberately narrower tool: exact body,
 * non-streaming, short TTL, and only successful JSON.
 */
export const IDEM_TTL = 10 * 60_000
export const CACHE_TTL = 5 * 60_000
/** D1 rows cap at 2 MB; a chat body this large is not worth replaying. */
export const MAX_REPLAY_BYTES = 256 * 1024

export function idemKey(authId: string, app: string, dialect: string, header: string): Promise<string> {
  return fingerprintAsync(`idem\u0000${dialect}\u0000${authId}\u0000${app}\u0000${header}`)
}

export function cacheKey(authId: string, app: string, dialect: string, body: string): Promise<string> {
  return fingerprintAsync(`cache\u0000${dialect}\u0000${authId}\u0000${app}\u0000${body}`)
}

export function replayResponse(body: string, code: number, kind: "idempotent" | "cache"): Response {
  const headers: Record<string, string> = {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-brain-replay": kind,
  }
  if (kind === "idempotent") headers["x-brain-idempotent"] = "replay"
  if (kind === "cache") headers["x-brain-cache"] = "hit"
  return new Response(body, { status: code, headers })
}

/**
 * Clone a finished non-streaming response into the journal/cache. Only a 200
 * with a JSON body is replayed: a 429 or 503 must remain retryable, and a
 * stream has no single body to store. If the body is too large, the idempotency
 * row is dropped so a retry can run instead of being pinned to a lost answer.
 */
export async function captureResponse(
  store: Store,
  res: Response,
  idem: string | null,
  cache: string | null,
): Promise<void> {
  if (!idem && !cache) return
  const type = res.headers.get("content-type") ?? ""
  if (res.status !== 200 || !type.includes("json")) {
    if (idem) await store.dropIdempotent(idem).catch(() => {})
    return
  }
  let body: string
  try {
    body = await res.clone().text()
  } catch {
    if (idem) await store.dropIdempotent(idem).catch(() => {})
    return
  }
  if (body.length > MAX_REPLAY_BYTES) {
    if (idem) await store.dropIdempotent(idem).catch(() => {})
    return
  }
  if (idem) await store.finishIdempotent(idem, 200, body, IDEM_TTL).catch(() => {})
  if (cache) await store.cachePut(cache, body, CACHE_TTL).catch(() => {})
}
