import type { Limits } from "../store/store"
import { envVar } from "../env"

export type Tier = "small" | "mid" | "large"

export type Cred = { key: string; account?: string }

export type ModelCaps = { tools?: boolean; json?: boolean; context?: number }

export type SeedModel = {
  id: string
  tier: Tier
  vision?: boolean
  embed?: boolean
  /** What the model can do. Unknown properties are simply absent. */
  caps?: ModelCaps
}

export type Provider = {
  id: string
  name: string
  /** Base URL including the version segment, ready for `${base}/chat/completions`. */
  base: (cred: Cred) => string
  keyEnv: string[]
  accountEnv?: string[]
  needsAccount?: boolean
  signup: string
  kind: "free" | "byo"
  limits: Limits
  seeds: SeedModel[]
  /** Pull the live model list on first use; providers rotate model names constantly. */
  discover: boolean
  /** OpenRouter: only models that cost nothing. */
  freeOnly?: boolean
  /** An explicit allowlist when a provider's catalogue also lists paid models. */
  freeIds?: string[]
  headers?: Record<string, string>
  /** Some gateways reject stream_options; skip it there. */
  streamUsage?: boolean
  /** What this provider is actually good for, shown by `brain add --list`. */
  blurb: string
}

const free = (rpm: number, rpd: number, tpd: number, tpm?: number): Limits => ({ rpm, rpd, tpd, tpm })

/**
 * Order here is the order `brain add --auto` walks and the tie-break order in
 * the ladder: fastest and most generous first.
 */
