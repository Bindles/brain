# Tasklist

## Phase 1 — one brain, local and hosted

- [x] Single gateway on `127.0.0.1:8787` with one token, OpenAI / Anthropic /
  Responses dialects, streaming, tools and embeddings.
- [x] Free-provider pool, alias ladders, budgets, breaker, warm-up behind an
  open port, `--no-warm` escape hatch.
- [x] Sealed key vault (DPAPI / AES), key discovery from env and `.env`.
- [x] CLI: `serve`, `scan`, `add`, `status`, `point`, per-command help.
- [x] Worker + D1 path, same router, keys from `BRAIN_KEYS`.
- [x] Local suite: 125 checks. Worker handler: 21 checks. Settlement over D1:
  22 checks. workerd: 12 checks. Capacity and exhaustion proof: 84 checks
  (263 at the 1.0 gate; 437 after Phase 5).
- [x] Live preview and production deployments on Freebuff Sites, each with its
  own D1 and token.

## Phase 2 — production hardening

- [x] **Key rotation reconciliation.** A key removed from `BRAIN_KEYS` is
  retired from D1 on the next cold boot, so a rotated secret stops spending
  the old key immediately. An empty or malformed list never wipes the pool.
- [x] **Atomic budget reservation.** The preflight and the increment are one
  conditional SQL statement, so concurrent requests (and Worker isolates)
  cannot spend the same slot twice. Requests, prompts plus declared
  `max_tokens`, and embeddings all reserve before the call; warm-up uses the
  same primitive. The conditional insert gates the **first** row of a window
  too, so a fresh day or minute cannot open above its token ceiling. A
  minimal-body retry after a 400 reserves its own request slot, so it cannot
  exceed the cap and is dropped when none is free. Proven with six parallel
  calls against two slots, a one-slot-left 400 retry, a four-way retry burst
  against the last two slots, a cold-day token refusal, and a resend that
  cannot help (identical body, or a model that cannot chat) that is not
  retried.
- [x] **`brain doctor` and headroom.** Vault, pool, per-provider requests and
  tokens left today, alias readiness, optional hosted health/401/models and
  `/v1/usage` checks, and a non-zero exit when either the local pool or the
  remote host has no headroom. On `--url`, local checks warn so a clean CI
  machine can gate on the deployment.
- [x] **Split `src/router/run.ts`** into typed modules: `types`, `respond`,
  `app-budget`, `candidates`, `gate`, `attempt`, `embeddings`, with `run.ts`
  keeping `runChat` / `runEmbeddings` and the public exports. Behaviour is
  unchanged; all checks pass.
- [x] **Split `src/router/warmup.ts`** into a `WarmPass` class owning the probe
  budget, in-flight dedupe and verdict rules, with `probe` and `spentTokens`
  as plain helpers. `warmAliases` remains the only public entry point.
- [x] **Authenticated usage view.** `GET /v1/usage` behind the same token
  returns the capacity report (providers, aliases, headroom, reset time) with
  no key material; `brain doctor --url` consumes it so remote headroom is real
  rather than the local pool relabelled.
- [x] **Per-app throttle by default.** A public deployment is limited to 240
  requests/min (`BRAIN_APP_RPM`) so one app label cannot spin an agent loop.
  The minute slot is an atomic reservation (ten concurrent calls against a
  2/min cap admit exactly two, and a failed attempt keeps its slot). The label
  is client-chosen, so this is a brake, not a security boundary; the provider
  key windows are the hard cap.
- [x] **Per-app daily and token caps.** One atomic `app_daily` row enforces
  `BRAIN_APP_RPD` (default 2000) and `BRAIN_APP_TPD` (default 1,000,000);
  `0` disables the day ceiling. The first request of a new day is bound by the
  token cap too. Refusals are `429` with `Retry-After`, and the app lease is
  released when the provider refuses before a call.
- [x] **Body and concurrency caps.** `BRAIN_MAX_BODY` (12 MiB) rejects
  oversized bodies with `413` before JSON parsing and before spending a slot.
  A per-isolate `UpstreamGate` bounds in-flight upstream calls
  (`BRAIN_MAX_CONCURRENCY`, 24) and waits at most `BRAIN_QUEUE_MS` (1500 ms)
  before a clean `503`. Chat and embeddings share it.
- [x] **More `point` targets.** Continue writes a managed `models:` entry in
  `~/.continue/config.yaml`; Zed merges
  `language_models.openai_compatible.brain` into the platform `settings.json`.
  Both back up the file first, keep settings they do not own, support
  `--dry-run` and `--write`, and `--undo` removes only their block (deleting a
  file they created). Claude Code, Codex, Aider and env exports already did.
  Cursor remains GUI-only (it has no documented settings file for models);
  Cline/Roo use the manual `vscode` target.
- [x] **D1 maintenance policy.** `pruneIfDue` runs on a cold boot and is
  claimed atomically in `meta`, at most once every six hours across isolates.
  Expired minute rows (48 h) and daily rows (7 days) are deleted with separate
  predicates — a numeric cutoff alone used to wipe every day row and reset the
  provider caps. Live windows, `app_daily` for the current week, old log rows
  and stale model benches are handled in the same sweep.
