import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { type FtcApi, FtcApiError } from "@ftcref/ftc-api";
import { describe, expect, it } from "vitest";
import type { Env } from "../env";
import { syncAwards } from "./awards";
import { syncEventMatches } from "./eventMatches";
import { syncEventTeams } from "./eventTeams";

const MIGRATIONS_DIR = join(__dirname, "../../../../packages/db/migrations");
const INVALID = '"Invalid Event Requested : No event was found using the Season 2026 and Event Code GONE"';

function schema() {
  const db = new DatabaseSync(":memory:");
  for (const f of readdirSync(MIGRATIONS_DIR)
    .filter((f) => f.endsWith(".sql"))
    .sort())
    db.exec(readFileSync(join(MIGRATIONS_DIR, f), "utf8"));
  return db;
}

/** Enough of D1 over node:sqlite for the sync jobs' SQL. */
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

function seeded() {
  const db = schema();
  db.exec(`
    INSERT INTO events (season, code, name, date_start, date_end, remote, hybrid, published, updated_at)
    VALUES (2026, 'GONE', 'Cancelled', '2026-10-10', '2026-10-10', 0, 1, 1, '2026-10-10T00:00:00Z');
  `);
  return { db, env: { DB: d1(db) } as unknown as Env };
}

const throwingApi = (status: number, message: string) =>
  ({
    get: async (_season: number, path: string) => {
      throw new FtcApiError(status, path, message);
    },
  }) as unknown as FtcApi;

const removedAt = (db: DatabaseSync) =>
  (
    db.prepare("SELECT removed_at FROM events WHERE season = 2026 AND code = 'GONE'").get() as {
      removed_at: string | null;
    }
  ).removed_at;

describe("invalid event jobs", () => {
  it("eventMatches flags a dropped event and returns without throwing", async () => {
    const { db, env } = seeded();
    await expect(syncEventMatches(env, throwingApi(404, INVALID), 2026, "GONE", true)).resolves.toEqual({
      changed: false,
      rows: 0,
    });
    expect(removedAt(db)).toEqual(expect.any(String));
  });

  it("awards flags a dropped event and returns without throwing", async () => {
    const { db, env } = seeded();
    await expect(syncAwards(env, throwingApi(404, INVALID), 2026, "GONE", true)).resolves.toBe(0);
    expect(removedAt(db)).toEqual(expect.any(String));
  });

  it("eventTeams still flags a dropped event", async () => {
    const { db, env } = seeded();
    await expect(syncEventTeams(env, throwingApi(404, INVALID), 2026, "GONE", true)).resolves.toBe(0);
    expect(removedAt(db)).toEqual(expect.any(String));
  });

  it("still throws other API errors and leaves the event unmarked", async () => {
    const { db, env } = seeded();
    const api = throwingApi(404, "Not Found");
    await expect(syncEventMatches(env, api, 2026, "GONE", true)).rejects.toBeInstanceOf(FtcApiError);
    await expect(syncAwards(env, api, 2026, "GONE", true)).rejects.toBeInstanceOf(FtcApiError);
    expect(removedAt(db)).toBeNull();
  });
});
