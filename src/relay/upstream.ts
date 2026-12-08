import type { Cred, Provider } from "../providers/catalog"
import { baseUrl } from "../providers/catalog"
import type { CanonicalRequest, CanonicalResult, Delta, FinishReason, Usage } from "./canonical"
import { emptyUsage, estimateTokens, mapFinish, newId, textOf } from "./canonical"

/** ------------------------------------------------------------- request */

export function toUpstreamBody(req: CanonicalRequest, model: string, provider: Provider): Record<string, unknown> {
  const messages: Record<string, unknown>[] = []
  if (req.system) messages.push({ role: "system", content: req.system })

  for (const m of req.messages) {
    if (m.role === "tool") {
      messages.push({ role: "tool", tool_call_id: m.toolCallId ?? "", content: textOf(m) || "" })
      continue
    }
    if (m.role === "assistant" && m.toolCalls?.length) {
      messages.push({
        role: "assistant",
        content: textOf(m) || null,
        tool_calls: m.toolCalls.map((t) => ({ id: t.id, type: "function", function: { name: t.name, arguments: t.args || "{}" } })),
      })
      continue
    }
    if (m.parts.length === 1 && m.parts[0].type === "text") {
      messages.push({ role: m.role, content: m.parts[0].text })
      continue
    }
    const content = m.parts.map((p) =>
      p.type === "text" ? { type: "text", text: p.text } : { type: "image_url", image_url: { url: p.url } },
    )
    messages.push({ role: m.role, content: content.length ? content : "" })
  }

  const body: Record<string, unknown> = {
    model,
    messages,
    stream: req.stream,
    max_tokens: req.maxTokens,
  }
  if (req.temperature !== undefined) body.temperature = req.temperature
  if (req.topP !== undefined) body.top_p = req.topP
  if (req.stop?.length) body.stop = req.stop
  if (req.tools?.length) {
    body.tools = req.tools.map((t) => ({
      type: "function",
      function: { name: t.name, description: t.description, parameters: t.schema ?? { type: "object", properties: {} } },
    }))
    if (req.toolChoice === "auto" || req.toolChoice === "required" || req.toolChoice === "none") body.tool_choice = req.toolChoice
    else if (req.toolChoice && typeof req.toolChoice === "object") {
      body.tool_choice = { type: "function", function: { name: req.toolChoice.name } }
    }
  }
  if (req.jsonMode && provider.id !== "gemini") body.response_format = { type: "json_object" }
  if (req.stream && provider.streamUsage) body.stream_options = { include_usage: true }

  // OpenAI's own newer models replaced max_tokens with max_completion_tokens.
  if (provider.id === "openai") {
    body.max_completion_tokens = body.max_tokens
    delete body.max_tokens
  }
  return body
}

/**
 * Last resort when a provider rejects the optional fields we sent. Tools stay:
 * silently dropping them turns a rejected tool schema into a plain chat answer
 * instead of an error, which is worse than failing.
 */
export function minimalBody(req: CanonicalRequest, model: string): Record<string, unknown> {
  const messages: Record<string, unknown>[] = []
  if (req.system) messages.push({ role: "system", content: req.system })
  for (const m of req.messages) {
    if (m.role === "tool") {
      messages.push({ role: "tool", tool_call_id: m.toolCallId ?? "", content: textOf(m) || "" })
      continue
    }
    if (m.role === "assistant" && m.toolCalls?.length) {
      messages.push({
        role: "assistant",
        content: textOf(m) || null,
        tool_calls: m.toolCalls.map((t) => ({ id: t.id, type: "function", function: { name: t.name, arguments: t.args || "{}" } })),
      })
      continue
    }
    messages.push({ role: m.role, content: textOf(m) || "" })
  }
  if (!messages.length) messages.push({ role: "user", content: "" })
  const body: Record<string, unknown> = { model, messages, stream: req.stream, max_tokens: req.maxTokens }
  if (req.tools?.length) {
    body.tools = req.tools.map((t) => ({
      type: "function",
      function: { name: t.name, description: t.description, parameters: t.schema ?? { type: "object", properties: {} } },
    }))
    if (typeof req.toolChoice === "string") body.tool_choice = req.toolChoice
    else if (req.toolChoice) body.tool_choice = { type: "function", function: { name: req.toolChoice.name } }
  }
  return body
}

