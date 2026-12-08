import { DB_PATH } from "../config"
import { CachedVault, createVault, hintOf } from "../crypto/seal"
import { addCredential, removeCredential } from "../keys/pool"
import { PROVIDERS, providerById, providerOrder } from "../providers/catalog"
import { sqliteDb } from "../store/db-sqlite"
import type { Store } from "../store/store"
import { makeStore } from "../store/store"
import type { Vault } from "../crypto/vault"
import { die, humanCount, paint } from "./format"

export type AddOptions = {
  provider?: string
  key?: string
  account?: string
  label?: string
  auto?: boolean
  list?: boolean
  noValidate?: boolean
  remove?: string
}

const decoder = new TextDecoder()
let stdinBuffer = ""
let stdinReader: ReadableStreamDefaultReader<Uint8Array> | null = null

/** Reads one line from stdin. Returns "" at EOF, so scripts never hang. */
async function readLine(prompt: string): Promise<string> {
  if (prompt) process.stdout.write(prompt)
  if (!stdinReader) stdinReader = Bun.stdin.stream().getReader()
  while (true) {
    const nl = stdinBuffer.indexOf("\n")
    if (nl >= 0) {
      const line = stdinBuffer.slice(0, nl).replace(/\r$/, "")
      stdinBuffer = stdinBuffer.slice(nl + 1)
      return line.trim()
    }
    const { done, value } = await stdinReader.read()
    if (done) {
      const line = stdinBuffer
      stdinBuffer = ""
      return line.trim()
    }
    stdinBuffer += decoder.decode(value, { stream: true })
  }
}

const clipSupported = process.platform === "win32"

async function clipboard(): Promise<string> {
  if (!clipSupported) return ""
  try {
    const proc = Bun.spawn({
      cmd: ["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", "Get-Clipboard -Raw"],
      stdout: "pipe",
      stderr: "ignore",
    })
    const text = await new Response(proc.stdout).text()
    await proc.exited
    return text.trim()
  } catch {
    return ""
  }
}

function printProviders(): void {
  console.log(`\n${paint.bold("free providers")} ${paint.dim("(add one, capacity stacks)")}\n`)
  for (const p of providerOrder().map((id) => providerById(id)!)) {
    const limits = `${p.limits.rpm} req/min, ${humanCount(p.limits.rpd)}/day, ${humanCount(p.limits.tpd)} tokens/day`
    console.log(`  ${paint.cyan(p.id.padEnd(12))} ${paint.bold(p.name)}`)
    console.log(`  ${" ".repeat(12)} ${p.blurb}`)
    console.log(`  ${" ".repeat(12)} ${paint.dim(limits)}`)
    console.log(`  ${" ".repeat(12)} ${paint.dim(`${p.keyEnv[0]}${p.needsAccount ? " + account id" : ""}`)}`)
    console.log(`  ${" ".repeat(12)} ${p.signup}\n`)
  }
  const byo = PROVIDERS.filter((p) => p.kind === "byo")
  if (byo.length) {
    console.log(paint.dim(`Also accepted if you already have them: ${byo.map((p) => `${p.id} (${p.keyEnv[0]})`).join(", ")}.`))
    console.log(paint.dim("They are never used to buy capacity; the pool only spends money you already committed.\n"))
  }
  console.log(paint.dim("flags: --key <k|->  --account <id>  --label <l>  --no-validate"))
  console.log(paint.dim("       --remove <id|provider>   remove one key, or every key a provider has\n"))
}

async function promptFor(providerId: string): Promise<string> {
  const provider = providerById(providerId)!
  let key = await readLine(`  paste the key (${clipSupported ? "Enter = clipboard, " : ""}s = skip, q = quit): `)
  if (key === "q") return "\u0000quit"
  if (key === "s") return "\u0000skip"
  if (!key) {
    const clip = await clipboard()
    if (clip) {
      key = clip
      console.log(`  ${paint.dim(`using clipboard: ${hintOf(clip)}`)}`)
    }
  }
  if (!key) return "\u0000skip"
  if (provider.needsAccount) {
    const account = await readLine(`  ${provider.accountEnv?.[0] ?? "account id"}: `)
    if (!account) return "\u0000skip"
    return `${key}\u0000${account}`
  }
  return key
}

