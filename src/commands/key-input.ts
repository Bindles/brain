/**
 * A clipboard value is a candidate only when it looks like one opaque token.
 * Validation still decides; this just stops a copied URL or sentence from
 * being sent to a provider as if it were a key.
 */
export function looksLikeKey(value: string): boolean {
  const key = value.trim()
  if (key.length < 16 || key.length > 300) return false
  if (/\s/.test(key)) return false
  if (/^https?:\/\//i.test(key)) return false
  return /^[A-Za-z0-9._~+/=-]+$/.test(key)
}
