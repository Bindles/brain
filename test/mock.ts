/**
 * A deliberately dumb OpenAI-compatible upstream used to exercise the gateway
 * without touching a real provider or spending quota.
 *
 * Behaviour is driven by the key:
 *   contains "bad"   -> 401
 *   contains "limit" -> 429 with Retry-After: 2
 *   contains "flaky" -> 500
 * otherwise 200. Content "TOOL" in the last user message produces a tool call.
 */
const MODELS: Record<string, string[]> = {
  groq: ["openai/gpt-oss-120b", "openai/gpt-oss-20b", "llama-3.3-70b-versatile", "llama-3.1-8b-instant"],
  gemini: ["gemini-2.5-flash", "gemini-2.5-flash-lite", "gemini-2.0-flash", "gemini-embedding-001"],
  openrouter: ["meta-llama/llama-3.3-70b-instruct:free", "some/paid-model"],
  // Paid models first, the way Requesty mixes its catalogue. The probe must
  // skip them and pick the free allowlisted model.
  requesty: ["openai/gpt-6", "google/gemma-4-31b-it", "nvidia/nemotron-3-nano-30b-a3b"],
  // Free image and audio models first, a chat model last. A probe that skips
  // the non-chat filter lands on one of the first two and gets a 400.
  probe: ["free/image-model", "free/audio-tts-model", "free/chat-model"],
}

const JSON_HEADERS = { "content-type": "application/json" }

/**
 * What actually reached this upstream. Settlement tests compare these counts
 * with the stored usage counters: a request that never left the gateway must
 * not have incremented either side. Per server, so two mocks in one process
 * cannot overwrite each other's counts.
 */
export type MockCalls = {
  models: number
  chat: number
  embeddings: number
  audio: number
  /** Every model id a chat request named, in order. */
  chatModels: string[]
}

function family(path: string): string {
  // `/slow/<family>/...` is the same upstream, just late.
  const real = path.replace(/^\/slow/, "")
  if (real.startsWith("/groq/")) return "groq"
  if (real.startsWith("/gemini/")) return "gemini"
  if (real.startsWith("/openrouter/")) return "openrouter"
  if (real.startsWith("/requesty/")) return "requesty"
  if (real.startsWith("/probe/")) return "probe"
  return "other"
}

function lastUserText(body: any): string {
  const messages: any[] = Array.isArray(body?.messages) ? body.messages : []
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]?.role !== "user") continue
    const content = messages[i].content
    if (typeof content === "string") return content
    if (Array.isArray(content)) return content.map((p: any) => p?.text ?? "").join(" ")
  }
  return ""
}

function frame(payload: unknown): string {
  return `data: ${typeof payload === "string" ? payload : JSON.stringify(payload)}\n\n`
}

