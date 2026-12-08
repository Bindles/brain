/**
 * The lingua franca.
 *
 * Every inbound dialect parses to these types, every upstream call is built
 * from them, and every outbound dialect renders from them. Three dialects in,
 * one internal shape, one upstream shape (OpenAI chat) out.
 */

export type Dialect = "openai" | "anthropic" | "responses"

export type Part = { type: "text"; text: string } | { type: "image"; url: string }

export type ToolCall = { id: string; name: string; args: string }

export type Message = {
  role: "system" | "user" | "assistant" | "tool"
  parts: Part[]
  toolCalls?: ToolCall[]
  toolCallId?: string
  name?: string
}

export type ToolDef = { name: string; description?: string; schema: unknown }

export type ToolChoice = "auto" | "required" | "none" | { name: string } | undefined

export type CanonicalRequest = {
  dialect: Dialect
  /** Alias (`brain/fast`) or a raw model id. */
  model: string
  system?: string
  messages: Message[]
  tools?: ToolDef[]
  toolChoice?: ToolChoice
  maxTokens?: number
  temperature?: number
  topP?: number
  stop?: string[]
  stream: boolean
  jsonMode?: boolean
  hasImage: boolean
}

export type FinishReason = "stop" | "length" | "tool_calls" | "content_filter" | "error"

export type Usage = { input: number; output: number }

export type CanonicalResult = {
  id: string
  model: string
  text: string
  thinking: string
  toolCalls: ToolCall[]
  finish: FinishReason
  usage: Usage
}

export type Delta =
  | { type: "text"; text: string }
  | { type: "thinking"; text: string }
  | { type: "tool_start"; index: number; id: string; name: string }
  | { type: "tool_args"; index: number; delta: string }
  | { type: "finish"; reason: FinishReason; usage?: Usage }

export function emptyUsage(): Usage {
  return { input: 0, output: 0 }
}

export function newResult(model: string): CanonicalResult {
  return { id: newId("chatcmpl"), model, text: "", thinking: "", toolCalls: [], finish: "stop", usage: emptyUsage() }
}

export function newId(prefix: string): string {
  const rand = Math.random().toString(36).slice(2, 10)
  return `${prefix}_${Date.now().toString(36)}${rand}`
}

export function textOf(m: Message): string {
  return m.parts.filter((p) => p.type === "text").map((p) => (p.type === "text" ? p.text : "")).join("")
}

/** chars/4 is the honest cheap estimate when a provider omits usage. */
export function estimateTokens(text: string): number {
  return Math.max(1, Math.ceil(text.length / 4))
}

export function estimateRequestTokens(req: CanonicalRequest): number {
  let total = estimateTokens(req.system ?? "")
  for (const m of req.messages) {
    total += 4
    for (const p of m.parts) total += p.type === "text" ? estimateTokens(p.text) : 400
    for (const t of m.toolCalls ?? []) total += estimateTokens(t.args) + 4
  }
  for (const t of req.tools ?? []) total += estimateTokens(JSON.stringify(t.schema ?? {})) + estimateTokens(t.name)
  return total
}

/** Conversation identity for sticky routing: same chat keeps the same provider. */
export function conversationHash(req: CanonicalRequest): string {
  const first = req.messages.find((m) => m.role === "user")
  const seed = `${req.system ?? ""}\u0000${first ? textOf(first) : ""}\u0000${req.tools?.length ?? 0}`
  let h = 2166136261
  for (let i = 0; i < seed.length; i++) {
    h ^= seed.charCodeAt(i)
    h = Math.imul(h, 16777619)
  }
  return (h >>> 0).toString(16)
}

export function mapFinish(reason: string | null | undefined): FinishReason {
  switch (reason) {
    case "length":
    case "max_tokens":
      return "length"
    case "tool_calls":
    case "function_call":
    case "tool_use":
      return "tool_calls"
    case "content_filter":
    case "safety":
      return "content_filter"
    case "stop":
    case "end_turn":
    case "stop_sequence":
    case "eos":
      return "stop"
    default:
      return reason ? "stop" : "stop"
  }
}