export const PROVIDERS: Provider[] = [
  {
    id: "groq",
    name: "Groq",
    base: () => "https://api.groq.com/openai/v1",
    keyEnv: ["GROQ_API_KEY"],
    signup: "https://console.groq.com/keys",
    kind: "free",
    limits: free(28, 950, 190_000, 8_000),
    discover: true,
    streamUsage: true,
    blurb: "Fastest tokens on the free tier. Open-weight models.",
    seeds: [
      { id: "openai/gpt-oss-120b", tier: "mid" },
      { id: "openai/gpt-oss-20b", tier: "small" },
      { id: "llama-3.3-70b-versatile", tier: "mid" },
      { id: "llama-3.1-8b-instant", tier: "small" },
    ],
  },
  {
    id: "gemini",
    name: "Google AI Studio",
    base: () => "https://generativelanguage.googleapis.com/v1beta/openai",
    keyEnv: ["GEMINI_API_KEY", "GOOGLE_API_KEY", "GOOGLE_GENERATIVE_AI_API_KEY"],
    signup: "https://aistudio.google.com/apikey",
    kind: "free",
    limits: free(12, 380, 900_000, 250_000),
    discover: true,
    blurb: "Best free vision and long context. Quota is per Google project.",
    seeds: [
      { id: "gemini-2.5-flash-lite", tier: "small" },
      { id: "gemini-2.5-flash", tier: "mid", vision: true },
      { id: "gemini-2.0-flash", tier: "mid", vision: true },
      { id: "gemini-embedding-001", tier: "mid", embed: true },
    ],
  },
  {
    id: "openrouter",
    name: "OpenRouter",
    base: () => "https://openrouter.ai/api/v1",
    keyEnv: ["OPENROUTER_API_KEY"],
    signup: "https://openrouter.ai/keys",
    kind: "free",
    limits: free(18, 45, 500_000),
    discover: true,
    freeOnly: true,
    streamUsage: true,
    headers: { "HTTP-Referer": "https://github.com/freebuff/brain", "X-Title": "brain" },
    blurb: "One key, many models. Only the :free ones are used, always.",
    seeds: [],
  },
  {
    id: "cloudflare",
    name: "Cloudflare Workers AI",
    base: (cred) => `https://api.cloudflare.com/client/v4/accounts/${cred.account ?? "missing-account"}/ai/v1`,
    keyEnv: ["CLOUDFLARE_API_TOKEN", "CF_API_TOKEN"],
    accountEnv: ["CLOUDFLARE_ACCOUNT_ID", "CF_ACCOUNT_ID"],
    needsAccount: true,
    signup: "https://dash.cloudflare.com/profile/api-tokens",
    kind: "free",
    limits: free(250, 20_000, 4_000_000),
    discover: true,
    blurb: "10k neurons/day. Token needs the Workers AI permission.",
    seeds: [
      { id: "@cf/openai/gpt-oss-120b", tier: "mid" },
      { id: "@cf/meta/llama-3.1-8b-instruct", tier: "small" },
      { id: "@cf/baai/bge-base-en-v1.5", tier: "mid", embed: true },
    ],
  },
  {
    id: "nvidia",
    name: "NVIDIA NIM",
    base: () => "https://integrate.api.nvidia.com/v1",
    keyEnv: ["NVIDIA_API_KEY", "NVIDIA_NIM_API_KEY"],
    signup: "https://build.nvidia.com/settings/api-keys",
    kind: "free",
    limits: free(35, 900, 800_000),
    discover: true,
    blurb: "Large open models, generous free rate. Catalogue rotates.",
    seeds: [
      { id: "meta/llama-3.3-70b-instruct", tier: "mid" },
      { id: "deepseek-ai/deepseek-r1", tier: "large" },
    ],
  },
  {
    id: "cerebras",
    name: "Cerebras",
    base: () => "https://api.cerebras.ai/v1",
    keyEnv: ["CEREBRAS_API_KEY"],
    signup: "https://cloud.cerebras.ai",
    kind: "free",
    limits: free(28, 900, 900_000, 60_000),
    discover: true,
    streamUsage: true,
    blurb: "Fastest inference anywhere. Free tier is a trial, not a floor.",
    seeds: [
      { id: "llama-3.3-70b", tier: "mid" },
      { id: "gpt-oss-120b", tier: "mid" },
    ],
  },
  {
    id: "mistral",
    name: "Mistral",
    base: () => "https://api.mistral.ai/v1",
    keyEnv: ["MISTRAL_API_KEY"],
    signup: "https://console.mistral.ai/api-keys",
    kind: "free",
    limits: free(50, 800, 800_000),
    discover: true,
    blurb: "Free experiment tier. Small, quick models.",
    seeds: [
      { id: "mistral-small-latest", tier: "small", vision: true },
      { id: "open-mistral-nemo", tier: "small" },
    ],
  },
  {
    id: "requesty",
    name: "Requesty (free models)",
    base: () => "https://router.requesty.ai/v1",
    keyEnv: ["REQUESTY_API_KEY"],
    signup: "https://app.requesty.ai/sign-up",
    kind: "free",
    limits: free(20, 200, 1_000_000),
    discover: true,
    streamUsage: true,
    // Requesty's catalogue mixes paid and free models behind one key. Only
    // these ids may ever enter the pool; the guard is enforced again at
    // routing time, so a stale row cannot spend money either.
    freeIds: [
      "nvidia/nemotron-3-ultra-550b-a55b",
      "nvidia/nemotron-3-super-120b-a12b",
      "nvidia/nemotron-3-nano-30b-a3b",
      "google/gemma-4-31b-it",
      "poolside/laguna-m.1",
      "mistral/leanstral-1-5",
    ],
    blurb: "One free key, several free models. 200 requests/day, no card.",
    seeds: [
      { id: "nvidia/nemotron-3-ultra-550b-a55b", tier: "large", caps: { tools: true, context: 1_000_000 } },
      { id: "nvidia/nemotron-3-super-120b-a12b", tier: "large", caps: { tools: true, context: 1_000_000 } },
      { id: "nvidia/nemotron-3-nano-30b-a3b", tier: "small", caps: { tools: true, context: 1_000_000 } },
      { id: "google/gemma-4-31b-it", tier: "small", caps: { context: 262_144 } },
    ],
  },
  {
    id: "openai",
    name: "OpenAI (your own key)",
    base: () => "https://api.openai.com/v1",
    keyEnv: ["OPENAI_API_KEY"],
    signup: "https://platform.openai.com/api-keys",
    kind: "byo",
    limits: free(500, 10_000, 10_000_000),
    discover: true,
    streamUsage: true,
    blurb: "Only used if you already have a key. Bills your OpenAI account.",
    seeds: [{ id: "text-embedding-3-small", tier: "mid", embed: true }],
  },
]

export function providerById(id: string): Provider | undefined {
  const key = id.toLowerCase()
  const aliases: Record<string, string> = {
    google: "gemini",
    "google-ai": "gemini",
    "ai-studio": "gemini",
    aistudio: "gemini",
    cf: "cloudflare",
    "workers-ai": "cloudflare",
    or: "openrouter",
    "nvidia-nim": "nvidia",
    nim: "nvidia",
  }
  return PROVIDERS.find((p) => p.id === (aliases[key] ?? key))
}

export function providerOrder(): string[] {
  return PROVIDERS.filter((p) => p.kind === "free").map((p) => p.id)
}

/**
 * Register a user-provided OpenAI-compatible provider. Replacing by id keeps
 * a config reload idempotent; appending changes only the tie-break order.
 */
export function registerProvider(provider: Provider): void {
  const index = PROVIDERS.findIndex((p) => p.id === provider.id)
  if (index >= 0) PROVIDERS[index] = provider
  else PROVIDERS.push(provider)
}

