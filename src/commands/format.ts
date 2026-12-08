const useColor = Boolean(process.stdout.isTTY) && !process.env.NO_COLOR

export const paint = {
  dim: (s: string) => (useColor ? `\x1b[2m${s}\x1b[0m` : s),
  bold: (s: string) => (useColor ? `\x1b[1m${s}\x1b[0m` : s),
  green: (s: string) => (useColor ? `\x1b[32m${s}\x1b[0m` : s),
  yellow: (s: string) => (useColor ? `\x1b[33m${s}\x1b[0m` : s),
  red: (s: string) => (useColor ? `\x1b[31m${s}\x1b[0m` : s),
  cyan: (s: string) => (useColor ? `\x1b[36m${s}\x1b[0m` : s),
}

export function table(headers: string[], rows: string[][]): string {
  const widths = headers.map((h, i) => Math.max(h.length, ...rows.map((r) => (r[i] ?? "").length)))
  const line = (cells: string[]) => cells.map((c, i) => c.padEnd(widths[i])).join("  ").trimEnd()
  const out = [paint.bold(line(headers)), widths.map((w) => "-".repeat(w)).join("  ")]
  for (const row of rows) out.push(line(row))
  return out.join("\n")
}

export function humanCount(n: number): string {
  const trim = (s: string) => s.replace(/\.0$/, "")
  if (n >= 1_000_000) return `${trim((n / 1_000_000).toFixed(1))}M`
  if (n >= 1_000) return `${trim((n / 1_000).toFixed(1))}k`
  return String(n)
}

export function humanAgo(ts: number): string {
  if (!ts) return "never"
  const s = Math.max(0, Math.round((Date.now() - ts) / 1000))
  if (s < 60) return `${s}s ago`
  if (s < 3600) return `${Math.round(s / 60)}m ago`
  if (s < 86_400) return `${Math.round(s / 3600)}h ago`
  return `${Math.round(s / 86_400)}d ago`
}

export function humanIn(ts: number): string {
  const s = Math.max(0, Math.round((ts - Date.now()) / 1000))
  if (s <= 0) return "now"
  if (s < 90) return `${s}s`
  if (s < 5400) return `${Math.round(s / 60)}m`
  return `${Math.round(s / 3600)}h`
}

export function statusDot(state: "ok" | "warn" | "bad" | "off"): string {
  if (state === "ok") return paint.green("ok")
  if (state === "warn") return paint.yellow("cooling")
  if (state === "bad") return paint.red("invalid")
  return paint.dim("off")
}

export function die(message: string): never {
  console.error(`${paint.red("error")} ${message}`)
  process.exit(1)
}
