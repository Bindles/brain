import { existsSync, mkdirSync, unlinkSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { basename, join, resolve } from "node:path"
import { paint } from "./format"

export type ServiceOptions = { action?: "install" | "uninstall" | "status"; json?: boolean }

/** The command a service unit must run. Compiled binary vs Bun CLI. */
function serveParts(): { cmd: string[]; display: string } {
  const exe = process.execPath
  const name = basename(exe).toLowerCase()
  const isBun = name === "bun" || name === "bun.exe"
  const args = isBun ? [resolve(process.argv[1] ?? "bin/brain.ts"), "serve"] : ["serve"]
  const cmd = [exe, ...args]
  return { cmd, display: cmd.map(quote).join(" ") }
}

function quote(value: string): string {
  return /\s/.test(value) ? `"${value.replace(/"/g, '\\"')}"` : value
}

function xml(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;")
}

async function run(cmd: string[]): Promise<{ code: number; out: string; err: string }> {
  try {
    const proc = Bun.spawn({ cmd, stdout: "pipe", stderr: "pipe" })
    const out = new Response(proc.stdout).text()
    const err = new Response(proc.stderr).text()
    const code = await proc.exited
    return { code, out: (await out).trim(), err: (await err).trim() }
  } catch (err) {
    return { code: 127, out: "", err: (err as Error).message }
  }
}

function linuxUnit(display: string): { path: string; body: string } {
  const path = join(homedir(), ".config", "systemd", "user", "brain.service")
  const body = [
    "[Unit]",
    "Description=brain inference gateway",
    "After=network-online.target",
    "",
    "[Service]",
    "Type=simple",
    `ExecStart=${display}`,
    `WorkingDirectory=${process.cwd()}`,
    "Restart=on-failure",
    "RestartSec=3",
    "",
    "[Install]",
    "WantedBy=default.target",
    "",
  ].join("\n")
  return { path, body }
}

function macPlist(cmd: string[]): { path: string; body: string } {
  const path = join(homedir(), "Library", "LaunchAgents", "com.brain.gateway.plist")
  const args = cmd.map((arg) => `    <string>${xml(arg)}</string>`).join("\n")
  const body = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    "<dict>",
    "  <key>Label</key>",
    "  <string>com.brain.gateway</string>",
    "  <key>ProgramArguments</key>",
    "  <array>",
    args,
    "  </array>",
    "  <key>RunAtLoad</key>",
    "  <true/>",
    "  <key>KeepAlive</key>",
    "  <true/>",
    "  <key>WorkingDirectory</key>",
    `  <string>${xml(process.cwd())}</string>`,
    "</dict>",
    "</plist>",
    "",
  ].join("\n")
  return { path, body }
}

function winTask(display: string): string[] {
  return ["schtasks", "/Create", "/SC", "ONLOGON", "/TN", "BrainGateway", "/TR", display, "/F"]
}

export async function serviceCommand(opts: ServiceOptions): Promise<void> {
  const action = opts.action ?? "status"
  const { cmd, display } = serveParts()
  const platform = process.platform

  if (action === "status") {
    if (platform === "win32") {
      const result = await run(["schtasks", "/Query", "/TN", "BrainGateway"])
      const installed = result.code === 0
      const report = { installed, platform, task: "BrainGateway", command: display, detail: installed ? result.out.split(/\r?\n/)[0] : "not installed" }
      if (opts.json) {
        console.log(JSON.stringify(report, null, 2))
        return
      }
      console.log(`\n${paint.bold("brain service")}\n  platform  win32\n  task      BrainGateway  ${installed ? paint.green("installed") : paint.dim("not installed")}\n  command   ${display}`)
      return
    }
    const path = platform === "darwin" ? join(homedir(), "Library", "LaunchAgents", "com.brain.gateway.plist") : join(homedir(), ".config", "systemd", "user", "brain.service")
    const installed = existsSync(path)
    if (opts.json) {
      console.log(JSON.stringify({ installed, platform, path, command: display }, null, 2))
      return
    }
    console.log(`\n${paint.bold("brain service")}\n  platform  ${platform}\n  unit      ${path}  ${installed ? paint.green("installed") : paint.dim("not installed")}\n  command   ${display}`)
    return
  }

  if (action === "uninstall") {
    if (platform === "darwin") {
      const path = join(homedir(), "Library", "LaunchAgents", "com.brain.gateway.plist")
      if (existsSync(path)) await run(["launchctl", "unload", "-w", path])
      try {
        unlinkSync(path)
      } catch {
        /* already gone */
      }
      console.log("removed the launch agent (if it was installed).")
      return
    }
    if (platform === "linux") {
      await run(["systemctl", "--user", "disable", "--now", "brain.service"])
      const path = join(homedir(), ".config", "systemd", "user", "brain.service")
      try {
        unlinkSync(path)
      } catch {
        /* already gone */
      }
      await run(["systemctl", "--user", "daemon-reload"])
      console.log("removed the systemd user unit (if it was installed).")
      return
    }
    const result = await run(["schtasks", "/Delete", "/TN", "BrainGateway", "/F"])
    if (result.code !== 0) throw new Error(result.err || result.out || "schtasks failed")
    console.log("removed the BrainGateway logon task.")
    return
  }

  // install
  if (platform === "darwin") {
    const { path, body } = macPlist(cmd)
    mkdirSync(join(homedir(), "Library", "LaunchAgents"), { recursive: true })
    writeFileSync(path, body)
    const result = await run(["launchctl", "load", "-w", path])
    if (result.code !== 0) throw new Error(`launchctl load failed: ${result.err || result.out}`)
    console.log(`installed ${path}\n  command  ${display}\n  it starts at login and restarts on failure.`)
    return
  }
  if (platform === "linux") {
    const { path, body } = linuxUnit(display)
    mkdirSync(join(homedir(), ".config", "systemd", "user"), { recursive: true })
    writeFileSync(path, body)
    const reload = await run(["systemctl", "--user", "daemon-reload"])
    const enable = await run(["systemctl", "--user", "enable", "--now", "brain.service"])
    if (enable.code !== 0) {
      throw new Error(`unit written to ${path}, but enable failed: ${enable.err || reload.err || enable.out}\nstart it with: systemctl --user enable --now brain.service`)
    }
    console.log(`installed ${path}\n  command  ${display}\n  enabled and started as a user service.`)
    return
  }

  const result = await run(winTask(display))
  if (result.code !== 0) throw new Error(result.err || result.out || "schtasks failed")
  console.log(`installed the BrainGateway logon task.\n  command  ${display}\n  it starts when this user logs in.`)
}
