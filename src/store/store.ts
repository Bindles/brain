import type { BatchOp, BrainDb, Params } from "./db"

export const SCHEMA = `
create table if not exists keys (
  id text primary key,
  provider text not null,
  label text not null default '',
  secret text not null,
  hint text not null default '',
  fingerprint text not null,
  status text not null default 'active',
  created_at integer not null,
  last_ok_at integer not null default 0,
  last_error text,
  cooldown_until integer not null default 0,
  unique (provider, fingerprint)
);
create index if not exists keys_by_provider on keys(provider, status);

create table if not exists providers (
  id text primary key,
  base_url text,
  account text,
  rpm integer,
  rpd integer,
  tpd integer,
  models_at integer not null default 0,
  limits_at integer not null default 0,
  note text
);

create table if not exists models (
  provider text not null,
  id text not null,
  tier text not null default 'mid',
  vision integer not null default 0,
  embed integer not null default 0,
  caps text not null default '',
  caps_at integer not null default 0,
  quality real not null default 0,
  quality_at integer not null default 0,
  seen_at integer not null,
  gone_until integer not null default 0,
  primary key (provider, id)
);

create table if not exists usage (
  key_id text not null,
  win text not null,
  bucket integer not null,
  req integer not null default 0,
  tok integer not null default 0,
  primary key (key_id, win, bucket)
);

create table if not exists stats (
  key_id text primary key,
  ok integer not null default 0,
  fail integer not null default 0,
  ewma_ms real not null default 0,
  last_ms real not null default 0,
  streak integer not null default 0,
  open_until integer not null default 0,
  ttfb_ms real not null default 0,
  n429 integer not null default 0,
  n401 integer not null default 0
);

create table if not exists app_usage (
  app text not null,
  bucket integer not null,
  req integer not null default 0,
  tok integer not null default 0,
  primary key (app, bucket)
);

create table if not exists app_policy (
  app text primary key,
  rpm integer,
  rpd integer,
  tpd integer
);

create table if not exists app_daily (
  app text primary key,
  day integer not null,
  req integer not null default 0,
  tok integer not null default 0
);

create table if not exists meta (
  k text primary key,
  v text not null
);

create table if not exists sticks (
  hash text primary key,
  provider text not null,
  model text not null,
  at integer not null
);

create table if not exists events (
  id integer primary key autoincrement,
  at integer not null,
  level text not null,
  msg text not null,
  data text
);

create table if not exists tokens (
  id text primary key,
  label text not null,
  hash text not null unique,
  hint text not null default '',
  rpm integer,
  rpd integer,
  tpd integer,
  models text not null default '',
  admin integer not null default 0,
  created_at integer not null,
  last_used_at integer not null default 0,
  revoked_at integer not null default 0
);
create index if not exists tokens_by_hash on tokens(hash);

create table if not exists idempotency (
  key text primary key,
  status text not null,
  body text,
  code integer not null default 0,
  at integer not null,
  expires_at integer not null
);

create table if not exists response_cache (
  key text primary key,
  body text not null,
  at integer not null,
  expires_at integer not null
);

`

export type Reservation = { keyId: string; minute: number; day: number; estimate: number }

export type ReserveResult = { ok: true; lease: Reservation } | { ok: false; reason: string; retryAt: number }

export type AppReservation = { app: string; day: number; estimate: number }

export type AppReserveResult = { ok: true; lease: AppReservation } | { ok: false; reason: string; retryAt: number }

export type KeyRow = {
  id: string
  provider: string
  label: string
  secret: string
  hint: string
  fingerprint: string
  status: "active" | "invalid" | "paused"
  created_at: number
  last_ok_at: number
  last_error: string | null
  cooldown_until: number
}

export type ModelRow = {
  provider: string
  id: string
  tier: "small" | "mid" | "large"
  vision: number
  embed: number
  /** JSON: `{tools?: boolean, json?: boolean, context?: number}`. Empty = unknown. */
  caps: string
  caps_at: number
  /** 0..100 from `brain eval`; 0 means unmeasured. */
  quality: number
  quality_at: number
  seen_at: number
  gone_until: number
}

export type TokenRow = {
  id: string
  label: string
  hash: string
  hint: string
  rpm: number | null
  rpd: number | null
  tpd: number | null
  /** Comma-separated allowlist. Empty = every model the pool can serve. */
  models: string
  admin: number
  created_at: number
  last_used_at: number
  revoked_at: number
}

export type StatRow = {
  key_id: string
  ok: number
  fail: number
  ewma_ms: number
  last_ms: number
  streak: number
  open_until: number
  ttfb_ms: number
  n429: number
  n401: number
}

export type Limits = { rpm: number; rpd: number; tpd: number; tpm?: number }

/**
 * Bump when SCHEMA changes so existing databases replay the idempotent DDL.
 * Any non-idempotent change (ALTER TABLE and friends) must be added to
 * MIGRATIONS below: replaying CREATE IF NOT EXISTS alone will not add a column.
 */
export const SCHEMA_VERSION = 3

/** A matching version marker is trusted only when every schema table exists. */
const REQUIRED_TABLES = Array.from(SCHEMA.matchAll(/create table if not exists\s+([a-z_]+)/g), (match) => match[1])

export const DAY = 86_400_000
export const MINUTE = 60_000
/** A learned limit is a fact about this minute, not a permanent downgrade. */
export const LEARNED_LIMIT_TTL = 30 * MINUTE
/** How often one provider's limits may be tightened; stops a burst of 429s flooring it. */
const TIGHTEN_INTERVAL = 10 * MINUTE
/** A migration lease is short: a crashed isolate must not block the next boot. */
const MIGRATION_LEASE_MS = 60_000

export function minuteBucket(now = Date.now()): number {
  return Math.floor(now / MINUTE)
}
export function dayBucket(now = Date.now()): number {
  return Math.floor(now / DAY)
}

type ColumnAdd = { table: string; column: string; ddl: string }

/**
 * v2 adds capability/quality metadata, per-client tokens, idempotency and an
 * exact-response cache. v3 removes the abandoned reporting-only ledger table.
 * Every ALTER is guarded by `pragma table_info`, so a retried migration is
 * safe; the marker and the DDL land in one batch.
 */
