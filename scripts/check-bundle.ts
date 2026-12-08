/**
 * Release gate: the uploaded Worker bundle and the local binary must exist and
 * stay within the size we measured. Catches an accidental dependency or a
 * non-minified build before it reaches a deployment.
 */
import { statSync } from "node:fs"

const MAX_WORKER_BYTES = 140 * 1024
const MAX_BINARY_BYTES = 110 * 1024 * 1024

let failed = false
function check(path: string, max: number): void {
  try {
    const size = statSync(path).size
    if (size <= 0 || size > max) {
      console.log(`  FAIL ${path} is ${size} bytes (limit ${max})`)
      failed = true
      return
    }
    console.log(`  ok   ${path} ${(size / 1024).toFixed(1)} KB`)
  } catch {
    console.log(`  FAIL ${path} is missing — run the build first`)
    failed = true
  }
}

check("dist/site/index.js", MAX_WORKER_BYTES)
check("dist/site/deploy.json", 8 * 1024)
check("dist/brain.exe", MAX_BINARY_BYTES)
if (failed) process.exit(1)