const CUSTOM_ALIASES = new Map<string, string>()

/** A user alias maps a client's model name to an alias or provider/model. */
export function registerAlias(name: string, target: string): void {
  const key = name.trim().toLowerCase()
  const value = target.trim()
  if (!key || !value) return
  CUSTOM_ALIASES.set(key, value)
}

export function customAlias(name: string): string | undefined {
  return CUSTOM_ALIASES.get(name.trim().toLowerCase())
}

/** For `/v1/models`: custom aliases are first-class names, not only chat input. */
export function customAliasNames(): string[] {
  return [...CUSTOM_ALIASES.keys()]
}

function slug(value: unknown): string | null {
  if (typeof value !== "string") return null
  const id = value.trim().toLowerCase()
  return /^[a-z0-9][a-z0-9._-]{0,63}$/.test(id) ? id : null
}

function positive(value: unknown, fallback: number): number {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback
}

function modelCaps(raw: unknown): ModelCaps | undefined {
  if (!raw || typeof raw !== "object") return undefined
  const input = raw as Record<string, unknown>
  const caps: ModelCaps = {}
  if (typeof input.tools === "boolean") caps.tools = input.tools
  if (typeof input.json === "boolean") caps.json = input.json
  if (Number.isFinite(Number(input.context)) && Number(input.context) > 0) caps.context = Math.floor(Number(input.context))
  return Object.keys(caps).length ? caps : undefined
}

/**
 * Parse the `BRAIN_PROVIDERS` / `providers.json` shape. One malformed entry is
 * skipped, never fatal: a typo in a personal config must not stop the daemon.
 * Pure and Worker-safe (catalog is imported by the Worker bundle).
 */
