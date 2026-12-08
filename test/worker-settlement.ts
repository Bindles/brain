/**
 * Exact settlement over D1: failure and release.
 *
 * `test/worker-e2e.ts` proves a successful chat reconciles both windows with the
 * provider's token count. These two paths are the ones that can silently corrupt
 * a budget, and they only run on the Worker's D1-shaped store:
 *
 *   failure — the attempt reached the provider and was counted there, so the
 *             request slot stays spent while the token reservation is refunded.
 *   release — the attempt never left the gateway (here: the concurrency gate is
 *             full), so the whole slot goes back.
 *
 * Each scenario is a separate process, because it is a separate isolate: the
 * Worker boots once per process, and the release scenario needs its own gate
 * limit from the first request.
 *
 * Run with `bun test/worker-settlement.ts`.
 */
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import worker, { type Env } from "../src/worker"
import { d1Shim } from "./d1-shim"
import { startMock } from "./mock"

const TOKEN = "sk-settlement-token-0123456789"
const CHAT_BODY = { model: "brain/fast", messages: [{ role: "user", content: "settle" }] }

type Check = { name: string; ok: boolean; detail?: string }

type Row = { win: string; req: number; tok: number }

async function runScenario(name: string, home: string): Promise<{ checks: Check[]; fail: number }> {
  const mock = startMock(0)
  const upstream = `http://127.0.0.1:${mock.port}`
  const { d1, raw } = d1Shim(join(home, "d1.db"))
  // Every path is slow in the release scenario: the first embedding must still
  // be inside its upstream call when the second one finds the gate full.
  const base = name === "release" ? `${upstream}/slow/gemini/v1beta/openai` : `${upstream}/gemini/v1beta/openai`
  const env = {
    DB: d1,
    BRAIN_TOKEN: TOKEN,
    BRAIN_KEYS: JSON.stringify([{ provider: "gemini", key: name === "failure" ? "test-gemini-flaky" : "test-gemini-ok" }]),
    BRAIN_BASE_GEMINI: base,
    BRAIN_MAX_CONCURRENCY: "1",
    BRAIN_QUEUE_MS: "100",
  } as unknown as Env

  const call = (path: string, init?: RequestInit) => worker.fetch(new Request(`https://brain.example${path}`, init), env, {})
  const post = (path: string, body: unknown) =>
    call(path, {
      method: "POST",
      headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
      body: JSON.stringify(body),
    })

  const checks: Check[] = []
  const check = (label: string, ok: boolean, detail?: unknown): void => {
    checks.push({ name: label, ok, detail: ok ? undefined : typeof detail === "string" ? detail : JSON.stringify(detail) })
  }

  const rawRows = () => raw.query("select win, req, tok from usage order by win").all() as Row[]
  const appDaily = () => raw.query("select req, tok from app_daily").get() as { req: number; tok: number } | null
  const appMinute = () => raw.query("select req, tok from app_usage order by bucket desc limit 1").get() as
    | { req: number; tok: number }
    | null
  const stats = () => raw.query("select ok, fail from stats").get() as { ok: number; fail: number } | null

  if (name === "failure") {
    const res = await post("/v1/chat/completions", CHAT_BODY)
    const text = await res.text()
    const calls = mock.calls.chat
    const rows = rawRows()

    check("the exhausted pool answers 503, not a fake success", res.status === 503, `${res.status} ${text.slice(0, 200)}`)
    check("at least one attempt reached the provider", calls >= 1, calls)
    check("each reached attempt kept its request slot in both windows", rows.length === 2 && rows.every((r) => r.req === calls), { rows, calls })
    check("every token reservation was refunded in both windows", rows.length === 2 && rows.every((r) => r.tok === 0), rows)
    const daily = appDaily()
    check("the app kept one daily request per attempt", daily?.req === calls, daily)
    check("the app's token reservation was refunded", daily?.tok === 0, daily)
    const minute = appMinute()
    check("the app's minute slot stayed spent", minute?.req === calls, minute)
    check("the failed key recorded a failure", (stats()?.fail ?? 0) === calls, stats())
    check("a failure is not a success", (stats()?.ok ?? 0) === 0, stats())
    check("the retry-after header tells the client when to come back", Number(res.headers.get("retry-after")) > 0, res.headers.get("retry-after"))
  } else {
    // One slow success holds the only upstream slot; the second request must
    // give its reservation back instead of queueing past its budget.
    let firstSettled = false
    const firstP = post("/v1/embeddings", { model: "brain/embed", input: "settle" }).then((res) => {
      firstSettled = true
      return res
    })
    await Bun.sleep(150)
    const second = await post("/v1/embeddings", { model: "brain/embed", input: "settle" })
    const secondText = await second.text()
    const firstWasBusy = !firstSettled
    const first = await firstP
    const firstText = await first.text()

    // Without this, a scheduling inversion (both requests free to run) would
    // make the release assertion fail for the wrong reason instead of proving
    // the gate was the thing that refused the second request.
    check("the slow request was still in flight when the gate refused", firstWasBusy, { firstSettled })
    check("the request that never left the gateway is refused", second.status === 503, `${second.status} ${secondText.slice(0, 200)}`)
    check("the refusal names the gate that was full", secondText.includes("gateway busy"), secondText.slice(0, 300))
    check("only the request that ran reached the provider", mock.calls.embeddings === 1, mock.calls.embeddings)
    check("the request that ran succeeded", first.status === 200, `${first.status} ${firstText.slice(0, 200)}`)

    const rows = rawRows()
    check("a release leaves exactly the two counter rows", rows.length === 2, rows)
    check("a release gives the request slot back", rows.length === 2 && rows.every((r) => r.req === 1), rows)
    check("a release gives the token reservation back", rows.length === 2 && rows.every((r) => r.tok === 5), rows)
    check("no counter went negative", rows.every((r) => r.req >= 0 && r.tok >= 0), rows)
    const daily = appDaily()
    check("the app paid for the request that ran only", daily?.tok === 5, daily)
    const minute = appMinute()
    check("the app's minute accounting matches the two attempts", minute?.req === 2, minute)
    check("the released request did not fail the key", (stats()?.fail ?? 0) === 0, stats())
  }

  raw.close()
  mock.stop(true)
  return { checks, fail: checks.filter((c) => !c.ok).length }
}

