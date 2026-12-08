/**
 * A custom OpenAI-compatible provider, end to end: config parsing, seeding,
 * alias resolution and one chat through `createApp`.
 *
 * Run with `bun test/custom-provider.ts`.
 */
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { startMock } from "./mock"
import { createApp } from "../src/app"
import { plainVault } from "../src/crypto/vault"
import { addCredential } from "../src/keys/pool"
import { resolveChoices, syncAllSeeds } from "../src/router/ladder"
import { sqliteDb } from "../src/store/db-sqlite"
import { makeStore } from "../src/store/store"
import { applyCustomProviders, isFreeModel, normalizeModel, providerById } from "../src/providers/catalog"
import { applyModelList } from "../src/providers/refresh"

const PORT = 9925
const BASE = `http://127.0.0.1:${PORT}/other/v1`
const TOKEN = "sk-custom-test-token-1234"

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

async function main(): Promise<void> {
  const mock = startMock(PORT)
  applyCustomProviders(
    JSON.stringify({
      providers: [
        {
          id: "customx",
          name: "Custom X",
          base: BASE,
          keyEnv: ["CUSTOMX_API_KEY"],
          kind: "free",
          limits: { rpm: 100, rpd: 5000, tpd: 500_000 },
          models: [{ id: "custom-model", tier: "mid", caps: { tools: true, context: 8192 } }],
        },
        // One malformed entry must not take the valid one down with it.
        { id: "bad id", base: "not a url" },
      ],
      aliases: { "my-code": "customx/custom-model", "my-fast": "brain/fast", broken: 42 },
    }),
  )
  applyCustomProviders("{not json")

  check("the provider is registered", providerById("customx")?.name === "Custom X")
  check("the malformed provider is skipped", providerById("bad id") === undefined)
  check("an alias resolves to the model", normalizeModel("my-code") === "customx/custom-model", normalizeModel("my-code"))
  check("a bad alias is ignored", normalizeModel("broken") === "broken")
  check("the built-in aliases still work", normalizeModel("brain/best") === "brain/best" && normalizeModel("fast") === "brain/fast")

  const requesty = providerById("requesty")
  check("Requesty is a built-in free provider", requesty?.kind === "free", String(requesty?.kind))
  check("a listed Requesty model passes the free guard", isFreeModel(requesty!, "google/gemma-4-31b-it"))
  check("a paid model fails the free guard", !isFreeModel(requesty!, "openai/gpt-6"))

  const home = mkdtempSync(join(tmpdir(), "brain-custom-"))
  const store = await makeStore(sqliteDb(join(home, "brain.db")))
  await syncAllSeeds(store)
  await applyModelList(store, providerById("requesty")!, ["google/gemma-4-31b-it", "openai/gpt-6"])
  const requestyModels = (await store.listModels("requesty")).map((m) => m.id)
  check(
    "discovery stores only the free allowlist",
    requestyModels.includes("google/gemma-4-31b-it") && !requestyModels.includes("openai/gpt-6"),
    JSON.stringify(requestyModels),
  )
  const choice = await resolveChoices(store, normalizeModel("my-code"), {})
  check("the alias resolves to the seeded model", choice.length === 1 && choice[0].provider.id === "customx" && choice[0].model === "custom-model", JSON.stringify(choice))

  await addCredential(store, plainVault, "customx", { key: "test-custom-ok" }, { validate: false })
  const app = createApp({ store, vault: plainVault, token: TOKEN })
  const res = await app.fetch(
    new Request("http://brain.test/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${TOKEN}` },
      body: JSON.stringify({ model: "my-code", messages: [{ role: "user", content: "custom" }] }),
    }),
  )
  const json = (await res.json()) as any
  check("a chat through the custom alias answers", res.status === 200, JSON.stringify(json))
  check("it was served by the custom provider", res.headers.get("x-brain-provider") === "customx", res.headers.get("x-brain-provider") ?? "none")
  check("the custom model id is preserved", res.headers.get("x-brain-model") === "custom-model", res.headers.get("x-brain-model") ?? "none")
  check("the mock saw the call", mock.calls.chat === 1, JSON.stringify(mock.calls))

  console.log("\nthe opt-in chat check")
  const keysBeforeProbe = (await store.listKeys("customx")).length
  let probeError = ""
  try {
    await addCredential(store, plainVault, "customx", { key: "test-listok-only" }, { chat: true })
  } catch (err) {
    probeError = (err as Error).message
  }
  check("a key that only passes /models is refused at chat", /test chat failed/.test(probeError), probeError)
  check(
    "the refused key never enters the pool",
    (await store.listKeys("customx")).length === keysBeforeProbe,
    `${keysBeforeProbe} -> ${(await store.listKeys("customx")).length}`,
  )
  const probed = await addCredential(store, plainVault, "customx", { key: "test-custom-ok" }, { chat: true })
  check("a working key passes the chat check", probed.chat === true, JSON.stringify(probed))

  mock.stop(true)
  console.log(`\n${pass} passed, ${fail} failed`)
  if (fail) process.exit(1)
}

await main()