async function autoWalk(store: Store, vault: Vault): Promise<void> {
  const have = new Set((await store.listKeys()).filter((k) => k.status === "active").map((k) => k.provider))
  const missing = providerOrder().filter((id) => !have.has(id))
  if (!missing.length) {
    console.log("Every free provider already has a key. Nothing to add.")
    return
  }
  console.log(`\n${paint.bold("guided setup")} ${paint.dim("— one browser tab per provider, free accounts only")}`)
  console.log(
    paint.dim(
      clipSupported
        ? "Copy the key from the provider page, then press Enter here to grab it from your clipboard."
        : "Copy the key from the provider page, then paste it here.",
    ),
  )
  for (const id of missing) {
    const provider = providerById(id)!
    console.log(`\n${paint.bold(provider.name)} ${paint.dim(`(${provider.limits.rpm}/min free)`)}`)
    console.log(`  ${provider.blurb}`)
    console.log(`  open  ${paint.cyan(provider.signup)}`)
    const answer = await promptFor(id)
    if (answer === "\u0000quit") break
    if (answer === "\u0000skip") {
      console.log(paint.dim("  skipped"))
      continue
    }
    const [key, account] = answer.split("\u0000")
    try {
      const res = await addCredential(store, vault, id, { key, account })
      console.log(`  ${paint.green("added")} ${res.hint} ${paint.dim(`(${res.models} models discovered)`)}`)
      if (res.warning) console.log(paint.yellow(`  ${res.warning}`))
    } catch (err) {
      console.log(`  ${paint.red("failed:")} ${(err as Error).message}`)
    }
  }
  console.log(`\n${paint.dim("next: brain status")}`)
}

export async function addCommand(opts: AddOptions): Promise<void> {
  if (opts.list) {
    printProviders()
    return
  }

  const store = await makeStore(sqliteDb(DB_PATH))
  const vault = new CachedVault(createVault())

  if (opts.remove) {
    const keys = await store.listKeys()
    // Removing by provider clears every key it has; removing by id clears one.
    const hits = keys.filter((k) => k.id === opts.remove || k.provider === opts.remove)
    if (!hits.length) die(`no stored key matches "${opts.remove}"`)
    for (const hit of hits) {
      await removeCredential(store, hit.id)
      console.log(`removed ${providerById(hit.provider)?.name ?? hit.provider} key ${hit.hint}`)
    }
    return
  }

  if (opts.auto) {
    await autoWalk(store, vault)
    return
  }

  if (!opts.provider) die("which provider? try `brain add --list`")
  const provider = providerById(opts.provider)
  if (!provider) die(`unknown provider "${opts.provider}". Run \`brain add --list\`.`)

  console.log(`\n${paint.bold(provider.name)} ${paint.dim(`— ${provider.blurb}`)}`)
  if (!opts.key) console.log(`  ${paint.dim("get one:")} ${provider.signup}`)

  let key = opts.key
  if (key === "-") {
    key = await readLine("")
  } else if (!key) {
    key = await readLine(`  paste the key${clipSupported ? " (Enter = clipboard)" : ""}: `)
    if (!key) {
      const clip = await clipboard()
      if (clip) {
        key = clip
        console.log(`  ${paint.dim(`using clipboard: ${hintOf(clip)}`)}`)
      }
    }
  }
  if (!key) die("no key provided")

  let account = opts.account
  if (!account && provider.needsAccount) {
    account = provider.accountEnv?.map((n) => process.env[n]).find(Boolean)
  }
  if (!account && provider.needsAccount) {
    account = await readLine(`  ${provider.accountEnv?.[0] ?? "account id"}: `) || undefined
  }

  const result = await addCredential(
    store,
    vault,
    provider.id,
    { key: key.trim(), account },
    { label: opts.label, validate: !opts.noValidate },
  )

  console.log("")
  console.log(`  ${paint.green("added")}  ${result.provider.name} ${result.hint}${result.replaced ? paint.dim(" (refreshed)") : ""}`)
  console.log(`  models  ${result.models ? `${result.models} discovered` : paint.dim("none discovered; seeds will be used")}`)
  console.log(`  limits  ${result.provider.limits.rpm}/min, ${humanCount(result.provider.limits.rpd)}/day`)
  if (result.warning) console.log(`  ${paint.yellow("note")}    ${result.warning}`)
  console.log("")
  console.log(paint.dim("next: brain status   |   brain point codefield"))
}