type Migration = { version: number; columns: ColumnAdd[]; drops?: string[]; absent?: string[] }

const MIGRATIONS: Migration[] = [
  {
    version: 2,
    columns: [
      { table: "models", column: "caps", ddl: "alter table models add column caps text not null default ''" },
      { table: "models", column: "caps_at", ddl: "alter table models add column caps_at integer not null default 0" },
      { table: "models", column: "quality", ddl: "alter table models add column quality real not null default 0" },
      { table: "models", column: "quality_at", ddl: "alter table models add column quality_at integer not null default 0" },
      { table: "stats", column: "ttfb_ms", ddl: "alter table stats add column ttfb_ms real not null default 0" },
      { table: "stats", column: "n429", ddl: "alter table stats add column n429 integer not null default 0" },
      { table: "stats", column: "n401", ddl: "alter table stats add column n401 integer not null default 0" },
    ],
  },
  {
    version: 3,
    columns: [],
    drops: ["drop table if exists ledger"],
    absent: ["ledger"],
  },
]

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

/**
 * All domain reads/writes. No provider knowledge, no HTTP: this file is the
 * single place that knows SQL, which is what keeps SQLite and D1 in sync.
 */
export class Store {
  // Limits and app policy change rarely, while every request reads them. A
  // short TTL removes a round trip without making a 429 correction invisible
  // for long; writes through this instance refresh the entry immediately.
  private readonly limitsCache = new Map<string, { limits: Limits; at: number }>()
  private readonly policyCache = new Map<string, { value: { rpm: number | null; rpd: number | null; tpd: number | null } | null; at: number }>()
  // Idempotent display refreshes do not need a write per request.
  private readonly touched = new Map<string, number>()
  private readonly tokenTouched = new Map<string, number>()
  private readonly stickCache = new Map<string, { provider: string; model: string; at: number }>()
  private static readonly CACHE_TTL = 5_000
  private static readonly TOUCH_TTL = 30_000
  private static readonly STICK_REFRESH = 30_000
  private static readonly LIMITS_CACHE_MAX = 256

  constructor(private db: BrainDb) {}

  async init(): Promise<void> {
    // D1's exec() is line-oriented and chokes on a multi-line CREATE TABLE,
    // so the schema is applied statement by statement. Same behaviour on both
    // engines, and idempotent because every statement is `if not exists`.
    //
    // A Worker isolate boots cold repeatedly against the same database. Replaying
    // ~30 DDL statements on every boot is a real D1 cost, so a version marker
    // turns a warm boot into three statements (ensure meta, read version, list
    // tables). A missing or older marker replays the idempotent schema and runs
    // the guarded migrations once.
    await this.db.run("create table if not exists meta (k text primary key, v text not null)")
    const current = await this.db.get<{ v: string }>("select v from meta where k = 'schema'", [])
    let version = Number(current?.v ?? 0)
    if (version === SCHEMA_VERSION) {
      // A marker can survive a partially restored database. Verify tables and
      // the columns migrations add; if anything is missing, re-run the guarded
      // repair instead of booting into a database that fails on first write.
      if (await this.schemaPresent()) return
      version = 0
    }
    if (Number.isFinite(version) && version > SCHEMA_VERSION) {
      throw new Error(`database schema ${version} is newer than this build (${SCHEMA_VERSION}); upgrade brain`)
    }

    // A destructive migration deserves a runtime notice, not just a README
    // sentence. Only tables named by a migration that still exists are warned.
    const removed = MIGRATIONS.filter((migration) => migration.version > version).flatMap((migration) => migration.absent ?? [])
    if (removed.length) {
      const existing = await this.db.all<{ name: string }>("select name from sqlite_master where type = 'table'", [])
      const present = removed.filter((name) => existing.some((table) => table.name === name))
      if (present.length) console.warn(`brain: schema v${SCHEMA_VERSION} removes ${present.join(", ")}; existing rows are discarded`)
    }

    // Two cold isolates can wake together. One takes the lease; the other
    // waits for its version marker instead of racing non-idempotent ALTERs.
    const lease = String(Date.now() + MIGRATION_LEASE_MS)
    const claimed = await this.claimMigration(lease)
    if (!claimed) {
      for (let i = 0; i < 24; i++) {
        await sleep(250)
        const row = await this.db.get<{ v: string }>("select v from meta where k = 'schema'", [])
        if (Number(row?.v) === SCHEMA_VERSION && (await this.schemaPresent())) return
      }
      throw new Error("schema migration is already running in another process; retry in a moment")
    }

    try {
      await this.applySchema()
      for (const migration of MIGRATIONS.sort((a, b) => a.version - b.version)) {
        if (migration.version <= version) continue
        await this.runMigration(migration)
      }
      const after = await this.db.get<{ v: string }>("select v from meta where k = 'schema'", [])
      if (Number(after?.v) !== SCHEMA_VERSION) await this.writeVersion()
    } finally {
      await this.db
        .run("delete from meta where k = 'migrate_lease' and v = ?", [lease])
        .catch(() => 0)
    }
  }

  /**
   * One sqlite_master read proves the tables and the columns every migration
   * adds. This keeps the warm boot at three statements while still refusing a
   * marker whose schema was partially restored; `pragma table_info` would cost
   * one round trip per column on every cold start.
   */
  private async schemaPresent(): Promise<boolean> {
    const rows = await this.db.all<{ name: string; sql: string | null }>(
      "select name, sql from sqlite_master where type = 'table'",
      [],
    )
    const byName = new Map(rows.map((row) => [row.name, row.sql ?? ""]))
    if (!REQUIRED_TABLES.every((name) => byName.has(name))) return false
    for (const migration of MIGRATIONS) {
      // Removed tables are part of the migration contract, not a special case
      // in the validator: a stale restore must replay the drop.
      if ((migration.absent ?? []).some((name) => byName.has(name))) return false
      for (const change of migration.columns) {
        const ddl = byName.get(change.table) ?? ""
        if (!new RegExp(`\\b${change.column}\\b`).test(ddl)) return false
      }
    }
    return true
  }

