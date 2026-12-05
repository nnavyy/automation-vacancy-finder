// ============================================================
// Shared Vacancy Pool & Load-Balanced Multi-User Fan-Out
// ============================================================
// One HH crawl per query is cached in PoolVacancy and shared across
// all users whose profile matches the vacancy title or related query keywords.
// Includes staleness-prioritized load balancing so no single user
// monopolizes HH.ru crawl bandwidth.
// ============================================================

import type { PoolVacancy, PrismaClient } from "@prisma/client";
import { setTimeout as delay } from "node:timers/promises";
import prisma from "@/lib/db";
import {
  collectVacanciesForQuery,
  checkVacancyStillOpen,
  MAX_VACANCIES_PER_USER,
} from "@/lib/hhPublicVacancyClient";
import { buildProfileRelatedKeywords, passesBasicFilter } from "@/lib/ruleFilter";
import {
  buildProfileVacancyTitlePatterns,
  calculateRuleScore,
  matchesProfileVacancyTitle,
  MIN_PRE_ANALYSIS_RULE_SCORE,
} from "@/lib/scoring";
import type { HHSalary, NormalizedVacancy, SearchPreferenceData } from "@/types";

const POOL_TTL_MS = 4 * 60 * 60 * 1000;          // refresh a query every 4h
const POOL_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000; // drop rows not seen for 7 days
const POOL_MAX_ROWS = 6000;
const POOL_READ_LIMIT = MAX_VACANCIES_PER_USER + 50; // 250 candidates for 200 per-profile cap
const OPEN_CHECK_BATCH = 40;
const CYRILLIC_UPPER = "АБВГДЕЁЖЗИЙКЛМНОПРСТУФХЦЧШЩЪЫЬЭЮЯ";

// Load-balancing charge limits per sync tick
const MAX_STALE_QUERIES_PER_TICK = 6;
const REFRESH_CONCURRENCY = 2;
const MAX_REFRESH_TIME_MS = 8_000;

const queryKey = (q: string) => `113|${q.trim().toLowerCase()}`;

async function refreshSingleQuery(pref: SearchPreferenceData, query: string, deadline: number): Promise<number> {
  const key = queryKey(query);
  const { vacancies: found, completed } = await collectVacanciesForQuery(pref, query, deadline);
  const ids = found.map((v) => v.hhId);

  if (ids.length > 0) {
    await prisma.poolVacancy.createMany({
      data: found.map((v) => ({
        hhId: v.hhId,
        title: v.title,
        company: v.company ?? null,
        area: v.area ?? null,
        salary: (v.salary as object) ?? undefined,
        url: v.url ?? null,
        description: v.description ?? null,
        descriptionHash: v.descriptionHash ?? null,
        queries: [query],
      })),
      skipDuplicates: true,
    });
    await prisma.poolVacancy.updateMany({
      where: { hhId: { in: ids }, NOT: { queries: { has: query } } },
      data: { queries: { push: query } },
    });
    await prisma.poolVacancy.updateMany({
      where: { hhId: { in: ids } },
      data: { lastSeenAt: new Date() },
    });
  }

  if (completed) {
    await prisma.poolQuery.upsert({
      where: { key },
      create: { key, fetchedAt: new Date() },
      update: { fetchedAt: new Date() },
    });
  }

  return ids.length;
}

/**
 * Load-balanced query refresher: checks all queries in a single batch query,
 * picks at most MAX_STALE_QUERIES_PER_TICK stalest/missing queries, and refreshes
 * them with controlled concurrency so HH.ru is never flooded.
 */
