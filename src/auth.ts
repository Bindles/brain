import { hintOf } from "./keys/cred"
import { customAlias, customAliasNames } from "./providers/catalog"
import type { Store, TokenRow } from "./store/store"

/**
 * Per-client credentials.
 *
 * The old design had one bearer token, which `brain point` copied into every
 * app config it wrote. One leaked config exposed the whole pool and there was
 * no way to revoke just that client. A client token is stored as a hash, carries
 * its own app label (so the existing app caps become per-credential), and can
 * be revoked with one row. The master token stays admin-only for the views that
 * need the whole pool.
 */
export type Auth = {
  id: string
  /** The app label the budget is keyed by; null for the master token. */
  label: string | null
  models: string[]
  admin: boolean
  master: boolean
}

const CACHE_TTL = 5_000
const cache = new Map<string, { auth: Auth | null; at: number }>()

/** Revocation and rotation must not wait out the short cache. */
export function clearAuthCache(): void {
  cache.clear()
}

export function safeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false
  let diff = 0
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i)
  return diff === 0
}

/** 192 bits of entropy, prefixed so a pasted key is recognisable in logs. */
export function newTokenSecret(): string {
  const raw = `${crypto.randomUUID().replace(/-/g, "")}${crypto.randomUUID().replace(/-/g, "")}`
  return `brain_${raw.slice(0, 48)}`
}

export async function hashToken(secret: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(secret))
  return [...new Uint8Array(digest)]
    .slice(0, 16)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("")
}

export function parseModels(raw: string): string[] {
  return raw
    .split(/[,\s]+/)
    .map((s) => s.trim())
    .filter(Boolean)
}

/**
 * An allowlist entry may be an alias, a provider pin, an exact model id, or a
 * `prefix/*` wildcard. An empty list means the whole pool.
 */
export function allowsModel(allowed: string[], requested: string): boolean {
  if (!allowed.length) return true
  const model = requested.trim()
  const lower = model.toLowerCase()
  for (const raw of allowed) {
    const pattern = raw.trim()
    if (!pattern) continue
    if (pattern === "*") return true
    if (pattern.endsWith("/*")) {
      const prefix = pattern.slice(0, -1) // keep the slash
      const bare = prefix.slice(0, -1)
      // `groq/*` also covers the bare provider pin `groq`.
      if (lower === bare.toLowerCase() || lower.startsWith(prefix.toLowerCase())) return true
      continue
    }
    if (pattern.toLowerCase() === lower) return true
    // `brain/*` must cover `brain`, `brain/standard` and `brain-best`.
    if (pattern.toLowerCase() === "brain/*" && (lower === "brain" || lower.startsWith("brain/"))) return true
  }
  return false
}

/** A scoped token may name the custom alias or the model it resolves to. */
export function allowsCustomAlias(allowed: string[], target: string): boolean {
  if (!allowed.length) return true
  for (const name of customAliasNames()) {
    if (customAlias(name) === target && allowsModel(allowed, name)) return true
  }
  return false
}

export function allowsRequestModel(allowed: string[], requested: string): boolean {
  return allowsModel(allowed, requested) || allowsCustomAlias(allowed, requested)
}

/** Resolve a presented bearer to a master or client identity. */
export async function resolveAuth(store: Store, presented: string, masterToken: string): Promise<Auth | null> {
  if (presented && safeEqual(presented, masterToken)) {
    return { id: "master", label: null, models: [], admin: true, master: true }
  }
  if (!presented) return null
  const hash = await hashToken(presented)
  const cached = cache.get(hash)
  if (cached && Date.now() - cached.at < CACHE_TTL) return cached.auth
  const row = await store.findToken(hash)
  const auth = row && row.revoked_at === 0
    ? { id: row.id, label: row.label, models: parseModels(row.models), admin: row.admin === 1, master: false }
    : null
  if (row && auth) void store.touchToken(row.id).catch(() => {})
  if (cache.size >= 1024) cache.clear()
  cache.set(hash, { auth, at: Date.now() })
  return auth
}