  /** One conditional upsert; a lost race changes zero rows. */
  private async claimMigration(lease: string): Promise<boolean> {
    const changed = await this.db.run(
      `insert into meta (k, v) values ('migrate_lease', ?)
       on conflict(k) do update set v = excluded.v
       where cast(meta.v as integer) < ?`,
      [lease, Date.now()],
    )
    return changed > 0
  }

  private async applySchema(): Promise<void> {
    const statements = SCHEMA.split(";")
      .map((s) => s.trim())
      .filter(Boolean)
    for (const statement of statements) await this.db.run(statement)
  }

  private async hasColumn(table: string, column: string): Promise<boolean> {
    const rows = await this.db.all<{ name: string }>(`pragma table_info(${table})`, [])
    return rows.some((row) => row.name === column)
  }

  private async runMigration(migration: Migration): Promise<void> {
    const ops: BatchOp[] = []
    for (const change of migration.columns) {
      if (!(await this.hasColumn(change.table, change.column))) ops.push({ sql: change.ddl })
    }
    for (const sql of migration.drops ?? []) ops.push({ sql })
    ops.push({
      sql: "insert into meta (k, v) values ('schema', ?) on conflict(k) do update set v = excluded.v",
      params: [String(migration.version)],
    })
    // The guard reads happen before the batch; the ALTERs and the marker commit
    // together, so a crash leaves the old marker and a retry re-checks.
    await this.db.batch(ops)
  }

  private async writeVersion(): Promise<void> {
    await this.db.run("insert into meta (k, v) values ('schema', ?) on conflict(k) do update set v = excluded.v", [
      String(SCHEMA_VERSION),
    ])
  }

  // ---------------------------------------------------------------- keys

  async listKeys(provider?: string): Promise<KeyRow[]> {
    if (provider) {
      return this.db.all<KeyRow>("select * from keys where provider = ? order by created_at", [provider])
    }
    return this.db.all<KeyRow>("select * from keys order by provider, created_at")
  }

  async getKey(id: string): Promise<KeyRow | null> {
    return this.db.get<KeyRow>("select * from keys where id = ?", [id])
  }

  async findKey(provider: string, fingerprint: string): Promise<KeyRow | null> {
    return this.db.get<KeyRow>("select * from keys where provider = ? and fingerprint = ?", [provider, fingerprint])
  }

  async getKeyByFingerprint(fingerprint: string): Promise<KeyRow | null> {
    return this.db.get<KeyRow>("select * from keys where fingerprint = ?", [fingerprint])
  }

  async insertKey(row: KeyRow): Promise<void> {
    await this.db.run(
      `insert into keys (id, provider, label, secret, hint, fingerprint, status, created_at, last_ok_at, last_error, cooldown_until)
       values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [row.id, row.provider, row.label, row.secret, row.hint, row.fingerprint, row.status, row.created_at, row.last_ok_at, row.last_error, row.cooldown_until],
    )
  }

  /**
   * Worker seeding: two isolates can boot at the same second from the same
   * `BRAIN_KEYS`, so losing the insert race is normal, not an error.
   */
  async ensureKey(row: KeyRow): Promise<void> {
    await this.db.run(
      `insert or ignore into keys (id, provider, label, secret, hint, fingerprint, status, created_at, last_ok_at, last_error, cooldown_until)
       values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [row.id, row.provider, row.label, row.secret, row.hint, row.fingerprint, row.status, row.created_at, row.last_ok_at, row.last_error, row.cooldown_until],
    )
  }

  async removeKey(id: string): Promise<void> {
    this.touched.delete(id)
    await this.db.run("delete from keys where id = ?", [id])
    await this.db.run("delete from stats where key_id = ?", [id])
    await this.db.run("delete from usage where key_id = ?", [id])
  }

  async setKeyStatus(id: string, status: string, error?: string | null): Promise<void> {
    await this.db.run("update keys set status = ?, last_error = ? where id = ?", [status, error ?? null, id])
  }

  async setKeySecret(id: string, secret: string, hint: string, fingerprint: string): Promise<void> {
    await this.db.run("update keys set secret = ?, hint = ?, fingerprint = ?, status = 'active', last_error = null where id = ?", [
      secret, hint, fingerprint, id,
    ])
  }

  async touchKeyOk(id: string): Promise<void> {
    const now = Date.now()
    const last = this.touched.get(id)
    if (last && now - last < Store.TOUCH_TTL) return
    if (this.touched.size >= 1024) this.touched.clear()
    this.touched.set(id, now)
    await this.db.run("update keys set last_ok_at = ?, last_error = null, cooldown_until = 0 where id = ?", [now, id])
  }

  async cooldown(id: string, until: number, error: string): Promise<void> {
    await this.db.run("update keys set cooldown_until = ?, last_error = ? where id = ?", [until, error, id])
  }

  // -------------------------------------------------------------- models

  async listModels(provider: string): Promise<ModelRow[]> {
    return this.db.all<ModelRow>("select * from models where provider = ? order by id", [provider])
  }

  async allModels(): Promise<ModelRow[]> {
    return this.db.all<ModelRow>("select * from models order by provider, id")
  }

  async upsertModel(m: ModelInput): Promise<void> {
    await this.upsertModels([m])
  }