export async function refreshStalePoolQueries(
  pref: SearchPreferenceData,
  queries: string[],
  deadline: number,
): Promise<number> {
  if (queries.length === 0 || Date.now() >= deadline) return 0;

  const uniqueQueries = Array.from(new Set(queries.map((q) => q.trim()).filter(Boolean)));
  const keys = uniqueQueries.map(queryKey);

  const existingMarkers = await prisma.poolQuery.findMany({
    where: { key: { in: keys } },
  });
  const markerMap = new Map(existingMarkers.map((m) => [m.key, m.fetchedAt.getTime()]));
  const now = Date.now();

  // Sort queries: never-fetched first (0), then oldest fetchedAt first
  const staleQueries = uniqueQueries
    .filter((q) => {
      const lastFetched = markerMap.get(queryKey(q)) ?? 0;
      return now - lastFetched >= POOL_TTL_MS;
    })
    .sort((a, b) => {
      const timeA = markerMap.get(queryKey(a)) ?? 0;
      const timeB = markerMap.get(queryKey(b)) ?? 0;
      return timeA - timeB;
    })
    .slice(0, MAX_STALE_QUERIES_PER_TICK);

  if (staleQueries.length === 0) return 0;

  let nextIdx = 0;
  let totalIngested = 0;
  const workers = Array.from(
    { length: Math.min(REFRESH_CONCURRENCY, staleQueries.length) },
    async () => {
      while (nextIdx < staleQueries.length && Date.now() < deadline) {
        const q = staleQueries[nextIdx++];
        try {
          totalIngested += await refreshSingleQuery(pref, q, deadline);
        } catch (err) {
          console.error(`[Pool] refresh failed for "${q}":`, err);
        }
        const remaining = deadline - Date.now();
        if (nextIdx < staleQueries.length && remaining > 0) {
          await delay(Math.min(600 + Math.random() * 400, remaining));
        }
      }
    },
  );

  await Promise.all(workers);
  return totalIngested;
}

/**
 * Shortlists fresh, unprocessed candidates with the profile's explicit title matches first.
 * Other related matches compete for the remaining slots and pass the same preliminary filters.
 */
export async function getPoolVacancies(
  pref: SearchPreferenceData,
  queries: string[],
  options: { deadline?: number } = {},
): Promise<NormalizedVacancy[]> {
  const now = Date.now();
  const remaining = (options.deadline ?? Infinity) - now;
  // Keep most of each profile's time for matching, analysis, and delivery.
  const refreshDeadline = now + Math.min(MAX_REFRESH_TIME_MS, Math.floor(remaining / 4));
  await refreshStalePoolQueries(pref, queries, refreshDeadline).catch(() => {
    console.warn("[Pool] Refresh unavailable; using cached listings.");
  });
  return getCachedPoolVacancies(prisma, pref, queries);
}

