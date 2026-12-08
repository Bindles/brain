/**
 * Secret sealing.
 *
 * On Windows we use DPAPI (CurrentUser scope) so the key material is bound to
 * the Windows account and cannot be copied to another machine. Everywhere else
 * we fall back to AES-256-GCM with a 0600 master key, because DPAPI simply does
 * not exist there. Cloudflare deployments never reach this file: their keys
 * come from Worker secrets.
 */
import { createCipheriv, createDecipheriv, randomBytes, createHash } from "node:crypto"
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname } from "node:path"
import { MASTER_KEY_PATH } from "../config"

const PS_PROTECT = `
Add-Type -AssemblyName System.Security
$lines = [Console]::In.ReadToEnd() -split "\`n"
foreach ($l in $lines) {
  $t = $l.Trim()
  if ($t.Length -eq 0) { continue }
  $b = [Convert]::FromBase64String($t)
  $p = [System.Security.Cryptography.ProtectedData]::Protect($b, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)
  [Console]::Out.WriteLine([Convert]::ToBase64String($p))
}
`.trim()

const PS_UNPROTECT = `
Add-Type -AssemblyName System.Security
$lines = [Console]::In.ReadToEnd() -split "\`n"
foreach ($l in $lines) {
  $t = $l.Trim()
  if ($t.Length -eq 0) { continue }
  $b = [Convert]::FromBase64String($t)
  $p = [System.Security.Cryptography.ProtectedData]::Unprotect($b, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)
  [Console]::Out.WriteLine([Convert]::ToBase64String($p))
}
`.trim()

import type { Vault } from "./vault"

export type { Vault } from "./vault"
export { plainVault } from "./vault"

async function runPowerShell(script: string, input: string): Promise<string[]> {
  const proc = Bun.spawn({
    cmd: ["powershell.exe", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script],
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  })
  // Start draining before writing so a full pipe can never deadlock us.
  const outP = new Response(proc.stdout).text()
  const errP = new Response(proc.stderr).text()
  proc.stdin.write(input)
  proc.stdin.write("\n")
  await proc.stdin.end()
  const code = await proc.exited
  const out = await outP
  const err = await errP
  if (code !== 0) throw new Error(`powershell exited ${code}: ${err.trim().slice(0, 300)}`)
  return out.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)
}

/**
 * One PowerShell hop for N values: startup cost is ~350ms, so never do it per
 * key. Sealing base64-encodes the plaintext; unsealing passes the DPAPI blob
 * through as-is (it is already base64) — encoding it twice silently yields
 * garbage that PowerShell refuses without an error.
 */
async function dpapiMany(values: string[], mode: "seal" | "unseal"): Promise<string[]> {
  const script = mode === "seal" ? PS_PROTECT : PS_UNPROTECT
  const payload = (mode === "seal" ? values.map((v) => Buffer.from(v, "utf8").toString("base64")) : values).join("\n")
  const lines = await runPowerShell(script, payload)
  if (lines.length !== values.length) throw new Error(`dpapi returned ${lines.length}/${values.length} results`)
  return lines
}

function masterKey(): Buffer {
  if (existsSync(MASTER_KEY_PATH)) {
    const raw = Buffer.from(readFileSync(MASTER_KEY_PATH, "utf8").trim(), "hex")
    if (raw.length === 32) return raw
  }
  mkdirSync(dirname(MASTER_KEY_PATH), { recursive: true })
  const key = randomBytes(32)
  writeFileSync(MASTER_KEY_PATH, key.toString("hex"), { mode: 0o600 })
  try {
    chmodSync(MASTER_KEY_PATH, 0o600)
  } catch {
    /* windows: ACLs already limit this to the user profile */
  }
  return key
}

function aesSeal(plain: string): string {
  const iv = randomBytes(12)
  const cipher = createCipheriv("aes-256-gcm", masterKey(), iv)
  const ct = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()])
  return `aes:${Buffer.concat([iv, cipher.getAuthTag(), ct]).toString("base64")}`
}

function aesUnseal(sealed: string): string {
  const raw = Buffer.from(sealed.slice(4), "base64")
  const iv = raw.subarray(0, 12)
  const tag = raw.subarray(12, 28)
  const ct = raw.subarray(28)
  const d = createDecipheriv("aes-256-gcm", masterKey(), iv)
  d.setAuthTag(tag)
  return Buffer.concat([d.update(ct), d.final()]).toString("utf8")
}

let dpapiBroken = false

export function createVault(): Vault {
  const platform = process.platform
  let kind = platform === "win32" ? "dpapi" : "aes"

  return {
    get kind() {
      return kind
    },
    async seal(plain: string) {
      if (kind === "dpapi" && !dpapiBroken) {
        try {
          const [out] = await dpapiMany([plain], "seal")
          return `dpapi:${out}`
        } catch (err) {
          dpapiBroken = true
          kind = "aes"
          void err
        }
      }
      return aesSeal(plain)
    },
    async unseal(sealed: string) {
      if (sealed.startsWith("dpapi:")) {
        if (process.platform !== "win32") throw new Error("this secret was sealed with Windows DPAPI and cannot be read here")
        const [out] = await dpapiMany([sealed.slice(6)], "unseal")
        return Buffer.from(out, "base64").toString("utf8")
      }
      if (sealed.startsWith("aes:")) return aesUnseal(sealed)
      if (sealed.startsWith("plain:")) return sealed.slice(6)
      throw new Error("unknown secret format")
    },
  }
}

/** Stable, non-reversible identity so the same key is never stored twice. */
export function fingerprintOf(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 32)
}

export { hintOf } from "../keys/cred"

/**
 * Unsealing spawns PowerShell once. The daemon keeps the result in memory for
 * the life of the process, so this happens once at startup, not per request.
 */
export class CachedVault implements Vault {
  private cache = new Map<string, string>()
  kind: string
  constructor(private inner: Vault) {
    this.kind = inner.kind
  }
  seal(plain: string) {
    return this.inner.seal(plain)
  }
  async unseal(sealed: string) {
    const hit = this.cache.get(sealed)
    if (hit !== undefined) return hit
    const value = await this.inner.unseal(sealed)
    this.cache.set(sealed, value)
    return value
  }
  async warm(sealed: string[]): Promise<void> {
    const missing = [...new Set(sealed)].filter((s) => !this.cache.has(s))
    if (!missing.length) return
    if (this.kind === "dpapi") {
      try {
        const out = await dpapiMany(missing.map((s) => s.slice(6)), "unseal")
        missing.forEach((s, i) => this.cache.set(s, Buffer.from(out[i], "base64").toString("utf8")))
        return
      } catch {
        /* one unreadable blob must not stop the rest from loading */
      }
    }
    for (const s of missing) {
      try {
        await this.unseal(s)
      } catch {
        /* skip it: the key is marked invalid when a request actually needs it */
      }
    }
  }
}
