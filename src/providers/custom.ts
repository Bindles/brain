import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { BRAIN_HOME } from "../config"
import { applyCustomProviders } from "./catalog"

/**
 * User-defined providers.
 *
 * The built-in catalogue is code; `BRAIN_BASE_<PROVIDER>` can move one but
 * cannot add one. Ollama, LM Studio and any OpenAI-compatible endpoint are
 * free and private, so a small JSON file (or `BRAIN_PROVIDERS` on the Worker)
 * makes them first-class without a release. This module is local-only because
 * it touches the filesystem; the pure parser lives in catalog.ts so the Worker
 * bundle never imports node:fs.
 */
export function applyCustomProvidersJson(raw: string | undefined): void {
  applyCustomProviders(raw)
}

/** Read `~/.brain/providers.json` when it exists. A bad file is not fatal. */
export function loadCustomProvidersFile(home = BRAIN_HOME): void {
  const path = join(home, "providers.json")
  if (!existsSync(path)) return
  try {
    applyCustomProviders(readFileSync(path, "utf8"))
  } catch {
    /* an unreadable personal config must not stop the daemon */
  }
}

/** Printed by `brain add --list` / docs, and used as the file's starting point. */
export function customProviderTemplate(): string {
  return JSON.stringify(
    {
      providers: [
        {
          id: "ollama",
          name: "Ollama (local)",
          base: "http://127.0.0.1:11434/v1",
          keyEnv: ["OLLAMA_API_KEY"],
          kind: "free",
          limits: { rpm: 60, rpd: 1000, tpd: 1_000_000 },
          models: [
            {
              id: "llama3.1:8b",
              tier: "small",
              caps: { tools: true, context: 131_072 },
            },
          ],
        },
      ],
      aliases: {
        "my-fast": "brain/fast",
        "my-code": "ollama/llama3.1:8b",
      },
    },
    null,
    2,
  )
}