/** Reads the existing pool without refreshing it, including inside a read-only transaction. */
export async function getCachedPoolVacancies(
  db: Pick<PrismaClient, "$queryRaw">,
  pref: SearchPreferenceData,
  queries: string[],
): Promise<NormalizedVacancy[]> {
  const relatedTerms = buildProfileRelatedKeywords(pref).slice(0, 25);
  const titlePatterns = buildProfileVacancyTitlePatterns(pref);
  const cutoff = new Date(Date.now() - POOL_MAX_AGE_MS);
  const rows = await db.$queryRaw<PoolVacancy[]>`
    SELECT candidate.*
    FROM (
      SELECT pool.*, folded.title AS folded_title, folded.title ~ ANY(${titlePatterns}::text[]) AS title_match
      FROM pool_vacancies AS pool
      CROSS JOIN LATERAL (
        SELECT lower(translate(pool.title, ${CYRILLIC_UPPER}, ${CYRILLIC_UPPER.toLowerCase()})) AS title
      ) AS folded
      WHERE pool."lastSeenAt" >= ${cutoff}
        AND NOT ('hh-api' = ANY(pool.queries))
        AND NOT EXISTS (
          SELECT 1 FROM vacancies AS prior
          WHERE prior."userId" = ${pref.userId ?? null}::text AND prior."hhId" = pool."hhId"
            AND (prior.status NOT IN ('new', 'low_priority') OR (
              prior.status = 'low_priority' AND EXISTS (
                SELECT 1 FROM vacancy_analyses AS analysis WHERE analysis."vacancyId" = prior.id
              )
            ))
        )
    ) AS candidate
    WHERE candidate.title_match OR candidate.queries && ${queries}::text[]
      OR EXISTS (
        SELECT 1 FROM unnest(${relatedTerms}::text[]) AS related(term)
        WHERE strpos(candidate.folded_title, related.term) > 0
      )
    ORDER BY candidate.title_match DESC, candidate."lastSeenAt" DESC, candidate."hhId" DESC
    LIMIT ${POOL_READ_LIMIT}
  `;

  const ranked = rows.flatMap((r) => {
    const vacancy: NormalizedVacancy = {
      hhId: r.hhId,
      title: r.title,
      company: r.company ?? undefined,
      area: r.area ?? undefined,
      salary: (r.salary as HHSalary | null) ?? undefined,
      url: r.url ?? undefined,
      applyUrl: r.url ?? undefined,
      apiUrl: `https://api.hh.ru/vacancies/${r.hhId}`,
      description: r.description ?? undefined,
      descriptionHash: r.descriptionHash ?? undefined,
      sourceKeyword: r.queries[0] ?? pref.targetRoles?.[0] ?? "pool",
      rawData: r.hasFullDescription ? ({ poolFull: true } as never) : undefined,
      snippet: { requirement: r.description ?? undefined },
    };
    if (!passesBasicFilter(vacancy, pref).passes) return [];
    const score = calculateRuleScore(vacancy, pref).score;
    if (score < MIN_PRE_ANALYSIS_RULE_SCORE) return [];
    return [{ vacancy, score, titleMatch: Number(matchesProfileVacancyTitle(vacancy.title, pref)) }];
  });

  return ranked.sort((a, b) => b.titleMatch - a.titleMatch || b.score - a.score).map(({ vacancy }) => vacancy);
}

/** Deletes stale/closed/over-cap pool rows and expired query markers. */
export async function purgePool() {
  const now = Date.now();
  const stale = await prisma.poolVacancy.deleteMany({
    where: { lastSeenAt: { lt: new Date(now - POOL_MAX_AGE_MS) } },
  });
  await prisma.poolQuery.deleteMany({
    where: { fetchedAt: { lt: new Date(now - POOL_MAX_AGE_MS) } },
  });

  // Probe the least recently checked rows; delete the ones HH no longer serves.
  const batch = await prisma.poolVacancy.findMany({
    orderBy: { checkedAt: "asc" },
    take: OPEN_CHECK_BATCH,
    select: { hhId: true },
  });
  const closedIds: string[] = [];
  const openIds: string[] = [];
  await Promise.all(
    batch.map(async ({ hhId }) =>
      ((await checkVacancyStillOpen(hhId)) ? openIds : closedIds).push(hhId),
    ),
  );
  if (closedIds.length) {
    await prisma.poolVacancy.deleteMany({ where: { hhId: { in: closedIds } } });
  }
  if (openIds.length) {
    await prisma.poolVacancy.updateMany({
      where: { hhId: { in: openIds } },
      data: { checkedAt: new Date() },
    });
  }

  // Hard size cap: drop the oldest rows beyond POOL_MAX_ROWS.
  let capped = 0;
  const total = await prisma.poolVacancy.count();
  if (total > POOL_MAX_ROWS) {
    const cutoff = await prisma.poolVacancy.findMany({
      orderBy: { lastSeenAt: "desc" },
      skip: POOL_MAX_ROWS,
      take: 1,
      select: { lastSeenAt: true },
    });
    if (cutoff[0]) {
      capped = (
        await prisma.poolVacancy.deleteMany({
          where: { lastSeenAt: { lte: cutoff[0].lastSeenAt } },
        })
      ).count;
    }
  }

  return { stale: stale.count, closed: closedIds.length, capped };
}