export type Upstream = { res: Response; release: () => void }

/**
 * The timeout protects connection + response body, not an arbitrarily long
 * generation: `release()` stops it once we have headers and have chosen to
 * commit to this provider. The caller's own AbortSignal stays attached for the
 * whole life of the stream.
 */
export async function callUpstream(
  provider: Provider,
  cred: Cred,
  body: Record<string, unknown>,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<Upstream> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(new Error("upstream timeout")), timeoutMs)
  const fetchSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal
  const release = () => clearTimeout(timer)
  try {
    const res = await fetch(`${baseUrl(provider, cred)}/chat/completions`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${cred.key}`,
        "content-type": "application/json",
        accept: body.stream ? "text/event-stream" : "application/json",
        "user-agent": "brain/0.1",
        ...(provider.headers ?? {}),
      },
      body: JSON.stringify(body),
      signal: fetchSignal,
    })
    return { res, release }
  } catch (err) {
    release()
    throw err
  }
}

/** ---------------------------------------------------------------- parse */

/**
 * `idleMs` guards the gap between chunks. The connect timeout is released once
 * headers arrive (a long generation must not be cut), so without this a
 * provider that stalls mid-body leaves the client hanging forever.
 */
export async function* sseFrames(body: ReadableStream<Uint8Array>, idleMs = 180_000, signal?: AbortSignal): AsyncGenerator<string> {
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let buffer = ""
  // A first-frame timeout must actually close the upstream socket. Calling
  // stream.cancel() from outside fails while this reader holds the lock.
  const cancel = () => void reader.cancel().catch(() => {})
  if (signal?.aborted) cancel()
  else signal?.addEventListener("abort", cancel, { once: true })
  const read = async () => {
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      return await Promise.race([
        reader.read(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("upstream stream stalled")), idleMs)
        }),
      ])
    } finally {
      if (timer) clearTimeout(timer)
    }
  }
  try {
    while (true) {
      const { done, value } = await read()
      if (done) break
      buffer += decoder.decode(value, { stream: true }).replace(/\r/g, "")
      let idx = buffer.indexOf("\n\n")
      while (idx >= 0) {
        const frame = buffer.slice(0, idx)
        buffer = buffer.slice(idx + 2)
        const data = frame
          .split("\n")
          .filter((l) => l.startsWith("data:"))
          .map((l) => l.slice(5).trim())
          .join("\n")
        if (data) yield data
        idx = buffer.indexOf("\n\n")
      }
    }
    const tail = buffer.trim()
    if (tail) {
      const data = tail
        .split("\n")
        .filter((l) => l.startsWith("data:"))
        .map((l) => l.slice(5).trim())
        .join("\n")
      if (data) yield data
    }
  } catch (err) {
    try {
      await reader.cancel()
    } catch {
      /* already closed */
    }
    throw err
  } finally {
    signal?.removeEventListener("abort", cancel)
    try {
      reader.releaseLock()
    } catch {
      /* already released */
    }
  }
}

export function applyUsage(result: CanonicalResult, usage: any): void {
  if (!usage || typeof usage !== "object") return
  const input = Number(usage.prompt_tokens ?? usage.input_tokens ?? usage.promptTokens ?? 0)
  const output = Number(usage.completion_tokens ?? usage.output_tokens ?? usage.completionTokens ?? 0)
  if (Number.isFinite(input) && input > 0) result.usage.input = input
  if (Number.isFinite(output) && output > 0) result.usage.output = output
}

/**
 * Fold one OpenAI streaming chunk into the accumulated result and return the
 * canonical deltas an outbound dialect should forward. Single source of truth
 * for both streaming and non-streaming paths.
 */
export function applyChunk(result: CanonicalResult, json: any): Delta[] {
  const out: Delta[] = []
  if (!json || typeof json !== "object") return out
  if (json.usage) applyUsage(result, json.usage)
  if (json.error) {
    result.finish = "error"
    return out
  }
  const choice = json.choices?.[0]
  if (!choice) return out
  const delta = choice.delta ?? choice.message ?? {}
  const reasoning = delta.reasoning_content ?? delta.reasoning
  if (typeof reasoning === "string" && reasoning) {
    result.thinking += reasoning
    out.push({ type: "thinking", text: reasoning })
  }
  if (typeof delta.content === "string" && delta.content) {
    result.text += delta.content
    out.push({ type: "text", text: delta.content })
  }
  if (Array.isArray(delta.tool_calls)) {
    for (const call of delta.tool_calls) {
      const index = typeof call.index === "number" ? call.index : result.toolCalls.length
      if (!result.toolCalls[index]) {
        result.toolCalls[index] = { id: call.id ?? newId("call"), name: call.function?.name ?? "", args: "" }
        out.push({ type: "tool_start", index, id: result.toolCalls[index].id, name: result.toolCalls[index].name })
      }
      if (call.function?.name && !result.toolCalls[index].name) result.toolCalls[index].name = call.function.name
      const frag = typeof call.function?.arguments === "string" ? call.function.arguments : ""
      if (frag) {
        result.toolCalls[index].args += frag
        out.push({ type: "tool_args", index, delta: frag })
      }
    }
  }
  if (choice.finish_reason) result.finish = mapFinish(choice.finish_reason)
  return out
}

export function resultFromJson(json: any, model: string): CanonicalResult {
  const result: CanonicalResult = {
    id: json?.id ?? newId("chatcmpl"),
    model,
    text: "",
    thinking: "",
    toolCalls: [],
    finish: "stop",
    usage: emptyUsage(),
  }
  applyUsage(result, json?.usage)
  const choice = json?.choices?.[0]
  if (choice) {
    result.finish = mapFinish(choice.finish_reason)
    const msg = choice.message ?? {}
    if (typeof msg.content === "string") result.text = msg.content
    else if (Array.isArray(msg.content)) {
      result.text = msg.content.map((p: any) => p?.text ?? "").join("")
    }
    if (typeof msg.reasoning_content === "string") result.thinking = msg.reasoning_content
    else if (typeof msg.reasoning === "string") result.thinking = msg.reasoning
    if (Array.isArray(msg.tool_calls)) {
      result.toolCalls = msg.tool_calls.map((c: any) => ({
        id: c.id ?? newId("call"),
        name: c.function?.name ?? c.name ?? "",
        args: typeof c.function?.arguments === "string" ? c.function.arguments : JSON.stringify(c.function?.arguments ?? {}),
      }))
    }
  }
  if (!result.usage.input) result.usage.input = estimateTokens(JSON.stringify(json?.messages ?? ""))
  return result
}

/** Consume an upstream response that may be JSON or SSE, in either mode. */
export async function collectResponse(res: Response, model: string): Promise<CanonicalResult> {
  const type = res.headers.get("content-type") ?? ""
  if (type.includes("event-stream")) {
    const result: CanonicalResult = { id: newId("chatcmpl"), model, text: "", thinking: "", toolCalls: [], finish: "stop", usage: emptyUsage() }
    for await (const data of sseFrames(res.body as ReadableStream<Uint8Array>)) {
      if (data === "[DONE]") break
      try {
        applyChunk(result, JSON.parse(data))
      } catch {
        /* a malformed frame must not kill the request */
      }
    }
    result.toolCalls = result.toolCalls.filter(Boolean)
    return result
  }
  const json = await res.json()
  return resultFromJson(json, model)
}

/** ------------------------------------------------------------- failures */

export function errorMessage(text: string): string {
  try {
    const json = JSON.parse(text)
    const err = Array.isArray(json) ? json[0]?.error : json?.error
    return String(err?.message ?? err ?? json?.message ?? text)
  } catch {
    return text
  }
}

export function retryAfterMs(res: Response, text: string): number {
  const header = res.headers.get("retry-after")
  if (header) {
    const secs = Number(header)
    if (Number.isFinite(secs) && secs > 0) return Math.min(secs * 1000, 6 * 3600_000)
    const date = Date.parse(header)
    if (Number.isFinite(date)) return Math.max(1000, Math.min(date - Date.now(), 6 * 3600_000))
  }
  // Providers usually say which window was blown in the body.
  const lower = text.toLowerCase()
  if (/(per day|daily|rpd|day limit|quota exceeded for quota metric)/.test(lower)) return 15 * 60_000
  if (/(per minute|rpm|rate limit)/.test(lower)) return 30_000
  return 20_000
}

export function pickFinish(result: CanonicalResult): FinishReason {
  if (result.toolCalls.length && result.finish === "stop") return "tool_calls"
  return result.finish
}