/** Used by `brain point --client`: reuse the label, rotate the secret. */
export async function issueClientToken(
  store: Store,
  label: string,
  limits: { rpm?: number | null; rpd?: number | null; tpd?: number | null; models?: string[] } = {},
): Promise<{ secret: string; created: boolean }> {
  const secret = newTokenSecret()
  const hash = await hashToken(secret)
  const hint = hintOf(secret)
  const matches = (await store.listTokens()).filter((token) => token.label === label)
  const existing = matches[0]
  // A rotation keeps whatever the operator configured unless this call names a
  // new value. `brain point --client` calls with no caps on purpose.
  const policy = {
    rpm: limits.rpm !== undefined ? limits.rpm : existing?.rpm ?? null,
    rpd: limits.rpd !== undefined ? limits.rpd : existing?.rpd ?? null,
    tpd: limits.tpd !== undefined ? limits.tpd : existing?.tpd ?? null,
  }
  const models = limits.models !== undefined ? limits.models.join(",") : existing?.models ?? ""
  if (existing) {
    await store.updateToken(existing.id, { hash, hint, rpm: policy.rpm, rpd: policy.rpd, tpd: policy.tpd, models, admin: existing.admin })
    // Older seeds could leave more than one row for a label. Keep one.
    for (const extra of matches.slice(1)) if (extra.revoked_at === 0) await store.revokeTokenById(extra.id)
    await store.setAppPolicy(label, policy)
    clearAuthCache()
    return { secret, created: false }
  }
  const now = Date.now()
  await store.insertToken({
    id: `tok_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`,
    label,
    hash,
    hint,
    rpm: policy.rpm,
    rpd: policy.rpd,
    tpd: policy.tpd,
    models,
    admin: 0,
    created_at: now,
    last_used_at: 0,
    revoked_at: 0,
  })
  await store.setAppPolicy(label, policy)
  clearAuthCache()
  return { secret, created: true }
}

/** Worker seeding from `BRAIN_TOKENS`; plaintext only exists in the secret. */
export async function seedClientTokens(store: Store, raw: string | undefined): Promise<void> {
  if (!raw) return
  let list: unknown
  try {
    list = JSON.parse(raw)
  } catch {
    throw new Error("BRAIN_TOKENS is not valid JSON")
  }
  if (!Array.isArray(list)) throw new Error("BRAIN_TOKENS must be a JSON array")
  // Include revoked rows: re-seeding the same secret must reactivate its row,
  // not hit the unique hash constraint and stay dead.
  const existing = await store.listTokens()
  const byLabel = new Map<string, TokenRow[]>()
  for (const token of existing) {
    const rows = byLabel.get(token.label) ?? []
    rows.push(token)
    byLabel.set(token.label, rows)
  }
  const labels = new Set<string>()
  // A JSON array can name the same label twice. Last entry wins, and it must
  // rotate one row instead of inserting a second working secret.
  const unique = new Map<string, Record<string, unknown>>()
  for (const item of list) {
    const entry = item as Record<string, unknown>
    if (typeof entry.label !== "string" || typeof entry.token !== "string" || entry.token.length < 16) continue
    unique.set(entry.label.slice(0, 64), entry)
  }
  // A non-empty list with no usable entry is a configuration error. Do not
  // silently revoke every working credential because one field was mistyped.
  if (list.length && !unique.size) throw new Error("BRAIN_TOKENS has no valid {label, token} entries")
  for (const entry of unique.values()) {
    const label = entry.label as string
    const hash = await hashToken(entry.token as string)
    const models = Array.isArray(entry.models) ? entry.models.filter((m): m is string => typeof m === "string") : []
    const rpm = Number.isFinite(Number(entry.rpm)) ? Number(entry.rpm) : null
    const rpd = Number.isFinite(Number(entry.rpd)) ? Number(entry.rpd) : null
    const tpd = Number.isFinite(Number(entry.tpd)) ? Number(entry.tpd) : null
    const rows = byLabel.get(label) ?? []
    const keep = rows.shift()
    const row: TokenRow = {
      id: keep?.id ?? `tok_${hash.slice(0, 12)}`,
      label,
      hash,
      hint: hintOf(entry.token as string),
      rpm,
      rpd,
      tpd,
      models: models.join(","),
      admin: entry.admin === true ? 1 : 0,
      created_at: keep?.created_at ?? Date.now(),
      last_used_at: keep?.last_used_at ?? 0,
      revoked_at: 0,
    }
    if (keep) await store.updateToken(keep.id, row)
    else await store.ensureToken(row)
    // Duplicate rows from an older seed must not keep a second secret alive.
    for (const extra of rows) await store.revokeTokenById(extra.id)
    labels.add(label)
    await store.setAppPolicy(label, { rpm, rpd, tpd })
  }
  await store.revokeTokensExceptLabels([...labels])
  clearAuthCache()
}

export type { TokenRow }
