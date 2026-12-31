import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { type FetchResult, type FtcApi, FtcApiError } from "@ftcref/ftc-api";
import { describe, expect, it } from "vitest";
import type { Env } from "../env";
import { droppedMatchIds, syncEventMatches } from "./eventMatches";

const MIGRATIONS_DIR = join(__dirname, "../../../../packages/db/migrations");
const MIGRATIONS = readdirSync(MIGRATIONS_DIR)
  .filter((f) => f.endsWith(".sql"))
  .sort()
  .map((f) => readFileSync(join(MIGRATIONS_DIR, f), "utf8"));

function schema() {
  const db = new DatabaseSync(":memory:");
  for (const m of MIGRATIONS) db.exec(m);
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

function envOf(db: DatabaseSync): Env {
  return {
    DB: d1(db),
    CACHE_VER: { put: async () => undefined },
  } as unknown as Env;
}

// --- scores / rankings soft-fail retry --------------------------------------

const QUAL_LM = "Sat, 10 Oct 2026 18:00:00 GMT";
const retryHybridMatch = {
  description: "Qualification 1",
  tournamentLevel: "QUALIFICATION",
  series: 0,
  matchNumber: 1,
  startTime: null,
  actualStartTime: null,
  postResultTime: "2026-10-10T18:00:00Z",
  scoreRedFinal: 100,
  scoreRedFoul: 0,
  scoreRedAuto: 20,
  scoreBlueFinal: 80,
  scoreBlueFoul: 0,
  scoreBlueAuto: 10,
  redWins: true,
  blueWins: false,
  teams: [
    { teamNumber: 1, station: "Red1", surrogate: false, noShow: false, dq: false, onField: true },
    { teamNumber: 2, station: "Blue1", surrogate: false, noShow: false, dq: false, onField: true },
  ],
};

const retryBodies: Record<string, unknown> = {
  "schedule/TEST/qual/hybrid": { schedule: [retryHybridMatch] },
  "schedule/TEST/playoff/hybrid": { schedule: [] },
  "scores/TEST/qual": {
    matchScores: [
      {
        matchLevel: "QUALIFICATION",
        matchSeries: 0,
        matchNumber: 1,
        alliances: [
          { alliance: "Red", autoPoints: 20, teleopPoints: 80, preFoulTotal: 100, totalPoints: 100 },
          { alliance: "Blue", autoPoints: 10, teleopPoints: 70, preFoulTotal: 80, totalPoints: 80 },
        ],
      },
    ],
  },
  "scores/TEST/playoff": { matchScores: [] },
  "rankings/TEST": { rankings: [] },
  "teams?eventCode=TEST": { teams: [], teamCountTotal: 0, teamCountPage: 0, pageCurrent: 1, pageTotal: 1 },
  "alliances/TEST": { alliances: [] },
};

type ScoresMode = "ok" | "empty" | "fail";

function retryApi(opts: { scores: ScoresMode; calls: string[] }): FtcApi {
  return {
    get: async (
      _season: number,
      path: string,
      ifModifiedSince?: string | null,
    ): Promise<FetchResult<unknown>> => {
      opts.calls.push(path);
      if (path.startsWith("scores/") && opts.scores === "fail") {
        throw new FtcApiError(503, path, "unavailable");
      }
      if (path.includes("/hybrid") && ifModifiedSince === QUAL_LM) return { status: "not_modified" };
      const payload =
        path.startsWith("scores/") && opts.scores === "empty"
          ? { matchScores: [] }
          : (retryBodies[path] ?? {});
      const body = JSON.stringify(payload);
      return {
        status: "ok",
        data: payload,
        lastModified: path.includes("/hybrid") ? QUAL_LM : null,
        body,
      };
    },
  } as unknown as FtcApi;
}

function retrySchema() {
  const db = schema();
  db.exec(`
    INSERT OR REPLACE INTO seasons (year, game_name, is_current) VALUES (2026, 'BIOBUZZ', 1);
    INSERT INTO events (season, code, name, date_start, date_end, remote, hybrid, published, updated_at)
    VALUES (2026, 'TEST', 'Test', '2026-10-10', '2026-10-10', 0, 1, 1, '2026-10-10T00:00:00Z');
  `);
  return db;
}

describe("syncEventMatches scores soft-fail", () => {
  it("retries scores on the next poll after the schedule succeeded and scores soft-failed", async () => {
    const db = retrySchema();
    const env = envOf(db);
    const firstCalls: string[] = [];
    await expect(
      syncEventMatches(env, retryApi({ scores: "fail", calls: firstCalls }), 2026, "TEST"),
    ).rejects.toThrow(/soft-failed/);
    expect(firstCalls.some((p) => p.startsWith("scores/"))).toBe(true);
    expect(db.prepare("SELECT COUNT(*) AS n FROM matches WHERE event_code = 'TEST'").get()).toEqual({ n: 1 });
    expect(
      db.prepare("SELECT last_modified FROM sync_state WHERE key = '2026/schedule/TEST/qual/hybrid'").get(),
    ).toBeUndefined();

    const secondCalls: string[] = [];
    const again = await syncEventMatches(env, retryApi({ scores: "ok", calls: secondCalls }), 2026, "TEST");
    expect(again.changed).toBe(true);
    expect(secondCalls.some((p) => p.startsWith("scores/TEST/qual"))).toBe(true);
    expect(db.prepare("SELECT COUNT(*) AS n FROM match_scores").get()).toEqual({ n: 2 });
  });

  it("settles a 200 with no scores yet, so the next poll can 304 without fetching scores", async () => {
    const db = retrySchema();
    const env = envOf(db);
    const firstCalls: string[] = [];
    const first = await syncEventMatches(env, retryApi({ scores: "empty", calls: firstCalls }), 2026, "TEST");
    expect(first.changed).toBe(true);
    expect(firstCalls.some((p) => p.startsWith("scores/"))).toBe(true);

    const secondCalls: string[] = [];
    const again = await syncEventMatches(
      env,
      retryApi({ scores: "empty", calls: secondCalls }),
      2026,
      "TEST",
    );
    expect(again).toEqual({ changed: false, rows: 0 });
    expect(secondCalls.some((p) => p.startsWith("scores/"))).toBe(false);
  });
});

// --- dropped matches and withdrawn teams ------------------------------------

const NOW = "2026-10-28T00:00:00Z";
const CODE = "QUAL";

function hybridMatch(
  level: "QUALIFICATION" | "PLAYOFF",
  n: number,
  opts: { series?: number; played?: boolean } = {},
) {
  const series = opts.series ?? (level === "PLAYOFF" ? 1 : 0);
  const played = !!opts.played;
  return {
    description: `${level} ${n}`,
    tournamentLevel: level,
    series,
    matchNumber: n,
    startTime: NOW,
    actualStartTime: played ? NOW : null,
    postResultTime: played ? NOW : null,
    scoreRedFinal: played ? 100 : null,
    scoreRedFoul: null,
    scoreRedAuto: null,
    scoreBlueFinal: played ? 90 : null,
    scoreBlueFoul: null,
    scoreBlueAuto: null,
    redWins: played,
    blueWins: false,
    teams: [
      { teamNumber: 1, station: "Red1", surrogate: false, noShow: false, dq: false, onField: true },
      { teamNumber: 2, station: "Blue1", surrogate: false, noShow: false, dq: false, onField: true },
    ],
  };
}

function apiTeam(n: number) {
  return {
    teamNumber: n,
    nameFull: `Team ${n}`,
    nameShort: `T${n}`,
    schoolName: null,
    city: null,
    stateProv: null,
    country: null,
    website: null,
    rookieYear: null,
    robotName: null,
    districtCode: null,
    homeCMP: null,
    homeRegion: null,
    displayLocation: null,
  };
}

/** Q1 stays, Q2 is dropped (played, scored, filmed), P1 stays unless a test drops it. Teams 1–3. */
function seeded() {
  const db = schema();
  db.exec(`
    INSERT OR REPLACE INTO seasons (year, game_name, is_current) VALUES (2026, 'BIOBUZZ', 1);
    INSERT INTO events (season, code, name, date_start, date_end, remote, hybrid, published, updated_at, kind,
                        team_count, played_count)
    VALUES (2026, '${CODE}', 'Qualifier', '2026-10-10', '2026-10-10', 0, 1, 1, '${NOW}', 'Qualifier', 3, 2);
    INSERT INTO team_seasons (season, number, updated_at) VALUES
      (2026, 1, '${NOW}'), (2026, 2, '${NOW}'), (2026, 3, '${NOW}');
    INSERT INTO event_teams VALUES (2026, '${CODE}', 1), (2026, '${CODE}', 2), (2026, '${CODE}', 3);
    INSERT INTO matches (id, season, event_code, level, series, match_number, played, updated_at) VALUES
      (10, 2026, '${CODE}', 'Q', 0, 1, 1, '${NOW}'),
      (11, 2026, '${CODE}', 'Q', 0, 2, 1, '${NOW}'),
      (12, 2026, '${CODE}', 'P', 1, 1, 0, '${NOW}');
    INSERT INTO match_teams (match_id, station, alliance, team) VALUES
      (10, 'Red1', 'R', 1), (10, 'Blue1', 'B', 2),
      (11, 'Red1', 'R', 1), (11, 'Blue1', 'B', 3),
      (12, 'Red1', 'R', 1), (12, 'Blue1', 'B', 2);
    INSERT INTO match_scores (match_id, alliance, season, auto, teleop, endgame, np, total, c1, c2, c3, c4, detail, updated_at)
    VALUES (10, 'R', 2026, 0, 0, 0, 100, 100, 0, 0, 0, 0, '{}', '${NOW}'),
           (10, 'B', 2026, 0, 0, 0, 90, 90, 0, 0, 0, 0, '{}', '${NOW}'),
           (11, 'R', 2026, 0, 0, 0, 80, 80, 0, 0, 0, 0, '{}', '${NOW}'),
           (11, 'B', 2026, 0, 0, 0, 70, 70, 0, 0, 0, 0, '{}', '${NOW}');
    INSERT INTO videos (match_id, video_id, source, status, created_at)
    VALUES (11, 'droppedvid1', 'user', 'approved', '${NOW}');
  `);
  return db;
}

type Bodies = Record<string, unknown>;

function mockApi(bodies: Bodies, fail: Record<string, number> = {}, notModified: string[] = []): FtcApi {
  return {
    get: async (_season: number, path: string): Promise<FetchResult<unknown>> => {
      if (notModified.includes(path)) return { status: "not_modified" };
      const status = fail[path];
      if (status) throw new FtcApiError(status, path, "unavailable");
      const data = bodies[path] ?? null;
      const body = JSON.stringify(data);
      return { status: "ok", data, lastModified: NOW, body };
    },
  } as unknown as FtcApi;
}

const row = (db: DatabaseSync, sql: string) => db.prepare(sql).get() as Record<string, unknown>;
const ids = (db: DatabaseSync, sql: string) =>
  (db.prepare(sql).all() as { id?: number; match_number?: number; team?: number }[]).map(
    (r) => r.id ?? r.match_number ?? r.team,
  );

function payloads(opts: {
  qual?: ReturnType<typeof hybridMatch>[];
  play?: ReturnType<typeof hybridMatch>[];
  teams?: ReturnType<typeof apiTeam>[];
}): Bodies {
  return {
    [`schedule/${CODE}/qual/hybrid`]: {
      schedule: opts.qual ?? [hybridMatch("QUALIFICATION", 1, { played: true })],
    },
    [`schedule/${CODE}/playoff/hybrid`]: { schedule: opts.play ?? [hybridMatch("PLAYOFF", 1)] },
    [`scores/${CODE}/qual`]: { matchScores: [] },
    [`scores/${CODE}/playoff`]: { matchScores: [] },
    [`rankings/${CODE}`]: { rankings: [] },
    [`teams?eventCode=${CODE}`]: { teams: opts.teams ?? [apiTeam(1), apiTeam(2)] },
    [`alliances/${CODE}`]: { alliances: [] },
  };
}

describe("droppedMatchIds", () => {
  const held = [
    { id: 10, level: "Q", series: 0, match_number: 1 },
    { id: 11, level: "Q", series: 0, match_number: 2 },
    { id: 12, level: "P", series: 1, match_number: 1 },
  ];
  const seriesOf = (m: { series: number }) => m.series ?? 0;

  it("drops quals missing from a successful qual schedule, and leaves playoffs alone when that fetch is missing", () => {
    expect(
      droppedMatchIds(held, [hybridMatch("QUALIFICATION", 1, { played: true })], null, seriesOf),
    ).toEqual([11]);
  });

  it("drops nothing when both hybrid payloads are missing", () => {
    expect(droppedMatchIds(held, null, null, seriesOf)).toEqual([]);
  });
});

describe("syncEventMatches deletions", () => {
  it("deletes a dropped match and its scores, teams and videos, and a withdrawn team", async () => {
    const db = seeded();
    await syncEventMatches(envOf(db), mockApi(payloads({})), 2026, CODE, true);
    expect(
      ids(
        db,
        `SELECT match_number AS id FROM matches WHERE event_code = '${CODE}' AND level = 'Q' ORDER BY 1`,
      ),
    ).toEqual([1]);
    expect(row(db, "SELECT COUNT(*) AS n FROM matches WHERE id = 11")).toEqual({ n: 0 });
    expect(row(db, "SELECT COUNT(*) AS n FROM match_teams WHERE match_id = 11")).toEqual({ n: 0 });
    expect(row(db, "SELECT COUNT(*) AS n FROM match_scores WHERE match_id = 11")).toEqual({ n: 0 });
    expect(row(db, "SELECT COUNT(*) AS n FROM videos WHERE match_id = 11")).toEqual({ n: 0 });
    expect(ids(db, `SELECT team FROM event_teams WHERE event_code = '${CODE}' ORDER BY team`)).toEqual([
      1, 2,
    ]);
    expect(row(db, `SELECT team_count, played_count FROM events WHERE code = '${CODE}'`)).toEqual({
      team_count: 2,
      played_count: 1,
    });
    expect(row(db, "SELECT COUNT(*) AS n FROM matches WHERE id = 12")).toEqual({ n: 1 });
  });

  it("keeps playoff matches when the playoff hybrid soft-fails", async () => {
    const db = seeded();
    await syncEventMatches(
      envOf(db),
      mockApi(payloads({}), { [`schedule/${CODE}/playoff/hybrid`]: 503 }),
      2026,
      CODE,
      true,
    );
    expect(row(db, "SELECT COUNT(*) AS n FROM matches WHERE id = 11")).toEqual({ n: 0 });
    expect(row(db, "SELECT COUNT(*) AS n FROM matches WHERE id = 12")).toEqual({ n: 1 });
  });

  it("does not wipe the roster on an empty or soft-failed team payload", async () => {
    const empty = seeded();
    await syncEventMatches(envOf(empty), mockApi(payloads({ teams: [] })), 2026, CODE, true);
    expect(ids(empty, `SELECT team FROM event_teams WHERE event_code = '${CODE}' ORDER BY team`)).toEqual([
      1, 2, 3,
    ]);

    const failed = seeded();
    await syncEventMatches(
      envOf(failed),
      mockApi(payloads({}), { [`teams?eventCode=${CODE}`]: 503 }),
      2026,
      CODE,
      true,
    );
    expect(ids(failed, `SELECT team FROM event_teams WHERE event_code = '${CODE}' ORDER BY team`)).toEqual([
      1, 2, 3,
    ]);
  });

  it("does not delete quals when the qual hybrid is a 304", async () => {
    const db = seeded();
    await syncEventMatches(
      envOf(db),
      mockApi(payloads({ play: [] }), {}, [`schedule/${CODE}/qual/hybrid`]),
      2026,
      CODE,
      true,
    );
    expect(row(db, "SELECT COUNT(*) AS n FROM matches WHERE id = 10")).toEqual({ n: 1 });
    expect(row(db, "SELECT COUNT(*) AS n FROM matches WHERE id = 11")).toEqual({ n: 1 });
    expect(row(db, "SELECT COUNT(*) AS n FROM matches WHERE id = 12")).toEqual({ n: 0 });
  });
});