export function applyCustomProviders(raw: string | undefined): void {
  if (!raw || !raw.trim()) return
  let parsed: any
  try {
    parsed = JSON.parse(raw)
  } catch {
    return
  }
  const list = Array.isArray(parsed) ? parsed : parsed?.providers
  if (!Array.isArray(list)) {
    // A file with only aliases is still useful.
    const aliases = parsed?.aliases
    if (aliases && typeof aliases === "object") {
      for (const [name, target] of Object.entries(aliases)) if (typeof target === "string") registerAlias(name, target)
    }
    return
  }
  for (const entry of list) {
    try {
      if (!entry || typeof entry !== "object") continue
      const input = entry as Record<string, unknown>
      const id = slug(input.id)
      if (!id) continue
      const base = typeof input.base === "string" ? input.base.trim().replace(/\/+$/, "") : ""
      if (!/^https?:\/\//i.test(base)) continue
      const name = typeof input.name === "string" && input.name.trim() ? input.name.trim().slice(0, 80) : id
      const limitsInput = (input.limits ?? {}) as Record<string, unknown>
      const limits: Limits = {
        rpm: positive(limitsInput.rpm, 60),
        rpd: positive(limitsInput.rpd, 1_000),
        tpd: positive(limitsInput.tpd, 1_000_000),
      }
      const tpm = Number(limitsInput.tpm)
      if (Number.isFinite(tpm) && tpm > 0) limits.tpm = Math.floor(tpm)
      const seeds: SeedModel[] = []
      if (Array.isArray(input.models)) {
        for (const rawModel of input.models) {
          try {
            if (!rawModel || typeof rawModel !== "object") continue
            const m = rawModel as Record<string, unknown>
            const modelId = typeof m.id === "string" ? m.id.trim() : ""
            if (!modelId) continue
            const guessed = inferModel(modelId)
            const tier: Tier = m.tier === "small" || m.tier === "mid" || m.tier === "large" ? m.tier : guessed.tier
            const seed: SeedModel = {
              id: modelId,
              tier,
              vision: m.vision === true || guessed.vision,
              embed: m.embed === true || guessed.embed,
            }
            const caps = modelCaps(m.caps)
            if (caps) seed.caps = caps
            seeds.push(seed)
          } catch {
            /* one bad model is not a bad provider */
          }
        }
      }
      const keyEnv = Array.isArray(input.keyEnv)
        ? input.keyEnv.filter((v): v is string => typeof v === "string" && /^[A-Za-z_][A-Za-z0-9_]*$/.test(v))
        : []
      if (!keyEnv.length) keyEnv.push(`${id.toUpperCase().replace(/[^A-Z0-9]/g, "_")}_API_KEY`)
      const headers: Record<string, string> = {}
      if (input.headers && typeof input.headers === "object") {
        for (const [k, v] of Object.entries(input.headers)) if (typeof v === "string") headers[k] = v
      }
      const provider: Provider = {
        id,
        name,
        base: () => base,
        keyEnv,
        accountEnv: Array.isArray(input.accountEnv)
          ? input.accountEnv.filter((v): v is string => typeof v === "string")
          : undefined,
        needsAccount: input.needsAccount === true,
        signup: typeof input.signup === "string" ? input.signup : "",
        kind: input.kind === "byo" ? "byo" : "free",
        limits,
        seeds,
        discover: true,
        streamUsage: input.streamUsage !== false,
        headers: Object.keys(headers).length ? headers : undefined,
        blurb: typeof input.blurb === "string" ? input.blurb.slice(0, 160) : "custom OpenAI-compatible provider",
      }
      registerProvider(provider)
    } catch {
      /* keep the rest */
    }
  }
  const aliases = parsed?.aliases
  if (aliases && typeof aliases === "object") {
    for (const [name, target] of Object.entries(aliases)) if (typeof target === "string") registerAlias(name, target)
  }
}

/** Reads BRAIN_BASE_<PROVIDER> out of a Worker's env object. */
export function applyBaseOverrides(env: Record<string, unknown>): void {
  for (const [key, value] of Object.entries(env)) {
    if (key.startsWith("BRAIN_BASE_") && typeof value === "string") {
      setBaseOverride(key.slice("BRAIN_BASE_".length), value)
    }
  }
}

/**
 * Base URL overrides keep tests and self-hosted mirrors working without a
 * fork: an env var locally, a Worker var in production (where `process` and
 * therefore the environment do not exist).
 */
const baseOverrides = new Map<string, string>()

export function setBaseOverride(providerId: string, url: string): void {
  const clean = url.trim()
  if (clean) baseOverrides.set(providerId.toLowerCase(), clean)
}

export function baseUrl(p: Provider, cred: Cred): string {
  const override = baseOverrides.get(p.id) ?? envVar(`BRAIN_BASE_${p.id.toUpperCase()}`)
  return (override || p.base(cred)).replace(/\/+$/, "")
}

// Up to ~32B is the latency tier; 120B and above is the quality tier;
// everything between is the workhorse default. Boundaries matter: an
// unanchored /mini/ matches inside "ge-mini-ni" and silently demotes every
// Gemini model to small.
const SMALL = /((?:^|[^a-z0-9])(?:[1-9]|[12][0-9]|3[0-2])b(?![a-z0-9])|\bmini\b|\bsmall\b|\blite\b|\bnano\b|\binstant\b|\bhaiku\b|flash-lite|\btiny\b)/i
const LARGE = /((?:^|[^a-z0-9])(?:1[2-9][0-9]|[2-9][0-9]{2}|[0-9]{4})b(?![a-z0-9])|\blarge\b|\bpro\b|opus|sonnet|gpt-5)/i
const VISION = /(vision|vl\b|multimodal|omni|llava|scout|maverick|gemini|gpt-4o|gpt-4\.1|gpt-5|pixtral|qwen2\.5-vl|qwen3-vl|internvl)/i
const EMBED = /(embed|bge|gte-|e5-|text-embedding)/i

export function inferModel(id: string): { tier: Tier; vision: boolean; embed: boolean } {
  const embed = EMBED.test(id)
  let tier: Tier = "mid"
  if (SMALL.test(id) && !LARGE.test(id)) tier = "small"
  else if (LARGE.test(id)) tier = "large"
  if (embed) tier = "mid"
  return { tier, vision: VISION.test(id), embed }
}

/** OpenRouter's free shelf only. Never let a :free request escape into paid models. */
export function isFreeModel(p: Provider, id: string): boolean {
  if (p.freeIds && !p.freeIds.includes(id)) return false
  if (!p.freeOnly) return true
  return id.endsWith(":free")
}

export const ALIASES: Record<string, { tier?: Tier; vision?: boolean; embed?: boolean; note: string }> = {
  "brain/fast": { tier: "small", note: "lowest latency, small model" },
  "brain/standard": { tier: "mid", note: "balanced default" },
  "brain/best": { tier: "large", note: "strongest model available" },
  "brain/vision": { vision: true, note: "accepts images" },
  "brain/embed": { embed: true, note: "embeddings" },
}

export function normalizeModel(model: string | undefined): string {
  if (!model) return "brain/standard"
  const lower = model.trim().toLowerCase()
  if (lower === "brain") return "brain/standard"
  if (lower === "brain-fast" || lower === "fast") return "brain/fast"
  if (lower === "brain-best" || lower === "best") return "brain/best"
  if (ALIASES[lower]) return lower
  // A user alias is resolved once; its target is either a built-in alias
  // (already handled above) or a concrete provider/model.
  const custom = CUSTOM_ALIASES.get(lower)
  if (custom) return custom
  return model.trim()
}
