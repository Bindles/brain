import type { Cred } from "../providers/catalog"

/** Last four characters, safe to print and store next to the sealed secret. */
export function hintOf(value: string): string {
  const clean = value.replace(/\s+/g, "")
  if (clean.length <= 6) return "****"
  return `...${clean.slice(-4)}`
}

/**
 * Web Crypto keeps this usable in Workers as well as Bun, and is the identity
 * used to refuse duplicate keys.
 */
export async function fingerprintAsync(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value))
  return [...new Uint8Array(digest)]
    .slice(0, 16)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("")
}

/** Keys hold `{key, account?}` as JSON so one sealed blob is all we need. */
export function packCred(cred: Cred): string {
  return JSON.stringify({ key: cred.key, account: cred.account })
}

export function unpackCred(raw: string): Cred {
  try {
    const parsed = JSON.parse(raw)
    if (parsed && typeof parsed.key === "string") return { key: parsed.key, account: parsed.account }
  } catch {
    /* legacy/plain value: treat the whole thing as the key */
  }
  return { key: raw }
}
