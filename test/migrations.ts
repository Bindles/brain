/**
 * Migration checks: an old v1 database upgrades without losing rows, the
 * marker only moves after the DDL lands, a second boot is cheap, and a future
 * schema is refused instead of silently corrupted.
 *
 * Run with `bun test/migrations.ts`.
 */
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { d1Db } from "../src/store/db-d1"
import { sqliteDb } from "../src/store/db-sqlite"
import { makeStore, SCHEMA_VERSION } from "../src/store/store"
import { d1Shim } from "./d1-shim"

let pass = 0
let fail = 0

function check(name: string, condition: boolean, detail?: string): void {
  if (condition) {
    pass += 1
    console.log(`  ok   ${name}`)
    return
  }
  fail += 1
  console.log(`  FAIL ${name}${detail ? `\n       ${detail.slice(0, 400)}` : ""}`)
}

/** Windows keeps a WAL handle briefly; a temp directory left behind is not a failure. */
function cleanup(path: string): void {
  try {
    rmSync(path, { recursive: true, force: true })
  } catch {
    /* the OS will reap it */
  }
}

const OLD = `
create table if not exists meta (k text primary key, v text not null);
create table if not exists models (
  provider text not null,
  id text not null,
  tier text not null default 'mid',
  vision integer not null default 0,
  embed integer not null default 0,
  seen_at integer not null,
  gone_until integer not null default 0,
  primary key (provider, id)
);
create table if not exists stats (
  key_id text primary key,
  ok integer not null default 0,
  fail integer not null default 0,
  ewma_ms real not null default 0,
  last_ms real not null default 0,
  streak integer not null default 0,
  open_until integer not null default 0
);
`

/** The table v2 had and v3 removes. Structurally, v3 is v2 without it. */
const V2_LEDGER = `create table ledger (
  source text not null,
  fingerprint text not null,
  win text not null,
  bucket integer not null,
  req integer not null default 0,
  tok integer not null default 0,
  at integer not null,
  primary key (source, fingerprint, win, bucket)
)`

