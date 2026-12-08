import type { CanonicalRequest, Dialect, Message, Part, ToolChoice, ToolDef } from "./canonical"
import { normalizeModel } from "../providers/catalog"

const MAX_TOKENS_DEFAULT = 4096

function textParts(content: unknown): { parts: Part[]; hasImage: boolean } {
  if (typeof content === "string") return { parts: content ? [{ type: "text", text: content }] : [], hasImage: false }
  if (content == null) return { parts: [], hasImage: false }
  if (!Array.isArray(content)) return { parts: [{ type: "text", text: String(content) }], hasImage: false }

  const parts: Part[] = []
  let hasImage = false
  for (const raw of content) {
    if (typeof raw === "string") {
      if (raw) parts.push({ type: "text", text: raw })
      continue
    }
    if (!raw || typeof raw !== "object") continue
    const block = raw as Record<string, any>
    switch (block.type) {
      case "text":
      case "input_text":
      case "output_text":
        if (typeof block.text === "string" && block.text) parts.push({ type: "text", text: block.text })
        break
      case "image_url": {
        const url = typeof block.image_url === "string" ? block.image_url : block.image_url?.url
        if (url) {
          parts.push({ type: "image", url })
          hasImage = true
        }
        break
      }
      case "input_image": {
        const url = block.image_url
        if (typeof url === "string" && url) {
          parts.push({ type: "image", url })
          hasImage = true
        }
        break
      }
      case "image": {
        // Anthropic image block
        const src = block.source
        if (src?.type === "base64" && src.data) {
          parts.push({ type: "image", url: `data:${src.media_type ?? "image/png"};base64,${src.data}` })
          hasImage = true
        } else if (src?.type === "url" && src.url) {
          parts.push({ type: "image", url: src.url })
          hasImage = true
        }
        break
      }
      default:
        if (typeof block.text === "string" && block.text) parts.push({ type: "text", text: block.text })
    }
  }
  return { parts, hasImage }
}

function collectTools(raw: unknown, shape: "openai" | "anthropic" | "responses"): ToolDef[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined
  const out: ToolDef[] = []
  for (const t of raw) {
    if (!t || typeof t !== "object") continue
    if (shape === "anthropic") {
      if (!t.name) continue
      out.push({ name: t.name, description: t.description, schema: t.input_schema ?? { type: "object", properties: {} } })
    } else if (shape === "responses") {
      if (!t.name) continue
      out.push({ name: t.name, description: t.description, schema: t.parameters ?? { type: "object", properties: {} } })
    } else {
      const fn = t.function ?? t
      if (!fn?.name) continue
      out.push({ name: fn.name, description: fn.description, schema: fn.parameters ?? { type: "object", properties: {} } })
    }
  }
  return out.length ? out : undefined
}

function collectToolChoice(raw: unknown, shape: "openai" | "anthropic" | "responses"): ToolChoice {
  if (!raw) return undefined
  if (typeof raw === "string") {
    if (raw === "auto" || raw === "required" || raw === "none") return raw
    if (raw === "any") return "required"
    return undefined
  }
  if (typeof raw !== "object") return undefined
  const obj = raw as Record<string, any>
  if (shape === "anthropic" && obj.type === "auto") return "auto"
  if (shape === "anthropic" && obj.type === "any") return "required"
  if (shape === "anthropic" && obj.type === "none") return "none"
  const name = obj.name ?? obj.function?.name
  if (obj.type === "function" || obj.type === "tool" || obj.type === "function_call") return name ? { name } : undefined
  return undefined
}

/** ---------------------------------------------------------------- OpenAI */

export function parseOpenAI(body: Record<string, any>): CanonicalRequest {
  const messages: Message[] = []
  let hasImage = false
  let system: string | undefined

  for (const raw of Array.isArray(body.messages) ? body.messages : []) {
    const role = raw?.role ?? "user"
    if (role === "system" || role === "developer") {
      const { parts } = textParts(raw.content)
      const text = parts.filter((p) => p.type === "text").map((p) => p.text).join("\n\n")
      system = system ? `${system}\n\n${text}` : text
      continue
    }
    if (role === "tool" || role === "function") {
      const { parts } = textParts(raw.content)
      messages.push({ role: "tool", parts, toolCallId: raw.tool_call_id ?? raw.name ?? "" })
      continue
    }
    if (role === "assistant") {
      const { parts, hasImage: img } = textParts(raw.content)
      hasImage ||= img
      const calls = Array.isArray(raw.tool_calls)
        ? raw.tool_calls.map((c: any) => ({
            id: c.id ?? `call_${Math.random().toString(36).slice(2, 8)}`,
            name: c.function?.name ?? c.name ?? "",
            args: typeof c.function?.arguments === "string" ? c.function.arguments : JSON.stringify(c.function?.arguments ?? {}),
          }))
        : raw.function_call
          ? [{ id: "call_legacy", name: raw.function_call.name ?? "", args: raw.function_call.arguments ?? "{}" }]
          : undefined
      messages.push({ role: "assistant", parts, toolCalls: calls })
      continue
    }
    const { parts, hasImage: img } = textParts(raw.content)
    hasImage ||= img
    messages.push({ role: "user", parts })
  }

  if (!messages.length) messages.push({ role: "user", parts: [{ type: "text", text: "" }] })

  return {
    dialect: "openai",
    model: normalizeModel(body.model),
    system,
    messages,
    tools: collectTools(body.tools, "openai"),
    toolChoice: collectToolChoice(body.tool_choice, "openai"),
    maxTokens: Number(body.max_completion_tokens ?? body.max_tokens) || MAX_TOKENS_DEFAULT,
    temperature: typeof body.temperature === "number" ? body.temperature : undefined,
    topP: typeof body.top_p === "number" ? body.top_p : undefined,
    stop: typeof body.stop === "string" ? [body.stop] : Array.isArray(body.stop) ? body.stop : undefined,
    stream: Boolean(body.stream),
    jsonMode: body.response_format?.type === "json_object" || body.response_format?.type === "json_schema",
    hasImage,
  }
}

