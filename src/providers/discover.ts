import { existsSync, readFileSync } from "node:fs"
import { resolve } from "node:path"
import { baseUrl, PROVIDERS, type Cred, type Provider } from "./catalog"

export type FoundKey = {
  provider: string
  key: string
  account?: string
  source: string
}

/** Tiny .env reader. No dependency, no surprises: `KEY=value`, quotes optional. */
export function parseEnvFile(path: string): Record<string, string> {
  const out: Record<string, string> = {}
  const text = readFileSync(path, "utf8")
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim()
    if (!line || line.startsWith("#")) continue
    const m = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line)
    if (!m) continue
    let value = m[2].trim()
    if (
      (value.startsWith('"') && value.endsWith('"') && value.length > 1) ||
      (value.startsWith("'") && value.endsWith("'") && value.length > 1)
    ) {
      value = value.slice(1, -1)
    }
    value = value.replace(/\s+#.*$/, "").trim()
    if (value) out[m[1]] = value
  }
  return out
}

/**
 * Finds keys you already have. Deliberately narrow: environment plus .env files
 * in the working directory. It does not crawl your home folder.
 */
export function scanForKeys(cwd = process.cwd()): FoundKey[] {
  const layers: { values: Record<string, string | undefined>; source: string }[] = [
    { values: process.env as Record<string, string | undefined>, source: "environment" },
  ]
  for (const name of [".env", ".env.local", ".env.development.local"]) {
    const path = resolve(cwd, name)
    if (existsSync(path)) {
      try {
        layers.push({ values: parseEnvFile(path), source: name })
      } catch {
        /* unreadable file is not an error worth stopping for */
      }
    }
  }

  const found: FoundKey[] = []
  const seen = new Set<string>()
  for (const layer of layers) {
    for (const p of PROVIDERS) {
      for (const envName of p.keyEnv) {
        const value = layer.values[envName]
        if (!value || value.length < 12) continue
        const account = p.accountEnv?.map((n) => layer.values[n]).find(Boolean)
        if (p.needsAccount && !account) continue
        const dedupe = `${p.id}:${value}`
        if (seen.has(dedupe)) continue
        seen.add(dedupe)
        found.push({ provider: p.id, key: value.trim(), account, source: `${layer.source}:${envName}` })
      }
    }
  }
  return found
}

export type DiscoveredModel = {
  id: string
  caps?: { tools?: boolean; json?: boolean; context?: number }
}

export type Validation = {
  ok: boolean
  status: number
  models: string[]
  /** The same ids with whatever capability metadata the provider exposed. */
  catalog?: DiscoveredModel[]
  error?: string
  /** 401/403 means the credential itself is wrong; 404 just means /models is absent. */
  authFailure: boolean
}

export function headersFor(p: Provider, cred: Cred): Record<string, string> {
  return {
    authorization: `Bearer ${cred.key}`,
    accept: "application/json",
    "user-agent": "brain/0.1",
    ...(p.headers ?? {}),
  }
}

/** Lists models, which doubles as the cheapest possible credential check. */
export async function validateCredential(p: Provider, cred: Cred, timeoutMs = 12_000): Promise<Validation> {
  const url = `${baseUrl(p, cred)}/models`
  try {
    const res = await fetch(url, {
      headers: headersFor(p, cred),
      signal: AbortSignal.timeout(timeoutMs),
    })
    const text = await res.text()
    if (res.status === 401 || res.status === 403) {
      return { ok: false, status: res.status, models: [], authFailure: true, error: `rejected the key (${res.status})` }
    }
    if (!res.ok && res.status !== 404) {
      return { ok: false, status: res.status, models: [], authFailure: false, error: `model list returned ${res.status}` }
    }
    const catalog = extractModels(text)
    return { ok: true, status: res.status, models: catalog.map((m) => m.id), authFailure: false, catalog }
  } catch (err) {
    return { ok: false, status: 0, models: [], authFailure: false, error: `could not reach ${new URL(url).host}: ${(err as Error).message}` }
  }
}

export type ChatProbe = {
  ok: boolean
  status: number
  error?: string
  /** 401/403 means the key itself is wrong, not a busy or broken provider. */
  authFailure: boolean
}

function errorText(text: string): string {
  try {
    const json = JSON.parse(text)
    const message = json?.error?.message ?? json?.message ?? json?.error
    if (typeof message === "string" && message.trim()) return message.trim().slice(0, 200)
  } catch {
    /* not JSON: fall back to the body */
  }
  return text.replace(/\s+/g, " ").trim().slice(0, 200)
}

/**
 * One tiny chat through the credential. `/models` is sometimes public, so a
 * wrong key can pass discovery; this proves the chat endpoint accepts it
 * before `brain add --chat` stores it.
 */
export async function probeChat(p: Provider, cred: Cred, model: string, timeoutMs = 20_000): Promise<ChatProbe> {
  const url = `${baseUrl(p, cred)}/chat/completions`
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { ...headersFor(p, cred), "content-type": "application/json" },
      body: JSON.stringify({ model, messages: [{ role: "user", content: "Reply with OK." }] }),
      signal: AbortSignal.timeout(timeoutMs),
    })
    const text = await res.text()
    if (res.ok) return { ok: true, status: res.status, authFailure: false }
    return {
      ok: false,
      status: res.status,
      authFailure: res.status === 401 || res.status === 403,
      error: errorText(text) || `chat returned ${res.status}`,
    }
  } catch (err) {
    return {
      ok: false,
      status: 0,
      authFailure: false,
      error: `could not reach ${new URL(url).host}: ${(err as Error).message}`,
    }
  }
}

export function extractModelIds(text: string): string[] {
  return extractModels(text).map((model) => model.id)
}

/**
 * Ids plus whatever capability metadata the list carries. OpenRouter reports
 * `context_length` and `supported_parameters`; Groq reports `context_window`;
 * others use one of a few common names. Unknown stays unknown (the router only
 * vetoes a known `false`), so this can never make a good model unreachable.
 */
export function extractModels(text: string): DiscoveredModel[] {
  let json: any
  try {
    json = JSON.parse(text)
  } catch {
    return []
  }
  const raw = json?.data ?? json?.result ?? json?.models ?? []
  const out: DiscoveredModel[] = []
  const seen = new Set<string>()
  // Gemini lists ids as `models/gemini-...`; the chat endpoint wants the bare
  // name, so normalize here for every shape instead of at each call site.
  const bare = (id: string) => id.replace(/^models\//, "")
  for (const item of Array.isArray(raw) ? raw : []) {
    const id = typeof item === "string" ? item : item?.id ?? item?.name
    if (typeof id !== "string") continue
    const model = bare(id)
    if (seen.has(model)) continue
    seen.add(model)
    const caps: DiscoveredModel["caps"] = {}
    const context = Number(
      item?.context_length ?? item?.context_window ?? item?.max_context_length ?? item?.max_model_len ?? item?.top_provider?.context_length,
    )
    if (Number.isFinite(context) && context > 0) caps.context = Math.floor(context)
    const params = Array.isArray(item?.supported_parameters) ? item.supported_parameters.map((p: unknown) => String(p)) : []
    if (item?.capabilities?.tools === true || params.includes("tools") || params.includes("function_calling")) caps.tools = true
    if (item?.capabilities?.tools === false) caps.tools = false
    if (item?.capabilities?.json === true || params.includes("response_format") || params.includes("structured_outputs")) caps.json = true
    if (item?.capabilities?.json === false) caps.json = false
    out.push({ id: model, caps: Object.keys(caps).length ? caps : undefined })
  }
  return out
}

