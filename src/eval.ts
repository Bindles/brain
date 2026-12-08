import type { Vault } from "./crypto/vault"
import { unpackCred } from "./keys/cred"
import { providerById, type Provider } from "./providers/catalog"
import { estimateTokens } from "./relay/canonical"
import { callUpstream, collectResponse, errorMessage } from "./relay/upstream"
import type { Store } from "./store/store"

/**
 * A small, deterministic quality probe.
 *
 * Tier is a proxy for size, not quality, and a free model id can silently
 * change behaviour behind the same name. Four cheap prompts cover the failures
 * that actually hurt a coding agent: following an exact instruction, emitting
 * valid JSON, calling a tool, and retrieving one fact from a long context. The
 * result is stored per provider/model and is deliberately opt-in: it spends
 * free-tier quota, so `brain eval` is a manual command with a hard run cap.
 */

export type EvalPrompt = {
  name: "instruction" | "json" | "tools" | "context"
  score: number
  ms: number
  error?: string
}

export type EvalModel = {
  provider: string
  model: string
  score: number
  ms: number
  prompts: EvalPrompt[]
  error?: string
}

export type EvalSummary = {
  object: "eval"
  models: EvalModel[]
  skipped: number
  ms: number
}

export type EvalOptions = {
  provider?: string
  model?: string
  /** Default 6, hard cap 8. */
  limit?: number
  /** Re-measure models whose score is less than 24h old. */
  force?: boolean
}

const DEFAULT_LIMIT = 6
const HARD_LIMIT = 8
const PER_PROVIDER = 3
// Matches the router's quality TTL: a score is used for a week, then re-probed.
const MAX_AGE = 7 * 24 * 3600_000
const RESERVE_TOKENS = 3_000

/** One call's answer, already scored. */
type PromptResult = { name: EvalPrompt["name"]; score: number; ms: number; usage: number; error?: string }

export function scoreInstruction(text: string): number {
  return text.trim() === "PONG" ? 100 : 0
}

export function scoreJson(text: string): number {
  try {
    const value = JSON.parse(text.trim())
    return value && typeof value === "object" && value.ok === true ? 100 : 0
  } catch {
    return 0
  }
}

export function scoreTools(result: { toolCalls?: Array<{ name: string }>; text: string }): number {
  if (result.toolCalls?.some((call) => call.name === "get_time")) return 100
  if (/get_time/i.test(result.text)) return 50
  return 0
}

export function scoreContext(text: string, code: string): number {
  return text.includes(code) ? 100 : 0
}

/** A deterministic filler with one needle near the middle. */
export function needlePrompt(code: string, words = 1200): string {
  const vocabulary = ["gateway", "provider", "model", "token", "stream", "request", "response", "budget", "window", "route"]
  const line: string[] = []
  for (let i = 0; i < words; i++) line.push(vocabulary[i % vocabulary.length])
  const middle = Math.floor(line.length / 2)
  line.splice(middle, 0, `The reference code is ${code}.`)
  return `Read the text below and reply with only the reference code it contains, nothing else.\n\n${line.join(" ")}\n\nCode:`
}

function bodyFor(prompt: string, kind: EvalPrompt["name"], model: string): Record<string, unknown> {
  const body: Record<string, unknown> = {
    model,
    messages: [{ role: "user", content: prompt }],
    stream: false,
    max_tokens: kind === "json" ? 32 : kind === "tools" ? 64 : kind === "context" ? 24 : 8,
    temperature: 0,
  }
  if (kind === "json") body.response_format = { type: "json_object" }
  if (kind === "tools") {
    body.tools = [
      {
        type: "function",
        function: {
          name: "get_time",
          description: "Return the current time.",
          parameters: { type: "object", properties: {} },
        },
      },
    ]
    body.tool_choice = "auto"
  }
  return body
}

async function promptOnce(
  provider: Provider,
  cred: { key: string; account?: string },
  model: string,
  kind: EvalPrompt["name"],
  prompt: string,
): Promise<PromptResult> {
  const started = Date.now()
  const body = bodyFor(prompt, kind, model)
  let up
  try {
    up = await callUpstream(provider, cred, body, 60_000)
  } catch (err) {
    return { name: kind, score: 0, ms: Date.now() - started, usage: 0, error: `unreachable: ${(err as Error).message.slice(0, 160)}` }
  }

  if (!up.res.ok) {
    const text = await up.res.text().catch(() => "")
    up.release()
    return {
      name: kind,
      score: 0,
      ms: Date.now() - started,
      usage: 0,
      error: `HTTP ${up.res.status}: ${errorMessage(text).slice(0, 160) || "no error body"}`,
    }
  }

  let result
  try {
    result = await collectResponse(up.res, model)
    up.release()
  } catch (err) {
    up.release()
    try {
      if (up.res.body && !up.res.body.locked) void up.res.body.cancel().catch(() => {})
    } catch {
      /* already consumed */
    }
    return { name: kind, score: 0, ms: Date.now() - started, usage: 0, error: `unreadable response: ${(err as Error).message.slice(0, 160)}` }
  }

  const usage = Math.max(0, result.usage.input + result.usage.output) || estimateTokens(prompt) + estimateTokens(result.text)
  let score = 0
  if (kind === "instruction") score = scoreInstruction(result.text)
  else if (kind === "json") score = scoreJson(result.text)
  else if (kind === "tools") score = scoreTools({ toolCalls: result.toolCalls, text: result.text })
  else score = scoreContext(result.text, prompt.match(/MAGIC-[0-9a-f]{8}/)?.[0] ?? "")
  return { name: kind, score, ms: Date.now() - started, usage }
}

