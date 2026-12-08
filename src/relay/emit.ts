import type { CanonicalResult, Delta, Dialect } from "./canonical"
import { newId } from "./canonical"

const encoder = new TextEncoder()

function sse(event: string | null, data: unknown): Uint8Array {
  const payload = typeof data === "string" ? data : JSON.stringify(data)
  const head = event ? `event: ${event}\n` : ""
  return encoder.encode(`${head}data: ${payload}\n\n`)
}

export function sseHeaders(): Record<string, string> {
  return {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache, no-transform",
    connection: "keep-alive",
    "x-accel-buffering": "no",
  }
}

type Emitter = {
  start(): Uint8Array[]
  delta(d: Delta, result: CanonicalResult): Uint8Array[]
  finish(result: CanonicalResult): Uint8Array[]
}

function finalReason(result: CanonicalResult): string {
  if (result.toolCalls.length && result.finish === "stop") return "tool_calls"
  return result.finish
}

/** ---------------------------------------------------------------- OpenAI */

function openaiEmitter(model: string): Emitter {
  const id = newId("chatcmpl")
  const created = Math.floor(Date.now() / 1000)
  const chunk = (choices: unknown[], extra: Record<string, unknown> = {}) => ({
    id,
    object: "chat.completion.chunk",
    created,
    model,
    choices,
    ...extra,
  })
  return {
    start: () => [sse(null, chunk([{ index: 0, delta: { role: "assistant", content: "" }, finish_reason: null }]))],
    delta(d) {
      if (d.type === "text") return [sse(null, chunk([{ index: 0, delta: { content: d.text }, finish_reason: null }]))]
      if (d.type === "thinking") return [sse(null, chunk([{ index: 0, delta: { reasoning_content: d.text }, finish_reason: null }]))]
      if (d.type === "tool_start")
        return [
          sse(
            null,
            chunk([
              {
                index: 0,
                delta: { tool_calls: [{ index: d.index, id: d.id, type: "function", function: { name: d.name, arguments: "" } }] },
                finish_reason: null,
              },
            ]),
          ),
        ]
      if (d.type === "tool_args")
        return [
          sse(null, chunk([{ index: 0, delta: { tool_calls: [{ index: d.index, function: { arguments: d.delta } }] }, finish_reason: null }])),
        ]
      return []
    },
    finish(result) {
      const usage = {
        prompt_tokens: result.usage.input,
        completion_tokens: result.usage.output,
        total_tokens: result.usage.input + result.usage.output,
      }
      return [
        sse(null, chunk([{ index: 0, delta: {}, finish_reason: finalReason(result) }], { usage })),
        sse(null, "[DONE]"),
      ]
    },
  }
}

export function openaiJson(result: CanonicalResult): unknown {
  const message: Record<string, unknown> = { role: "assistant", content: result.text || (result.toolCalls.length ? null : "") }
  if (result.thinking) message.reasoning_content = result.thinking
  if (result.toolCalls.length) {
    message.tool_calls = result.toolCalls.map((t) => ({ id: t.id, type: "function", function: { name: t.name, arguments: t.args || "{}" } }))
  }
  return {
    id: result.id,
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model: result.model,
    choices: [{ index: 0, message, finish_reason: finalReason(result), logprobs: null }],
    usage: {
      prompt_tokens: result.usage.input,
      completion_tokens: result.usage.output,
      total_tokens: result.usage.input + result.usage.output,
    },
  }
}

/** ------------------------------------------------------------- Anthropic */

