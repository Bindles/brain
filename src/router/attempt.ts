import { cannotServeChat } from "../providers/capability"
import { envNumber } from "../env"
import type { CanonicalRequest, CanonicalResult } from "../relay/canonical"
import { estimateTokens } from "../relay/canonical"
import {
  applyChunk,
  callUpstream,
  collectResponse,
  errorMessage,
  minimalBody,
  retryAfterMs,
  sseFrames,
  toUpstreamBody,
} from "../relay/upstream"
import type { Candidate } from "./candidates"
import { noteExhausted, noteHeadroom, rateFromHeaders, type RateInfo } from "./headroom"
import { gateWaitMs, upstreamGate } from "./gate"
import type { RunDeps } from "./types"

export type TryResult =
  | { kind: "json"; result: CanonicalResult; ms: number; ttfb: number; rate?: RateInfo }
  | { kind: "stream"; first: string; rest: AsyncGenerator<string>; ms: number; ttfb: number; rate?: RateInfo }
  | { kind: "fail"; status: number; outcome: string; retryAt?: number; retryBody?: Record<string, unknown>; rate?: RateInfo }

/** Race a promise against a deadline without leaving a timer behind. */
function within<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  if (!Number.isFinite(ms) || ms <= 0) return promise
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), ms)
    ;(timer as { unref?: () => void }).unref?.()
    promise.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (err) => {
        clearTimeout(timer)
        reject(err)
      },
    )
  })
}

/**
 * One upstream call. Everything policy-related (which candidate, whether to
 * retry, what to settle) stays with the caller: this function only knows how to
 * send a body, read the answer, and hand back a stream or an honest failure.
 */
export async function attemptCandidate(
  cand: Candidate,
  req: CanonicalRequest,
  deps: RunDeps,
  estimated: number,
  minimal?: Record<string, unknown>,
): Promise<TryResult> {
  const started = Date.now()
  const timeout = req.stream ? 300_000 : 150_000
  const body = minimal ?? toUpstreamBody(req, cand.model, cand.provider)

  const gate = upstreamGate()
  const slot = await gate.acquire(gateWaitMs())
  if (!slot) {
    return { kind: "fail", status: 0, outcome: `gateway busy: ${gate.max} upstream calls already in flight` }
  }

  let up
  try {
    up = await callUpstream(cand.provider, cand.cred, body, timeout, deps.signal)
  } catch (err) {
    slot()
    return { kind: "fail", status: 0, outcome: `unreachable: ${(err as Error).message.slice(0, 120)}` }
  }
  slot()

  // The headers are a free, fresh statement of the remaining window. Record it
  // before reading the body so even an error response teaches the router.
  const rate = rateFromHeaders(up.res.headers)
  noteHeadroom(cand.key.id, rate)

  const dispose = () => {
    up!.release()
    try {
      const stream = up!.res.body
      if (stream && !stream.locked) void stream.cancel().catch(() => {})
    } catch {
      /* already consumed or locked */
    }
  }

  if (!up.res.ok) {
    const text = await up.res.text().catch(() => "")
    dispose()
    const status = up.res.status
    const wait = status === 429 ? retryAfterMs(up.res, text) : undefined
    // A 400 on our optional fields may deserve one minimal-body retry, but it
    // must not spend a request slot on a resend that cannot change the answer:
    // skip a model the provider says cannot chat, and skip a "smaller" body
    // that is byte-identical to the one just rejected.
    if (status === 429) noteExhausted(cand.key.id)
    let retryBody: Record<string, unknown> | undefined
    if (status === 400 && !minimal && !cannotServeChat(text)) {
      const smaller = minimalBody(req, cand.model)
      if (JSON.stringify(smaller) !== JSON.stringify(body)) retryBody = smaller
    }
    return {
      kind: "fail",
      status,
      outcome: `${status === 0 ? "" : `HTTP ${status}: `}${errorMessage(text).slice(0, 160) || "no error body"}`,
      retryAt: wait ? Date.now() + wait : undefined,
      retryBody,
      rate,
    }
  }

  if (!req.stream) {
    try {
      const result = await collectResponse(up.res, cand.model)
      up.release()
      if (!result.usage.input) result.usage.input = estimated
      if (!result.usage.output) result.usage.output = estimateTokens(result.text)
      return { kind: "json", result, ms: Date.now() - started, ttfb: Date.now() - started, rate }
    } catch (err) {
      dispose()
      return { kind: "fail", status: 0, outcome: `unreadable response: ${(err as Error).message.slice(0, 120)}`, rate }
    }
  }

  const firstAbort = new AbortController()
  const iter = sseFrames(up.res.body as ReadableStream<Uint8Array>, 180_000, firstAbort.signal)
  // The connect timeout is already released after headers, so an upstream that
  // accepts and then says nothing would hold the request for the full 300 s.
  // A first-frame deadline fails over to a healthy provider instead.
  const firstFrameMs = envNumber("BRAIN_TTFB_MS", 45_000, 100)
  let first: IteratorResult<string>
  try {
    first = await within(iter.next(), firstFrameMs, "upstream first token timeout")
  } catch (err) {
    firstAbort.abort()
    try {
      await iter.return?.(undefined)
    } catch {
      /* the reader may already be closing */
    }
    dispose()
    return { kind: "fail", status: 0, outcome: `stream failed: ${(err as Error).message.slice(0, 120)}`, rate }
  }
  if (first.done) {
    dispose()
    return { kind: "fail", status: 0, outcome: "empty stream", rate }
  }

  const head = first.value
  if (head !== "[DONE]") {
    try {
      const json = JSON.parse(head)
      if (json?.error) {
        dispose()
        return { kind: "fail", status: 0, outcome: errorMessage(head).slice(0, 160), rate }
      }
    } catch {
      /* a plain text frame is not an error */
    }
  }

  up.release()
  return { kind: "stream", first: head, rest: iter, ms: Date.now() - started, ttfb: Date.now() - started, rate }
}

export async function* chain(first: string, rest: AsyncGenerator<string>): AsyncGenerator<string> {
  yield first
  for await (const value of rest) yield value
}
