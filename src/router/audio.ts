import { allowsModel, allowsRequestModel } from "../auth"
import { envVar } from "../env"
import { unpackCred } from "../keys/cred"
import { baseUrl, providerById, type Provider } from "../providers/catalog"
import { beginApp, finishApp } from "./app-budget"
import { failure } from "./respond"
import type { RunDeps } from "./types"

/**
 * OpenAI-compatible transcription, routed to a provider that offers it on a
 * free tier (Groq's Whisper models today). Audio does not use the chat
 * reservation maths: providers bill by audio duration, so this reserves a
 * fixed token estimate to keep the app/key request counts honest, then settles
 * the token part back to zero.
 */
export async function runTranscription(form: FormData, deps: RunDeps): Promise<Response> {
  const providerId = (envVar("BRAIN_AUDIO_PROVIDER") ?? "groq").toLowerCase()
  const provider = providerById(providerId)
  if (!provider) return failure("openai", 503, `unknown audio provider "${providerId}"`)
  const model = String(form.get("model") ?? "").trim() || (providerId === "groq" ? "whisper-large-v3-turbo" : "whisper-1")
  if (deps.models?.length && !allowsRequestModel(deps.models, model) && !allowsModel(deps.models, `${provider.id}/*`)) {
    return failure("openai", 403, `this token may not use "${model}"`, undefined, "forbidden")
  }
  const file = form.get("file")
  if (!file || typeof file === "string") return failure("openai", 400, "a multipart `file` field is required")
  const size = typeof (file as Blob).size === "number" ? (file as Blob).size : 0
  if (!size) return failure("openai", 400, "the uploaded file is empty")

  const estimate = Math.min(20_000, Math.max(500, Math.ceil(size / 64)))
  const start = await beginApp(deps.store, deps.app, "openai", estimate)
  if (start.denied) return start.denied
  let finished = false
  const finish = async (usage: { input: number; output: number } | null): Promise<void> => {
    if (finished) return
    finished = true
    await finishApp(deps.store, deps.app, start.lease, usage)
  }

  const stats = await deps.store.stats()
  const keys = (await deps.store.listKeys(provider.id)).filter(
    (key) => key.status === "active" && key.cooldown_until <= Date.now() && !((stats.get(key.id)?.open_until ?? 0) > Date.now()),
  )
  if (!keys.length) {
    await finish(null)
    return failure("openai", 503, `no usable ${provider.name} key for audio. add one: brain add ${provider.id}`)
  }

  const limits = await deps.store.getLimits(provider.id, provider.limits)
  const attempts: string[] = []
  for (const key of keys) {
    const budget = await deps.store.reserve(key.id, limits, estimate)
    if (!budget.ok) {
      attempts.push(`${provider.id}: ${budget.reason}`)
      continue
    }
    let cred
    try {
      cred = unpackCred(await deps.vault.unseal(key.secret))
    } catch {
      await deps.store.release(budget.lease).catch(() => {})
      continue
    }
    const out = new FormData()
    out.set("file", file, (file as File).name || "audio")
    out.set("model", model)
    form.forEach((value, name) => {
      if (name !== "file" && name !== "model" && typeof value === "string") out.set(name, value)
    })
    // AbortSignal.any is not guaranteed on older Workers; compose manually.
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(new Error("audio timeout")), 120_000)
    const relayAbort = () => controller.abort(deps.signal?.reason)
    deps.signal?.addEventListener("abort", relayAbort, { once: true })
    const started = Date.now()
    try {
      const res = await fetch(`${baseUrl(provider, cred)}/audio/transcriptions`, {
        method: "POST",
        headers: { authorization: `Bearer ${cred.key}`, ...(provider.headers ?? {}) },
        body: out,
        signal: controller.signal,
      })
      if (!res.ok) {
        const text = (await res.text().catch(() => "")).slice(0, 300)
        await deps.store.settleFailure(budget.lease).catch(() => {})
        await deps.store.noteStatus(key.id, res.status).catch(() => {})
        if (res.status === 401) await deps.store.setKeyStatus(key.id, "invalid", text).catch(() => {})
        else if (res.status === 429) await deps.store.markModelGone(provider.id, model, 60_000).catch(() => {})
        else {
          await deps.store.recordFail(key.id).catch(() => {})
          if (res.status >= 500) await deps.store.cooldown(key.id, Date.now() + 60_000, `audio HTTP ${res.status}`).catch(() => {})
        }
        attempts.push(`${provider.id}: HTTP ${res.status}`)
        continue
      }
      const body = await res.text()
      const type = res.headers.get("content-type") ?? "application/json; charset=utf-8"
      // The request slot was spent; audio bills by duration, not our tokens.
      await deps.store.settle(budget.lease, 0).catch(() => {})
      await deps.store.recordOk(key.id, Date.now() - started).catch(() => {})
      await deps.store.touchKeyOk(key.id).catch(() => {})
      await finish({ input: 0, output: 0 })
      return new Response(body, {
        status: 200,
        headers: {
          "content-type": type,
          "x-brain-provider": provider.id,
          "x-brain-model": model,
          "cache-control": "no-store",
        },
      })
    } catch (err) {
      await deps.store.settleFailure(budget.lease).catch(() => {})
      await deps.store.recordFail(key.id).catch(() => {})
      if (!deps.signal?.aborted) await deps.store.cooldown(key.id, Date.now() + 60_000, `audio: ${(err as Error).message.slice(0, 80)}`).catch(() => {})
      attempts.push(`${provider.id}: ${(err as Error).message.slice(0, 100)}`)
    } finally {
      clearTimeout(timer)
      deps.signal?.removeEventListener("abort", relayAbort)
    }
  }

  await finish(null)
  const keysLeft = (await deps.store.listKeys(provider.id).catch(() => [])).length > 0
  return failure(
    "openai",
    503,
    [`no audio provider could answer${attempts.length ? `:\n  ${attempts.slice(0, 5).join("\n  ")}` : ""}`, providerHint(provider, keysLeft)].filter(Boolean).join("\n"),
    60,
  )
}

function providerHint(provider: Provider, hasKeys: boolean): string {
  return hasKeys ? `the ${provider.name} window is spent; retry shortly` : `add one: brain add ${provider.id}`
}