async function handler(req: Request, calls: MockCalls): Promise<Response> {
  const url = new URL(req.url)
  const path = url.pathname
  const key = (req.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "").trim()

  // `/slow/...` proves discovery has a deadline: this upstream never answers
  // within the test's budget.
  if (path.startsWith("/slow/")) await Bun.sleep(3_000)

  // A mirror that serves chat but has no /models endpoint at all.
  if (path.startsWith("/chatonly/")) {
    return new Response(JSON.stringify({ error: { message: "not found" } }), { status: 404, headers: JSON_HEADERS })
  }

  // A rejected key fails every endpoint, model listing included.
  if (key.includes("bad")) {
    return new Response(JSON.stringify({ error: { message: "invalid api key provided" } }), { status: 401, headers: JSON_HEADERS })
  }

  if (path.endsWith("/models")) {
    calls.models += 1
    const ids = MODELS[family(path)] ?? ["mock/model"]
    return new Response(JSON.stringify({ object: "list", data: ids.map((id) => ({ id, object: "model" })) }), { headers: JSON_HEADERS })
  }

  // A public /models endpoint can accept a key that chat rejects. This key
  // proves the opt-in chat check catches that before the key is stored.
  if (key.includes("listok")) {
    return new Response(JSON.stringify({ error: { message: "invalid api key provided" } }), { status: 401, headers: JSON_HEADERS })
  }

  if (path.includes(":countTokens")) {
    return new Response(JSON.stringify({ totalTokens: 42 }), { headers: JSON_HEADERS })
  }

  if (path.endsWith("/audio/transcriptions")) {
    calls.audio += 1
    return new Response(JSON.stringify({ text: "mock transcription" }), { headers: JSON_HEADERS })
  }

  if (path.endsWith("/embeddings")) {
    calls.embeddings += 1
    const body: any = await req.json().catch(() => ({}))
    if (String(body.model ?? "").includes("ratelimited")) {
      return new Response(JSON.stringify({ error: { message: "You exceeded your current quota for this model." } }), { status: 429, headers: JSON_HEADERS })
    }
    return new Response(
      JSON.stringify({
        object: "list",
        data: [{ object: "embedding", index: 0, embedding: [0.1, 0.2, 0.3] }],
        model: body.model,
        usage: { prompt_tokens: 5, total_tokens: 5 },
      }),
      { headers: JSON_HEADERS },
    )
  }

  if (!path.endsWith("/chat/completions")) {
    return new Response(JSON.stringify({ error: { message: "not found" } }), { status: 404, headers: JSON_HEADERS })
  }

  calls.chat += 1
  const body: any = await req.json().catch(() => ({}))
  calls.chatModels.push(String(body.model ?? ""))

  // The paid half of a mixed catalogue. A probe that lands here spent money.
  if (String(body.model ?? "").includes("gpt-6")) {
    return new Response(JSON.stringify({ error: { message: "this model is not free" } }), { status: 402, headers: JSON_HEADERS })
  }

  // Free is not enough: an image or audio model answers chat with a 400. A
  // probe that lands here picked the wrong kind of free model.
  if (/\b(image|imagen|tts|audio|speech)\b/i.test(String(body.model ?? ""))) {
    return new Response(JSON.stringify({ error: { message: "this model does not support chat completions" } }), { status: 400, headers: JSON_HEADERS })
  }

  if (key.includes("limit")) {
    return new Response(JSON.stringify({ error: { message: "rate limit reached for requests per day" } }), {
      status: 429,
      headers: { ...JSON_HEADERS, "retry-after": "2" },
    })
  }
  if (key.includes("flaky")) {
    return new Response(JSON.stringify({ error: { message: "upstream exploded" } }), { status: 500, headers: JSON_HEADERS })
  }
  if (String(body.model ?? "").includes("textonly") && Array.isArray(body?.messages?.[0]?.content)) {
    return new Response(JSON.stringify({ error: { message: "image input is not supported for this model" } }), { status: 400, headers: JSON_HEADERS })
  }
  if (String(body.model ?? "").includes("overloaded")) {
    return new Response(JSON.stringify({ error: { message: "model is overloaded" } }), { status: 503, headers: JSON_HEADERS })
  }
  if (String(body.model ?? "").includes("cannotchat")) {
    return new Response(JSON.stringify({ error: { message: "This model only supports Interactions API." } }), { status: 400, headers: JSON_HEADERS })
  }
  // A picky provider that rejects optional fields but accepts the minimal
  // body: proves the gateway's one retry, and that the retry pays a second
  // request slot.
  if (
    String(body.model ?? "").includes("minimalretry") &&
    ("temperature" in body || "top_p" in body || "stop" in body || "response_format" in body || "stream_options" in body)
  ) {
    return new Response(JSON.stringify({ error: { message: "unsupported parameter: temperature" } }), { status: 400, headers: JSON_HEADERS })
  }
  if (String(body.model ?? "").includes("badbody")) {
    return new Response(JSON.stringify({ error: { message: "invalid argument: contents is required" } }), { status: 400, headers: JSON_HEADERS })
  }
  if (String(body.model ?? "").includes("ratelimited")) {
    // Per-model quota, the way Gemini reports it: the key is fine.
    return new Response(JSON.stringify({ error: { message: "quota exceeded for this model" } }), {
      status: 429,
      headers: { ...JSON_HEADERS, "retry-after": "900" },
    })
  }

  const text = lastUserText(body)
  const wantsTool = text.includes("TOOL")
  const model = body.model ?? "mock/model"
  const stream = body.stream === true
  const usage = { prompt_tokens: 11, completion_tokens: 7, total_tokens: 18 }

  if (!stream) {
    const message: any = { role: "assistant", content: wantsTool ? null : `mock:${text}` }
    if (wantsTool) {
      message.tool_calls = [
        { id: "call_mock1", type: "function", function: { name: "get_weather", arguments: '{"city":"Paris"}' } },
      ]
    }
    return new Response(
      JSON.stringify({
        id: "chatcmpl-mock",
        object: "chat.completion",
        created: Math.floor(Date.now() / 1000),
        model,
        choices: [{ index: 0, message, finish_reason: wantsTool ? "tool_calls" : "stop" }],
        usage,
      }),
      { headers: JSON_HEADERS },
    )
  }

  const chunks: string[] = []
  chunks.push(frame({ id: "chatcmpl-mock", object: "chat.completion.chunk", model, choices: [{ index: 0, delta: { role: "assistant", content: "" }, finish_reason: null }] }))
  if (wantsTool) {
    chunks.push(
      frame({
        id: "chatcmpl-mock",
        object: "chat.completion.chunk",
        model,
        choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "call_mock1", type: "function", function: { name: "get_weather", arguments: "" } }] }, finish_reason: null }],
      }),
    )
    chunks.push(
      frame({
        id: "chatcmpl-mock",
        object: "chat.completion.chunk",
        model,
        choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: '{"city":"Paris"}' } }] }, finish_reason: null }],
      }),
    )
  } else {
    chunks.push(frame({ id: "chatcmpl-mock", object: "chat.completion.chunk", model, choices: [{ index: 0, delta: { content: "mock:" }, finish_reason: null }] }))
    chunks.push(frame({ id: "chatcmpl-mock", object: "chat.completion.chunk", model, choices: [{ index: 0, delta: { content: text }, finish_reason: null }] }))
  }
  chunks.push(
    frame({
      id: "chatcmpl-mock",
      object: "chat.completion.chunk",
      model,
      choices: [{ index: 0, delta: {}, finish_reason: wantsTool ? "tool_calls" : "stop" }],
      usage,
    }),
  )
  chunks.push(frame("[DONE]"))

  const body_ = new ReadableStream<Uint8Array>({
    start(controller) {
      const encoder = new TextEncoder()
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk))
      controller.close()
    },
  })
  return new Response(body_, { headers: { "content-type": "text/event-stream" } })
}

export function startMock(port = 9911) {
  const calls: MockCalls = { models: 0, chat: 0, embeddings: 0, audio: 0, chatModels: [] }
  const server = Bun.serve({ hostname: "127.0.0.1", port, fetch: (req) => handler(req, calls) })
  return Object.assign(server, { calls })
}
