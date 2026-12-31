import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { FetchResult, FtcApi } from "@ftcref/ftc-api";
import { describe, expect, it } from "vitest";
import type { Env } from "../env";
import { syncAwards } from "./awards";

const MIGRATIONS_DIR = join(__dirname, "../../../../packages/db/migrations");

function schema() {
  const db = new DatabaseSync(":memory:");
  for (const f of readdirSync(MIGRATIONS_DIR)
    .filter((f) => f.endsWith(".sql"))
    .sort())
    db.exec(readFileSync(join(MIGRATIONS_DIR, f), "utf8"));
  return db;
}

/** D1 over node:sqlite, enough for the awards job's SQL. */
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

const AWARD = {
  awardId: 1,
  eventCode: "QUAL",
  name: "Inspire Award",
  series: 1,
  teamNumber: 1234,
  person: null,
};

function envWithCache() {
  const db = schema();
  const puts: string[] = [];
  const env = {
    DB: d1(db),
    CACHE_VER: {
      put: async (key: string) => {
        puts.push(key);
      },
    },
  } as unknown as Env;
  return { db, env, puts };
}

function apiOk(body: unknown, lastModified: string | null = "Wed, 21 Oct 2026 07:28:00 GMT") {
  const text = JSON.stringify(body);
  return {
    get: async (): Promise<FetchResult<unknown>> => ({
      status: "ok",
      data: body,
      lastModified,
      body: text,
    }),
  } as unknown as FtcApi;
}

function api304() {
  return {
    get: async (): Promise<FetchResult<unknown>> => ({ status: "not_modified" }),
  } as unknown as FtcApi;
}

describe("syncAwards", () => {
  it("writes awards and bumps the event cache version", async () => {
    const { db, env, puts } = envWithCache();
    expect(await syncAwards(env, apiOk({ awards: [AWARD] }), 2026, "QUAL")).toBe(1);
    expect(db.prepare("SELECT name, team FROM awards WHERE event_code = 'QUAL'").get()).toEqual({
      name: "Inspire Award",
      team: 1234,
    });
    expect(puts).toEqual(["event:2026:QUAL"]);
  });

  it("does not bump the cache on a 304", async () => {
    const { env, puts } = envWithCache();
    await syncAwards(env, apiOk({ awards: [AWARD] }), 2026, "QUAL");
    puts.length = 0;
    expect(await syncAwards(env, api304(), 2026, "QUAL")).toBe(0);
    expect(puts).toEqual([]);
  });

  it("does not bump the cache when a 200 has the same body hash", async () => {
    const { env, puts } = envWithCache();
    const api = apiOk({ awards: [AWARD] }, null);
    await syncAwards(env, api, 2026, "QUAL");
    puts.length = 0;
    expect(await syncAwards(env, api, 2026, "QUAL")).toBe(0);
    expect(puts).toEqual([]);
  });
});
