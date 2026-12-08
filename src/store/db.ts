/**
 * The only storage contract in the project.
 *
 * SQL is written once and runs on both bun:sqlite (local binary) and D1
 * (Cloudflare deployment). Everything is asynchronous so both fit.
 */
export type Params = (string | number | null)[]

/** One statement in an atomic batch (a migration commit). */
export type BatchOp = { sql: string; params?: Params }

export interface BrainDb {
  all<T = Record<string, unknown>>(sql: string, params?: Params): Promise<T[]>
  get<T = Record<string, unknown>>(sql: string, params?: Params): Promise<T | null>
  /** Rows changed, so a conditional reservation can tell whether it won. */
  run(sql: string, params?: Params): Promise<number>
  /**
   * Run statements atomically. Migrations need the DDL and the version marker
   * to land together: a crash between them must not leave a schema that the
   * marker says is current. D1's batch is one transaction; SQLite wraps these
   * in one too.
   */
  batch(ops: BatchOp[]): Promise<void>
  /** Release local file handles. D1 has no equivalent. */
  close?(): void
}
