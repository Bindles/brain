import { VERSION } from "./config"
import { addCommand } from "./commands/add"
import { doctorCommand } from "./commands/doctor"
import { pointCommand } from "./commands/point"
import { scanCommand } from "./commands/scan"
import { serveCommand } from "./commands/serve"
import { statusCommand } from "./commands/status"
import { tokenCommand } from "./commands/token"
import { evalCommand } from "./commands/eval"
import { backupCommand, restoreCommand } from "./commands/backup"
import { serviceCommand } from "./commands/service"
import { restartCommand, stopCommand } from "./commands/stop"
import { applyCustomProvidersJson, loadCustomProvidersFile } from "./providers/custom"
import { paint } from "./commands/format"

export type ParsedArgs = { _: string[]; flags: Record<string, string | boolean> }

/** Flags that take a value. Everything else is a switch, so `--dry-run app`
 * keeps `app` as a positional instead of eating it. */
const VALUE_FLAGS = new Set(["port", "host", "token", "key", "account", "label", "remove", "write", "url", "client", "rpm", "rpd", "tpd", "models", "limit", "out", "from", "provider", "model"])

export function parseFlags(args: string[]): ParsedArgs {
  const out: ParsedArgs = { _: [], flags: {} }
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (arg.startsWith("--")) {
      const body = arg.slice(2)
      const eq = body.indexOf("=")
      if (eq > 0) {
        out.flags[body.slice(0, eq)] = body.slice(eq + 1)
        continue
      }
      const next = args[i + 1]
      if (VALUE_FLAGS.has(body) && next !== undefined && !next.startsWith("--")) {
        out.flags[body] = next
        i++
      } else {
        out.flags[body] = true
      }
    } else if (arg === "-h") {
      out.flags.help = true
    } else {
      out._.push(arg)
    }
  }
  return out
}

function flagString(flags: Record<string, string | boolean>, name: string): string | undefined {
  const v = flags[name]
  return typeof v === "string" ? v : undefined
}

function flagNumber(flags: Record<string, string | boolean>, name: string): number | undefined {
  const v = flagString(flags, name)
  if (!v) return undefined
  const n = Number(v)
  return Number.isFinite(n) ? n : undefined
}

export function flagBool(flags: Record<string, string | boolean>, name: string): boolean {
  return flags[name] === true || flags[name] === "true"
}

const HELP = `
${paint.bold("brain")} ${VERSION} - one gateway for every app that wants a model

${paint.bold("USAGE")}
  brain serve                    start the gateway on 127.0.0.1:8787
  brain scan                     find keys you already have (env + .env)
  brain add <provider>           add one key, verified before it is stored
  brain add --auto               walk the free providers you are missing
  brain add --list               show providers, limits, signup links
  brain status                   pool health, budgets, aliases, recent events
  brain doctor                   prove vault, pool and today's headroom
  brain token add|list|rotate|revoke  per-client credentials and caps
  brain eval                     measure model quality on four probes
  brain point <app>              write this gateway into an app's config
  brain backup | restore         snapshot or restore the local database
  brain stop | restart           control the recorded daemon
  brain service install          install a login service (systemd/launchd/Task)

${paint.bold("FLAGS")}
  any     --help  --version
  serve   --port 8787  --host 127.0.0.1  --token <t>  --debug  --no-warm
  scan    --dry-run
  add     --key <k|-> --account <id> --label <l> --chat --no-validate --remove <id>
  status  --json  --events  --show-token
  doctor  --json  --url <url>  --token <t>
  token   add <label> --rpm <n> --rpd <n> --tpd <n> --models <list> --admin
  eval    --provider <id> --model <id> --limit <n> --force --json
  point   --undo  --write <path>  --url <origin>  --port <n>  --token <t>  --client <label>  --dry-run
  backup  --out <file>  --json
  restore <file>  --json
  service install|uninstall|status  --json
  stop | restart                  --json

${paint.bold("APPS")}
  codefield (aliases: generic, openai, any)   cursor   claude-code
  codex   aider   continue   zed   env   openwebui   vscode

${paint.bold("EXAMPLES")}
  brain scan
  brain add gemini
  brain token add claude-code --rpm 60 --models brain/*
  brain point claude-code --client claude-code
  curl http://127.0.0.1:8787/v1/chat/completions \\
    -H "authorization: Bearer sk-brain-local" -H "content-type: application/json" \\
    -d '{"model":"brain/standard","messages":[{"role":"user","content":"hi"}]}'
`.trim()

