/**
 * Rate-limit headroom, learned from the headers providers already send.
 *
 * The candidate score used to see tier, latency, provider order and stickiness,
 * but never how much of the current window was left. It could therefore pick a
 * key at 11/12 rpm while another provider sat idle, and it only learned a limit
 * after a 429. A header-derived ratio is fresher than any learned guess and
 * costs one read of a response header.
 */
export type RateInfo = {
  rpm?: number
  tpm?: number
  rpd?: number
  remainingRequests?: number
  remainingTokens?: number
}

const TTL = 60_000
const headroom = new Map<string, { ratio: number; at: number }>()

function positive(headers: Headers, name: string): number | undefined {
  const raw = headers.get(name)
  if (!raw) return undefined
  const value = Number(raw)
  return Number.isFinite(value) && value >= 0 ? value : undefined
}

export function rateFromHeaders(headers: Headers): RateInfo {
  return {
    rpm: positive(headers, "x-ratelimit-limit-requests"),
    tpm: positive(headers, "x-ratelimit-limit-tokens"),
    // Some OpenAI-compatible proxies use the -requests header for a daily
    // window. Treating it as a per-minute limit would be wrong, so only the
    // generic names above are used for limit learning.
    remainingRequests: positive(headers, "x-ratelimit-remaining-requests"),
    remainingTokens: positive(headers, "x-ratelimit-remaining-tokens"),
  }
}

/** Remember the freshest fraction of each window this key has left. */
export function noteHeadroom(keyId: string, rate: RateInfo): void {
  const ratios: number[] = []
  if (rate.rpm && rate.rpm > 0 && rate.remainingRequests !== undefined) {
    ratios.push(Math.max(0, Math.min(1, rate.remainingRequests / rate.rpm)))
  }
  if (rate.tpm && rate.tpm > 0 && rate.remainingTokens !== undefined) {
    ratios.push(Math.max(0, Math.min(1, rate.remainingTokens / rate.tpm)))
  }
  if (!ratios.length) return
  const ratio = Math.min(...ratios)
  if (headroom.size >= 4096) headroom.clear()
  headroom.set(keyId, { ratio, at: Date.now() })
}

/** A 429 is the strongest possible signal that this key is out of room. */
export function noteExhausted(keyId: string): void {
  headroom.set(keyId, { ratio: 0, at: Date.now() })
}

/** Used by routing: up to +250 inside a ~2000-point tier score. */
export function headroomBonus(keyId: string, now = Date.now()): number {
  const entry = headroom.get(keyId)
  if (!entry || now - entry.at > TTL) return 0
  return Math.round(entry.ratio * 250)
}

export function resetHeadroom(): void {
  headroom.clear()
}