  /**
   * One statement per chunk instead of per model: cold-start discovery writes
   * a whole list at once. D1 caps a query at 100 bound parameters, so the chunk
   * is derived from that cap and the column count rather than hard-coded.
   */
  async upsertModels(rows: ModelInput[]): Promise<void> {
    if (!rows.length) return
    const now = Date.now()
    const D1_PARAM_CAP = 100
    const BOUND_COLUMNS = 7 // provider, id, tier, vision, embed, caps, seen_at (gone_until is the literal 0)
    const chunk = Math.max(1, Math.floor(D1_PARAM_CAP / BOUND_COLUMNS))
    for (let start = 0; start < rows.length; start += chunk) {
      const slice = rows.slice(start, start + chunk)
      const values = slice.map(() => "(?, ?, ?, ?, ?, ?, ?, 0)").join(", ")
      const params: (string | number | null)[] = []
      for (const m of slice) params.push(m.provider, m.id, m.tier, m.vision, m.embed, m.caps ?? "", m.seen_at ?? now)
      await this.db.run(
        `insert into models (provider, id, tier, vision, embed, caps, seen_at, gone_until)
         values ${values}
         on conflict(provider, id) do update set tier = excluded.tier, vision = excluded.vision,
           embed = excluded.embed, seen_at = excluded.seen_at,
           caps = case when excluded.caps != '' then excluded.caps else models.caps end,
           caps_at = case when excluded.caps != '' then excluded.seen_at else models.caps_at end`,
        // gone_until is deliberately untouched: a model retired because the
        // provider refused chat must not come back just because a refresh
        // still lists it. The window expires on its own. quality is untouched
        // for the same reason: discovery says nothing about measured quality.
        params,
      )
    }
  }

  /** Merge capability facts learned from discovery or a model-level 400. */
  async setModelCaps(provider: string, id: string, caps: Record<string, boolean | number>): Promise<void> {
    const row = await this.db.get<{ caps: string }>("select caps from models where provider = ? and id = ?", [provider, id])
    let current: Record<string, unknown> = {}
    if (row?.caps) {
      try {
        current = JSON.parse(row.caps) as Record<string, unknown>
      } catch {
        current = {}
      }
    }
    const next = { ...current, ...caps }
    await this.db.run("update models set caps = ?, caps_at = ? where provider = ? and id = ?", [
      JSON.stringify(next),
      Date.now(),
      provider,
      id,
    ])
  }

  async setModelQuality(provider: string, id: string, quality: number, at = Date.now()): Promise<void> {
    await this.db.run("update models set quality = ?, quality_at = ? where provider = ? and id = ?", [
      Math.max(0, Math.min(100, Math.round(quality))),
      at,
      provider,
      id,
    ])
  }

  async markModelGone(provider: string, id: string, ms = 6 * 3600_000): Promise<void> {
    await this.db.run("update models set gone_until = ? where provider = ? and id = ?", [Date.now() + ms, provider, id])
  }

  /** Retire a batch of model ids; a discovery that omits them means they are gone. */
  async markModelsGone(provider: string, ids: string[], ms = 6 * 3600_000): Promise<void> {
    if (!ids.length) return
    const until = Date.now() + ms
    const chunk = 90
    for (let start = 0; start < ids.length; start += chunk) {
      const slice = ids.slice(start, start + chunk)
      const holes = slice.map(() => "?").join(",")
      await this.db.run(`update models set gone_until = ? where provider = ? and id in (${holes})`, [until, provider, ...slice])
    }
  }

  async modelsFetchedAt(provider: string): Promise<number> {
    const row = await this.db.get<{ models_at: number }>("select models_at from providers where id = ?", [provider])
    return row?.models_at ?? 0
  }

  async markModelsFetched(provider: string): Promise<void> {
    await this.db.run(
      "insert into providers (id, models_at) values (?, ?) on conflict(id) do update set models_at = excluded.models_at",
      [provider, Date.now()],
    )
  }

  // ------------------------------------------------------------- limits

  async getLimits(provider: string, fallback: Limits): Promise<Limits> {
    const cached = this.limitsCache.get(provider)
    if (cached && Date.now() - cached.at < Store.CACHE_TTL) return cached.limits
    const row = await this.db.get<{ rpm: number | null; rpd: number | null; tpd: number | null; limits_at: number | null }>(
      "select rpm, rpd, tpd, limits_at from providers where id = ?",
      [provider],
    )
    const learnedAt = row?.limits_at ?? 0
    // Learned limits expire. Otherwise one bad minute ratchets a provider down
    // forever and quietly removes capacity that came back hours ago.
    let limits: Limits = fallback
    if (row && learnedAt && Date.now() - learnedAt <= LEARNED_LIMIT_TTL) {
      limits = {
        rpm: Math.max(1, row.rpm ?? fallback.rpm),
        rpd: Math.max(1, row.rpd ?? fallback.rpd),
        tpd: Math.max(1, row.tpd ?? fallback.tpd),
        tpm: fallback.tpm,
      }
    }
    this.rememberLimits(provider, limits)
    return limits
  }

  /** Keep the limits map bounded even if a new provider id ever appears. */
  private rememberLimits(provider: string, limits: Limits): void {
    if (!this.limitsCache.has(provider) && this.limitsCache.size >= Store.LIMITS_CACHE_MAX) {
      const oldest = this.limitsCache.keys().next().value
      if (oldest !== undefined) this.limitsCache.delete(oldest)
    }
    this.limitsCache.set(provider, { limits, at: Date.now() })
  }

  /**
   * Called after a 429: the provider just told us the ceiling for right now.
   * Shrink toward it, but never below a quarter of the published budget and
   * never for longer than LEARNED_LIMIT_TTL.
   */
  async tightenLimits(provider: string, current: Limits, fallback: Limits, factor = 0.8): Promise<Limits> {
    const row = await this.db.get<{ limits_at: number | null }>("select limits_at from providers where id = ?", [provider])
    // A burst of per-model quota errors must not ratchet a healthy key toward
    // its floor: one correction per ten minutes is enough to converge.
    if (row?.limits_at && Date.now() - row.limits_at < TIGHTEN_INTERVAL) return current
    const floor: Limits = {
      rpm: Math.max(1, Math.ceil(fallback.rpm * 0.25)),
      rpd: Math.max(1, Math.ceil(fallback.rpd * 0.25)),
      tpd: Math.max(1, Math.ceil(fallback.tpd * 0.25)),
      tpm: fallback.tpm,
    }
    const next: Limits = {
      rpm: Math.max(floor.rpm, Math.floor(current.rpm * factor)),
      rpd: Math.max(floor.rpd, Math.floor(current.rpd * factor)),
      tpd: Math.max(floor.tpd, Math.floor(current.tpd * factor)),
      tpm: fallback.tpm,
    }
    await this.db.run(
      `insert into providers (id, rpm, rpd, tpd, limits_at) values (?, ?, ?, ?, ?)
       on conflict(id) do update set rpm = excluded.rpm, rpd = excluded.rpd, tpd = excluded.tpd, limits_at = excluded.limits_at`,
      [provider, next.rpm, next.rpd, next.tpd, Date.now()],
    )
    this.rememberLimits(provider, next)
    return next
  }

