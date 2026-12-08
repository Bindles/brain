/**
 * Relay hardening: heartbeat frames, a malformed-frame fuzz pass and an
 * error-mid-stream path. Nothing here needs a provider.
 */
import { streamBody } from "../src/relay/emit"
import { applyChunk, sseFrames } from "../src/relay/upstream"
import type { CanonicalResult, Delta } from "../src/relay/canonical"
import { emptyUsage } from "../src/relay/canonical"
import { parseOpenAI } from "../src/relay/parse"
import { PROVIDERS } from "../src/providers/catalog"
import { attemptCandidate } from "../src/router/attempt"
import { plainVault } from "../src/crypto/vault"

let pass = 0
let fail = 0

function check(name: string, condition: boolean, detail?: string): void {
  if (condition) {
    pass += 1
    console.log(`  ok   ${name}`)
    return
  }
  fail += 1
  console.log(`  FAIL ${name}${detail ? `\n       ${detail.slice(0, 400)}` : ""}`)
}

function result(): CanonicalResult {
  return { id: "mock", model: "mock/model", text: "", thinking: "", toolCalls: [], finish: "stop", usage: emptyUsage() }
}

async function* sleepy(delays: number[], text: string): AsyncGenerator<Delta> {
  for (const delay of delays) await Bun.sleep(delay)
  yield { type: "text", text }
  yield { type: "finish", reason: "stop", usage: { input: 1, output: 1 } }
}

async function* broken(): AsyncGenerator<Delta> {
  yield { type: "text", text: "partial" }
  throw new Error("provider went away")
}

function frameStream(text: string): ReadableStream<Uint8Array> {
  return new Response(text).body!
}

/**
 * The connect timeout is released once headers arrive, so an upstream that
 * accepts and then says nothing used to hold a streaming request for the full
 * 300 s. `BRAIN_TTFB_MS` must fail it over, and must not cut a stream that
 * does produce a first frame.
 */
async function firstFrameDeadline(): Promise<void> {
  console.log("\nfirst-frame deadline")
  const previousTtfb = process.env.BRAIN_TTFB_MS
  const previousBase = process.env.BRAIN_BASE_GROQ
  let stalls = 0
  let frames = 0
  // Headers at once, body open and silent: the exact shape that used to hang.
  // Bun holds the response headers until the first write, so the mock flushes
  // one SSE comment (no `data:` line, so no frame) and then goes quiet. That is
  // the provider shape the deadline exists for: committed headers, no token.
  const silent = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 60,
    fetch() {
      stalls += 1
      const encoder = new TextEncoder()
      const body = new ReadableStream({
        start(controller) {
          controller.enqueue(encoder.encode(": waiting\n\n"))
        },
      })
      return new Response(body, { headers: { "content-type": "text/event-stream" } })
    },
  })
  const healthy = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch() {
      frames += 1
      const body = 'data: {"choices":[{"delta":{"content":"alive"}}]}\n\ndata: [DONE]\n\n'
      return new Response(body, { headers: { "content-type": "text/event-stream" } })
    },
  })
  const candidate = {
    key: { id: "deadline-key", provider: "groq" },
    provider: PROVIDERS.find((p) => p.id === "groq")!,
    cred: { key: "test-deadline" },
    model: "openai/gpt-oss-20b",
    tier: "small",
    score: 0,
  } as any
  const deps = { store: {} as any, vault: plainVault, app: "test" }
  const req = parseOpenAI({ model: "brain/fast", messages: [{ role: "user", content: "hello" }], stream: true })
  process.env.BRAIN_TTFB_MS = "150"
  try {
    process.env.BRAIN_BASE_GROQ = `http://127.0.0.1:${silent.port}/groq/v1`
    const started = Date.now()
    const timedOut = await attemptCandidate(candidate, req, deps, 10)
    const elapsed = Date.now() - started
    check(
      "a silent first frame fails the attempt instead of hanging",
      timedOut.kind === "fail" && timedOut.outcome.includes("first token timeout"),
      JSON.stringify(timedOut),
    )
    check("the deadline fires far before the 300 s stream cap", elapsed >= 100 && elapsed < 2_000, `${elapsed}ms`)
    check("the stalled upstream is not retried by this attempt", stalls === 1, `stalls=${stalls}`)

    process.env.BRAIN_BASE_GROQ = `http://127.0.0.1:${healthy.port}/groq/v1`
    const live = await attemptCandidate(candidate, req, deps, 10)
    const first = live.kind === "stream" ? live.first : ""
    check("a stream that sends a first frame is not timed out", live.kind === "stream" && first.includes("alive"), JSON.stringify(live))
    if (live.kind === "stream") for await (const _ of live.rest) {
      /* drain the rest so the reader is released */
    }
    check("the healthy upstream is called once", frames === 1, `frames=${frames}`)
  } finally {
    silent.stop(true)
    healthy.stop(true)
    if (previousTtfb === undefined) delete process.env.BRAIN_TTFB_MS
    else process.env.BRAIN_TTFB_MS = previousTtfb
    if (previousBase === undefined) delete process.env.BRAIN_BASE_GROQ
    else process.env.BRAIN_BASE_GROQ = previousBase
  }
}

