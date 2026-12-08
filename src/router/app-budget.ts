import type { Dialect } from "../relay/canonical"
import { envNumber, envVar } from "../env"
import { minuteBucket, type AppReservation, type Store } from "../store/store"
import { failure } from "./respond"

/**
 * Per-app friends. The minute throttle is the runaway-loop brake; the daily
 * request and token ceilings are what stop one leaked token from spending the
 * whole pool slowly. All three are per app label (`x-brain-app` or user agent),
 * never per key: the gateway is shared, the app is the tenant.
 *
 * A daily limit of 0 means "no ceiling" in `app_policy`; env values of 0 do the
 * same. Defaults sit above a full free pool so a single-user install never
 * notices them, while a public deployment still has a hard stop.
 */
export function appRpmDefault(): number {
  const raw = Number(envVar("BRAIN_APP_RPM"))
  return Number.isFinite(raw) && raw > 0 ? raw : 240
}

/** `0` is the documented off switch; the reservation SQL needs a number. */
function orUnlimited(value: number): number {
  return value === 0 ? Number.MAX_SAFE_INTEGER : value
}

export function appDailyDefaults(): { rpd: number; tpd: number } {
  return {
    rpd: orUnlimited(envNumber("BRAIN_APP_RPD", 2_000)),
    tpd: orUnlimited(envNumber("BRAIN_APP_TPD", 1_000_000)),
  }
}

function policyLimit(value: number | null | undefined, fallback: number): number {
  if (value === null || value === undefined) return fallback
  if (value === 0) return Number.MAX_SAFE_INTEGER
  return Math.max(1, Math.floor(value))
}

export type AppStart = { lease: AppReservation | null; denied?: Response }

/** Take this app's minute check and its daily slot before a provider is called. */
export async function beginApp(store: Store, app: string, dialect: Dialect, reservedTokens: number): Promise<AppStart> {
  // A storage failure must fail closed. The old `.catch(() => null)` silently
  // skipped the policy and `.catch(() => true)` treated a failed minute
  // reservation as allowed, so a D1 blip could leave an app uncapped while its
  // requests still ran. Let the error reach app.onError, which answers 503.
  const policy = await store.appPolicy(app)
  const rpm = policyLimit(policy?.rpm, appRpmDefault())
  // Reserve the minute slot atomically before anything else: a concurrent burst
  // must not all read 0 and then all call a provider. A spent slot stays spent
  // even if the request fails, exactly like the key window.
  const minuteOk = await store.reserveAppMinute(app, rpm, minuteBucket())
  if (!minuteOk) {
    return {
      lease: null,
      denied: failure(dialect, 429, `app "${app}" hit its ${rpm}/min ceiling — this is what stops a runaway agent loop`, 60),
    }
  }

  const defaults = appDailyDefaults()
  const budget = await store.reserveApp(
    app,
    { rpd: policyLimit(policy?.rpd, defaults.rpd), tpd: policyLimit(policy?.tpd, defaults.tpd) },
    reservedTokens,
  )
  if (!budget.ok) {
    return {
      lease: null,
      denied: failure(
        dialect,
        429,
        [
          `app "${app}" reached its ${budget.reason} for today.`,
          "raise it with BRAIN_APP_RPD / BRAIN_APP_TPD (0 disables the ceiling)",
          "inspect: brain status (local) or GET /v1/usage (hosted)",
        ].join("\n"),
        Math.max(1, Math.ceil((budget.retryAt - Date.now()) / 1000)),
      ),
    }
  }
  return { lease: budget.lease }
}

/**
 * Close the app's accounting exactly once: usage replaces the token estimate,
 * while a failed request refunds the tokens but keeps its daily request slot
 * (the provider may have counted it).
 */
export async function finishApp(
  store: Store,
  app: string,
  lease: AppReservation | null,
  usage: { input: number; output: number } | null,
): Promise<void> {
  const total = usage ? Math.max(0, usage.input + usage.output) : 0
  try {
    if (usage) {
      // The request slot was reserved in beginApp; only tokens land here.
      await store.bumpApp(app, minuteBucket(), 0, total)
      if (lease) await store.settleApp(lease, total)
      return
    }
    if (lease) await store.refundApp(lease)
  } catch {
    /* accounting must never break a reply */
  }
}
