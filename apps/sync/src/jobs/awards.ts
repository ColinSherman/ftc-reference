import { nowIso, runBatched, upsertStatements } from "@ftcref/db";
import type { ApiAward, FtcApi } from "@ftcref/ftc-api";
import type { Env } from "../env";
import { changed, dataOf, trackedGet } from "../tracked";
import { isInvalidEvent, markRemoved } from "./events";

export async function syncAwards(env: Env, api: FtcApi, season: number, code: string, force = false) {
  let t: Awaited<ReturnType<typeof trackedGet<{ awards: ApiAward[] }>>>;
  try {
    t = await trackedGet<{ awards: ApiAward[] }>(env, api, season, `awards/${code}`, force);
  } catch (e) {
    // FIRST dropped the event: retrying can't help, so flag it (planners then skip it) and stop.
    if (!isInvalidEvent(e)) throw e;
    await markRemoved(env.DB, season, code);
    return 0;
  }
  if (!changed(t)) {
    await env.DB.batch([t.commit()]);
    return 0;
  }
  const now = nowIso();
  const rows = (dataOf(t)?.awards ?? []).map((a) => ({
    season,
    event_code: code,
    award_id: a.awardId,
    series: a.series ?? 0,
    team: a.teamNumber ?? 0,
    name: a.name,
    person_name: a.person,
    updated_at: now,
  }));
  await runBatched(env.DB, [
    ...upsertStatements(env.DB, "awards", rows, ["season", "event_code", "award_id", "series", "team"]),
    t.commit(),
  ]);
  // Event pages are cached by version key; bump it so newly posted awards show without waiting for the TTL.
  await env.CACHE_VER.put(`event:${season}:${code}`, Date.now().toString(36));
  return rows.length;
}