function anthropicEmitter(model: string): Emitter {
  const id = newId("msg")
  let kind: "text" | "thinking" | null = null
  let blockIndex = -1
  let open = false

  const closeBlock = (): Uint8Array[] => {
    if (!open) return []
    open = false
    kind = null
    return [sse("content_block_stop", { type: "content_block_stop", index: blockIndex })]
  }

  const startBlock = (next: "text" | "thinking" | "tool_use", extra: Record<string, unknown>): Uint8Array[] => {
    const frames = closeBlock()
    blockIndex += 1
    open = true
    if (next !== "tool_use") kind = next
    frames.push(sse("content_block_start", { type: "content_block_start", index: blockIndex, content_block: { type: next, ...extra } }))
    return frames
  }

  return {
    start: () => [
      sse("message_start", {
        type: "message_start",
        message: {
          id,
          type: "message",
          role: "assistant",
          model,
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: { input_tokens: 0, output_tokens: 0 },
        },
      }),
      sse("ping", { type: "ping" }),
    ],
    delta(d) {
      const frames: Uint8Array[] = []
      if (d.type === "text") {
        if (kind !== "text") frames.push(...startBlock("text", { text: "" }))
        frames.push(sse("content_block_delta", { type: "content_block_delta", index: blockIndex, delta: { type: "text_delta", text: d.text } }))
      } else if (d.type === "thinking") {
        if (kind !== "thinking") frames.push(...startBlock("thinking", { thinking: "" }))
        frames.push(sse("content_block_delta", { type: "content_block_delta", index: blockIndex, delta: { type: "thinking_delta", thinking: d.text } }))
      } else if (d.type === "tool_start") {
        frames.push(...startBlock("tool_use", { id: d.id, name: d.name, input: {} }))
      } else if (d.type === "tool_args") {
        frames.push(
          sse("content_block_delta", {
            type: "content_block_delta",
            index: blockIndex,
            delta: { type: "input_json_delta", partial_json: d.delta },
          }),
        )
      }
      return frames
    },
    finish(result) {
      const frames: Uint8Array[] = []
      frames.push(...closeBlock())
      const reason = finalReason(result)
      frames.push(
        sse("message_delta", {
          type: "message_delta",
          delta: { stop_reason: reason === "tool_calls" ? "tool_use" : reason === "length" ? "max_tokens" : "end_turn", stop_sequence: null },
          usage: { input_tokens: result.usage.input, output_tokens: result.usage.output },
        }),
      )
      frames.push(sse("message_stop", { type: "message_stop" }))
      return frames
    },
  }
}

export function anthropicJson(result: CanonicalResult): unknown {
  const content: Record<string, unknown>[] = []
  if (result.thinking) content.push({ type: "thinking", thinking: result.thinking, signature: "" })
  if (result.text) content.push({ type: "text", text: result.text })
  for (const t of result.toolCalls) {
    let input: unknown = {}
    try {
      input = JSON.parse(t.args || "{}")
    } catch {
      input = { raw: t.args }
    }
    content.push({ type: "tool_use", id: t.id, name: t.name, input })
  }
  if (!content.length) content.push({ type: "text", text: "" })
  const reason = finalReason(result)
  return {
    id: result.id,
    type: "message",
    role: "assistant",
    model: result.model,
    content,
    stop_reason: reason === "tool_calls" ? "tool_use" : reason === "length" ? "max_tokens" : "end_turn",
    stop_sequence: null,
    usage: { input_tokens: result.usage.input, output_tokens: result.usage.output },
  }
}

/** ------------------------------------------------------------- Responses */