- [x] **Structured hosted logs.** Every `/v1` response carries
  `x-brain-request-id` (401s included). With `BRAIN_DEBUG=1`, chat and
  embeddings record the chosen candidate and each attempt's outcome;
  `GET /v1/logs` returns them behind the same token. Retention is bounded by
  the maintenance sweep.

## Phase 3 — 1.0

- [x] **One env path for local and hosted.** `applyEnv` copies Worker `vars`
  into the process environment on boot, so every `BRAIN_*` setting added above
  works on D1 as well as on the desktop.
- [x] **Version and docs.** `1.0.0` in `package.json` and `src/version.ts`;
  README documents the app caps, body/concurrency limits, request ids, hosted
  log, maintenance, Continue/Zed targets and the current suite counts.
- [x] **Release check.** `typecheck`, all tests, `build` and `build:worker`
  green; preview and production redeployed, published, and smoke-tested with
  `/health`, `/v1/models`, `/v1/usage` and an authenticated `/v1/logs`.

## Phase 4 — performance and release gate

- [x] **Hot path.** SQL operations per chat fell from 19 to 13: prepared
  statements are reused (bounded cache), keys are read once per request,
  provider limits and app policy are cached for five seconds, minute/day
  window writes are one statement, success/failure stats are one upsert, and
  idempotent key/stick refreshes are throttled. `test/bench.ts` fails the build
  above 13 operations per chat.
- [x] **Cold start.** Worker discovery and local warm-up start together behind
  the open port. `/health` and `/v1/models` answer immediately; inference waits
  through the ready gate only for its ladder. `test/startup.ts` spawns both runtimes
  with discovery delayed 1.5 s and asserts local `/health` < 1.5 s, first chat
  < 0.9 s, Worker cold `/health` < 0.6 s, and a successful first chat.
- [x] **Memory.** Statement, label, limit, sticky and key-touch caches are
  bounded; the 500-chat bench observed ~5–6 MB growth. The daemon is the
  compiled build: ~34 MB at boot, ~44 MB after 100 chats, ~53 MB after a
  50-way burst, against ~100 MB / ~111 MB for the same
  code under the Bun CLI. The CLI keeps its transpiler, bundler
  and installer resident; the binary does not contain them. `serve` names that
  difference when it runs under the CLI, and `test/startup.ts` gates the binary
  at ≤45 MB boot, ≤70 MB after 100 chats and after a 50-way burst, and ≤5 MB
  growth over 150 further chats — all with zero failed chats — and refuses a
  binary older than its sources. A schema version marker turns warm Worker
  boots into three statements instead of replaying ~20 DDL statements.
- [x] **`--no-warm` gate fix.** A daemon started with `--no-warm` still
  created per-alias gates and handed them to inference requests, but nothing
  ever resolved them: the first chat waited the full 12 s ready budget. The
  gates are now only supplied when a probe is actually running; the first chat
  answers in ~6 ms and the startup gate covers that path.
- [x] **D1 settlement tests.** `test/worker-settlement.ts` drives the real
  Worker handler over the D1 shim in two cold isolates. Failure (upstream 500):
  every reached attempt keeps its request slot in both windows and loses its
  token reservation; the app mirrors it. Release (upstream gate full): exactly
  two counter rows, both back to zero; the request that ran settles to the
  provider's count; no counter goes negative. The mock's upstream call counts
  are compared with the stored counters, and the slow request is asserted to
  still be in flight when the gate refuses the second, so "reached" and "never
  left" are proven rather than assumed.
- [x] **Release gate.** `bun run verify` runs typecheck, all 437 behavioural checks, real daemon stop/restart coverage, the query/latency/RSS bench (13
  ops, p95 ≤ 5 ms, ≤ 12 MB growth, 50-way p95 ≤ 100 ms), the build, the
  compiled-daemon startup/RSS check, the
  Worker build, and a bundle-size gate (`scripts/check-bundle.ts`).
- [x] **Shipped.** Deploy `-14` on preview and production, both published.
  Hosted cold `/health` returned 200 in 0.83–1.01 s on real D1; authenticated
  `/v1/models` and `/v1/usage` returned 200; a Gemini chat returned 200 in
  2.85 s.

## Phase 5 — schema, credentials and learned routing

- [x] **Versioned schema with a migration lease.** One isolate claims a
  60-second `meta` lease, replays idempotent DDL, runs guarded `alter table`
  migrations and commits DDL plus the version marker in one batch. `models`
  gains `caps/caps_at/quality/quality_at`; `stats` gains `ttfb_ms/n429/n401`;
  v2 also created the reporting-only `ledger` table and the new tables hold
  `tokens`, `idempotency` and `response_cache`; v3 drops the abandoned ledger.
  `test/migrations.ts` upgrades a real v1 database (rows preserved, defaults,
  new tables, lease released), proves a warm boot skips the batch, a current
  marker with a missing column is repaired, a concurrent boot waits, the same
  upgrade works through the D1-shaped driver, a populated v2 ledger drops in
  v3 on SQLite and D1 while keys/usage/events survive, a v3 marker with a
  leftover ledger repairs itself on both, and a newer schema is refused
  instead of downgraded.