  /**
   * Rate-limit headers are fresher than any learned guess. Lower a limit when
   * the provider names one, but never raise it: the published free tier stays
   * the ceiling, and a header from a shared proxy must not hand out capacity.
   */
  async learnHeaderLimits(provider: string, current: Limits, headers: { rpm?: number; tpm?: number; rpd?: number }): Promise<Limits> {
    const next: Limits = { ...current }
    if (headers.rpm && headers.rpm > 0) next.rpm = Math.min(next.rpm, Math.floor(headers.rpm))
    if (headers.tpm && headers.tpm > 0) next.tpm = Math.min(next.tpm ?? headers.tpm, Math.floor(headers.tpm))
    if (headers.rpd && headers.rpd > 0) next.rpd = Math.min(next.rpd, Math.floor(headers.rpd))
    if (next.rpm === current.rpm && next.rpd === current.rpd && next.tpm === current.tpm) return current
    const row = await this.db.get<{ limits_at: number | null }>("select limits_at from providers where id = ?", [provider])
    if (row?.limits_at && Date.now() - row.limits_at < TIGHTEN_INTERVAL) return current
    await this.db.run(
      `insert into providers (id, rpm, rpd, tpd, limits_at) values (?, ?, ?, ?, ?)
       on conflict(id) do update set rpm = excluded.rpm, rpd = excluded.rpd, tpd = excluded.tpd, limits_at = excluded.limits_at`,
      [provider, next.rpm, next.rpd, next.tpd, Date.now()],
    )
    this.rememberLimits(provider, next)
    return next
  }

  // -------------------------------------------------------------- usage

  async bumpUsage(keyId: string, win: "1m" | "1d", bucket: number, req: number, tok: number): Promise<void> {
    await this.db.run(
      `insert into usage (key_id, win, bucket, req, tok) values (?, ?, ?, ?, ?)
       on conflict(key_id, win, bucket) do update set req = req + excluded.req, tok = tok + excluded.tok`,
      [keyId, win, bucket, req, tok],
    )
  }

  async readUsage(keyId: string, win: "1m" | "1d", bucket: number): Promise<{ req: number; tok: number }> {
    const row = await this.db.get<{ req: number; tok: number }>(
      "select req, tok from usage where key_id = ? and win = ? and bucket = ?",
      [keyId, win, bucket],
    )
    return { req: row?.req ?? 0, tok: row?.tok ?? 0 }
  }

  /**
   * Take one request's worth of budget atomically.
   *
   * A read-then-write check let concurrent requests all pass the same preflight
   * and spend past the cap (measured: six parallel calls with two requests left
   * all returned 200 and wrote 384/380). The conditional upsert makes the check
   * and the increment one statement, so a lost race changes zero rows. It is
   * the same SQL on SQLite and D1, which is what makes the cap hold across
   * Worker isolates too.
   *
   * `estimate` may be 0: that buys one request slot without new token
   * capacity, which is how a retry is charged when an earlier reservation for
   * the same request already holds its tokens.
   */
  async reserve(keyId: string, limits: Limits, estimate: number, now = Date.now()): Promise<ReserveResult> {
    const minute = minuteBucket(now)
    const day = dayBucket(now)
    const tpm = limits.tpm ?? Number.MAX_SAFE_INTEGER
    // A zero request cap means "use none", not "unlimited". The conditional
    // upserts below only gate tokens on the first row, so refuse here rather
    // than letting that first request through.
    if (limits.rpm <= 0 || limits.rpd <= 0 || limits.tpd <= 0) {
      return {
        ok: false,
        reason: `provider disabled (rpm ${limits.rpm}, rpd ${limits.rpd}, tpd ${limits.tpd})`,
        retryAt: limits.rpm <= 0 ? (minute + 1) * MINUTE : (day + 1) * DAY,
      }
    }
    // The WHERE on the SELECT gates the first row of a window too: a plain
    // INSERT...VALUES would let the first request of a new day reserve more
    // tokens than the whole day allows, and only the second would be refused.
    const dayChanged = await this.db.run(
      `insert into usage (key_id, win, bucket, req, tok)
       select ?, '1d', ?, 1, ? where ? <= ?
       on conflict(key_id, win, bucket) do update set req = req + 1, tok = tok + excluded.tok
       where req + 1 <= ? and tok + excluded.tok <= ?`,
      [keyId, day, estimate, estimate, limits.tpd, limits.rpd, limits.tpd],
    )
    if (dayChanged === 0) {
      const used = await this.readUsage(keyId, "1d", day)
      const tokens = used.tok + estimate > limits.tpd
      return {
        ok: false,
        reason: tokens ? `daily tokens ${used.tok}/${limits.tpd}` : `daily requests ${used.req}/${limits.rpd}`,
        retryAt: (day + 1) * DAY,
      }
    }

    const minuteChanged = await this.db.run(
      `insert into usage (key_id, win, bucket, req, tok)
       select ?, '1m', ?, 1, ? where ? <= ?
       on conflict(key_id, win, bucket) do update set req = req + 1, tok = tok + excluded.tok
       where req + 1 <= ? and tok + excluded.tok <= ?`,
      [keyId, minute, estimate, estimate, tpm, limits.rpm, tpm],
    )
    if (minuteChanged === 0) {
      // The day slot is already ours; give it back because no upstream call runs.
      await this.bumpUsage(keyId, "1d", day, -1, -estimate)
      const used = await this.readUsage(keyId, "1m", minute)
      const tokens = limits.tpm !== undefined && used.tok + estimate > limits.tpm
      return {
        ok: false,
        reason: tokens ? `minute tokens ${used.tok}/${limits.tpm}` : `minute budget ${used.req}/${limits.rpm}`,
        retryAt: (minute + 1) * MINUTE,
      }
    }
    return { ok: true, lease: { keyId, minute, day, estimate } }
  }