export async function main(argv: string[]): Promise<void> {
  const [command, ...rest] = argv
  const parsed = parseFlags(rest)

  // User-defined providers and aliases must be registered before any command
  // resolves a model id. The file is local-only; a hosted deployment uses
  // BRAIN_PROVIDERS and applies it inside the Worker boot.
  try {
    loadCustomProvidersFile()
    applyCustomProvidersJson(process.env.BRAIN_PROVIDERS)
  } catch {
    /* a malformed personal config must not stop the CLI */
  }

  // `brain serve --help` must not start a server; `point` and `add` have
  // their own useful summaries.
  if (!command || command === "help" || command === "--help" || command === "-h" || flagBool(parsed.flags, "help")) {
    if (command === "point") await pointCommand({})
    else if (command === "add") await addCommand({ list: true })
    else console.log(HELP)
    return
  }

  try {
    switch (command) {
      case "version":
      case "--version":
      case "-v":
        console.log(`brain ${VERSION}`)
        return
      case "serve":
        await serveCommand({
          host: flagString(parsed.flags, "host"),
          port: flagNumber(parsed.flags, "port"),
          token: flagString(parsed.flags, "token"),
          debug: flagBool(parsed.flags, "debug"),
          warm: !flagBool(parsed.flags, "no-warm"),
        })
        return
      case "scan":
        await scanCommand({ dryRun: flagBool(parsed.flags, "dry-run") })
        return
      case "add":
        await addCommand({
          provider: parsed._[0],
          key: flagString(parsed.flags, "key"),
          account: flagString(parsed.flags, "account"),
          label: flagString(parsed.flags, "label"),
          auto: flagBool(parsed.flags, "auto"),
          open: !flagBool(parsed.flags, "no-open"),
          chat: flagBool(parsed.flags, "chat"),
          list: flagBool(parsed.flags, "list"),
          noValidate: flagBool(parsed.flags, "no-validate"),
          remove: flagString(parsed.flags, "remove"),
        })
        return
      case "status":
        await statusCommand({
          json: flagBool(parsed.flags, "json"),
          events: flagBool(parsed.flags, "events"),
          showToken: flagBool(parsed.flags, "show-token"),
        })
        return
      case "doctor":
        await doctorCommand({
          json: flagBool(parsed.flags, "json"),
          url: flagString(parsed.flags, "url"),
          token: flagString(parsed.flags, "token"),
        })
        return
      case "token":
        await tokenCommand({
          action: parsed._[0],
          label: parsed._[1] ?? flagString(parsed.flags, "label"),
          rpm: flagNumber(parsed.flags, "rpm"),
          rpd: flagNumber(parsed.flags, "rpd"),
          tpd: flagNumber(parsed.flags, "tpd"),
          models: flagString(parsed.flags, "models"),
          admin: flagBool(parsed.flags, "admin"),
          json: flagBool(parsed.flags, "json"),
        })
        return
      case "eval":
        await evalCommand({
          json: flagBool(parsed.flags, "json"),
          provider: flagString(parsed.flags, "provider"),
          model: flagString(parsed.flags, "model"),
          limit: flagNumber(parsed.flags, "limit"),
          force: flagBool(parsed.flags, "force"),
        })
        return
      case "backup":
        await backupCommand({ out: flagString(parsed.flags, "out"), json: flagBool(parsed.flags, "json") })
        return
      case "restore":
        await restoreCommand({ from: parsed._[0] ?? flagString(parsed.flags, "from") ?? "", json: flagBool(parsed.flags, "json") })
        return
      case "stop":
        await stopCommand({ json: flagBool(parsed.flags, "json") })
        return
      case "restart":
        await restartCommand({ json: flagBool(parsed.flags, "json"), token: flagString(parsed.flags, "token") })
        return
      case "service":
        await serviceCommand({
          action: (parsed._[0] as "install" | "uninstall" | "status" | undefined) ?? "status",
          json: flagBool(parsed.flags, "json"),
        })
        return
      case "point":
        await pointCommand({
          app: parsed._[0],
          undo: flagBool(parsed.flags, "undo"),
          write: flagString(parsed.flags, "write"),
          url: flagString(parsed.flags, "url"),
          token: flagString(parsed.flags, "token"),
          dryRun: flagBool(parsed.flags, "dry-run"),
          port: flagNumber(parsed.flags, "port"),
          client: flagString(parsed.flags, "client"),
        })
        return
      default:
        console.error(`${paint.red("error")} unknown command "${command}"`)
        console.log(HELP)
        process.exit(1)
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    console.error(`${paint.red("error")} ${message}`)
    process.exit(1)
  }
}
