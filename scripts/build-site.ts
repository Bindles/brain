/**
 * Builds the Worker artifact for a hosted deployment (Freebuff Sites or any
 * Workers upload): one minified ESM file plus the manifest the deployer reads.
 *
 *   bun run build:worker
 *
 * `test/worker.ts` runs this script and boots its output in workerd, so the
 * artifact that is tested is exactly the artifact that ships.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"

const OUT = "dist/site"
const compatibilityDate = (JSON.parse(readFileSync("wrangler.jsonc", "utf8")) as { compatibility_date?: string }).compatibility_date
if (!compatibilityDate) {
  console.error("wrangler.jsonc has no compatibility_date")
  process.exit(1)
}

mkdirSync(OUT, { recursive: true })
const result = await Bun.build({
  entrypoints: ["src/worker.ts"],
  outdir: OUT,
  naming: "index.js",
  format: "esm",
  target: "browser",
  minify: true,
})

if (!result.success) {
  for (const log of result.logs) console.error(log)
  process.exit(1)
}

const code = await Bun.file(`${OUT}/index.js`).text()
if (/from\s*["']node:/.test(code) || /\bBun\./.test(code)) {
  console.error("refusing to ship a Worker bundle that needs Node or Bun globals")
  process.exit(1)
}

writeFileSync(
  `${OUT}/deploy.json`,
  `${JSON.stringify(
    {
      entrypoint: "index.js",
      compatibilityDate,
      modules: [{ name: "index.js", type: "esm", path: "./index.js" }],
    },
    null,
    2,
  )}\n`,
)

console.log(`worker bundle ${Buffer.byteLength(code)} bytes -> ${OUT}/index.js`)