  /** Both windows in one statement, so SQLite and D1 each do one round trip. */
  private async bumpWindows(keyId: string, minute: number, day: number, req: number, tok: number): Promise<void> {
    await this.db.run(
      `insert into usage (key_id, win, bucket, req, tok)
       values (?, '1m', ?, ?, ?), (?, '1d', ?, ?, ?)
       on conflict(key_id, win, bucket) do update set req = req + excluded.req, tok = tok + excluded.tok`,
      [keyId, minute, req, tok, keyId, day, req, tok],
    )
  }

  /** Replace the token estimate with what the provider actually reported. */
  async settle(lease: Reservation, tokens: number): Promise<void> {
    const delta = Math.max(0, Math.round(tokens)) - lease.estimate
    if (delta === 0) return
    await this.bumpWindows(lease.keyId, lease.minute, lease.day, 0, delta)
  }

  /**
   * The attempt reached (or may have reached) the provider: keep its request
   * slot, refund only the unused token reservation. Free tiers count failed
   * requests too, so refunding the request would let the local cap drift above
   * the provider's.
   */
  async settleFailure(lease: Reservation): Promise<void> {
    await this.bumpWindows(lease.keyId, lease.minute, lease.day, 0, -lease.estimate)
  }

  /** The attempt never reached the provider: return the whole slot. */
  async release(lease: Reservation): Promise<void> {
    await this.bumpWindows(lease.keyId, lease.minute, lease.day, -1, -lease.estimate)
  }

  // -------------------------------------------------------------- stats

  async stats(): Promise<Map<string, StatRow>> {
    const out = new Map<string, StatRow>()
    for (const s of await this.db.all<StatRow>("select * from stats")) out.set(s.key_id, s)
    return out
  }

  /**
   * One upsert instead of read-then-write: both EWMAs are computed in SQL, so
   * time-to-first-token does not cost a second statement on the hot path.
   */
  async recordOk(keyId: string, ms: number, ttfbMs = 0): Promise<void> {
    await this.db.run(
      `insert into stats (key_id, ok, fail, ewma_ms, last_ms, streak, open_until, ttfb_ms)
       values (?, 1, 0, ?, ?, 0, 0, ?)
       on conflict(key_id) do update set
         ok = stats.ok + 1,
         ewma_ms = case when stats.ewma_ms > 0 then stats.ewma_ms * 0.7 + excluded.ewma_ms * 0.3 else excluded.ewma_ms end,
         ttfb_ms = case when excluded.ttfb_ms > 0
           then case when stats.ttfb_ms > 0 then stats.ttfb_ms * 0.7 + excluded.ttfb_ms * 0.3 else excluded.ttfb_ms end
           else stats.ttfb_ms end,
         last_ms = excluded.last_ms,
         streak = 0,
         open_until = 0`,
      [keyId, ms, ms, Number.isFinite(ttfbMs) && ttfbMs > 0 ? ttfbMs : 0],
    )
  }

  async recordFail(keyId: string, openMs = 60_000): Promise<void> {
    await this.db.run(
      `insert into stats (key_id, ok, fail, ewma_ms, last_ms, streak, open_until)
       values (?, 0, 1, 0, 0, 1, 0)
       on conflict(key_id) do update set
         fail = stats.fail + 1,
         streak = stats.streak + 1,
         open_until = case when stats.streak + 1 >= 3 then ? else stats.open_until end`,
      [keyId, Date.now() + openMs],
    )
  }

  /** Time to first token, smoothed the same way as total latency. */
  /** Count the refusals an operator actually asks about. */
  async noteStatus(keyId: string, status: number): Promise<void> {
    if (status !== 429 && status !== 401) return
    const column = status === 429 ? "n429" : "n401"
    await this.db.run(
      `insert into stats (key_id, ${column}) values (?, 1)
       on conflict(key_id) do update set ${column} = stats.${column} + 1`,
      [keyId],
    )
  }

  // --------------------------------------------------------- app budgets

  async appPolicy(app: string): Promise<{ rpm: number | null; rpd: number | null; tpd: number | null } | null> {
    const cached = this.policyCache.get(app)
    if (cached && Date.now() - cached.at < Store.CACHE_TTL) return cached.value
    const value = await this.db.get<{ rpm: number | null; rpd: number | null; tpd: number | null }>(
      "select rpm, rpd, tpd from app_policy where app = ?",
      [app],
    )
    if (this.policyCache.size >= 512) {
      // App labels are client-chosen; keep the cache bounded under a label flood.
      const now = Date.now()
      for (const [key, entry] of this.policyCache) if (now - entry.at >= Store.CACHE_TTL) this.policyCache.delete(key)
      if (this.policyCache.size >= 512) this.policyCache.clear()
    }
    this.policyCache.set(app, { value, at: Date.now() })
    return value
  }

  /** A per-client token's limits are an app policy, so one SQL path enforces them. */
  async setAppPolicy(app: string, limits: { rpm: number | null; rpd: number | null; tpd: number | null }): Promise<void> {
    await this.db.run(
      `insert into app_policy (app, rpm, rpd, tpd) values (?, ?, ?, ?)
       on conflict(app) do update set rpm = excluded.rpm, rpd = excluded.rpd, tpd = excluded.tpd`,
      [app, limits.rpm, limits.rpd, limits.tpd],
    )
    this.policyCache.set(app, { value: limits, at: Date.now() })
  }

  async bumpApp(app: string, bucket: number, req: number, tok: number): Promise<void> {
    await this.db.run(
      `insert into app_usage (app, bucket, req, tok) values (?, ?, ?, ?)
       on conflict(app, bucket) do update set req = req + excluded.req, tok = tok + excluded.tok`,
      [app, bucket, req, tok],
    )
  }

  async appUsage(app: string, bucket: number): Promise<{ req: number; tok: number }> {
    const row = await this.db.get<{ req: number; tok: number }>("select req, tok from app_usage where app = ? and bucket = ?", [app, bucket])
    return { req: row?.req ?? 0, tok: row?.tok ?? 0 }
  }

