# Automatic Telegram vacancy notifications

## What failed

The December 4, 2026 production collection reached 13 of 250 candidates for the operator's profile. The new records failed the preliminary title score before AI, so the Telegram sweep had nothing eligible to send. The account was linked, the bot and webhook responded, and the daily notification cap had room.

A read-only replay compared the old and new candidate selection on the same production cache. Zero of the old first 13 candidates passed the preliminary rules. All 13 of the new first candidates passed. This measures eligibility for analysis. The final notification still depends on the configured score and a successful Telegram response.

## What changed

- Collection prioritizes current role and keyword title matches before limiting the shared pool query. It skips previously handled vacancies for that account and applies the same preliminary rules before spending time on enrichment or AI. Interrupted `new` records and unscored low-priority records can be evaluated when they match again. [Pool selection](src/lib/vacancyPool.ts) · [Collection and recovery](src/lib/collectionPipeline.ts).
- Both automatic delivery paths verify the current profile, linked chat, final score and daily quota. A short PostgreSQL lease serializes the two paths per user. Telegram failures leave the vacancy available for another attempt, and successful delivery writes the status and delivery record together. If Telegram receives a message during a network timeout, a later retry can still duplicate it. [Delivery](src/lib/vacancyTelegramDelivery.ts).
- The sweep retries recent matches up to three days old and records failed sends in `deliveryFailures`. The official HH shared-feed rollout remains separate. This patch uses the existing database schema, Vercel schedule and notification settings. [Sweep](src/app/api/cron/notify-pending/route.ts) · [Schedule](vercel.json).

## Use and verification