- [x] **Per-client tokens.** `src/auth.ts` stores only a SHA-256 hash and a
  four-character hint, with a five-second resolve cache that revocation and
  rotation clear. `brain token add|list|rotate|revoke` and
  `brain point --client` share the label/token path; caps reuse `app_policy`,
  allowlists are enforced in chat, embeddings and `/v1/models`, and admin-only
  views are separated. Workers seed the same hashes from `BRAIN_TOKENS`.
- [x] **Capability-aware ladders.** `caps` from discovery
  (`context_length`, `supported_parameters`) or learned from a model-level 400
  veto a model only when the fact is known `false`/too small. Tools, JSON and
  context needs are computed from the canonical request; a 400 capability
  failure updates that one model instead of retiring the key.
- [x] **Headroom, TTFB and heartbeats.** `x-ratelimit-*` headers feed a
  ±250-point tie-break inside the ~2000-point tier score, a 429 zeroes it, and
  it expires after 60 s. First-frame time is capped by `BRAIN_TTFB_MS`, recorded
  as an EWMA in the same upsert as success (still 13 SQL ops/chat). The first
  frame is held for failover; after it, a `: ping` comment goes out every 15 s
  while a long generation is silent. `test/relay.ts` covers repeated comment
  frames, the Anthropic dialect, a 150 ms deadline against an upstream that
  commits headers and then says nothing, and a healthy stream that is left
  alone.
- [x] **Idempotency and exact cache.** Non-streaming chat accepts
  `Idempotency-Key` for a ten-minute journaled replay (in-flight `409`, errors
  retryable); `x-brain-cache: 1` opts into a five-minute exact-body cache with
  a 256 KB bound. Both are implemented once for all three dialects and tested
  with mock call counts.
- [x] **Operational views, without a shared ledger.** `GET /v1/stats` exposes
  per-key TTFB, 429/401 counts, EWMA and remaining headroom. The reporting-only
  ledger was removed in schema v3: it never reserved capacity across processes,
  so keeping it implied protection it did not provide. Each gateway enforces
  its own caps; run one gateway per pool or point every app at one gateway.
- [x] **Evaluation and custom providers.** `brain eval` measures four probes
  per model and stores a 0–100 score that only breaks ties inside a tier.
  `BRAIN_PROVIDERS` / `~/.brain/providers.json` register extra OpenAI-compatible
  providers, aliases and models without editing source; the Worker and CLI
  load the same registry.
- [x] **Requesty fallback and guided setup.** Requesty is a built-in free
  provider with an explicit free-model allowlist (`freeIds`), so its 600+ paid
  catalogue can never enter the ladder; the guard is applied at discovery and
  again at routing. `brain add --auto` opens each signup page, watches the
  clipboard for a new key, validates and seals it, and falls back to a paste;
  `--no-open` keeps the browser closed. It creates no account and generates no
  key, which `test/capacity.ts` still proves. `test/custom-provider.ts` adds the
  free-guard checks and `test/ops.ts` covers the clipboard shape check.
  `brain add <provider> --chat` sends one tiny chat before storing the key, so
  a key that only passes a public model list is caught; `test/mock.ts` serves
  such a key and `test/custom-provider.ts` proves it is refused.
- [x] **Ops and lifecycle.** `brain backup|restore`, `brain stop|restart`,
  `brain service install` (systemd/launchd/Task Scheduler), a dependency-free
  uptime checker and GitHub Actions verify/uptime workflows. `test/ops.ts`
  boots the real CLI on a custom port with a custom token, then exercises
  stop, a refused tokenless restart, a token-preserving restart, and stop
  again, plus the same flow with the custom token supplied through
  `BRAIN_TOKEN`. Wrong-token restarts are refused before the old daemon is
  killed, using a stored SHA-256 fingerprint. Records without a fingerprint
  fail closed; they must be stopped and served again rather than trusting a
  bearer that can read `/v1/models`.
- [x] **Audio and real token counting.** `/v1/audio/transcriptions` forwards
  multipart audio to a free transcription provider without changing the
  response; tests cover the 5xx and network-error cooldowns, that a cooled key
  is skipped, and that three 5xx responses open the breaker. `/v1/messages/count_tokens` asks Gemini's `countTokens` for
  the model that will answer and falls back to the local estimate elsewhere.
- [x] **Release gate.**   `typecheck`, 437 checks, bench (13 ops, p95 ≤ 5 ms, ≤ 12 MB), build, compiled-daemon startup/RSS, Worker build and bundle gate
  all pass; `bun run install:bin` puts the compiled binary (34 MB RSS at boot)
  on PATH.
