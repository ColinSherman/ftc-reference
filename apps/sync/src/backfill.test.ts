import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { advanceBackfill } from "./backfill";
import type { Env, SyncMessage } from "./env";

const MIGRATIONS_DIR = join(__dirname, "../../../packages/db/migrations");

function schema() {
  const db = new DatabaseSync(":memory:");
  for (const f of readdirSync(MIGRATIONS_DIR)
    .filter((f) => f.endsWith(".sql"))
    .sort())
    db.exec(readFileSync(join(MIGRATIONS_DIR, f), "utf8"));
  return db;
}

/** Enough of D1 over node:sqlite for the backfill SQL. */
function d1(db: DatabaseSync): D1Database {
  const stmt = (sql: string, args: (string | number | null)[] = []) => {
    const run = () => {
      const s = db.prepare(sql);
      if (s.columns().length) return { results: s.all(...args), meta: { changes: 0 } };
      const r = s.run(...args);
      return { results: [], meta: { changes: Number(r.changes) } };
    };
    return {
      bind: (...a: (string | number | null)[]) => stmt(sql, a),
      first: async () => run().results[0] ?? null,
      all: async () => run(),
      run: async () => run(),
    };
  };
  return {
    prepare: (sql: string) => stmt(sql),
    batch: async (stmts: ReturnType<typeof stmt>[]) => Promise.all(stmts.map((s) => s.all())),
  } as unknown as D1Database;
}

const ago = (min: number) => new Date(Date.now() - min * 60_000).toISOString();

describe("advanceBackfill", () => {
  it("does not queue matches or awards for events FIRST already dropped", async () => {
    const db = schema();
    db.exec(`
      UPDATE seasons SET backfill_stage = 'events', backfill_stage_at = '${ago(3)}', backfilled_at = NULL
        WHERE year = 2026;
      UPDATE seasons SET backfilled_at = '2026-01-01T00:00:00Z' WHERE year <> 2026;
      INSERT INTO events (season, code, name, date_start, date_end, remote, hybrid, published, updated_at, kind, removed_at)
      VALUES
        (2026, 'KEEP', 'Kept', '2026-10-10', '2026-10-10', 0, 1, 1, '2026-10-10T00:00:00Z', 'Qualifier', NULL),
        (2026, 'GONE', 'Dropped', '2026-10-11', '2026-10-11', 0, 1, 1, '2026-10-11T00:00:00Z', 'Qualifier', '2026-10-12T00:00:00Z');
    `);
    const queued: SyncMessage[] = [];
    const env = { DB: d1(db) } as unknown as Env;
    await advanceBackfill(env, async (m) => {
      queued.push(...m);
    });
    expect(queued).toEqual([
      { job: "eventMatches", season: 2026, code: "KEEP", force: true },
      { job: "awards", season: 2026, code: "KEEP", force: true },
    ]);
  });

  it("does not repair-queue matches for a removed event", async () => {
    const db = schema();
    db.exec(`
      UPDATE seasons SET backfilled_at = '2026-01-01T00:00:00Z';
      INSERT INTO events (season, code, name, date_start, date_end, remote, hybrid, published, updated_at, kind, removed_at)
      VALUES
        (2026, 'KEEP', 'Kept', '2026-10-10', '2026-10-10', 0, 1, 1, '2026-10-10T00:00:00Z', 'Qualifier', NULL),
        (2026, 'GONE', 'Dropped', '2026-10-11', '2026-10-11', 0, 1, 1, '2026-10-11T00:00:00Z', 'Qualifier', '2026-10-12T00:00:00Z');
      INSERT INTO sync_runs (started_at, job, target, error) VALUES
        ('2026-10-12T00:00:00Z', 'eventMatches', '~2026/KEEP', 'timeout'),
        ('2026-10-12T00:00:00Z', 'eventMatches', '~2026/GONE', 'Invalid Event Requested');
    `);
    const queued: SyncMessage[] = [];
    const env = { DB: d1(db) } as unknown as Env;
    await advanceBackfill(env, async (m) => {
      queued.push(...m);
    });
    expect(queued).toEqual([{ job: "eventMatches", season: 2026, code: "KEEP", force: true }]);
  });
});
