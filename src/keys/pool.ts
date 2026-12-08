import type { Cred, Provider } from "../providers/catalog"
import { providerById } from "../providers/catalog"
import { applyModelList } from "../providers/refresh"
import type { CachedVault, Vault } from "../crypto/seal"
import { fingerprintOf, hintOf } from "../crypto/seal"
import type { Store } from "../store/store"
import { validateCredential } from "../providers/discover"
import { packCred, unpackCred } from "./cred"

export type AddOptions = { label?: string; account?: string; validate?: boolean }

export type AddResult = {
  provider: Provider
  id: string
  hint: string
  models: number
  replaced: boolean
  warning?: string
}

export async function addCredential(
  store: Store,
  vault: Vault,
  providerId: string,
  cred: Cred,
  opts: AddOptions = {},
): Promise<AddResult> {
  const provider = providerById(providerId)
  if (!provider) throw new Error(`unknown provider "${providerId}" — run \`brain add --list\``)
  if (provider.needsAccount && !cred.account) {
    throw new Error(`${provider.name} needs an account id too: --account <id>`)
  }
  const key = cred.key.trim()
  if (key.length < 12) throw new Error("that does not look like an API key")

  // Validate and discover in the same round trip: /models is the cheapest
  // possible credential check and the list we need anyway.
  let discovered: string[] = []
  if (opts.validate !== false) {
    const check = await validateCredential(provider, cred)
    if (check.authFailure) throw new Error(`${provider.name} rejected the key: ${check.error}`)
    if (!check.ok && !check.models.length && check.status !== 404) {
      throw new Error(`could not verify the key with ${provider.name}: ${check.error}`)
    }
    discovered = check.models
  }

  const fingerprint = fingerprintOf(key)
  const existing = await store.findKey(provider.id, fingerprint)
  const secret = await vault.seal(packCred({ key, account: cred.account }))
  const hint = hintOf(key)

    if (existing) {
    await store.setKeySecret(existing.id, secret, hint, fingerprint)
    // Refreshing a key must also refresh what it can reach: the provider's
    // catalogue moves, and re-adding is how you pull a corrected list.
    const models = discovered.length ? await applyModelList(store, provider, discovered) : (await store.listModels(provider.id)).length
    return {
      provider,
      id: existing.id,
      hint,
      models,
      replaced: true,
      warning: `this key was already in the pool — refreshed it instead of adding a duplicate`,
    }
  }

  const id = `${provider.id}_${fingerprint.slice(0, 10)}`
  await store.insertKey({
    id,
    provider: provider.id,
    label: opts.label ?? "",
    secret,
    hint,
    fingerprint,
    status: "active",
    created_at: Date.now(),
    last_ok_at: 0,
    last_error: null,
    cooldown_until: 0,
  })

  // A second key for the same Google project adds no quota. Say so once, then
  // leave the decision alone: it may genuinely be a second project.
  const siblings = (await store.listKeys(provider.id)).length
  const warning =
    siblings > 1
      ? `${siblings} keys stored for ${provider.name}. Quota is per account/project, not per key — a second key usually adds nothing.`
      : undefined

  const models = await applyModelList(store, provider, discovered)
  return { provider, id, hint, models, replaced: false, warning }
}

export async function removeCredential(store: Store, id: string): Promise<boolean> {
  const key = await store.getKey(id)
  if (!key) return false
  await store.removeKey(id)
  return true
}

/** Startup must never depend on every secret being readable. */
export async function warmVault(store: Store, vault: Vault): Promise<void> {
  try {
    const keys = await store.listKeys()
    if (vault instanceof Object && "warm" in vault) {
      await (vault as CachedVault).warm(keys.map((k) => k.secret))
    }
  } catch {
    /* fall through: keys are decrypted lazily per request */
  }
}
