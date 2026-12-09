# brain

One local gateway for every app that wants a model. Point each tool at one base
URL with one token, and it stops mattering which provider, key or model you have
today.

```
app ──► 127.0.0.1:8787 ──► groq ──► gemini ──► openrouter ──► cloudflare ──► ...
              │
              └─ one token, three dialects, one model namespace
```

It speaks the OpenAI, Anthropic and Responses wire formats, so Cursor, Claude
Code, Codex, Aider, Continue, Open WebUI and anything else with a "custom base
URL" box work unchanged.

---

## The one honest correction

**More keys for the same provider adds no quota.** Gemini's free tier is limited
per Google Cloud project, not per key; Groq's is per account. Minting a second
key in the same project gives you a second key and zero extra requests. Google's
APIs Terms §2(d) also prohibit circumventing documented limits, and projects
have been restricted for it.

So the brain never farms accounts. It does the thing that actually works: it
runs **one pool across many providers**, each with its own independent free
tier, and it discovers, validates, rotates and replaces keys inside that pool.
Five free providers is roughly 5× the capacity of one, and every one of them is
a service you can sign up for legitimately.

---

## Quick start

```bash
bun install
bun run build            # dist/brain.exe — the daemon and the full CLI, one file

./dist/brain.exe add gemini   # scan / add / status / point / serve
./dist/brain.exe serve        # http://127.0.0.1:8787

bun link                 # optional: `brain` on PATH, for management commands
bun run install:bin      # or: copy the compiled binary onto PATH (no Bun CLI resident)
brain scan
brain status
```

The two entry points run the same code, but not in the same process. `bun link`
installs `bin/brain.ts`, which is TypeScript under the Bun CLI, and the CLI
keeps its transpiler, bundler and installer resident: **~100 MB RSS measured**.
The compiled build does not carry that code: **~34 MB at boot**, **~44 MB
after 100 chats**, first chat in ~5–8 ms. It is also a complete CLI, so putting
`dist/brain.exe` on PATH (instead of `bun link`) makes the `brain` command
itself the lean process. If you do start the daemon with `brain serve`, its
banner says the CLI is the difference and names the lean command.

Then, in another shell:

```bash
brain status             # pool health, budgets, aliases
brain doctor             # vault, keys and today's remaining capacity
brain point codefield    # write the gateway into an app
```

The daemon prints the base URLs:

| Dialect | Base URL |
| --- | --- |
| OpenAI-compatible | `http://127.0.0.1:8787/v1` |
| Anthropic | `http://127.0.0.1:8787` |
| Responses (Codex) | `http://127.0.0.1:8787/v1` |

The default token is `sk-brain-local`. Set `BRAIN_TOKEN` to change it.

```bash
curl http://127.0.0.1:8787/v1/chat/completions \
  -H "authorization: Bearer sk-brain-local" \
  -H "content-type: application/json" \
  -d '{"model":"brain/standard","messages":[{"role":"user","content":"hello"}]}'
```

---

## Models

Apps ask for an alias, never a provider model. The ladder decides who answers.

| Alias | Meaning |
| --- | --- |
| `brain/fast` | small, low-latency model |
| `brain/standard` | the balanced default |
| `brain/best` | strongest model in the pool |
| `brain/vision` | images required |
| `brain/embed` | embeddings |

Any other model name still works: `provider/model` pins a specific entry, a
known model id routes to the provider that has it, and anything unrecognised
(say a client hardcoding `gpt-4o`) falls back to `brain/standard`. A tool never
has to be reconfigured because a model was retired.

`POST /v1/audio/transcriptions` takes the OpenAI multipart shape and routes to
a provider that transcribes on a free tier (Groq Whisper by default;
`BRAIN_AUDIO_PROVIDER` changes it). The response is passed through, including
`response_format=text`.

A pin that cannot be honoured answers `400` instead of quietly using another
provider. Falling back there would hide a typo and defeat the reason you pinned
it in the first place.

`brain status` prints what each alias currently resolves to. It and `brain point`
use the address the running daemon recorded (`~/.brain/serve.json`), so a custom
`--port` is picked up instead of guessed. `brain point` writes the recorded
address only when `/health` proves a brain is answering there; `status` shows a
recorded-but-quiet one as not running. One daemon at a time — the last one
started owns the record.