  /**
   * One atomic minute slot per app. The old read-then-bump in `beginApp` let a
   * burst all pass before any reply wrote its usage, and failed attempts never
   * counted at all. A reservation is spent by the attempt, like the key window.
   */
  async reserveAppMinute(app: string, rpm: number, bucket = minuteBucket()): Promise<boolean> {
    const changed = await this.db.run(
      `insert into app_usage (app, bucket, req, tok)
       select ?, ?, 1, 0 where 1 <= ?
       on conflict(app, bucket) do update set req = app_usage.req + 1
       where app_usage.req + 1 <= ?`,
      [app, bucket, rpm, rpm],
    )
    return changed > 0
  }

  /**
   * Per-app daily ceiling, atomic for the same reason as the key budget: a
   * leaked token must not spend the whole pool in a day even if its requests
   * arrive at once. `estimate` reserves the prompt plus the asked-for output;
   * settleApp replaces it with the provider's count.
   */
  async reserveApp(app: string, limits: { rpd: number; tpd: number }, estimate: number, now = Date.now()): Promise<AppReserveResult> {
    const day = dayBucket(now)
    const tokens = Math.max(0, Math.round(estimate))
    const changed = await this.db.run(
      `insert into app_daily (app, day, req, tok)
       select ?, ?, 1, ? where ? <= ?
       on conflict(app) do update set
         req = case when app_daily.day = excluded.day then app_daily.req + 1 else 1 end,
         tok = case when app_daily.day = excluded.day then app_daily.tok + excluded.tok else excluded.tok end,
         day = excluded.day
       where (app_daily.day != excluded.day and excluded.tok <= ?)
          or (app_daily.day = excluded.day and app_daily.req + 1 <= ? and app_daily.tok + excluded.tok <= ?)`,
      [app, day, tokens, tokens, limits.tpd, limits.tpd, limits.rpd, limits.tpd],
    )
    if (changed > 0) return { ok: true, lease: { app, day, estimate: tokens } }
    const row = await this.db.get<{ day: number; req: number; tok: number }>("select day, req, tok from app_daily where app = ?", [app])
    const used = row && row.day === day ? row : { req: 0, tok: 0 }
    return {
      ok: false,
      reason: used.tok + tokens > limits.tpd ? `daily tokens ${used.tok}/${limits.tpd}` : `daily requests ${used.req}/${limits.rpd}`,
      retryAt: (day + 1) * DAY,
    }
  }

  /** Replace the app's token estimate with what the provider reported. */
  async settleApp(lease: AppReservation, tokens: number): Promise<void> {
    const delta = Math.max(0, Math.round(tokens)) - lease.estimate
    if (delta === 0) return
    await this.db.run("update app_daily set tok = max(0, tok + ?) where app = ? and day = ?", [delta, lease.app, lease.day])
  }

  /** A failed attempt keeps the app's request slot but gives its tokens back. */
  async refundApp(lease: AppReservation): Promise<void> {
    if (lease.estimate === 0) return
    await this.db.run("update app_daily set tok = max(0, tok - ?) where app = ? and day = ?", [lease.estimate, lease.app, lease.day])
  }

  // ------------------------------------------------------------- tokens

  async listTokens(): Promise<TokenRow[]> {
    return this.db.all<TokenRow>("select * from tokens order by created_at")
  }

  async findToken(hash: string): Promise<TokenRow | null> {
    return this.db.get<TokenRow>("select * from tokens where hash = ?", [hash])
  }

  async insertToken(row: TokenRow): Promise<void> {
    await this.db.run(
      `insert into tokens (id, label, hash, hint, rpm, rpd, tpd, models, admin, created_at, last_used_at, revoked_at)
       values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [row.id, row.label, row.hash, row.hint, row.rpm, row.rpd, row.tpd, row.models, row.admin, row.created_at, row.last_used_at, row.revoked_at],
    )
  }

  /** Worker seeding: a restarted isolate must not fail on its own earlier row. */
  async ensureToken(row: TokenRow): Promise<void> {
    await this.db.run(
      `insert or ignore into tokens (id, label, hash, hint, rpm, rpd, tpd, models, admin, created_at, last_used_at, revoked_at)
       values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [row.id, row.label, row.hash, row.hint, row.rpm, row.rpd, row.tpd, row.models, row.admin, row.created_at, row.last_used_at, row.revoked_at],
    )
  }

  async revokeToken(ref: string, now = Date.now()): Promise<number> {
    return this.db.run("update tokens set revoked_at = ? where (id = ? or label = ?) and revoked_at = 0", [now, ref, ref])
  }

  async deleteToken(ref: string): Promise<void> {
    await this.db.run("delete from tokens where id = ? or label = ?", [ref, ref])
  }

  async rotateToken(id: string, hash: string, hint: string): Promise<void> {
    await this.db.run("update tokens set hash = ?, hint = ?, revoked_at = 0 where id = ?", [hash, hint, id])
  }

  /** Rotation must preserve caps/models unless the caller explicitly changes them. */
  async updateToken(
    id: string,
    row: Pick<TokenRow, "hash" | "hint" | "rpm" | "rpd" | "tpd" | "models" | "admin">,
  ): Promise<void> {
    await this.db.run(
      "update tokens set hash = ?, hint = ?, rpm = ?, rpd = ?, tpd = ?, models = ?, admin = ?, revoked_at = 0 where id = ?",
      [row.hash, row.hint, row.rpm, row.rpd, row.tpd, row.models, row.admin, id],
    )
  }

  async revokeTokenById(id: string, now = Date.now()): Promise<void> {
    await this.db.run("update tokens set revoked_at = ? where id = ? and revoked_at = 0", [now, id])
  }

  /** `BRAIN_TOKENS` is authoritative: labels it no longer names stop working. */
  async revokeTokensExceptLabels(labels: string[], now = Date.now()): Promise<number> {
    if (!labels.length) return this.db.run("update tokens set revoked_at = ? where revoked_at = 0", [now])
    const holes = labels.map(() => "?").join(",")
    return this.db.run(`update tokens set revoked_at = ? where revoked_at = 0 and label not in (${holes})`, [now, ...labels])
  }

