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