async function main(): Promise<void> {
  console.log("\nheartbeat")
  const body = streamBody("openai", "mock/model", sleepy([70], "late"), 15)
  const text = await new Response(body).text()
  check("a slow first token gets a comment frame", text.includes(": ping"), text.slice(0, 200))
  check("the real answer still arrives", text.includes('"content":"late"'), text.slice(-300))
  check("the stream still terminates", text.trim().endsWith("data: [DONE]"), text.slice(-100))

  const fast = await new Response(streamBody("openai", "mock/model", sleepy([], "quick"), 5_000)).text()
  check("a fast answer has no heartbeat", !fast.includes(": ping"))

  const patient = await new Response(streamBody("openai", "mock/model", sleepy([90], "late"), 15)).text()
  const pings = patient.match(/: ping/g) ?? []
  check("a long silence gets repeated comment frames", pings.length >= 3, `${pings.length} pings`)
  check("comment frames never become data frames", !patient.includes("data: : ping"), patient.slice(0, 200))

  const anthropic = await new Response(streamBody("anthropic", "mock/model", sleepy([70], "calm"), 15)).text()
  check("anthropic streams get comment frames too", anthropic.includes(": ping"), anthropic.slice(0, 200))
  check("the anthropic stream still closes with message_stop", anthropic.includes("event: message_stop"), anthropic.slice(-200))

  await firstFrameDeadline()

  console.log("\nerrors mid-stream")
  const failed = await new Response(streamBody("openai", "mock/model", broken())).text()
  check("a source failure becomes an SSE error frame", failed.includes('"error"'), failed.slice(0, 300))
  check("a failed stream still closes", failed.includes("data: [DONE]"), failed.slice(-200))

  console.log("\nframes")
  const frames: string[] = []
  for await (const data of sseFrames(frameStream('data: {"a":1}\n\ndata: {"b":2}\n\n'))) frames.push(data)
  check("back-to-back frames parse", frames.length === 2 && frames[1] === '{"b":2}', JSON.stringify(frames))

  const split = frameStream('data: {"a":1}\n\ndata: {"b":2}\n')
  const splitFrames: string[] = []
  for await (const data of sseFrames(split)) splitFrames.push(data)
  check("a trailing frame without a blank line is kept", splitFrames.length === 2 && splitFrames[1] === '{"b":2}', JSON.stringify(splitFrames))

  console.log("\nfuzz")
  let seed = 0x2f6e2b1
  const rand = () => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff
    return seed / 0x7fffffff
  }
  const alphabet = 'data: {"choices":[]}\n\r:[]{}".,0123456789abcXYZ'
  let fuzzOk = true
  let fuzzError = ""
  for (let i = 0; i < 300; i += 1) {
    let text = ""
    const length = Math.floor(rand() * 120)
    for (let j = 0; j < length; j += 1) text += alphabet[Math.floor(rand() * alphabet.length)]
    try {
      for await (const _ of sseFrames(frameStream(text))) {
        /* drain */
      }
    } catch (err) {
      fuzzOk = false
      fuzzError = `${(err as Error).message} on ${JSON.stringify(text)}`
      break
    }
  }
  check("300 random SSE bodies do not throw", fuzzOk, fuzzError)

  let chunkOk = true
  for (let i = 0; i < 300; i += 1) {
    const value: any = {
      choices: rand() > 0.5 ? [{ delta: { content: rand() > 0.5 ? "x" : 5, tool_calls: rand() > 0.7 ? [{ index: 0.3, function: { name: 7, arguments: {} } }] : null } }] : null,
      usage: rand() > 0.5 ? { prompt_tokens: "7", completion_tokens: null } : null,
    }
    try {
      applyChunk(result(), value)
    } catch (err) {
      chunkOk = false
      fuzzError = (err as Error).message
      break
    }
  }
  check("300 random chunks are absorbed", chunkOk, fuzzError)

  console.log(`\n${pass} passed, ${fail} failed`)
  process.exit(fail ? 1 : 0)
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