---

## How a request is routed

1. **Resolve** the alias into concrete `(provider, model)` candidates. Known
   capability facts veto a model for a turn that needs tools, JSON or a context
   larger than the model reports; unknown means allowed. The order is tier,
   measured quality, provider preference and latency, with up to +250 points
   for a key whose rate-limit headers show the most headroom left.
2. **Pre-flight the budget.** Per-key minute/day request and token windows are
   checked against the database *before* calling anyone, so the gateway does not
   discover exhaustion by collecting 429s.
3. **Prefer a warm conversation.** The same chat keeps the same provider for ten
   minutes, which keeps prompt caches warm and behaviour stable.
4. **Fail over** on 401 (key marked invalid), 403 (10 min cooldown), 404 (model
   marked gone for 6 h), 429 (that model retired for 60 s, provider limits
   tightened ~20%), 5xx and timeouts. Both routes do this, chat and embeddings.
5. **Record** usage, latency (EWMA) and the sticky choice. Three consecutive
   failures open a 60 s circuit breaker for that key.

A 429 tightens that provider's window by 20% for **30 minutes**, never below a
quarter of its published free tier, and at most once every ten minutes, so a
burst of per-model quota errors cannot ratchet a healthy key down to the floor.
Learned limits expire, so one bad minute cannot permanently delete capacity
that came back an hour ago.

Streaming fails over only before the first byte, because once bytes are on the
wire there is nothing honest left to do. The peek happens before the response
starts, so a provider that dies immediately still hands off cleanly. After that,
an idle timer aborts a stream that stops producing chunks, so a stalled
connection ends with an error instead of hanging the client forever. A slow
provider gets `BRAIN_TTFB_MS` (45 s) to produce its first frame. The first
frame is deliberately held until a provider commits, because that is what makes
pre-byte failover honest; once it arrives, a long silent generation gets an SSE
`: ping` comment every 15 s so a proxy does not drop the connection. A model-level 400 that names a missing capability
is learned on that model instead of retiring the key.

One key is one attempt. A key that fails, is rate limited, is out of budget, or
has lost two models in a row is retired for the rest of that request, so a
degraded provider with many models cannot starve a healthy one.

