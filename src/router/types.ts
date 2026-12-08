import type { Vault } from "../crypto/vault"
import type { Store } from "../store/store"

/** Everything the router needs from the process serving the request. */
export type RunDeps = {
  store: Store
  vault: Vault
  app: string
  /** Per-token model allowlist; empty means the whole pool. */
  models?: string[]
  signal?: AbortSignal
  debug?: boolean
  /** Correlation id, echoed in the response and written with debug events. */
  requestId?: string
}
