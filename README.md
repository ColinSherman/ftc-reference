# FTC-Reference

Fast, dense FIRST Tech Challenge stats and scouting, styled like Baseball-Reference and built on Cloudflare (personal account `a92ff6c4…`).

## Layout

| Path | What it is |
|---|---|
| `packages/db/migrations` | D1 schema (hand-written SQL, `STRICT` tables). Scores and stats live in season-keyed generic tables (`match_scores`, `team_event_stats`, `team_season_stats`); raw API JSON is kept per alliance. |
| `packages/ftc-api` | Typed FTC Events API client: Basic auth, `If-Modified-Since`, an HTML-instead-of-JSON guard, and retry/backoff. |
| `packages/seasons` | One descriptor per season, from SKYSTONE (2019) to BIOBUZZ (2026). Each defines the point formulas (auto/endgame/no-penalty/total/penalties), four headline OPR components (`c1`..`c4`) and the match breakdown rows. Adding a season means adding one descriptor. |
| `packages/stats` | OPR via ridge-regularised least squares (Cholesky). |
| `apps/sync` | `ftcref-sync` Worker: cron planner → Queue → jobs that write D1, archive raw responses to R2, and bump cache versions in KV. |
| `apps/web` | `ftcref-web` Worker: Hono JSX server-rendered HTML, near-zero client JS, version-keyed edge cache. |
| `apps/account` | `ftcref-account` Worker: sign-in (Better Auth, Google + GitHub) and account data in its own D1 (`AUTH_DB`). No public URL: `ftcref-web` forwards `/api/auth/*` and `/api/account/*` to it over the `ACCOUNT` service binding and renders `/login` and `/account` itself, so the public Worker never loads auth code or reads a session. |
| `packages/db/auth-migrations` | Schema for the accounts D1 (Better Auth's tables, plus `api_key`: hashes only). Holds no email, name, photo, provider tokens, IP or user agent; see `docs/auth-plan.md`. |
| `scripts/mock-ftc-api.mjs` | Local mock of the FTC API (one synthetic BIOBUZZ event) for end-to-end testing. |

## How sync works

The FTC API has no webhooks, so we poll, and poll cheaply.

**Cron schedule**
- **Every minute:** the planner picks the events that are due:
  - live, with changes in the last 20 minutes: every minute;
  - live but quiet: every 5 minutes;
  - ended within the last 2 days: hourly.
- **Every 6 hours:** events and leagues.
- **Daily at 09:30 UTC:** teams, plus a forced re-sync of every event from the last 30 days.

**Event jobs**
- Each event job first asks for the qual and playoff hybrid schedules with `If-Modified-Since`.
- If both come back 304, the job stops: 2 requests and about 10 ms.
- Otherwise it fetches scores, rankings, teams and alliances, upserts everything, recomputes OPR and stats for the event, then bumps `event:{season}:{code}` in KV.
- `Last-Modified` values are saved only after the data is written, so a failed write gets retried.

**Observability:** sign in with an admin account, then open `/admin` (on either environment). Admins are
the Google or GitHub accounts listed in `ADMIN_ACCOUNTS` (`apps/account/wrangler.jsonc`, per environment;
locally the dev sign-in user). The tag next to the tabs shows which environment you're on (PRODUCTION / STAGING / LOCAL).
- **Health:** live polling freshness, FTC API errors, *FTC API credentials* (red when the newest
  401/403 is more recent than the last accepted request), *Repeated failures* (jobs that failed 3+ times
  in a row; 6 means retries are used up and the job is likely in the dead-letter queue), the daily
  re-sync, backfill, avatars and YouTube quota.
- **Re-sync an event:** queues a forced `eventMatches` + `awards` job for one event code, then opens the
  sync log filtered to it.
- **`/admin/runs`:** the last 200 jobs, filterable by job, event (`?target=2026/KZASN1`), queue and
  errors.

The sync Worker also serves JSON at `/admin/status` and `/admin/runs` (bearer token), and
`npx wrangler tail [--env staging]` from `apps/sync` streams its live logs.

## Seasons and backfill

Every season since 2019 is loaded through the same pipeline. Historical seasons go through their own queue (`ftcref-backfill`), throttled to about 4 requests per second per consumer, so live polling of the current season never waits behind them.

A per-minute state machine in `apps/sync/src/backfill.ts` processes seasons one at a time, newest first:

1. Queue the season's events, teams and leagues.
2. Once events have landed, queue matches and awards for every competition event.
3. Once the queue has been quiet for 5 minutes, mark the season done.

`/admin/status` shows progress. `POST /admin/backfill?season=YYYY` restarts a season. Both use the admin bearer token.

Remote events (2020–21) have one team per match. They are stored with the team number in `matches.series`, and their match URLs look like `q3t12345`.

## Local development

```bash
pnpm install
pnpm db:migrate:local
pnpm db:migrate:auth:local
cp apps/sync/.dev.vars.example apps/sync/.dev.vars   # set FTC_API_BASE=http://localhost:8790/v2.0 to use the mock
node scripts/mock-ftc-api.mjs                         # terminal 1
pnpm dev:sync                                         # terminal 2 (:8787)
pnpm dev:web                                          # terminal 3 (:8788); apps/web/.dev.vars DEV=1 bypasses the HTML cache
pnpm dev:account                                      # terminal 4 (:8789), optional: /login then has a "Dev sign-in" button
curl -X POST -H "Authorization: Bearer dev-admin-token" localhost:8787/admin/backfill   # reset backfill for the current season
curl "localhost:8787/__scheduled?cron=*+*+*+*+*"     # per-minute cron: queues events, teams, leagues (see backfill.ts)
# Let the backfill queue drain. The state machine waits ≥2 minutes in stage "events" before it queues matches.
sleep 120
curl "localhost:8787/__scheduled?cron=*+*+*+*+*"     # queues matches and awards for the mock event (TESTEVT)
# While backfill_stage is "matches", keep triggering the cron until sync_runs go quiet; marking the season done
# needs ≥10 minutes in that stage plus 5 minutes without backfill activity. Check progress:
curl -H "Authorization: Bearer dev-admin-token" localhost:8787/admin/status
```

Accounts need no OAuth apps locally: `dev:account` runs with `ENV_NAME=local`, which turns on a fixed dev
user and secret that exist only in local mode. Without it running, `/login` says sign-in is unavailable and
everything else works. Run `pnpm db:migrate:auth:local` once (and after pulling a new auth migration).

**API keys:** create one on `/account`, then call
`curl -H "Authorization: Bearer ftcr_…" localhost:8788/api/v1/me`. `ftcref-web` serves `/api/v1/*` and asks
`ftcref-account` (`GET /internal/verify-key`) whose key it is; see `docs/auth-plan.md` Phase 2.

`pnpm test` runs the unit tests, `pnpm typecheck` runs the type checker, and `pnpm lint` runs Biome.

## First deploy (personal Cloudflare account)

1. Run `npx wrangler whoami` and make sure account `a92ff6c4b72094e5030585f2363b940a` is listed.
2. Create the resources:
   - `wrangler d1 create ftcref`
   - `wrangler kv namespace create CACHE_VER`
   - `wrangler r2 bucket create ftcref-raw`
   - `wrangler queues create ftcref-sync-jobs`
   - `wrangler queues create ftcref-sync-dlq`
3. Put the D1 and KV IDs into both `apps/*/wrangler.jsonc` files (replace the `REPLACE_WITH_*` placeholders).
4. Run `pnpm db:migrate:remote`.
5. Set the sync Worker's secrets with `wrangler secret put` (from `apps/sync`): `FTC_API_USER`, `FTC_API_TOKEN`, `ADMIN_TOKEN`. Register for an API token at <https://ftc-events.firstinspires.org/services/API/register>.
6. Run `pnpm deploy`, then start the backfill: `POST /admin/backfill`, followed by `POST /admin/backfill?step=matches`.
7. Attach a custom domain to `ftcref-web`. `caches.default` doesn't run on `*.workers.dev`, so pages aren't edge-cached until you do.

## Environments

Three environments, each with its own data. Nothing outside production ever writes to a production resource.

| | Local | Staging | Production |
|---|---|---|---|
| Web | `pnpm dev:web` (:8788) | `ftcref-web-stage` → <https://stage.ftc-reference.com> | `ftcref-web` → <https://ftc-reference.com> |
| Sync | `pnpm dev:sync` (:8787) | `ftcref-sync-stage` (no cron) | `ftcref-sync` (crons) |
| Accounts | `pnpm dev:account` (:8789), dev sign-in | `ftcref-account-stage`, D1 `ftcref-stage-auth` (never seeded) | `ftcref-account`, D1 `ftcref-auth` |
| D1 | local SQLite in `.wrangler/state` | `ftcref-stage` | `ftcref` |
| KV / queues | local | `ftcref-stage-cache`, `ftcref-stage-*` | `CACHE_VER`, `ftcref-sync-jobs`, `ftcref-backfill`, `ftcref-sync-dlq` |
| Data | mock API (`scripts/mock-ftc-api.mjs`) | copy of production, refreshed monthly | FTC Events API |
| Deployed by | you | every push to a PR (`stage.yml`) | merge to `main` (`deploy.yml`) |
| Migrations | `pnpm db:migrate:local`, `pnpm db:migrate:auth:local` | the PR's migrations, on push | on merge, before the deploy |

**Contributors (including forks)** only need the local setup above: no Cloudflare account and no FTC API
key. Fork PRs can't read repo secrets, so they get no staging deploy. A maintainer can run "Deploy staging"
from the Actions tab on the fork's branch after reading the diff.

## Production deploys

Merging to `main` deploys production. The `.github/workflows/deploy.yml` workflow runs tests, typecheck
and lint, applies D1 migrations (`pnpm db:migrate:remote`, `pnpm db:migrate:auth:remote`), then runs `pnpm deploy`
(sync, account, then web).
Deploys run one at a time and are never cancelled partway. Run it by hand ("Deploy production" in the
Actions tab) only for an emergency. Production migrations run while the old code is still serving, so keep
each migration compatible with the code before it: add columns and tables first, and remove old ones in a
later PR.

## Staging (stage.ftc-reference.com)

Staging is a full copy of the stack with its own D1 (`ftcref-stage`), KV and queues, so a PR's sync code
and migrations can be previewed against real data without touching production. The
`.github/workflows/stage.yml` workflow runs on every push to a PR:

1. Tests, typecheck and lint.
2. `pnpm stage:resources` creates any missing staging D1/KV/queues, fills in their IDs, and fails if any
   staging binding points at a production resource.
3. `pnpm stage:seed --if-empty` copies production into staging if staging has no events yet. Production is
   only exported, never written.
4. `pnpm db:migrate:stage` and `pnpm db:migrate:auth:stage` apply the PR's migrations to staging only. The
   staging accounts DB is never seeded from production, so no real accounts reach staging.
5. Deploys `ftcref-sync-stage`, then `ftcref-account-stage`, then `ftcref-web-stage`.
6. Re-syncs any events listed as `stage-resync: 2026/KZASN1` lines in the PR body, using the PR's sync code.

**Staging data.** The staging sync Worker has no cron, so staging doesn't poll the FTC API on its own.
"Refresh staging data" (`stage-seed.yml`) replaces it with a fresh production copy on the 1st of each month,
or on demand from the Actions tab (run it by hand when a PR needs this week's production data). The copy
leaves out production's `sync_runs` rows (the sync log): every imported row is a billed D1 row written. To preview a change to ingest or scoring, add `stage-resync:` lines to the PR
body (or use the `resync` input when running "Deploy staging" by hand).

**Shared and serialized.** There is one staging environment. Runs are queued (never cancelled), and the
latest push wins. A refresh discards anything a PR changed in staging data. Re-push or re-run the PR to put
its migrations and re-syncs back.

**One-time setup:**
- GitHub Environments (Settings → Environments). `production` has deployment branches limited to
  `main`, and `staging` allows all branches. Each holds a `CLOUDFLARE_API_TOKEN` secret (Workers
  Scripts:Edit, D1:Edit, Workers KV:Edit, Queues:Edit, Zone/DNS:Edit for ftc-reference.com). There is no
  repo-level copy, so only `main` can deploy production. `scripts/workflows.test.ts` fails CI if a job
  reads the token without an environment, or if a workflow uses `pull_request_target`.
- Repo secret `STAGE_ADMIN_TOKEN`: any random string. CI sets it as the staging sync Worker's
  `ADMIN_TOKEN` and uses it for `stage-resync`.
- FTC API credentials for the staging sync Worker. From `apps/sync`, run
  `wrangler secret put FTC_API_USER --env staging`, then the same for `FTC_API_TOKEN`.

### Accounts setup (owner)

- Production D1 `ftcref-auth`: created once (its id is in `apps/account/wrangler.jsonc`). For a new
  `__PROD_*` placeholder in any config, `deploy.yml` refuses to run until it is filled in.
- OAuth apps, one per environment, with callback `https://<host>/api/auth/callback/google` or `.../github`:
  a Google OAuth client (scope `openid` only) and a GitHub OAuth app (no extra scopes needed).
- Admins: add `provider:id` to `ADMIN_ACCOUNTS` in `apps/account/wrangler.jsonc` (both environments) and
  merge. The id is the provider's user id: GitHub's numeric id (`https://api.github.com/users/<login>`)
  or Google's `sub` (the `accountId` in the `account` table).
- Secrets, from `apps/account` (add `--env staging` for staging): `wrangler secret put BETTER_AUTH_SECRET`
  (a long random string), `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GITHUB_CLIENT_ID`,
  `GITHUB_CLIENT_SECRET`. Without `BETTER_AUTH_SECRET` the Worker answers 503 and `/login` says sign-in
  is unavailable; a provider shows up only once both its secrets are set.

### Visit counts (`/admin/traffic`)

The web Worker writes one Workers Analytics Engine data point per human page load (`apps/web/src/visits.ts`;
datasets `ftcref_pageviews` and `ftcref_stage_pageviews`, created on first write). No cookies, no stored IPs,
nothing in D1. To read them on `/admin/traffic`, create an API token with only *Account → Account Analytics →
Read* and, from `apps/web`, `wrangler secret put CF_ANALYTICS_TOKEN` (add `--env staging` for staging). Account
counts on the same page come from `ftcref-account`'s `/internal/stats` (admins only).

## Data terms

Data comes from the FIRST Tech Challenge Events API. Use is non-commercial only, every page links back to the API page (in the footer), and the token must never be committed.