  async touchToken(id: string): Promise<void> {
    const now = Date.now()
    const last = this.tokenTouched.get(id)
    if (last && now - last < Store.TOUCH_TTL) return
    if (this.tokenTouched.size >= 1024) this.tokenTouched.clear()
    this.tokenTouched.set(id, now)
    await this.db.run("update tokens set last_used_at = ? where id = ?", [now, id])
  }

  // ------------------------------------------------------- idempotency

  async beginIdempotent(key: string, ttlMs: number, now = Date.now()): Promise<
    { state: "new" } | { state: "pending" } | { state: "done"; code: number; body: string }
  > {
    await this.db.run("delete from idempotency where key = ? and expires_at < ?", [key, now])
    const changed = await this.db.run(
      "insert or ignore into idempotency (key, status, body, code, at, expires_at) values (?, 'inflight', null, 0, ?, ?)",
      [key, now, now + ttlMs],
    )
    if (changed > 0) return { state: "new" }
    const row = await this.db.get<{ status: string; body: string | null; code: number; expires_at: number }>(
      "select status, body, code, expires_at from idempotency where key = ?",
      [key],
    )
    if (!row) return { state: "new" }
    if (row.status === "done") return { state: "done", code: row.code || 200, body: row.body ?? "" }
    return { state: "pending" }
  }

  async finishIdempotent(key: string, code: number, body: string, ttlMs: number, now = Date.now()): Promise<void> {
    await this.db.run("update idempotency set status = 'done', code = ?, body = ?, expires_at = ? where key = ?", [
      code,
      body,
      now + ttlMs,
      key,
    ])
  }

  async dropIdempotent(key: string): Promise<void> {
    await this.db.run("delete from idempotency where key = ?", [key])
  }

  // ------------------------------------------------------ exact cache

  async cacheGet(key: string, now = Date.now()): Promise<string | null> {
    const row = await this.db.get<{ body: string; expires_at: number }>("select body, expires_at from response_cache where key = ?", [key])
    if (!row) return null
    if (row.expires_at < now) {
      await this.db.run("delete from response_cache where key = ?", [key])
      return null
    }
    return row.body
  }

  async cachePut(key: string, body: string, ttlMs: number, now = Date.now()): Promise<void> {
    await this.db.run(
      `insert into response_cache (key, body, at, expires_at) values (?, ?, ?, ?)
       on conflict(key) do update set body = excluded.body, at = excluded.at, expires_at = excluded.expires_at`,
      [key, body, now, now + ttlMs],
    )
  }

  // ------------------------------------------------------------- sticky

  async stick(hash: string, ttlMs = 10 * 60_000): Promise<{ provider: string; model: string } | null> {
    const row = await this.db.get<{ provider: string; model: string; at: number }>("select * from sticks where hash = ?", [hash])
    if (!row || Date.now() - row.at > ttlMs) return null
    return { provider: row.provider, model: row.model }
  }

  async putStick(hash: string, provider: string, model: string): Promise<void> {
    const now = Date.now()
    const last = this.stickCache.get(hash)
    // Same route within the refresh window: the row is already correct.
    if (last && last.provider === provider && last.model === model && now - last.at < Store.STICK_REFRESH) return
    if (this.stickCache.size >= 2048) this.stickCache.clear()
    await this.db.run(
      `insert into sticks (hash, provider, model, at) values (?, ?, ?, ?)
       on conflict(hash) do update set provider = excluded.provider, model = excluded.model, at = excluded.at`,
      [hash, provider, model, now],
    )
    this.stickCache.set(hash, { provider, model, at: now })
  }

  // ------------------------------------------------------------- events

  async log(level: "info" | "warn" | "error", msg: string, data?: unknown): Promise<void> {
    await this.db.run("insert into events (at, level, msg, data) values (?, ?, ?, ?)", [
      Date.now(), level, msg, data === undefined ? null : JSON.stringify(data),
    ])
  }

  async recentEvents(limit = 20): Promise<{ at: number; level: string; msg: string; data: string | null }[]> {
    return this.db.all("select at, level, msg, data from events order by id desc limit ?", [limit])
  }

  /**
   * Hosted deployments have no timer, so maintenance runs on a cold boot at
   * most once per interval. The claim is one conditional statement, so two
   * isolates waking together cannot both sweep the tables.
   */
  async pruneIfDue(now = Date.now(), intervalMs = 6 * 3600_000): Promise<boolean> {
    const changed = await this.db.run(
      `insert into meta (k, v) values ('prune_at', ?)
       on conflict(k) do update set v = excluded.v
       where cast(v as integer) < ?`,
      [now, now - intervalMs],
    )
    if (changed === 0) return false
    await this.prune(now)
    return true
  }

  /** Drop old counters so the database stays a few hundred KB forever. */
  async prune(now = Date.now()): Promise<void> {
    // `usage` stores minute buckets (~29,000,000) beside day buckets (~20,000).
    // Comparing the number alone would delete every daily row, wiping the caps:
    // each window gets its own predicate and its own retention.
    await this.db.run("delete from usage where win = '1m' and bucket < ?", [minuteBucket(now) - 60 * 48])
    await this.db.run("delete from usage where win = '1d' and bucket < ?", [dayBucket(now) - 7])
    await this.db.run("delete from app_usage where bucket < ?", [minuteBucket(now) - 60 * 48])
    await this.db.run("delete from app_daily where day < ?", [dayBucket(now) - 7])
    await this.db.run("delete from sticks where at < ?", [now - 3_600_000])
    await this.db.run("delete from events where id < (select max(id) - 2000 from events)")
    await this.db.run("delete from idempotency where expires_at < ?", [now])
    await this.db.run("delete from response_cache where expires_at < ?", [now])
  }
}

/** Discovery writes these; quality and caps_at are preserved by the upsert. */
export type ModelInput = {
  provider: string
  id: string
  tier: "small" | "mid" | "large"
  vision: number
  embed: number
  caps?: string
  seen_at?: number
}

export async function makeStore(db: BrainDb): Promise<Store> {
  const store = new Store(db)
  await store.init()
  return store
}

export type { Params }