function responsesEmitter(model: string): Emitter {
  const id = newId("resp")
  const msgId = newId("msg")
  const createdAt = Math.floor(Date.now() / 1000)
  let seq = 0
  const next = () => seq++
  const base = (status: string) => ({
    id,
    object: "response",
    created_at: createdAt,
    status,
    model,
    output: [],
    parallel_tool_calls: true,
    tool_choice: "auto",
    tools: [],
    usage: null,
  })
  let textStarted = false
  let nextIndex = 0
  let textIndex = 0
  const toolIds = new Map<number, string>()
  const toolOutput = new Map<number, number>()

  return {
    start: () => [
      sse("response.created", { type: "response.created", response: base("in_progress"), sequence_number: next() }),
      sse("response.in_progress", { type: "response.in_progress", response: base("in_progress"), sequence_number: next() }),
    ],
    delta(d) {
      const frames: Uint8Array[] = []
      if (d.type === "text") {
        if (!textStarted) {
          textIndex = nextIndex++
          frames.push(
            sse("response.output_item.added", {
              type: "response.output_item.added",
              output_index: textIndex,
              item: { id: msgId, type: "message", status: "in_progress", role: "assistant", content: [] },
              sequence_number: next(),
            }),
            sse("response.content_part.added", {
              type: "response.content_part.added",
              item_id: msgId,
              output_index: textIndex,
              content_index: 0,
              part: { type: "output_text", text: "", annotations: [] },
              sequence_number: next(),
            }),
          )
          textStarted = true
        }
        frames.push(
          sse("response.output_text.delta", {
            type: "response.output_text.delta",
            item_id: msgId,
            output_index: textIndex,
            content_index: 0,
            delta: d.text,
            sequence_number: next(),
          }),
        )
      } else if (d.type === "tool_start") {
        toolIds.set(d.index, d.id)
        const outputIndex = nextIndex++
        toolOutput.set(d.index, outputIndex)
        frames.push(
          sse("response.output_item.added", {
            type: "response.output_item.added",
            output_index: outputIndex,
            item: { id: d.id, type: "function_call", status: "in_progress", call_id: d.id, name: d.name, arguments: "" },
            sequence_number: next(),
          }),
        )
      } else if (d.type === "tool_args") {
        frames.push(
          sse("response.function_call_arguments.delta", {
            type: "response.function_call_arguments.delta",
            item_id: toolIds.get(d.index) ?? "",
            output_index: toolOutput.get(d.index) ?? 1 + d.index,
            delta: d.delta,
            sequence_number: next(),
          }),
        )
      }
      return frames
    },
    finish(result) {
      const frames: Uint8Array[] = []
      if (result.text) {
        frames.push(
          sse("response.output_text.done", {
            type: "response.output_text.done",
            item_id: msgId,
            output_index: textIndex,
            content_index: 0,
            text: result.text,
            sequence_number: next(),
          }),
          sse("response.content_part.done", {
            type: "response.content_part.done",
            item_id: msgId,
            output_index: textIndex,
            content_index: 0,
            part: { type: "output_text", text: result.text, annotations: [] },
            sequence_number: next(),
          }),
          sse("response.output_item.done", {
            type: "response.output_item.done",
            output_index: textIndex,
            item: { id: msgId, type: "message", status: "completed", role: "assistant", content: [{ type: "output_text", text: result.text, annotations: [] }] },
            sequence_number: next(),
          }),
        )
      }
      result.toolCalls.forEach((t, i) => {
        frames.push(
          sse("response.output_item.done", {
            type: "response.output_item.done",
            output_index: toolOutput.get(i) ?? 1 + i,
            item: { id: t.id, type: "function_call", status: "completed", call_id: t.id, name: t.name, arguments: t.args || "{}" },
            sequence_number: next(),
          }),
        )
      })
      frames.push(sse("response.completed", { type: "response.completed", response: responsesJson(result), sequence_number: next() }))
      return frames
    },
  }
}

export function responsesJson(result: CanonicalResult): unknown {
  const output: Record<string, unknown>[] = []
  if (result.text) {
    output.push({
      id: newId("msg"),
      type: "message",
      status: "completed",
      role: "assistant",
      content: [{ type: "output_text", text: result.text, annotations: [] }],
    })
  }
  for (const t of result.toolCalls) {
    output.push({ id: t.id, type: "function_call", status: "completed", call_id: t.id, name: t.name, arguments: t.args || "{}" })
  }
  if (!output.length) {
    output.push({ id: newId("msg"), type: "message", status: "completed", role: "assistant", content: [{ type: "output_text", text: "", annotations: [] }] })
  }
  return {
    id: newId("resp"),
    object: "response",
    created_at: Math.floor(Date.now() / 1000),
    status: "completed",
    model: result.model,
    output,
    parallel_tool_calls: true,
    tool_choice: "auto",
    tools: [],
    usage: {
      input_tokens: result.usage.input,
      input_tokens_details: { cached_tokens: 0 },
      output_tokens: result.usage.output,
      output_tokens_details: { reasoning_tokens: 0 },
      total_tokens: result.usage.input + result.usage.output,
    },
  }
}

/** ---------------------------------------------------------------- public */

export function createEmitter(dialect: Dialect, model: string): Emitter {
  if (dialect === "anthropic") return anthropicEmitter(model)
  if (dialect === "responses") return responsesEmitter(model)
  return openaiEmitter(model)
}

export function jsonFor(dialect: Dialect, result: CanonicalResult): unknown {
  if (dialect === "anthropic") return anthropicJson(result)
  if (dialect === "responses") return responsesJson(result)
  return openaiJson(result)
}

