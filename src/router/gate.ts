import { envNumber } from "../env"

/**
 * Bounds simultaneous upstream calls in one isolate.
 *
 * A gateway with a finite pool must not fan every client request out at once:
 * one leaked token, or one agent opening fifty tabs, can otherwise exhaust the
 * provider's minute (and the isolate's connection budget) before the router's
 * own budget check gets a chance to be useful. The gate covers the fetch and
 * its headers; once a provider commits to a body the slot is returned, because
 * a long generation is bounded by the token reservation instead.
 *
 * A slot that cannot be had within the queue window fails the attempt fast;
 * the router then either tries another candidate or returns an honest 503.
 */
export class UpstreamGate {
  private active = 0
  private readonly waiters: Array<() => void> = []

  constructor(readonly max: number) {}

  async acquire(waitMs = 0): Promise<(() => void) | null> {
    if (this.max <= 0) return () => {}
    if (this.active < this.max) {
      this.active += 1
      return this.releaser()
    }
    if (waitMs <= 0) return null

    const granted = await new Promise<boolean>((resolve) => {
      let done = false
      const grant = () => {
        if (done) return
        done = true
        clearTimeout(timer)
        resolve(true)
      }
      const timer = setTimeout(() => {
        if (done) return
        done = true
        const index = this.waiters.indexOf(grant)
        if (index >= 0) this.waiters.splice(index, 1)
        resolve(false)
      }, waitMs)
      ;(timer as { unref?: () => void }).unref?.()
      this.waiters.push(grant)
    })
    if (!granted) return null
    // A release handed its slot straight to this waiter: `active` is unchanged.
    return this.releaser()
  }

  /** Visible for tests and /v1/usage diagnostics. */
  get inFlight(): number {
    return this.active
  }

  private releaser(): () => void {
    let released = false
    return () => {
      if (released) return
      released = true
      const next = this.waiters.shift()
      if (next) next()
      else this.active = Math.max(0, this.active - 1)
    }
  }
}

let shared: UpstreamGate | null = null

/** Lazy so a Worker's env has been applied before the limit is read. */
export function upstreamGate(): UpstreamGate {
  if (!shared) shared = new UpstreamGate(envNumber("BRAIN_MAX_CONCURRENCY", 24))
  return shared
}

export function gateWaitMs(): number {
  return envNumber("BRAIN_QUEUE_MS", 1_500)
}
