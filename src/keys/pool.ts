import type { Cred, Provider } from "../providers/catalog"
import { isFreeModel, providerById } from "../providers/catalog"
import { applyModelList, isChatModel } from "../providers/refresh"
import type { CachedVault, Vault } from "../crypto/seal"
import { fingerprintOf, hintOf } from "../crypto/seal"
import type { Store } from "../store/store"
import { probeChat, validateCredential } from "../providers/discover"
import { packCred, unpackCred } from "./cred"

export type AddOptions = {
  label?: string
  account?: string
  validate?: boolean
  /** Send one tiny chat through the key before storing it. */
  chat?: boolean
}

export type AddResult = {
  provider: Provider
  id: string
  hint: string
  models: number
  replaced: boolean
  /** True when the opt-in chat probe got an answer. */
  chat?: boolean
  warning?: string
}

/**
 * A chat model to probe: discovered first, then the built-in seeds. Only free
 * or allowlisted chat models qualify: a provider with a paid catalogue must
 * never get a paid chat, and a free image or audio model is not a chat model
 * either. `isChatModel` is the same filter discovery uses to store models.
 */
function probeModel(provider: Provider, discovered: string[]): string {
  const fromList = discovered.find((id) => isChatModel(id) && isFreeModel(provider, id))
  if (fromList) return fromList
  const seed = provider.seeds.find((m) => isChatModel(m.id) && isFreeModel(provider, m.id))
  if (seed) return seed.id
  throw new Error(
    `cannot run --chat: no free chat model is known for ${provider.name}. Run without --no-validate so discovery can find one.`,
  )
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

  let chatOk = false
  let chatWarning: string | undefined
  if (opts.chat) {
    const probe = await probeChat(provider, cred, probeModel(provider, discovered))
    if (!probe.ok && probe.authFailure) {
      throw new Error(
        `the test chat failed: ${provider.name} rejected the key (${probe.status})${probe.error ? ` — ${probe.error}` : ""}`,
      )
    }
    if (probe.ok) chatOk = true
    else chatWarning = `the test chat did not pass (${probe.status || "no answer"}${probe.error ? `: ${probe.error}` : ""}); the key is stored but not proven.`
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
      chat: opts.chat ? chatOk : undefined,
      warning:
        [
          `this key was already in the pool — refreshed it instead of adding a duplicate`,
          chatWarning,
        ]
          .filter(Boolean)
          .join(" ") || undefined,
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
    [
      siblings > 1
        ? `${siblings} keys stored for ${provider.name}. Quota is per account/project, not per key — a second key usually adds nothing.`
        : undefined,
      chatWarning,
    ]
      .filter(Boolean)
      .join(" ") || undefined

  const models = await applyModelList(store, provider, discovered)
  return { provider, id, hint, models, replaced: false, chat: opts.chat ? chatOk : undefined, warning }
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
