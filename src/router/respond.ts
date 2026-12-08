import type { Dialect } from "../relay/canonical"
import { errorBody } from "../relay/emit"

export type Attempt = { provider: string; model: string; outcome: string; retryAt?: number }

export function failure(dialect: Dialect, status: number, message: string, retryAfterSec?: number, code = "brain_exhausted"): Response {
  const headers: Record<string, string> = { "content-type": "application/json; charset=utf-8" }
  if (retryAfterSec && retryAfterSec > 0) headers["retry-after"] = String(Math.ceil(retryAfterSec))
  return new Response(JSON.stringify(errorBody(dialect, message, code)), { status, headers })
}

export function humanMs(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "now"
  const s = Math.ceil(ms / 1000)
  if (s < 90) return `${s}s`
  const m = Math.ceil(s / 60)
  if (m < 90) return `${m}m`
  return `${Math.ceil(m / 60)}h`
}

/**
 * The final 503. It must tell the truth about the pool: which keys were tried,
 * why each failed, and when a window actually reopens. A made-up 30s retry on
 * a closed day teaches clients to hammer the gateway.
 */
export function exhausted(dialect: Dialect, attempts: Attempt[], waitMs: number, hasKeys: boolean): Response {
  const lines = attempts.slice(0, 10).map((a) => `  ${a.provider}/${a.model}: ${a.outcome}`)
  const message = [
    hasKeys ? "every free pool is busy or spent" : "the pool is empty",
    ...lines,
    hasKeys
      ? `earliest window reopens in ${humanMs(waitMs)}`
      : "add a key (all free):  brain add gemini   |   brain add groq   |   brain add openrouter",
    hasKeys ? "more free capacity:  brain add groq | brain add gemini | brain add openrouter" : "check state:  brain status",
  ]
    .filter(Boolean)
    .join("\n")
  const retry = Math.max(5, Math.ceil((Number.isFinite(waitMs) ? waitMs : 30_000) / 1000))
  return failure(dialect, 503, message, retry)
}
