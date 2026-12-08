import { copyFileSync, existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import { DB_PATH, DEFAULT_HOST, DEFAULT_PORT, originFor, resolveToken } from "../config"
import { issueClientToken } from "../auth"
import { verifiedServe } from "../serve-info"
import { sqliteDb } from "../store/db-sqlite"
import { makeStore } from "../store/store"
import { die, paint } from "./format"

export type PointOptions = {
  app?: string
  undo?: boolean
  write?: string
  url?: string
  token?: string
  dryRun?: boolean
  port?: number
  /** Create or rotate a per-client credential instead of using the master token. */
  client?: string
}

type Ctx = { root: string; openai: string; token: string; dryRun: boolean }

const TARGETS: Record<string, string> = {
  codefield: "generic",
  codebuff: "generic",
  generic: "generic",
  openai: "generic",
  any: "generic",
  cursor: "cursor",
  zed: "zed",
  "claude-code": "claude-code",
  claude: "claude-code",
  codex: "codex",
  aider: "aider",
  env: "env",
  shell: "env",
  openwebui: "openwebui",
  "open-webui": "openwebui",
  vscode: "vscode",
  continue: "continue",
}

function markers(name: string): { start: string; end: string } {
  return { start: `# >>> brain (${name}) >>>`, end: `# <<< brain (${name}) <<<` }
}

function escapeRe(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

function stripBlock(text: string, name: string): string {
  const { start, end } = markers(name)
  const re = new RegExp(`\\n?${escapeRe(start)}\\n?[\\s\\S]*?${escapeRe(end)}\\n?`, "g")
  return text.replace(re, "\n").replace(/\n{3,}/g, "\n\n")
}

function putBlock(text: string, name: string, body: string, where: "top" | "bottom"): string {
  const { start, end } = markers(name)
  const block = `${start}\n${body.trim()}\n${end}`
  const cleaned = stripBlock(text, name).replace(/^\n+/, "").replace(/\s+$/, "")
  if (where === "top") return cleaned ? `${block}\n\n${cleaned}\n` : `${block}\n`
  return cleaned ? `${cleaned}\n\n${block}\n` : `${block}\n`
}

function backup(path: string): void {
  const bak = `${path}.brain.bak`
  if (!existsSync(bak)) copyFileSync(path, bak)
}

function applyFile(path: string, mutate: (text: string) => string, ctx: Ctx): string {
  const exists = existsSync(path)
  const before = exists ? readFileSync(path, "utf8") : ""
  let after: string
  try {
    after = mutate(before)
  } catch (err) {
    die(`${path} could not be parsed: ${(err as Error).message}`)
  }
  if (after === before) return `${path} is already up to date`
  if (ctx.dryRun) {
    console.log(`\n${paint.dim(`--- ${path} (dry run) ---`)}`)
    console.log(after.trimEnd())
    return "dry run"
  }
  mkdirSync(dirname(path), { recursive: true })
  if (exists) backup(path)
  writeFileSync(path, after)
  return `wrote ${path}`
}

function restoreBackup(path: string): string | null {
  const bak = `${path}.brain.bak`
  if (!existsSync(bak)) return null
  copyFileSync(bak, path)
  unlinkSync(bak)
  return path
}

function undoMarkers(path: string, names: string[], ctx: Ctx): void {
  if (!existsSync(path)) {
    if (restoreBackup(path)) console.log(`restored ${path} from backup`)
    else console.log(`${path} does not exist — nothing to undo`)
    return
  }
  // Strip only the managed block first. Restoring the whole backup would throw
  // away anything the user edited in that file after `brain point` ran.
  if (names.length) {
    const before = readFileSync(path, "utf8")
    let after = before
    for (const name of names) after = stripBlock(after, name)
    if (after !== before) {
      if (ctx.dryRun) {
        console.log(`${paint.dim("--- would become ---")}\n${after.trimEnd()}`)
        return
      }
      writeFileSync(path, after)
      console.log(`removed the brain block from ${path}`)
      return
    }
  }
  if (restoreBackup(path)) {
    console.log(`restored ${path} from ${path}.brain.bak`)
    return
  }
  console.log(`nothing to undo in ${path}`)
}

function home(...parts: string[]): string {
  return join(homedir(), ...parts)
}

/** Removes only the four keys we wrote, so later edits to settings.json survive. */
function undoClaudeCode(ctx: Ctx): void {
  const path = home(".claude", "settings.json")
  if (!existsSync(path)) {
    console.log(`no brain settings to remove from ${path}`)
    return
  }
  const text = readFileSync(path, "utf8")
  let json: Record<string, any>
  try {
    json = text.trim() ? JSON.parse(text) : {}
  } catch {
    die(`${path} is not valid JSON; leaving it alone`)
  }
  const keys = ["ANTHROPIC_BASE_URL", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_MODEL", "ANTHROPIC_SMALL_FAST_MODEL"]
  if (json.env && typeof json.env === "object") {
    for (const key of keys) delete json.env[key]
    if (!Object.keys(json.env).length) delete json.env
  }
  const after = `${JSON.stringify(json, null, 2)}\n`
  if (after === text) {
    console.log(`nothing to undo in ${path}`)
    return
  }
  if (ctx.dryRun) {
    console.log(`${paint.dim("--- would become ---")}\n${after.trimEnd()}`)
    return
  }
  writeFileSync(path, after)
  console.log(`removed the brain settings from ${path} (other edits kept)`)
}

/** YAML markers live at an indent, so stripping must consume that indent too. */
function stripYamlBlock(text: string, name: string): string {
  const { start, end } = markers(name)
  const re = new RegExp(`\\n?[ \\t]*${escapeRe(start)}\\n[\\s\\S]*?[ \\t]*${escapeRe(end)}\\n?`, "g")
  return text.replace(re, "\n").replace(/\n{3,}/g, "\n\n")
}

function printAliases(): void {
  console.log(`  model     brain/standard   ${paint.dim("aliases: brain/fast, brain/best, brain/vision, brain/embed")}`)
}

/** ---------------------------------------------------------------- targets */

async function pointGeneric(ctx: Ctx, write?: string): Promise<void> {
  console.log(`\n${paint.bold("any OpenAI-compatible app")}`)
  console.log(`  base URL  ${paint.cyan(ctx.openai)}`)
  console.log(`  api key   ${ctx.token}`)
  printAliases()
  const body = [`OPENAI_BASE_URL=${ctx.openai}`, `OPENAI_API_KEY=${ctx.token}`, `OPENAI_MODEL=brain/standard`].join("\n")
  if (write) {
    console.log(`  ${applyFile(write, (text) => putBlock(text, "env", body, "bottom"), ctx)}`)
    console.log(paint.dim(`  undo: brain point generic --write ${write} --undo`))
  } else {
    console.log(paint.dim("\n  your .env:"))
    console.log(
      body
        .split("\n")
        .map((line) => `  ${line}`)
        .join("\n"),
    )
    console.log(paint.dim("\n  write it with:  brain point generic --write .env"))
  }
  console.log(paint.dim("  In a GUI app: paste the base URL and key into its custom OpenAI endpoint settings."))
}

async function pointClaudeCode(ctx: Ctx): Promise<void> {
  const path = home(".claude", "settings.json")
  const result = applyFile(
    path,
    (text) => {
      const json = text.trim() ? JSON.parse(text) : {}
      json.env = {
        ...(json.env ?? {}),
        ANTHROPIC_BASE_URL: ctx.root,
        ANTHROPIC_AUTH_TOKEN: ctx.token,
        ANTHROPIC_MODEL: "brain/best",
        ANTHROPIC_SMALL_FAST_MODEL: "brain/fast",
      }
      return `${JSON.stringify(json, null, 2)}\n`
    },
    ctx,
  )
  console.log(`\n${paint.bold("Claude Code")}`)
  console.log(`  ${result}`)
  console.log(`  base URL  ${paint.cyan(ctx.root)}`)
  console.log(`  token     ${ctx.token}`)
  console.log(paint.dim("  restart Claude Code. It now asks the brain for brain/best and brain/fast."))
  console.log(paint.dim("  If ANTHROPIC_API_KEY is set in your shell, unset it — it takes precedence over the auth token."))
  console.log(paint.dim("  undo: brain point claude-code --undo"))
}

async function pointCodex(ctx: Ctx): Promise<void> {
  const path = home(".codex", "config.toml")
  const top = [`model = "brain/best"`, `model_provider = "brain"`].join("\n")
  const provider = [
    "[model_providers.brain]",
    `name = "brain"`,
    `base_url = "${ctx.openai}"`,
    `wire_api = "responses"`,
    `env_key = "BRAIN_TOKEN"`,
  ].join("\n")
  const result = applyFile(
    path,
    (text) => putBlock(putBlock(text, "top", top, "top"), "provider", provider, "bottom"),
    ctx,
  )
  console.log(`\n${paint.bold("Codex CLI")}`)
  console.log(`  ${result}`)
  console.log(`  export BRAIN_TOKEN=${ctx.token}`)
  console.log(paint.dim("  put that export in your shell profile once; Codex reads it via env_key."))
  console.log(paint.dim("  undo: brain point codex --undo"))
}

async function pointAider(ctx: Ctx): Promise<void> {
  const path = home(".aider.conf.yml")
  const body = [`openai-api-base: ${ctx.openai}`, `openai-api-key: ${ctx.token}`].join("\n")
  const result = applyFile(path, (text) => putBlock(text, "aider", body, "bottom"), ctx)
  console.log(`\n${paint.bold("Aider")}`)
  console.log(`  ${result}`)
  console.log(`  run       ${paint.cyan("aider --model openai/brain/standard")}`)
  console.log(paint.dim("  any model name works; unknown names are routed to brain/standard."))
  console.log(paint.dim("  undo: brain point aider --undo"))
}

const CONTINUE_SKELETON = "name: brain\nversion: 0.0.1\nschema: v1\n"

function continueBlock(ctx: Ctx): string {
  return [
    "  # >>> brain (continue) >>>",
    "  - name: brain",
    "    provider: openai",
    "    model: brain/standard",
    `    apiBase: ${ctx.openai}`,
    `    apiKey: ${ctx.token}`,
    "    roles:",
    "      - chat",
    "      - edit",
    "      - apply",
    "  # <<< brain (continue) <<<",
  ].join("\n")
}

function pointContinue(ctx: Ctx, write?: string): void {
  const path = write ?? home(".continue", "config.yaml")
  // An inline list cannot be merged without a YAML parser. Refuse before
  // writing instead of appending a second `models:` key and corrupting the file.
  if (existsSync(path)) {
    const inline = /^models:[ \t]*(\S.*)$/m.exec(readFileSync(path, "utf8"))
    if (inline && !/^\[\s*\]\s*$/.test(inline[1].trim())) {
      die(`\n${path} uses an inline models list. Convert it to block style first:\n  models:\n    - name: ...\nNothing was written.`)
    }
  }
  const block = continueBlock(ctx)
  const result = applyFile(
    path,
    (text) => {
      // Replace an old managed entry, then put the new one under `models:`.
      const cleaned = stripYamlBlock(text, "continue").replace(/\s+$/, "")
      const base = cleaned ? `${cleaned}\n` : CONTINUE_SKELETON
      // `models:` and `models: []` both mean an empty list; anything else inline
      // is left untouched rather than duplicated.
      if (/^models:\s*(\[\s*\])?\s*$/m.test(base)) {
        return base.replace(/^models:\s*(\[\s*\])?\s*$/m, () => `models:\n${block}`)
      }
      return `${base}models:\n${block}\n`
    },
    ctx,
  )
  console.log(`\n${paint.bold("Continue")} ${paint.dim("(VS Code / JetBrains)")}`)
  console.log(`  ${result}`)
  console.log(`  config    ${paint.cyan(path)}`)
  console.log(`  model     brain/standard  ${paint.dim("chat · edit · apply")}`)
  console.log(paint.dim("  Continue reads config.yaml on save; if it is already open, restart the panel."))
  console.log(paint.dim(`  undo: brain point continue${write ? ` --write ${write}` : ""} --undo`))
}

function undoContinue(path: string, ctx: Ctx): void {
  if (!existsSync(path)) {
    if (restoreBackup(path)) console.log(`restored ${path} from backup`)
    else console.log(`${path} does not exist — nothing to undo`)
    return
  }
  const before = readFileSync(path, "utf8")
  const after = `${stripYamlBlock(before, "continue").replace(/\s+$/, "")}\n`
  const emptySkeleton = `${CONTINUE_SKELETON}models:\n`
  if (after === emptySkeleton || after === CONTINUE_SKELETON) {
    if (restoreBackup(path)) {
      console.log(`restored ${path} from backup`)
      return
    }
    unlinkSync(path)
    console.log(`removed the brain config at ${path}`)
    return
  }
  if (after === before) {
    if (restoreBackup(path)) {
      console.log(`restored ${path} from backup`)
      return
    }
    console.log(`nothing to undo in ${path}`)
    return
  }
  if (ctx.dryRun) {
    console.log(`${paint.dim("--- would become ---")}\n${after.trimEnd()}`)
    return
  }
  writeFileSync(path, after)
  console.log(`removed the brain model from ${path} (your other models kept)`)
}

/**
 * Zed's settings.json is JSONC: comments and trailing commas are normal. A
 * strict JSON.parse would refuse a perfectly valid editor config, so strip
 * both outside strings before parsing. Writing back is plain JSON, which Zed
 * also accepts.
 */
function parseJsonc(text: string): any {
  let clean = ""
  let inString = false
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (inString) {
      clean += c
      if (c === "\\") clean += text[++i] ?? ""
      else if (c === '"') inString = false
      continue
    }
    if (c === '"') {
      inString = true
      clean += c
      continue
    }
    if (c === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i++
      clean += "\n"
      continue
    }
    if (c === "/" && text[i + 1] === "*") {
      i += 2
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i++
      i += 1
      clean += " "
      continue
    }
    clean += c
  }
  let out = ""
  inString = false
  for (let i = 0; i < clean.length; i++) {
    const c = clean[i]
    if (inString) {
      out += c
      if (c === "\\") out += clean[++i] ?? ""
      else if (c === '"') inString = false
      continue
    }
    if (c === '"') {
      inString = true
      out += c
      continue
    }
    if (c === ",") {
      let j = i + 1
      while (j < clean.length && /\s/.test(clean[j])) j++
      if (clean[j] === "}" || clean[j] === "]") continue
    }
    out += c
  }
  return JSON.parse(out)
}

function zedSettingsPath(write?: string): string {
  if (write) return write
  if (process.platform === "win32") return join(process.env.APPDATA ?? home("AppData", "Roaming"), "Zed", "settings.json")
  if (process.platform === "darwin") return home("Library", "Application Support", "Zed", "settings.json")
  return home(".config", "zed", "settings.json")
}

function zedProvider(ctx: Ctx): Record<string, unknown> {
  const model = (name: string, images = false) => ({
    name,
    display_name: name,
    // Zed treats max_tokens as the context window and never asks the endpoint.
    max_tokens: 128_000,
    max_output_tokens: 8_192,
    capabilities: {
      tools: true,
      images,
      parallel_tool_calls: false,
      prompt_cache_key: false,
      chat_completions: true,
      interleaved_reasoning: false,
      // Zed sends max_completion_tokens by default; the gateway parses max_tokens.
      max_tokens_parameter: true,
    },
  })
  return {
    api_url: ctx.openai,
    available_models: [model("brain/standard"), model("brain/best"), model("brain/fast"), model("brain/vision", true)],
  }
}

function pointZed(ctx: Ctx, write?: string): void {
  const path = zedSettingsPath(write)
  const result = applyFile(
    path,
    (text) => {
      const json = text.trim() ? parseJsonc(text) : {}
      json.language_models = { ...(json.language_models ?? {}) }
      json.language_models.openai_compatible = { ...(json.language_models.openai_compatible ?? {}) }
      json.language_models.openai_compatible.brain = zedProvider(ctx)
      return `${JSON.stringify(json, null, 2)}\n`
    },
    ctx,
  )
  console.log(`\n${paint.bold("Zed")}`)
  console.log(`  ${result}`)
  console.log(`  settings  ${paint.cyan(path)}`)
  console.log(`  provider  brain  ${paint.dim("brain/standard · brain/best · brain/fast · brain/vision")}`)
  console.log(`  export BRAIN_API_KEY=${ctx.token}`)
  console.log(paint.dim("  Zed reads the key from BRAIN_API_KEY (the provider name, uppercased). Restart Zed."))
  console.log(paint.dim("  The file is rewritten as plain JSON; comments move to the .brain.bak backup."))
  console.log(paint.dim(`  undo: brain point zed${write ? ` --write ${write}` : ""} --undo`))
}

function undoZed(path: string, ctx: Ctx): void {
  if (!existsSync(path)) {
    if (restoreBackup(path)) console.log(`restored ${path} from backup`)
    else console.log(`${path} does not exist — nothing to undo`)
    return
  }
  const text = readFileSync(path, "utf8")
  let json: Record<string, any>
  try {
    json = text.trim() ? parseJsonc(text) : {}
  } catch {
    die(`${path} is not valid JSON; leaving it alone`)
  }
  const compat = json.language_models?.openai_compatible
  if (compat && typeof compat === "object") {
    delete compat.brain
    if (!Object.keys(compat).length) delete json.language_models.openai_compatible
    if (json.language_models && !Object.keys(json.language_models).length) delete json.language_models
  }
  const after = `${JSON.stringify(json, null, 2)}\n`
  if (after === text) {
    if (restoreBackup(path)) {
      console.log(`restored ${path} from backup`)
      return
    }
    console.log(`nothing to undo in ${path}`)
    return
  }
  if (ctx.dryRun) {
    console.log(`${paint.dim("--- would become ---")}\n${after.trimEnd()}`)
    return
  }
  writeFileSync(path, after)
  console.log(`removed the brain provider from ${path} (other settings kept)`)
}

async function pointEnv(ctx: Ctx, write?: string): Promise<void> {
  const shell = process.env.SHELL ?? ""
  const path = write ?? home(shell.includes("zsh") ? ".zshrc" : ".bashrc")
  const body = [
    `export OPENAI_BASE_URL="${ctx.openai}"`,
    `export OPENAI_API_KEY="${ctx.token}"`,
    `export OPENAI_MODEL="brain/standard"`,
    `export ANTHROPIC_BASE_URL="${ctx.root}"`,
    `export ANTHROPIC_AUTH_TOKEN="${ctx.token}"`,
  ].join("\n")
  const result = applyFile(path, (text) => putBlock(text, "env", body, "bottom"), ctx)
  console.log(`\n${paint.bold("shell environment")}`)
  console.log(`  ${result}`)
  console.log(paint.dim(`  open a new shell, or: source ${path}`))
  console.log(paint.dim("  undo: brain point env --undo"))
}

function pointCursor(ctx: Ctx): void {
  console.log(`\n${paint.bold("Cursor")} ${paint.dim("(GUI: these three steps are manual)")}`)
  console.log("  1. Settings -> Models -> OpenAI API Key")
  console.log(`     ${paint.cyan(ctx.token)}`)
  console.log("  2. Enable Override OpenAI Base URL and set")
  console.log(`     ${paint.cyan(ctx.openai)}`)
  console.log("  3. Add a custom model named brain/standard (or brain/best) and select it.")
  console.log(paint.dim("\n  Cursor only sends to model names it knows, so add the alias as a custom model."))
}

function pointVscode(ctx: Ctx): void {
  console.log(`\n${paint.bold("VS Code extensions")} ${paint.dim("(Cline / Roo: manual)")}`)
  console.log("")
  console.log(`  provider  OpenAI Compatible`)
  console.log(`  base URL  ${paint.cyan(ctx.openai)}`)
  console.log(`  api key   ${ctx.token}`)
  console.log(`  model     brain/standard  ${paint.dim("(or brain/best, brain/fast, brain/vision)")}`)
  console.log(paint.dim("\n  Cline: Settings -> API Configuration -> OpenAI Compatible. Roo uses the same fields."))
  console.log(paint.dim("  Continue has its own writer now: brain point continue"))
}

function pointOpenWebUI(ctx: Ctx): void {
  console.log(`\n${paint.bold("Open WebUI")} ${paint.dim("(container environment)")}`)
  console.log("")
  console.log(`  OPENAI_API_BASE_URL=${ctx.openai}`)
  console.log(`  OPENAI_API_KEY=${ctx.token}`)
  console.log("")
  console.log(paint.dim("  restart the container, then pick brain/standard in the model menu."))
}

function listTargets(): void {
  console.log(`\n${paint.bold("brain point")} writes this gateway into an app's config.\n`)
  const rows = [
    ["codefield", "generic OpenAI-compatible app (alias: generic, openai)"],
    ["claude-code", "~/.claude/settings.json (Anthropic dialect)"],
    ["codex", "~/.codex/config.toml (Responses dialect)"],
    ["aider", "~/.aider.conf.yml"],
    ["continue", "~/.continue/config.yaml (VS Code / JetBrains)"],
    ["zed", "Zed settings.json (backup + undo)"],
    ["env", "shell profile exports"],
    ["cursor", "manual: Settings -> Models (GUI only)"],
    ["vscode", "Cline / Roo settings (manual)"],
    ["openwebui", "container env vars"],
  ]
  for (const [id, what] of rows) console.log(`  ${paint.cyan(id.padEnd(13))} ${what}`)
  console.log("")
  console.log(paint.dim("  flags: --undo  --write <path>  --url <origin>  --port <n>  --token <t>  --client <label>  --dry-run"))
}

/** ---------------------------------------------------------------- command */

export async function pointCommand(opts: PointOptions): Promise<void> {
  if (!opts.app) {
    listTargets()
    return
  }
  const target = TARGETS[opts.app.toLowerCase()]
  if (!target) die(`unknown app "${opts.app}". Known: ${Object.keys(TARGETS).sort().join(", ")}`)

  // A daemon on a custom --port records where it listens; use that instead of
  // guessing 8787, but only after its /health proves it is this gateway. An
  // explicit --url/--port wins and skips the probe entirely.
  const explicit = opts.url ?? (opts.port ? originFor("127.0.0.1", opts.port) : undefined)
  const recorded = explicit ? null : await verifiedServe()
  const raw = explicit ?? recorded?.url ?? originFor(DEFAULT_HOST, DEFAULT_PORT)
  const root = raw.replace(/\/+$/, "").replace(/\/v1$/, "")

  // A per-client token makes the credential the budget bucket. The plaintext
  // exists only here and in the config we write; the store keeps a hash. If
  // this label was pointed before, rotating is the only honest option: the old
  // secret is not recoverable. Hosted deployments seed BRAIN_TOKENS instead.
  let token = opts.token
  if (!token && opts.client && !opts.url) {
    const label = opts.client.trim()
    if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(label)) die("--client must be a short label (letters, numbers, dot, dash, underscore)")
    const store = await makeStore(sqliteDb(DB_PATH))
    const issued = await issueClientToken(store, label)
    token = issued.secret
    console.log(paint.dim(`  client token ${label}: ${issued.created ? "created (app defaults)" : "rotated (caps preserved)"}`))
  } else if (opts.client && opts.url) {
    console.log(paint.yellow("  --client is managed on the host: seed BRAIN_TOKENS there, then pass --token <secret>"))
  }

  const ctx: Ctx = { root, openai: `${root}/v1`, token: token ?? resolveToken(), dryRun: Boolean(opts.dryRun) }

  if (opts.undo) {
    if (target === "claude-code") return undoClaudeCode(ctx)
    if (target === "codex") return undoMarkers(home(".codex", "config.toml"), ["top", "provider"], ctx)
    if (target === "aider") return undoMarkers(home(".aider.conf.yml"), ["aider"], ctx)
    if (target === "continue") return undoContinue(opts.write ?? home(".continue", "config.yaml"), ctx)
    if (target === "zed") return undoZed(zedSettingsPath(opts.write), ctx)
    if (target === "env") return undoMarkers(opts.write ?? home((process.env.SHELL ?? "").includes("zsh") ? ".zshrc" : ".bashrc"), ["env"], ctx)
    if (target === "generic" && opts.write) return undoMarkers(opts.write, ["env"], ctx)
    console.log(`${target} is configured by hand, so there is nothing to undo.`)
    return
  }

  switch (target) {
    case "claude-code":
      return pointClaudeCode(ctx)
    case "codex":
      return pointCodex(ctx)
    case "aider":
      return pointAider(ctx)
    case "continue":
      return pointContinue(ctx, opts.write)
    case "zed":
      return pointZed(ctx, opts.write)
    case "env":
      return pointEnv(ctx, opts.write)
    case "cursor":
      return pointCursor(ctx)
    case "vscode":
      return pointVscode(ctx)
    case "openwebui":
      return pointOpenWebUI(ctx)
    default:
      return pointGeneric(ctx, opts.write)
  }
}
