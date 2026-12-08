import { DB_PATH } from "../config"
import { clearAuthCache, hashToken, newTokenSecret } from "../auth"
import { hintOf } from "../keys/cred"
import { sqliteDb } from "../store/db-sqlite"
import { makeStore } from "../store/store"
import { die, paint, table } from "./format"

export type TokenOptions = {
  action?: string
  label?: string
  rpm?: number
  rpd?: number
  tpd?: number
  models?: string
  admin?: boolean
  json?: boolean
}

const USAGE = `
${paint.bold("brain token")} issues and revokes per-client credentials.

  brain token add <label> [--rpm 60] [--rpd 500] [--tpd 200000]
                           [--models brain/*,groq/*] [--admin]
  brain token list
  brain token rotate <label|id>
  brain token revoke <label|id>

A client token is stored only as a hash. The secret is printed once, when it is
created or rotated; give that value to: brain point <app> --token <secret>
The label is the app budget bucket, so its rpm/rpd/tpd caps are enforced by the
same atomic reservation as every other app. The master BRAIN_TOKEN remains the
admin credential and is never replaced by this command.
`.trim()

function cleanLabel(raw: string | undefined): string {
  const label = (raw ?? "").trim()
  if (!label) die("a label is required: brain token add claude-code")
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(label)) {
    die("a label may contain letters, numbers, dot, underscore and dash (max 64)")
  }
  return label
}

function limits(opts: TokenOptions): { rpm: number | null; rpd: number | null; tpd: number | null } {
  return {
    rpm: opts.rpm ?? null,
    rpd: opts.rpd ?? null,
    tpd: opts.tpd ?? null,
  }
}

function models(raw: string | undefined): string {
  return (raw ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .join(",")
}

function found(tokens: Awaited<ReturnType<Awaited<ReturnType<typeof makeStore>>["listTokens"]>>, ref: string) {
  return tokens.find((token) => token.id === ref || token.label === ref)
}

export async function tokenCommand(opts: TokenOptions): Promise<void> {
  const action = (opts.action ?? "list").toLowerCase()
  if (action === "help") {
    console.log(USAGE)
    return
  }
  const store = await makeStore(sqliteDb(DB_PATH))

  if (action === "list") {
    const tokens = await store.listTokens()
    if (opts.json) {
      console.log(JSON.stringify({ object: "list", data: tokens.map((t) => ({ ...t, hash: undefined })) }, null, 2))
      return
    }
    if (!tokens.length) {
      console.log("no client tokens yet. create one:  brain token add claude-code")
      console.log(paint.dim("the master BRAIN_TOKEN still works, but it cannot be revoked per app."))
      return
    }
    const rows = tokens.map((t) => [
      t.label,
      t.id,
      t.hint,
      t.revoked_at ? paint.red("revoked") : paint.green("active"),
      t.rpm === null && t.rpd === null && t.tpd === null ? paint.dim("defaults") : `${t.rpm ?? "·"}/${t.rpd ?? "·"}/${t.tpd ?? "·"}`,
      t.models || paint.dim("all"),
      t.admin ? paint.yellow("admin") : "",
      t.last_used_at ? new Date(t.last_used_at).toISOString().slice(0, 16).replace("T", " ") : paint.dim("never"),
    ])
    console.log(`\n${paint.bold("client tokens")}\n${table(["label", "id", "hint", "state", "rpm/rpd/tpd", "models", "admin", "last used"], rows)}\n`)
    console.log(paint.dim("revoke: brain token revoke <label>    rotate: brain token rotate <label>"))
    return
  }

  if (action === "add") {
    const label = cleanLabel(opts.label)
    const all = await store.listTokens()
    if (all.some((token) => token.label === label)) {
      die(`a token labelled "${label}" already exists. Rotate it instead: brain token rotate ${label}`)
    }
    const secret = newTokenSecret()
    const hash = await hashToken(secret)
    const now = Date.now()
    const policy = limits(opts)
    await store.insertToken({
      id: `tok_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`,
      label,
      hash,
      hint: hintOf(secret),
      rpm: policy.rpm,
      rpd: policy.rpd,
      tpd: policy.tpd,
      models: models(opts.models),
      admin: opts.admin ? 1 : 0,
      created_at: now,
      last_used_at: 0,
      revoked_at: 0,
    })
    await store.setAppPolicy(label, policy)
    clearAuthCache()
    if (opts.json) {
      console.log(JSON.stringify({ object: "token", label, token: secret, rpm: policy.rpm, rpd: policy.rpd, tpd: policy.tpd, models: models(opts.models) }, null, 2))
      return
    }
    console.log(`\n${paint.bold(`token ${label}`)} created\n`)
    console.log(`  ${paint.cyan(secret)}`)
    console.log(paint.dim("\n  this is the only time the secret is printed; only its hash is stored."))
    console.log(paint.dim(`  point an app at it:  brain point <app> --token ${secret}`))
    console.log(paint.dim(`  caps: ${policy.rpm ?? "default"} rpm · ${policy.rpd ?? "default"} rpd · ${policy.tpd ?? "default"} tpd · models: ${models(opts.models) || "all"}`))
    return
  }

  if (action === "rotate") {
    const ref = (opts.label ?? "").trim()
    if (!ref) die("which token? brain token rotate <label|id>")
    const all = await store.listTokens()
    const token = found(all, ref)
    if (!token) die(`no token labelled or named "${ref}"`)
    const secret = newTokenSecret()
    await store.rotateToken(token.id, await hashToken(secret), hintOf(secret))
    clearAuthCache()
    if (opts.json) {
      console.log(JSON.stringify({ object: "token", label: token.label, token: secret, rotated: true }, null, 2))
      return
    }
    console.log(`\n${paint.bold(`token ${token.label}`)} rotated\n  ${paint.cyan(secret)}`)
    console.log(paint.dim("  the previous secret stops working immediately; update the app config."))
    return
  }

  if (action === "revoke") {
    const ref = (opts.label ?? "").trim()
    if (!ref) die("which token? brain token revoke <label|id>")
    const changed = await store.revokeToken(ref)
    if (!changed) die(`no active token labelled or named "${ref}"`)
    clearAuthCache()
    console.log(`revoked ${ref}. Requests already in flight finish; new ones get 401.`)
    return
  }

  die(`unknown token action "${action}". try: add, list, rotate, revoke`)
}

export { USAGE as TOKEN_USAGE }
