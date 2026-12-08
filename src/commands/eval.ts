import { DB_PATH } from "../config"
import { CachedVault, createVault } from "../crypto/seal"
import { runEval } from "../eval"
import { sqliteDb } from "../store/db-sqlite"
import { makeStore } from "../store/store"
import { paint, table } from "./format"

export type EvalCommandOptions = {
  json?: boolean
  provider?: string
  model?: string
  limit?: number
  force?: boolean
}

/**
 * `brain eval` is deliberately manual: every measured model spends a little of
 * the same free quota the gateway exists to protect. The hard caps live in
 * `runEval` (8 models, 3 per provider), not in this printer.
 */
export async function evalCommand(opts: EvalCommandOptions = {}): Promise<void> {
  const store = await makeStore(sqliteDb(DB_PATH))
  const vault = new CachedVault(createVault())
  const summary = await runEval(store, vault, opts)

  if (opts.json) {
    console.log(JSON.stringify(summary, null, 2))
    return
  }

  console.log(`\n${paint.bold("brain eval")} ${paint.dim(`${summary.models.length} measured · ${summary.skipped} skipped · ${(summary.ms / 1000).toFixed(1)}s`)}`)
  if (!summary.models.length) {
    console.log(paint.dim("\n  nothing to measure. models with a score under 7 days old are skipped; use --force."))
    console.log(paint.dim("  check the pool first: brain status"))
    return
  }

  const rows = summary.models.map((entry) => {
    const prompts = entry.prompts
      .map((p) => `${p.name[0].toUpperCase()}${p.score}`)
      .join(" ")
    return [
      entry.provider,
      entry.model,
      entry.error ? paint.red("error") : entry.score >= 70 ? paint.green(String(entry.score)) : entry.score >= 40 ? paint.yellow(String(entry.score)) : paint.red(String(entry.score)),
      prompts || paint.dim("none"),
      `${(entry.ms / 1000).toFixed(1)}s`,
      entry.error ? paint.dim(entry.error.slice(0, 70)) : "",
    ]
  })
  console.log(`\n${table(["provider", "model", "score", "I/J/T/C", "time", "note"], rows)}\n`)
  console.log(paint.dim("  I instruction · J json · T tools · C context   100 is best; 0 is a failure"))
  console.log(paint.dim("  routing uses the score for 7 days; re-run to refresh: brain eval --force"))
}