/** ------------------------------------------------------------- Anthropic */

export function parseAnthropic(body: Record<string, any>): CanonicalRequest {
  const messages: Message[] = []
  let hasImage = false

  let system: string | undefined
  if (typeof body.system === "string") system = body.system
  else if (Array.isArray(body.system)) {
    system = body.system
      .filter((b: any) => b?.type === "text" && typeof b.text === "string")
      .map((b: any) => b.text)
      .join("\n\n")
  }

  for (const raw of Array.isArray(body.messages) ? body.messages : []) {
    const role = raw?.role === "assistant" ? "assistant" : "user"
    const blocks: any[] = typeof raw?.content === "string" ? [{ type: "text", text: raw.content }] : Array.isArray(raw?.content) ? raw.content : []

    if (role === "assistant") {
      const parts: Part[] = []
      const calls: { id: string; name: string; args: string }[] = []
      for (const b of blocks) {
        if (b?.type === "text" && typeof b.text === "string") parts.push({ type: "text", text: b.text })
        else if (b?.type === "tool_use") calls.push({ id: b.id ?? `toolu_${Math.random().toString(36).slice(2, 8)}`, name: b.name ?? "", args: JSON.stringify(b.input ?? {}) })
        else if (b?.type === "image") {
          const { parts: p, hasImage: img } = textParts([b])
          parts.push(...p)
          hasImage ||= img
        }
      }
      messages.push({ role: "assistant", parts, toolCalls: calls.length ? calls : undefined })
      continue
    }

    // A user turn can mix tool results with new text. OpenAI wants the tool
    // results as their own messages, so they are emitted first, in block order.
    const parts: Part[] = []
    for (const b of blocks) {
      if (b?.type === "tool_result") {
        const inner = typeof b.content === "string" ? b.content : Array.isArray(b.content) ? textParts(b.content).parts.map((p: any) => (p.type === "text" ? p.text : "")).join("") : ""
        messages.push({ role: "tool", toolCallId: b.tool_use_id ?? "", parts: inner ? [{ type: "text", text: inner }] : [] })
      } else if (b?.type === "text" && typeof b.text === "string") {
        parts.push({ type: "text", text: b.text })
      } else if (b?.type === "image") {
        const { parts: p, hasImage: img } = textParts([b])
        parts.push(...p)
        hasImage ||= img
      }
    }
    if (parts.length) messages.push({ role: "user", parts })
  }

  if (!messages.length) messages.push({ role: "user", parts: [{ type: "text", text: "" }] })

  return {
    dialect: "anthropic",
    model: normalizeModel(body.model),
    system,
    messages,
    tools: collectTools(body.tools, "anthropic"),
    toolChoice: collectToolChoice(body.tool_choice, "anthropic"),
    maxTokens: Number(body.max_tokens) || MAX_TOKENS_DEFAULT,
    temperature: typeof body.temperature === "number" ? body.temperature : undefined,
    topP: typeof body.top_p === "number" ? body.top_p : undefined,
    stop: Array.isArray(body.stop_sequences) ? body.stop_sequences : undefined,
    stream: Boolean(body.stream),
    jsonMode: false,
    hasImage,
  }
}

/** ------------------------------------------------------------- Responses */

export function parseResponses(body: Record<string, any>): CanonicalRequest {
  const messages: Message[] = []
  let hasImage = false

  const input = body.input
  const items: any[] = typeof input === "string" ? [{ role: "user", content: [{ type: "input_text", text: input }] }] : Array.isArray(input) ? input : []

  for (const item of items) {
    if (!item || typeof item !== "object") continue
    if (item.type === "function_call") {
      messages.push({
        role: "assistant",
        parts: [],
        toolCalls: [{ id: item.call_id ?? item.id ?? "", name: item.name ?? "", args: item.arguments ?? "{}" }],
      })
      continue
    }
    if (item.type === "function_call_output") {
      const out = typeof item.output === "string" ? item.output : JSON.stringify(item.output ?? "")
      messages.push({ role: "tool", toolCallId: item.call_id ?? "", parts: [{ type: "text", text: out }] })
      continue
    }
    if (item.type === "reasoning") continue
    const role = item.role === "assistant" ? "assistant" : item.role === "system" || item.role === "developer" ? "system" : "user"
    const { parts, hasImage: img } = textParts(item.content ?? item.text ?? "")
    hasImage ||= img
    if (!parts.length) continue
    messages.push({ role, parts })
  }

  if (!messages.length) messages.push({ role: "user", parts: [{ type: "text", text: "" }] })

  return {
    dialect: "responses",
    model: normalizeModel(body.model),
    system: typeof body.instructions === "string" ? body.instructions : undefined,
    messages,
    tools: collectTools(body.tools, "responses"),
    toolChoice: collectToolChoice(body.tool_choice, "responses"),
    maxTokens: Number(body.max_output_tokens) || MAX_TOKENS_DEFAULT,
    temperature: typeof body.temperature === "number" ? body.temperature : undefined,
    topP: typeof body.top_p === "number" ? body.top_p : undefined,
    stop: undefined,
    stream: Boolean(body.stream),
    jsonMode: body.text?.format?.type === "json_object",
    hasImage,
  }
}

export function parseInbound(dialect: Dialect, body: Record<string, any>): CanonicalRequest {
  if (dialect === "anthropic") return parseAnthropic(body)
  if (dialect === "responses") return parseResponses(body)
  return parseOpenAI(body)
}
