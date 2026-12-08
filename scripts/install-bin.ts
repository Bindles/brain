/**
 * Put the compiled daemon on PATH as `brain`.
 *
 * `bun link` installs bin/brain.ts, which runs the 100 MB Bun CLI. The binary
 * is the same code at ~31 MB. This copies the built artifact to a per-user
 * directory and prints the one line needed to put it on PATH.
 */
import { chmodSync, copyFileSync, existsSync, mkdirSync, statSync } from "node:fs"
import { homedir, platform } from "node:os"
import { join, resolve } from "node:path"

const win = platform() === "win32"
const source = resolve(process.argv[2] ?? "dist/brain.exe")
const targetDir = resolve(
  process.argv[3] ??
    (win
      ? join(process.env.LOCALAPPDATA ?? join(homedir(), "AppData", "Local"), "Programs", "brain")
      : join(homedir(), ".local", "bin")),
)
const target = join(targetDir, win ? "brain.exe" : "brain")

if (!existsSync(source)) {
  console.error(`no binary at ${source}. build it first:  bun run build`)
  process.exit(1)
}
mkdirSync(targetDir, { recursive: true })
try {
  copyFileSync(source, target)
} catch (err) {
  console.error(`could not write ${target}: ${(err as Error).message}`)
  console.error("if a brain daemon is running from there, stop it first:  brain stop")
  process.exit(1)
}
if (!win) chmodSync(target, 0o755)
const size = (statSync(target).size / 1024 / 1024).toFixed(1)

console.log(`installed ${target} (${size} MB)`)
if (win) {
  const current = process.env.PATH ?? ""
  if (!current.toLowerCase().includes(targetDir.toLowerCase())) {
    console.log(`\nadd it to your user PATH (once, then open a new terminal):`)
    console.log(`  setx PATH "%PATH%;${targetDir}"`)
    console.log(`or run it by path:  "${target}" serve`)
  }
} else {
  console.log(`\nmake sure ${targetDir} is on PATH, then:  brain serve`)
}
console.log("\nthis is the compiled binary: no Bun CLI resident, ~31 MB at boot.")