async function parent(): Promise<void> {
  const scenarios = ["failure", "release"]
  let failures = 0
  let total = 0
  for (const scenario of scenarios) {
    const home = mkdtempSync(join(tmpdir(), `brain-settlement-${scenario}-`))
    const child = Bun.spawn({
      cmd: [process.execPath, import.meta.path, scenario, home],
      stdout: "pipe",
      stderr: "pipe",
      timeout: 60_000,
    })
    const outP = new Response(child.stdout).text()
    const errP = new Response(child.stderr).text()
    const code = await child.exited
    const out = await outP
    const err = await errP
    rmSync(home, { recursive: true, force: true })

    let result: { checks: Check[]; fail: number } | null = null
    try {
      result = JSON.parse(out.trim().split("\n").pop() ?? "")
    } catch {
      result = null
    }
    if (!result) {
      console.log(`  FAIL ${scenario}: no result (exit ${code}) ${(err || out).slice(0, 400)}`)
      failures += 1
      continue
    }
    for (const c of result.checks) {
      total += 1
      if (c.ok) console.log(`  ok   ${scenario}: ${c.name}`)
      else {
        failures += 1
        console.log(`  FAIL ${scenario}: ${c.name}${c.detail ? `\n       ${String(c.detail).slice(0, 400)}` : ""}`)
      }
    }
  }
  console.log(`\n${total - failures} passed, ${failures} failed`)
  if (failures) process.exit(1)
}

const scenario = process.argv[2]
if (scenario) {
  const result = await runScenario(scenario, process.argv[3]!)
  console.log(JSON.stringify(result))
  process.exit(result.fail > 0 ? 1 : 0)
} else {
  await parent()
}