/** Error bodies in each dialect's shape, so SDKs surface the real reason. */
export function errorBody(dialect: Dialect, message: string, code = "brain_exhausted"): unknown {
  // A 500 used to be typed `brain_exhausted` because this mapped every code it
  // did not recognise to the pool-exhausted shape. Server-side failures now
  // have their own honest type; validation refusals keep the request shape.
  const server = code === "server_error" || code === "storage_unavailable"
  const exhausted = code === "brain_exhausted"
  if (dialect === "anthropic") {
    return { type: "error", error: { type: server ? "api_error" : exhausted ? "overloaded_error" : "invalid_request_error", message } }
  }
  if (dialect === "responses") {
    return { error: { message, type: server ? "server_error" : exhausted ? "server_error" : "invalid_request_error", code, param: null } }
  }
  return { error: { message, type: server ? "server_error" : exhausted ? "server_error" : "invalid_request_error", code } }
}

function errorFrames(dialect: Dialect, message: string): Uint8Array[] {
  if (dialect === "anthropic") return [sse("error", { type: "error", error: { type: "overloaded_error", message } })]
  if (dialect === "responses") {
    return [sse("response.failed", { type: "response.failed", response: { status: "failed", error: { message, code: "brain_exhausted" } } })]
  }
  return [sse(null, errorBody("openai", message)), sse(null, "[DONE]")]
}

/** A comment frame is invisible to SSE clients and keeps intermediaries awake. */
const KEEPALIVE = encoder.encode(": ping\n\n")

/**
 * Wrap a canonical delta iterator into a dialect-native SSE response body.
 *
 * The start frames go out immediately, then a slow provider can be silent for
 * tens of seconds before the first token. Proxies and some clients drop an idle
 * stream, so a comment frame every `pingMs` keeps the connection alive without
 * inventing content. The timer is cleared on every real delta.
 */
export function streamBody(dialect: Dialect, model: string, source: AsyncIterable<Delta>, pingMs = 15_000): ReadableStream<Uint8Array> {
  const emitter = createEmitter(dialect, model)
  return new ReadableStream({
    async start(controller) {
      const result: CanonicalResult = {
        id: newId("chatcmpl"),
        model,
        text: "",
        thinking: "",
        toolCalls: [],
        finish: "stop",
        usage: { input: 0, output: 0 },
      }
      let closed = false
      const iterator = source[Symbol.asyncIterator]()
      let pending: Promise<IteratorResult<Delta>> | null = null
      try {
        for (const frame of emitter.start()) controller.enqueue(frame)
        while (true) {
          pending ??= iterator.next()
          let timer: ReturnType<typeof setTimeout> | undefined
          const tick = new Promise<"ping">((resolve) => {
            timer = setTimeout(() => resolve("ping"), Math.max(1, pingMs))
            ;(timer as { unref?: () => void }).unref?.()
          })
          const raced = await Promise.race([pending.then((value) => ({ value })), tick])
          if (timer) clearTimeout(timer)
          if (raced === "ping") {
            controller.enqueue(KEEPALIVE)
            continue
          }
          const next = raced.value
          pending = null
          if (next.done) break
          const d = next.value
          if (d.type === "finish") {
            result.finish = d.reason
            if (d.usage) result.usage = { input: d.usage.input || result.usage.input, output: d.usage.output || result.usage.output }
            continue
          }
          if (d.type === "text") result.text += d.text
          if (d.type === "thinking") result.thinking += d.text
          if (d.type === "tool_start") result.toolCalls[d.index] = { id: d.id, name: d.name, args: "" }
          if (d.type === "tool_args") {
            const call = result.toolCalls[d.index] ?? { id: newId("call"), name: "", args: "" }
            call.args += d.delta
            result.toolCalls[d.index] = call
          }
          for (const frame of emitter.delta(d, result)) controller.enqueue(frame)
        }
        for (const frame of emitter.finish(result)) controller.enqueue(frame)
        closed = true
        controller.close()
      } catch (err) {
        if (!closed) {
          for (const frame of errorFrames(dialect, (err as Error).message)) controller.enqueue(frame)
          controller.close()
        }
      }
    },
  })
}
