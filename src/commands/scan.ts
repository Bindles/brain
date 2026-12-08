import { DB_PATH } from "../config"
import { CachedVault, createVault, fingerprintOf } from "../crypto/seal"
import { addCredential } from "../keys/pool"
import { providerById } from "../providers/catalog"
import { scanForKeys } from "../providers/discover"
import { sqliteDb } from "../store/db-sqlite"
import { makeStore } from "../store/store"
import { paint, table } from "./format"

export type ScanOptions = { dryRun?: boolean }

export async function scanCommand(opts: ScanOptions): Promise<void> {
  const found = scanForKeys()
  if (!found.length) {
    console.log("No existing keys found in the environment or .env files.")
    console.log("")
    console.log("Add one directly (all free):")
    console.log("  brain add gemini       Google AI Studio, free vision + long context")
    console.log("  brain add groq         fastest free inference")
    console.log("  brain add openrouter   many models on one key")
    console.log("  brain add --list       every provider and its limits")
    return
  }

  const store = await makeStore(sqliteDb(DB_PATH))
  const vault = new CachedVault(createVault())
  const rows: string[][] = []

  for (const hit of found) {
    const provider = providerById(hit.provider)
    const existing = await store.findKey(hit.provider, fingerprintOf(hit.key))
    if (existing) {
      rows.push([provider?.name ?? hit.provider, hit.source, `…${hit.key.slice(-4)}`, paint.dim("already stored")])
      continue
    }
    if (opts.dryRun) {
      rows.push([provider?.name ?? hit.provider, hit.source, `…${hit.key.slice(-4)}`, paint.yellow("would add")])
      continue
    }
    try {
      const added = await addCredential(store, vault, hit.provider, { key: hit.key, account: hit.account }, { label: hit.source })
      rows.push([provider?.name ?? hit.provider, hit.source, added.hint, paint.green(`added (${added.models} models)`)])
    } catch (err) {
      rows.push([provider?.name ?? hit.provider, hit.source, `…${hit.key.slice(-4)}`, paint.red((err as Error).message)])
    }
  }

  console.log(`\n${table(["provider", "source", "key", "result"], rows)}\n`)
  if (opts.dryRun) console.log(paint.dim("dry run: nothing was stored"))
  else console.log(paint.dim("next: brain status"))
}