Use the active profile under **Settings** and keep **Telegram Bot Notifications** linked. The existing production intervals run during the 07.00 WIB hour for collection and the 13.00 WIB hour for retry. Collection can send an eligible vacancy immediately. The sweep retries when collect-time delivery was deferred or failed. [Vercel Cron timing](https://vercel.com/docs/schedules/cron-jobs/usage-and-pricing).

```powershell
$env:NODE_OPTIONS = '--no-experimental-webstorage'
npm.cmd test -- --maxWorkers=1 --minWorkers=1
npx.cmd tsc --noEmit --incremental false
npm.cmd run lint
npm.cmd run build
```

The workspace passed 173 tests across 33 files, TypeScript, and ESLint with zero errors and 123 warnings. The Windows worktree used `npm.cmd run build -- --webpack` because its dependency directory junction is outside Turbopack's project root. That production build passed. The tests mock Telegram and the analysis provider. An isolated UTF-8 PostgreSQL run verified ranking across 287 synthetic jobs, including punctuation and Cyrillic titles. A separate run used the real PostgreSQL delivery lease and mocked Telegram HTTP to verify a failed delivery, a successful retry, concurrent delivery exclusion, and the quota.

To check actual production delivery, inspect the next scheduled run for `[Pipeline]` or `[NotifyCron]` and an `action=notified` entry for the account. The live alias identifies the deployed commit. If the run has zero qualifying matches, a delivered message may first appear on a later cycle.

## Follow-up on December 5, 2026

The production profile's morning collection shortlisted 176 vacancies and processed zero. Its RSS phase could run past the account deadline. Recent production AI usage also showed repeated failures on the configured legacy Groq, Gemini, and OpenRouter models. A read-only replay found two fresh pending items that satisfied the existing score of 75, the active profile, and basic safety checks.

- Collection reserves most of each account's time for matching and delivery. Its RSS refresh now handles the exact requested query, stops after at most eight seconds, and uses cached results when refresh is incomplete. The cron processes configured profiles in least-recently-served order, two at a time, and continues when a profile fails. [Collection cron](src/app/api/cron/collect-vacancies/route.ts) · [RSS deadline](src/lib/hhPublicVacancyClient.ts).
- The notification sweep delivers ready alerts before it spends time on AI recovery, with per-account limits and a rotating start order. Each account uses its own active profile, score and linked chat. If AI is pending, a fresh vacancy that independently meets the same score and filters can receive a **Rule-based match** alert. That alert omits the cover letter preview, and AI can still fill in the analysis later. The Telegram send records success only when Telegram acknowledges it. [Sweep](src/app/api/cron/notify-pending/route.ts) · [Delivery](src/lib/vacancyTelegramDelivery.ts).
- AI calls respect their caller's deadline. When the configured legacy Groq or Gemini model explicitly returns a retirement or model-not-found error, the router can try the documented free-plan-compatible replacement with the same credentials. Provider logs record the HTTP status. [Provider routing](src/lib/aiProviderRouter.ts) · [Groq deprecations](https://console.groq.com/docs/deprecations) · [Gemini deprecations](https://ai.google.dev/gemini-api/docs/deprecations).

Each user connects their own Telegram chat under **Settings → Telegram Bot Notifications**. A matching active profile and an active chat link make the account eligible for the server scheduler.

The follow-up passed 195 tests across 35 files, TypeScript, the production build, and ESLint with zero errors and 123 existing warnings. Regression tests cover the refresh cutoff, separate chats for two linked accounts, per-account failure isolation, rule-based matching at the existing threshold, and Telegram acknowledgement handling.

```powershell
$env:NODE_OPTIONS = '--no-experimental-webstorage'
npm.cmd test -- --maxWorkers=1 --minWorkers=1
npx.cmd tsc --noEmit --incremental false
npm.cmd run lint
npm.cmd run build
```

## Repeated alerts and sign-in sessions on December 6, 2026

The delivery history showed repeated HH IDs across different days. Six recent alerts also had the same title and employer, with different HH IDs and locations. All six had remote-work signals. Delivery history previously belonged to the vacancy row and could disappear during cleanup.

- The delivery ledger is keyed by account and canonical HH ID. It survives vacancy cleanup. The migration copies existing confirmed automatic and manual deliveries from the application log. Older records whose vacancies and logs were already deleted cannot be reconstructed from that log. [Schema](prisma/schema.prisma) · [Migration](prisma/manual-telegram-vacancy-deliveries.sql).
- A 14-day repost window groups normalized employer and title. Explicitly remote listings can match across locations. On-site listings keep their location in the match. Grouping affects Telegram delivery while the listings stay available on the dashboard. Apply this policy to scheduled delivery, on-demand analysis, and the manual **Send to Telegram** action. [Delivery](src/lib/vacancyTelegramDelivery.ts).
- A Telegram rejection releases the reservation for a retry. If the connection drops after the attempt, the reservation stays in place because Telegram may have accepted the message. An acknowledgement records the send and the app's delivery log together.
- The application JWT and session cookie now use 14 days. Sign-in and renewal of a still-valid session receive that lifetime. [Auth configuration](src/lib/auth.ts) · [Session tests](tests/lib/authSession.test.ts).

Apply the additive migration before deploying the application code. Repeat it after the deployment switches over to capture delivery logs created during the rollout. Use `DATABASE_URL` and `DIRECT_URL` for the intended PostgreSQL environment.

```powershell
npx.cmd prisma db execute --schema prisma/schema.prisma --file prisma/manual-telegram-vacancy-deliveries.sql
npm.cmd run db:generate
$env:NODE_OPTIONS = '--no-experimental-webstorage'
npm.cmd test -- --maxWorkers=1 --minWorkers=1
npx.cmd tsc --noEmit --incremental false
npm.cmd run lint
npm.cmd run build
```

The migration ran twice against a disposable UTF-8 PostgreSQL database. A delivery smoke check with a mocked Telegram response verified that the reservation survives deletion of the original vacancy and its logs. It also covered remote reposts across cities, independent on-site listings and separate accounts, explicit rejection and retry, and a dropped response after an attempted send. The full suite passed 203 tests across 36 files, and TypeScript, lint and the local production build passed. The final targeted transport test covers an ambiguous HTTP 503 response and explicit HTTP 429 rejection.