A per-app ceiling stops one agent loop from burning a day of quota in ninety
seconds. Apps identify themselves with `x-brain-app` or a recognisable
User-Agent; see [Limits and isolation](#limits-and-isolation).

---

## Clients and retries

### Per-client tokens

One master token is convenient and impossible to scope. A client token is a
label with its own minute/day/token caps and an optional model allowlist:

```bash
brain token add laptop --rpm 30 --rpd 400 --tpd 300000 --models brain/fast,brain/standard
brain token list
brain token rotate laptop     # prints the new secret once
brain token revoke laptop
```

Only a SHA-256 hash is stored; the plaintext is shown at creation or rotation
and cannot be recovered. The label is the app key, so per-token caps use the
same atomic `app_policy` path as `x-brain-app` and are enforced before any
provider call. An allowlist is enforced in chat and embeddings and filters
`/v1/models`; an admin token can read `/v1/logs` and `/v1/stats`.
`brain point <app> --client <label>` mints (or rotates) a token for that
machine and writes it into the app config instead of the master token.

On Workers, seed the same hashes from the `BRAIN_TOKENS` secret:

```json
[{"label":"phone","token":"sk-brain-...","rpm":30,"models":["brain/fast"]}]
```

### Retries and the exact cache

A non-streaming chat may send `Idempotency-Key: <value>`. The first request runs
and its 200 JSON is journaled for ten minutes; a retry with the same key and
app replays that body with `x-brain-idempotent: replay` and spends no second
provider call. A retry that arrives while the first is still in flight gets
`409` and `Retry-After: 1`. Errors are not journaled, so a 429/503 remains
retryable. Streaming is excluded: there is no single body to replay.

`x-brain-cache: 1` opts into a five-minute exact-response cache keyed by token,
app and the full request body. It is off by default, ignores streams, and only
stores successful JSON below 256 KB. It is useful for repeated agent warm-up
prompts, not as a correctness layer; the request body includes tool results,
so a hit is the same turn.

### Operational views

`GET /v1/stats` (admin) adds per-key TTFB, 429/401 counts, EWMA latency and
remaining window headroom, aggregated by provider.

There is no shared cross-instance ledger or reservation. Each gateway process
enforces provider and app caps against its own database; two gateways pointed
at the same provider keys can each spend a key's window. Run one gateway per
pool, or point every app at one gateway. The hosted `GET /v1/usage` view is
still scoped to that single instance.

**Upgrading from v2:** the reporting-only ledger was removed. `brain ledger`,
`/v1/ledger` and the `BRAIN_LEDGER_URL` / `BRAIN_LEDGER_TOKEN` mirroring
variables no longer exist, and the first v3 boot drops any existing ledger
table and its rows. Scripts calling the old route will get 404; scripts calling
the old command will get an unknown-command error.

## Limits and isolation

The key windows protect each provider's quota. These settings protect the
process and the operator from a single app or a burst:

| Setting | Default | Effect |
| --- | --- | --- |
| `BRAIN_APP_RPM` | 240 | requests per app per minute (never below 1) |
| `BRAIN_APP_RPD` | 2000 | requests per app per day; `0` disables the day cap |
| `BRAIN_APP_TPD` | 1000000 | tokens per app per day; `0` disables the token cap |
| `BRAIN_MAX_BODY` | 12582912 | largest request body in bytes; larger gets `413` |
| `BRAIN_MAX_CONCURRENCY` | 24 | upstream calls in flight per process |
| `BRAIN_QUEUE_MS` | 1500 | how long a request waits for a free upstream slot |

The app label comes from `x-brain-app`, a client token's label, or the
User-Agent, so a client can pick a new label; this is a runaway-loop brake, not
a security boundary. The provider key windows below remain the hard cap on
upstream spend, and a per-client token is the scoped credential.

The app day is one `app_daily` row, reserved with the same conditional
`insert ... on conflict ... do update ... where` statement as the key windows.
The minute slot is reserved the same way before any provider call, and a failed
attempt keeps it, so ten concurrent calls against a 2/min cap admit exactly two.
The token estimate plus `max_tokens` must fit before the call, so the first
request of a fresh day cannot reserve past the cap and the limit holds across
concurrent requests and Worker isolates. A refusal is `429` with `Retry-After`
and names the ceiling (`daily requests 2000/2000` or `daily tokens ...`).

Body size is checked before JSON parsing, and a refused body spends no key or
app slot. Upstream concurrency is a per-process gate; a request that cannot get
a slot within `BRAIN_QUEUE_MS` gets `503` with `Retry-After` instead of piling
onto a struggling provider. Embeddings and chat share the gate.

---

## Providers

All free tiers, no card, no account automation. Limits below are the *starting*
budgets; the gateway lowers them when a provider pushes back.

| Provider | Add with | Free tier (approx.) | Notes |
| --- | --- | --- | --- |
| Groq | `brain add groq` | 28/min, 950/day | fastest tokens; open-weight models |
| Google AI Studio | `brain add gemini` | 12/min, ~380/day | best free vision + long context |
| OpenRouter | `brain add openrouter` | 18/min, 45/day | **only `:free` models**, enforced |
| Cloudflare Workers AI | `brain add cloudflare --account <id>` | 10k neurons/day | needs a token with Workers AI permission |
| NVIDIA NIM | `brain add nvidia` | ~35/min | large open models, rotating catalogue |
| Cerebras | `brain add cerebras` | trial credits | fastest inference; not a permanent floor |
| Mistral | `brain add mistral` | ~50/min | small, quick models |
| Requesty | `brain add requesty` | 20/min, 200/day | **free models only**, enforced by an allowlist; no card |
| OpenAI (BYO) | `brain add openai` | your own billing | **never** used by an alias; pin it explicitly with `openai/<model>` |

`brain add --auto` is the semi-automatic path: it opens the signup page for each
provider you are missing, watches the clipboard for a new key (Windows), then
validates and seals it. If it sees nothing, it waits for a paste. `--no-open`
keeps the browser closed. It never creates an account or generates a key —
providers forbid that, and a second key on one account adds no quota.

`brain add <provider> --chat` sends one tiny chat through the new key after
model discovery. A public `/models` endpoint can accept a wrong key; this check
catches that and refuses to store it. The probe uses the same chat-model filter
as discovery, so it never tests the key on a free image or audio model. A 429
or a network error is shown as a warning, not a refusal, because it says
nothing about the key.

`brain add --list` shows the same table with live signup links.
`brain add --remove <provider>` clears every key for that provider (or pass a
key id to remove just one).

Bring-your-own providers stay out of the alias ladders entirely. If you happen
to have an `OPENAI_API_KEY`, `brain scan` may store it, but `brain/standard`
will never fail over onto a provider that bills you. Only an explicit
`openai/<model>` request reaches it.

`codefield` is treated as a generic OpenAI-compatible app: there is no published
config format to write to, so `brain point codefield` prints the values and
`--write .env` drops them into a file. `brain point --help` lists every target.
The file writers back up what they replace, keep settings they do not own, and
`--undo` removes only the managed block:

| Target | What it writes |
| --- | --- |
| `claude-code` | `~/.claude/settings.json` |
| `codex` | `~/.codex/config.toml` |
| `continue` | `~/.continue/config.yaml` (chat, edit, apply) |
| `zed` | platform `settings.json` (`language_models.openai_compatible.brain`) |
| `aider` | `~/.aider.conf.yml` |
| `env` | shell profile exports |
| `cursor`, `vscode` | manual: Cursor's Models screen, Cline/Roo settings |

Zed reads its key from `BRAIN_API_KEY`; `brain point zed` prints the export line.
`--dry-run` shows any target's result without writing.

### When everything is spent

The pool has no local fallback (by choice: online only, `$0`). When every window
is closed the gateway returns `503` with a real explanation — which provider is
cooling, for how long, and which free provider to add — plus a `Retry-After`
header so clients back off instead of hammering. A request that arrives with two
slots left admits exactly two, even if ten arrive at once.

### Capacity and the cap

`brain doctor` proves the local or hosted pool in one shot: it opens the store,
unseals every key, prints requests and tokens left today per provider, and exits
non-zero if the standard alias cannot be served. `--json` is for scripts;
`--url` and `--token` add a hosted health, 401, authenticated model list and
remote `/v1/usage` headroom check; that gate fails closed when remote requests,
tokens, or the standard alias run out. On such a check the local pool is a
warning, so a clean CI machine can gate on the host. `brain status` prints the same local headroom
in one line. Hosted deployments serve that view at `GET /v1/usage` (same token,
no key material).

The budget is reserved **before** the upstream call, not checked and written
after it. The check and the increment are one conditional SQL statement
(`insert ... on conflict ... do update ... where req + 1 <= limit`), shared by
SQLite and D1, so concurrent requests and separate Worker isolates cannot spend
the same slot twice. The reservation covers the prompt estimate plus the
request's declared `max_tokens`, then the provider's actual count replaces it
after the response; a failed upstream attempt keeps its request slot and
refunds only the unused token reservation, because the provider may have
counted it. The one internal retry (a 400 on our optional fields, resent as a
minimal body) reserves a second request slot before it runs, so two provider
calls can never hide behind one counted request; with no free slot the retry
is dropped, and it is skipped entirely when the smaller body would be
identical or the model cannot chat. The suite proves the boundary with six
parallel calls against two remaining slots (exactly two `200`s,
four refusals, usage stops at the cap), a near-full token window that refuses
before the call, a day rollover, a minute rollover, and a failed minute that
leaves no day reservation behind. Warm-up uses the same reservation primitive,
so a boot probe and a real request cannot spend the same slot either.

### Why there is no automated signup or key generation

No code here creates an account, walks a signup, or mints a key. The signup URLs
in the provider catalogue are text for a human and are never fetched;
`test/capacity.ts` scans the source to prove that.

That is deliberate, and it is the only honest position:

- Free quota is per account or project, not per key. A second key from the same
  Google project adds zero requests.
- Automated signup needs phone and CAPTCHA solving, and providers prohibit it.
  Google's APIs Terms §2(d) forbid circumventing documented limits.
- Generated keys therefore cannot make usage infinite. No software can.

What is guaranteed, and tested, is what software can guarantee: every key's
request cap is enforced atomically, and every admitted attempt (including a
failed one) keeps its request slot, so the local count is a conservative upper
bound on provider calls; token spend is reserved through the request's
`max_tokens` and reconciled to the provider's report, so a request is refused
before it would cross the token window; each provider has
an independent window, so a spent provider does not stop the pool; a rejected
key is retired and the next one is tried; a fully spent pool refuses immediately
with `Retry-After` instead of faking an answer; and the next minute or day
reopens without a restart. A provider that ignores `max_tokens` can still report
more tokens than reserved, which is why the wording is about reservation and
reconciliation rather than infinite capacity. More headroom comes from adding
providers (links in `brain add --list`), not from farming accounts on one.

---

## Performance and cold start

Measured on the reference Windows machine. The SQL, latency, first-chat and
compiled-binary memory rows are gates in `bun run verify` (loaded = 100
sequential chats, a 50-way burst, then 300 chats in total). The `brain serve`
(Bun CLI) row is one measurement for comparison, not a gate — the gate measures
the shipped binary.

| | |
| --- | --- |
| SQL operations per chat | **13** (was 19 before the 1.0 performance pass) |
| Local p50 / p95, in-process mock upstream | **~0.35–0.40 / 0.6–0.9 ms** (host load dependent) |
| First local chat while discovery is delayed 1.5 s | **~5 ms** after `/health` |
| Worker cold `/health` while discovery is delayed 1.5 s | **~35–55 ms** |
| Hosted cold `/health` after deploy (D1 + network) | **~0.8–1.0 s** |
| First local chat with `--no-warm` | **~6 ms** (before the fix: the full 12 s ready budget) |
| Resident memory, `dist/brain.exe serve` | **~34 MB** at boot; **~44 MB** after 100 chats; **~53 MB** after a 50-way burst; ≤5 MB further growth after the burst and ≤15 MB from 100 to 300 chats (gates: ≤45 MB boot, ≤70 MB loaded) |
| Resident memory, `brain serve` (Bun CLI) | **~100 MB** at boot, **~111 MB** under the same load — the CLI, not the gateway |
| Resident growth over 500 chats | **~5–6 MB** (bench gate: ≤12 MB) |
| Worker bundle | **~134 KB** minified |

The daemon rows are the compiled binary against a local mock, reading the
process working set. The split is the runtime, not the router — the Bun CLI
keeps ~70 MB of transpiler and installer code mapped that a compiled build
never contains. `test/startup.ts` therefore gates the **binary**: boot RSS
≤45 MB, ≤70 MB after 100 chats and after a 50-way burst, at most 5 MB more
after 150 further chats, all with zero failed chats. It also refuses a binary
older than its sources; `verify` builds before it runs.

What changed:

- The shipped daemon is the compiled build. `brain serve` under the Bun CLI
  still works for development, but says in its banner that the CLI is the
  ~70 MB difference and names the lean command.
- `--no-warm` no longer hands out alias gates that nothing will resolve. A
  fresh `--no-warm` daemon answered its first chat after 12 s (the ready
  budget); it now answers in ~6 ms, and the startup gate covers that path.
- Prepared SQL statements are cached (bounded, 128 entries) instead of reparsed
  on every operation.
- One `listKeys` read feeds both the ladder and the candidate walk. Provider
  limits and app policy are cached for five seconds, with a write-through
  update after a 429 correction.
- Minute and day window updates are one statement; success and failure stats
  are one upsert each. Idempotent `last_ok_at` and sticky refreshes are
  throttled to 30 seconds.
- Worker discovery and local warm-up run behind the open port and start at
  the same time. `/health` and `/v1/models` never wait; the first inference
  waits through the ready gate only for the ladder it needs.
- Client-chosen app labels and conversation hashes use bounded caches, so a
  flood cannot grow memory without limit.

The p50/p95 figures are the routing and storage path against a local mock, not
a provider's network latency. Provider time still dominates real requests.

---

## Keys

- Windows: sealed with **DPAPI** in `CurrentUser` scope. The blob cannot be
  moved to another machine or read by another Windows account.
- macOS/Linux: AES-256-GCM with a `0600` master key in `~/.brain/master.key`.
- Cloudflare: keys come from Worker secrets (`BRAIN_KEYS`), never from disk.
- Only the last four characters are ever printed or stored in the clear.
- `brain scan` reads the environment and `.env` files in the current directory.
  It does not crawl your home folder.
- A secret that cannot be decrypted marks that one key invalid and everything
  else keeps working. A copied database or a key sealed under another Windows
  account never prevents the gateway from starting.

---

## Production

The same router runs on Cloudflare Workers with D1 for state. `src/worker.ts`
shares every route, converter and routing rule with the local binary; only the
storage and secret layers differ.

```bash
bun x wrangler d1 create brain
# put the returned database_id into wrangler.jsonc

bun x wrangler secret put BRAIN_TOKEN     # 32+ random characters
bun x wrangler secret put BRAIN_KEYS      # [{"provider":"gemini","key":"..."}]
bun x wrangler deploy
```

The Worker creates and upgrades its tables on first boot. Schema changes are
versioned: a 60-second `meta` lease makes one isolate the migrator, guarded
`alter table` statements are replayed idempotently, and the DDL plus the new
version marker commit in one batch. A v1/v2 database upgrades in place with its
keys, usage and logs intact; v3 intentionally discards the old reporting-only
ledger table and its rows. An older binary refuses a newer schema instead of
corrupting it. `test/migrations.ts` covers that upgrade over SQLite and a
D1-shaped driver, the v2-to-v3 ledger drop, a v3 marker with a leftover ledger,
a warm boot, a concurrent boot, a missing-column repair and the future-schema
refusal, so an empty or existing D1 needs no manual migration step.

Then point an app at it without touching that app's code:

```bash
brain point claude-code --url https://brain-gateway.<account>.workers.dev --token <token>
brain point codefield   --url https://brain-gateway.<account>.workers.dev --token <token>
```

The Worker refuses to boot with a missing, default, or short `BRAIN_TOKEN`.
That is deliberate: a public gateway with `sk-brain-local` is just an open API
key for your quota.

`wrangler.jsonc` ships with a placeholder D1 id so a deploy fails loudly instead
of silently writing to the wrong database.

The Worker has no `brain add`, so it discovers models itself on boot when a
provider's list is older than six hours. That is what gives an OpenRouter-only
deployment a working pool instead of an empty one.

Discovery is bounded: providers are queried in parallel, each upstream call is
capped by the remaining budget (two seconds at boot), and a list that arrives
is always written in full. One slow provider can neither delay the others nor
hold a cold start open. A provider that misses the window is retried once in
the background after the first response (five seconds), so a slow first call
costs latency, not the provider, and a provider that is still pending is retried
at most once a minute rather than on every request. A provider that answered is
remembered even when the answer was an empty or unusable list (a chat-only
mirror with no `/models`, or an all-paid catalogue); only a failed or cut call
leaves it stale for a retry. A revoked key does not hide a working one:
discovery gives each key a slice of the budget, marks a 401 as invalid, cools a
403 down, and moves to the next key, the same rules the router follows.

When a provider's list includes capability metadata (OpenRouter's
`context_length` and `supported_parameters`, Groq's `context_window`), it is
stored with the model and used by routing. A capability learned from a
model-level 400 is merged into the same record and expires with a normal
refresh; discovery never overwrites a measured quality score.

Discovery also keeps the pool honest. Gemini lists ids as `models/gemini-...`
(the prefix is stripped) and ships image, speech, live/omni and research agents
next to chat models (those are dropped, because they answer chat with a 4xx).
A model the provider no longer lists is marked gone, and so is one that answers
chat with a capability error ("This model only supports Interactions API"), so
neither is tried ahead of a live model. A 429 retires that one model for a minute rather than
benching the key, which is how Gemini reports quota; the key's other models
stay usable, and the learned limits still throttle the key itself. Re-adding a
key refreshes its list without resurrecting a model that already refused chat.

A catalogue is still not a promise. Google lists models it answers 404 or 400
for on the chat route, and without a probe the first real request pays for
finding that out. So `brain serve` opens the port first and proves the head of
every alias **behind it**: an inference call waits for the ladder it will use
(bounded at twelve seconds, all calls for one alias sharing a wait), while
`/health` and the banner answer immediately. Up to
three candidates per alias, eight 16-token calls in
total (an image goes through the vision alias), the model retired when the
provider says it cannot serve, a 429 or "high demand" 503 benched for a minute
so the next candidate heads the ladder, and every probe counted against the
same minute/day windows the router checks — one request is always left for
the user. A fresh boot is what re-proves a head after a bench expires. A few
hundred tokens and up to about fifteen seconds on a slow free tier;
`--no-warm` turns it off. The wait itself is capped by
`BRAIN_WARM_WAIT_MS` (default 12000; `0` lets early requests go at once).

To point a deployment at an OpenAI-compatible mirror or proxy, set a var named
`BRAIN_BASE_<PROVIDER>` (for example `BRAIN_BASE_GROQ=https://my-proxy/v1`).
The same variable works locally as an environment variable, which is how the
tests reach the fake upstream.

The same settings reach the Worker. Its `vars` are copied into the process
environment on boot, so `BRAIN_APP_RPD`, `BRAIN_APP_TPD`, `BRAIN_MAX_BODY`,
`BRAIN_MAX_CONCURRENCY`, `BRAIN_QUEUE_MS` and `BRAIN_DEBUG` behave identically
locally and hosted.

Every `/v1` response carries `x-brain-request-id`, refusals and 401s included,
so a client can quote one id in a bug report. With `BRAIN_DEBUG=1` the gateway
records which candidate it tried and how each attempt ended; `GET /v1/logs`
returns those entries for the same token. A cold boot also prunes expired
state, at most once every six hours across isolates, so a long-lived deployment
does not grow without bound.

### Hosted deployments

Both environments run on Freebuff Sites (Cloudflare Workers + D1), each with
its own database and its own `BRAIN_TOKEN`, sharing `BRAIN_KEYS`:

| | URL | token file |
| --- | --- | --- |
| production | `https://brain-gateway-ub4yli.freebuff.site` | `.sites/brain-token-production.txt` |
| preview | `https://brain-gateway-ub4yli-preview.freebuff.site` | `.sites/brain-token.txt` |

Both were verified from this machine: `/health` 200, `/v1/models` 401 without
the token and 200 with it, and a real Gemini chat answering through the
deployed Worker and D1. Repeat that check with the smoke command; it spends no
provider quota unless `--chat` is passed:

```bash
bun run smoke https://brain-gateway-ub4yli.freebuff.site .sites/brain-token-production.txt --chat
```

Changing `BRAIN_KEYS` is a rotation, not an append: keys the new list no longer
contains are removed from D1 on the next cold boot. An empty or malformed list
is ignored rather than emptying the pool.

`bun run build:worker` produces the exact artifact that gets uploaded:
`dist/site/index.js` (minified ESM, no Node builtins) and
`dist/site/deploy.json`.

That path is in the automated suite, not a one-off. `bun test/worker.ts`
builds the deploy bundle, boots it in workerd through `wrangler dev` with a
local D1, and checks health, auth, chat, streaming and the Anthropic dialect
on the real runtime. `bun test/worker-e2e.ts` drives `src/worker.ts` with a
D1-shaped store over `bun:sqlite`: token guard, `BRAIN_KEYS` seeding, usage
writes, and a cold second process that serves from D1 with no `BRAIN_KEYS` at
all. The first run downloads wrangler and workerd through `bun x` (network
once); after that both are offline.

---

## Security notes

- Every `/v1` route requires the token. `/health` is deliberately public and
  leaks nothing but a version and uptime.
- CORS defaults to `*` because auth is a header and there are no cookies; no
  credential is ambient. `BRAIN_CORS_ORIGINS` narrows it to a comma-separated
  allowlist when the gateway is used from browser apps.
- `?api_key=` is accepted for clients that cannot set headers. It lands in URL
  logs, so prefer `Authorization` or `x-api-key`.
- `serve --host 0.0.0.0` refuses to start with the default token.
- Failover never silently downgrades to a paid provider: OpenRouter is filtered
  to `:free` models, and BYO providers are excluded from every alias ladder.
- `brain point --undo` removes only the managed block, so edits you made to that
  file after pointing it at the brain are kept.

---

## What it deliberately does not do

- Create accounts or farm extra free tiers (§2(d) risk, and it adds no quota).
- Fall back to a local model. Online pools only, by choice.
- Move a streaming response mid-flight after bytes have been sent.
- Route an alias onto a bring-your-own, billable provider.
- Hide exhaustion behind a fake success.

---

## Development

```bash
bun run typecheck      # tsc, strict
bun run test           # 441 checks: migrations, local, replay, features, daemon ops, Worker, settlement, workerd, capacity
bun test/migrations.ts # 30 checks: v1 upgrade over SQLite and D1, v2/v3 ledger drop and repair on both, row preservation, lease, warm boot, future schema
bun test/e2e.ts        # 125 local checks against a fake upstream
bun test/relay.ts      # 19 checks: heartbeat, first-frame deadline, mid-stream errors, SSE fuzz
bun test/features.ts   # 62 checks: tokens, idempotency, cache, caps, headroom, audio failures, stats, eval
bun test/ops.ts        # 45 checks: real stop/restart with custom port + token
bun test/custom-provider.ts # 21 checks: custom provider file, alias, chat, free guard, opt-in chat check, free-only probe, chat-only probe
bun test/worker-e2e.ts # 21 Worker checks over a D1-shaped store
bun test/worker-settlement.ts # 22 checks: exact failure/release settlement over D1
bun test/worker.ts     # 12 checks: deploy bundle in workerd + local D1
bun test/capacity.ts   # 84 checks: caps, concurrency, windows, schema, doctor
bun run bench          # 13 SQL ops/chat, p95<=5ms, 12MB growth, 50-way p95<=100ms
bun run startup        # compiled-daemon health/chat/RSS (incl. --no-warm) + Worker cold start
bun run verify         # typecheck + tests + bench + build + startup + worker build + bundle gate
bun run build          # dist/brain.exe, single file
bun run install:bin    # copy the binary onto PATH (user-local, no sudo)
bun run build:worker   # dist/site/index.js + deploy.json
bun test/mock-server.ts  # fake upstream on :9911 for manual poking
```

The suites run entirely against `test/mock.ts`: three dialects in both
streaming and non-streaming modes, tool calls, embeddings, budgets, 429
failover, cooldown skipping, total exhaustion, the CLI (`add`, `status`,
`point`, `--undo`), and the Worker path both as a handler over D1-shaped
storage and as a bundle in workerd. The capacity suite additionally proves
atomic caps under concurrency, window rollover, doctor's local and remote
checks, and that signup links are never fetched. The settlement suite counts
what the mock actually received and compares it with the D1 counters: a failed
attempt keeps its request slot and loses its token reservation, a released one
(never left the gateway) gets both back, and no counter can go negative. They never touch your real
`~/.brain` or a real provider.

Runtime, memory, bundle size and test counts are measured once in
[Performance and cold start](#performance-and-cold-start). The Worker path runs
in workerd with a local D1-shaped store as part of the suite.

```
bin/brain.ts          CLI entry
src/app.ts            Hono routes, auth, CORS, replay/cache wrapper
src/auth.ts           master + per-client tokens, hashing, allowlists
src/router/           ladder, budgets, gate, attempts, headroom, replay, audio, count
src/relay/            canonical types + OpenAI/Anthropic/Responses translation
src/providers/        catalogue, key scanning, model discovery, custom providers
src/store/            versioned schema and migrations, SQLite and D1 implementations
src/commands/         CLI: serve, add, token, eval, backup, service, stop
src/crypto/           DPAPI / AES sealing
src/worker.ts         Cloudflare Workers entry
```

---

## License

Private. Do not deploy a copy with someone else's keys in it.