async function main(): Promise<void> {
  const home = mkdtempSync(join(tmpdir(), "brain-mig-"))
  const dbPath = join(home, "brain.db")

  console.log("\nan old v1 database upgrades")
  {
    const db = sqliteDb(dbPath)
    for (const statement of OLD.split(";").map((s) => s.trim()).filter(Boolean)) await db.run(statement)
    await db.run("insert into meta (k, v) values ('schema', '1')")
    await db.run("insert into models (provider, id, tier, vision, embed, seen_at) values ('groq', 'kept-model', 'mid', 0, 0, 123)")
    await db.run("insert into stats (key_id, ok, ewma_ms) values ('key-1', 7, 42)")
    const store = await makeStore(db)
    const model = (await store.listModels("groq")).find((m) => m.id === "kept-model")
    check("the existing model row is preserved", model?.tier === "mid" && model?.seen_at === 123, JSON.stringify(model))
    check("new model columns get their defaults", model?.caps === "" && model?.quality === 0 && model?.caps_at === 0, JSON.stringify(model))
    const stat = (await store.stats()).get("key-1")
    check("new stats columns get their defaults", stat?.ok === 7 && stat?.ttfb_ms === 0 && stat?.n429 === 0, JSON.stringify(stat))
    const tables = await db.all<{ name: string }>("select name from sqlite_master where type = 'table'")
    const names = tables.map((t) => t.name)
    check(
      "the v2 tables exist",
      ["tokens", "idempotency", "response_cache"].every((t) => names.includes(t)) && !names.includes("ledger"),
      names.join(","),
    )
    const version = await db.get<{ v: string }>("select v from meta where k = 'schema'")
    check("the marker moved to the current version", Number(version?.v) === SCHEMA_VERSION, JSON.stringify(version))
    const cols = await db.all<{ name: string }>("pragma table_info(models)")
    check("models has caps, quality and their timestamps", ["caps", "caps_at", "quality", "quality_at"].every((c) => cols.some((x) => x.name === c)))
    const lease = await db.get<{ v: string }>("select v from meta where k = 'migrate_lease'")
    check("the migration lease is released", lease === null, JSON.stringify(lease))
  }

  console.log("\na second boot does not replay the migration")
  {
    const db = sqliteDb(dbPath)
    let batches = 0
    const counting = {
      all: db.all.bind(db),
      get: db.get.bind(db),
      run: db.run.bind(db),
      batch: async (ops: Parameters<typeof db.batch>[0]) => {
        batches += 1
        await db.batch(ops)
      },
    }
    const store = await makeStore(counting)
    check("the store still opens", (await store.listModels("groq")).length === 1)
    check("no migration batch runs on a warm boot", batches === 0, `batches=${batches}`)
  }

  console.log("\ntwo cold boots waking together")
  {
    const racePath = join(home, "race.db")
    const first = sqliteDb(racePath)
    for (const statement of OLD.split(";").map((s) => s.trim()).filter(Boolean)) await first.run(statement)
    await first.run("insert into meta (k, v) values ('schema', '1')")
    // Two independent handles, as two isolates would have.
    const results = await Promise.allSettled([makeStore(sqliteDb(racePath)), makeStore(sqliteDb(racePath))])
    check(
      "both boots either succeed or see the finished schema",
      results.every((r) => r.status === "fulfilled"),
      results.map((r) => (r.status === "rejected" ? String(r.reason) : "ok")).join(" | "),
    )
    const checkDb = sqliteDb(racePath)
    const version = await checkDb.get<{ v: string }>("select v from meta where k = 'schema'")
    check("the marker is current after the race", Number(version?.v) === SCHEMA_VERSION)
  }

  console.log("\na current marker with a missing column repairs itself")
  {
    const repairPath = join(home, "repair.db")
    const db = sqliteDb(repairPath)
    for (const statement of OLD.split(";").map((s) => s.trim()).filter(Boolean)) await db.run(statement)
    await db.run("insert into meta (k, v) values ('schema', '1')")
    await makeStore(db)
    await db.run("alter table stats drop column ttfb_ms")
    const reopened = await makeStore(db)
    const cols = await db.all<{ name: string }>("pragma table_info(stats)")
    check("a v2 marker does not hide a dropped column", cols.some((c) => c.name === "ttfb_ms"))
    await reopened.recordOk("repair-key", 1, 7)
    check("the repaired table accepts stats writes", (await reopened.stats()).get("repair-key")?.ttfb_ms === 7)
  }

  console.log("\na v2 schema with a populated ledger drops it")
  {
    const ledgerPath = join(home, "ledger.db")
    const db = sqliteDb(ledgerPath)
    // Build the current schema, then add the one table v3 removes. That is a
    // v2-shaped database: v3 changes no other table.
    await makeStore(db)
    await db.run(V2_LEDGER)
    await db.run("insert into ledger (source, fingerprint, win, bucket, req, tok, at) values ('old', 'fp-old', '1d', 1, 9, 90, 1)")
    await db.run("insert into models (provider, id, tier, vision, embed, seen_at) values ('kept', 'still-here', 'mid', 0, 0, 7)")
    await db.run("insert into keys (id, provider, label, secret, hint, fingerprint, status, created_at, last_ok_at, last_error, cooldown_until) values ('key-v2', 'kept', 'old', 'sealed', 'hint', 'fp-key', 'active', 1, 0, null, 0)")
    await db.run("insert into usage (key_id, win, bucket, req, tok) values ('key-v2', '1d', 1, 4, 40)")
    await db.run("insert into events (at, level, msg) values (1, 'info', 'old event')")
    await db.run("insert into meta (k, v) values ('schema', '2') on conflict(k) do update set v = excluded.v")
    const migrated = await makeStore(db)
    const tables = await db.all<{ name: string }>("select name from sqlite_master where type = 'table'")
    check("v3 removes the unused shared-ledger table", !tables.some((t) => t.name === "ledger"))
    check("the marker is current after removing the ledger", Number((await db.get<{ v: string }>("select v from meta where k = 'schema'"))?.v) === SCHEMA_VERSION)
    check("unrelated v2 rows survive the ledger drop", (await migrated.listModels("kept")).some((m) => m.id === "still-here"))
    check(
      "keys, usage and events survive the ledger drop",
      (await migrated.listKeys()).some((k) => k.id === "key-v2") &&
        (await migrated.readUsage("key-v2", "1d", 1)).req === 4 &&
        (await migrated.recentEvents()).some((e) => e.msg === "old event"),
    )
    await migrated.recordOk("ledger-free", 1, 2)
    check("the store still writes after the drop", (await migrated.stats()).get("ledger-free")?.ttfb_ms === 2)
  }

  console.log("\na v3 marker with a leftover ledger repairs itself")
  {
    const repairPath = join(home, "ledger-repair.db")
    const db = sqliteDb(repairPath)
    await makeStore(db)
    await db.run(V2_LEDGER)
    await db.run("insert into meta (k, v) values ('schema', '3') on conflict(k) do update set v = excluded.v")
    const repaired = await makeStore(db)
    const tables = await db.all<{ name: string }>("select name from sqlite_master where type = 'table'")
    check("a current marker does not hide a leftover ledger", !tables.some((t) => t.name === "ledger"))
    await repaired.recordOk("repair-ledger", 1, 3)
    check("the repaired store still writes", (await repaired.stats()).get("repair-ledger")?.ttfb_ms === 3)
  }

  console.log("\nthe same upgrade over a D1-shaped driver")
  {
    const d1Path = join(home, "d1.db")
    const { d1 } = d1Shim(d1Path)
    const db = d1Db(d1)
    for (const statement of OLD.split(";").map((s) => s.trim()).filter(Boolean)) await db.run(statement)
    await db.run("insert into meta (k, v) values ('schema', '1')")
    await db.run("insert into models (provider, id, tier, vision, embed, seen_at) values ('d1', 'kept', 'large', 0, 0, 9)")
    const store = await makeStore(db)
    const model = (await store.listModels("d1")).find((m) => m.id === "kept")
    check("D1 keeps the v1 row", model?.tier === "large" && model?.seen_at === 9, JSON.stringify(model))
    const version = await db.get<{ v: string }>("select v from meta where k = 'schema'")
    check("D1 lands the current marker and tables", Number(version?.v) === SCHEMA_VERSION && (await store.listTokens()).length === 0)
  }

  console.log("\nthe v2 ledger drop over the D1-shaped driver")
  {
    const d1Path = join(home, "d1-ledger.db")
    const { d1, raw } = d1Shim(d1Path)
    const db = d1Db(d1)
    await makeStore(db)
    await db.run(V2_LEDGER)
    await db.run("insert into ledger (source, fingerprint, win, bucket, req, tok, at) values ('old', 'fp-old', '1d', 1, 9, 90, 1)")
    await db.run("insert into models (provider, id, tier, vision, embed, seen_at) values ('d1', 'kept-v2', 'large', 0, 0, 11)")
    await db.run("insert into keys (id, provider, label, secret, hint, fingerprint, status, created_at, last_ok_at, last_error, cooldown_until) values ('d1-key', 'd1', 'old', 'sealed', 'hint', 'fp-d1', 'active', 1, 0, null, 0)")
    await db.run("insert into usage (key_id, win, bucket, req, tok) values ('d1-key', '1d', 1, 5, 50)")
    await db.run("insert into events (at, level, msg) values (1, 'info', 'd1 event')")
    await db.run("insert into meta (k, v) values ('schema', '2') on conflict(k) do update set v = excluded.v")
    try {
      const store = await makeStore(db)
      const tables = await db.all<{ name: string }>("select name from sqlite_master where type = 'table'")
      check("D1 drops the ledger in one migration batch", !tables.some((t) => t.name === "ledger"))
      check("D1 preserves unrelated rows through the drop", (await store.listModels("d1")).some((m) => m.id === "kept-v2"))
      check(
        "D1 preserves keys, usage and events through the drop",
        (await store.listKeys()).some((k) => k.id === "d1-key") &&
          (await store.readUsage("d1-key", "1d", 1)).req === 5 &&
          (await store.recentEvents()).some((e) => e.msg === "d1 event"),
      )
      await store.recordOk("d1-ledger-free", 1, 4)
      check("D1 writes after the ledger drop", (await store.stats()).get("d1-ledger-free")?.ttfb_ms === 4)
    } finally {
      raw.close()
    }
  }

  console.log("\nthe v3 leftover-ledger repair over the D1-shaped driver")
  {
    const d1Path = join(home, "d1-ledger-repair.db")
    const { d1, raw } = d1Shim(d1Path)
    const db = d1Db(d1)
    await makeStore(db)
    await db.run(V2_LEDGER)
    await db.run("insert into meta (k, v) values ('schema', '3') on conflict(k) do update set v = excluded.v")
    try {
      const store = await makeStore(db)
      const tables = await db.all<{ name: string }>("select name from sqlite_master where type = 'table'")
      check("D1 repairs a current marker with a leftover ledger", !tables.some((t) => t.name === "ledger"))
      await store.recordOk("d1-repair-ledger", 1, 5)
      check("D1 writes after the repair", (await store.stats()).get("d1-repair-ledger")?.ttfb_ms === 5)
    } finally {
      raw.close()
    }
  }

  console.log("\na newer schema is refused")
  {
    const futurePath = join(home, "future.db")
    const db = sqliteDb(futurePath)
    await db.run("create table if not exists meta (k text primary key, v text not null)")
    await db.run("insert into meta (k, v) values ('schema', '99')")
    let refused = false
    try {
      await makeStore(db)
    } catch (err) {
      refused = /newer than this build/.test((err as Error).message)
    }
    check("a build older than its database fails closed", refused)
  }

  console.log("\nthe version marker is written by the migration batch, not before")
  {
    const home2 = mkdtempSync(join(tmpdir(), "brain-mig-order-"))
    const db = sqliteDb(join(home2, "brain.db"))
    for (const statement of OLD.split(";").map((s) => s.trim()).filter(Boolean)) await db.run(statement)
    await db.run("insert into meta (k, v) values ('schema', '1')")
    const store = await makeStore(db)
    // If the marker had been written before the ALTERs, the model query would
    // still fail; this query is the proof that the column is really there.
    await store.upsertModel({ provider: "groq", id: "after", tier: "mid", vision: 0, embed: 0, caps: '{"tools":true}' })
    const row = (await store.listModels("groq")).find((m) => m.id === "after")
    check("the upgraded table accepts a write to the new column", row?.caps === '{"tools":true}', JSON.stringify(row))
    cleanup(home2)
  }

  cleanup(home)

  console.log(`\n${pass} passed, ${fail} failed`)
  if (fail) process.exit(1)
}

await main()