/**
 * Measure at most `limit` models, at most three per provider, and store the
 * average. A single model's network failure is data about that probe, not a
 * reason to abort the run.
 */
export async function runEval(store: Store, vault: Vault, opts: EvalOptions = {}): Promise<EvalSummary> {
  const started = Date.now()
  const limit = Math.max(1, Math.min(HARD_LIMIT, Math.floor(opts.limit ?? DEFAULT_LIMIT)))
  const keys = await store.listKeys()
  const keysByProvider = new Map<string, typeof keys>()
  for (const key of keys) {
    if (key.status !== "active") continue
    const list = keysByProvider.get(key.provider) ?? []
    list.push(key)
    keysByProvider.set(key.provider, list)
  }

  const all = await store.allModels()
  const selected = all
    .filter((row) => !row.embed)
    .filter((row) => row.gone_until <= Date.now())
    .filter((row) => (opts.provider ? row.provider === opts.provider : true))
    .filter((row) => (opts.model ? row.id === opts.model : true))
    .filter((row) => keysByProvider.has(row.provider) && keysByProvider.get(row.provider)!.length > 0)
    .filter((row) => opts.force || !row.quality_at || Date.now() - row.quality_at >= MAX_AGE)
    .sort((a, b) => a.provider.localeCompare(b.provider) || a.id.localeCompare(b.id))

  const picked: typeof selected = []
  const perProvider = new Map<string, number>()
  for (const row of selected) {
    if (picked.length >= limit) break
    const used = perProvider.get(row.provider) ?? 0
    if (used >= PER_PROVIDER) continue
    perProvider.set(row.provider, used + 1)
    picked.push(row)
  }
  const out: EvalModel[] = []
  for (const row of picked) {
    const modelStarted = Date.now()
    const provider = providerById(row.provider)
    if (!provider) {
      out.push({ provider: row.provider, model: row.id, score: 0, ms: 0, prompts: [], error: "provider is not in the catalogue" })
      continue
    }
    let cred: { key: string; account?: string } | null = null
    let keyIdForCred: string | null = null
    for (const key of keysByProvider.get(provider.id) ?? []) {
      try {
        const unpacked = unpackCred(await vault.unseal(key.secret))
        if (unpacked.key) {
          cred = unpacked
          keyIdForCred = key.id
          break
        }
      } catch {
        /* try the next key */
      }
    }
    if (!cred) {
      out.push({ provider: provider.id, model: row.id, score: 0, ms: 0, prompts: [], error: "no readable key" })
      continue
    }

    const limits = await store.getLimits(provider.id, provider.limits)
    let usage = 0
    const prompts: EvalPrompt[] = []
    const code = `MAGIC-${crypto.randomUUID().replace(/-/g, "").slice(0, 8)}`
    const jobs: Array<{ name: EvalPrompt["name"]; prompt: string }> = [
      { name: "instruction", prompt: "Reply with exactly the word PONG and nothing else." },
      { name: "json", prompt: 'Return exactly {"ok":true} and nothing else.' },
      { name: "tools", prompt: "Use the get_time tool now." },
      { name: "context", prompt: needlePrompt(code) },
    ]

    for (const job of jobs) {
      // Every probe is its own upstream request and must pay its own request
      // slot. One reservation for four fetches was a cap bypass.
      const reserved = await store.reserve(keyIdForCred!, limits, RESERVE_TOKENS)
      if (!reserved.ok) {
        prompts.push({ name: job.name, score: 0, ms: 0, error: `budget: ${reserved.reason}` })
        break
      }
      const result = await promptOnce(provider, cred, row.id, job.name, job.prompt)
      usage += result.usage
      prompts.push({ name: result.name, score: result.score, ms: result.ms, ...(result.error ? { error: result.error } : {}) })
      try {
        if (result.usage > 0) await store.settle(reserved.lease, result.usage)
        else await store.settleFailure(reserved.lease)
      } catch {
        /* accounting must not lose the measurement */
      }
    }

    const answered = prompts.filter((p) => !p.error).length
    if (!answered) {
      out.push({
        provider: provider.id,
        model: row.id,
        score: 0,
        ms: Date.now() - modelStarted,
        prompts,
        error: prompts.find((p) => p.error)?.error ?? "every prompt failed",
      })
      await store.log("warn", "eval failed", { provider: provider.id, model: row.id, prompts }).catch(() => {})
      continue
    }

    const score = Math.round(prompts.reduce((sum, p) => sum + p.score, 0) / prompts.length)
    await store.setModelQuality(provider.id, row.id, score).catch(() => {})
    const entry: EvalModel = { provider: provider.id, model: row.id, score, ms: Date.now() - modelStarted, prompts }
    out.push(entry)
    void store
      .log("info", "eval", { provider: provider.id, model: row.id, score, ms: entry.ms, key: keyIdForCred!.slice(0, 12) })
      .catch(() => {})
  }

  return { object: "eval", models: out, skipped: Math.max(0, all.length - out.length), ms: Date.now() - started }
}
