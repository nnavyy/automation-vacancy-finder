import { Prisma } from "@prisma/client";
import { fetchPublicPage } from "@/lib/publicFetch";
// ============================================================
// HH Job Copilot — Collection Pipeline (Multi-User + Load-Balanced)
// ============================================================
// Runs for a specific userId's active SearchPreference.
// Pulls from the shared PoolVacancy vault, enforces the 200-vacancy
// per-profile rolling cap, and applies per-run AI charge balancing.
// ============================================================

import crypto from "crypto";
import prisma from "@/lib/db";
import { fetchVacancyJsonLd, MAX_VACANCIES_PER_USER } from "@/lib/hhPublicVacancyClient";
import { getPoolVacancies } from "@/lib/vacancyPool";
import { buildSearchQueries } from "@/lib/queryBuilder";
import { passesBasicFilter, isProfileConfigured } from "@/lib/ruleFilter";
import { calculateRuleScore, MIN_PRE_ANALYSIS_RULE_SCORE } from "@/lib/scoring";
import { getSimilarFeedbackExamples } from "@/lib/feedbackLearning";
import { analyzeVacancy, buildRuleBasedResult } from "@/lib/aiAnalyzer";
import { notifyAnalyzedVacancy } from "@/lib/vacancyTelegramDelivery";
import { isSafePublicUrl } from "@/lib/security";
import type { NormalizedVacancy, SearchPreferenceData } from "@/types";

// ── Global Load-Balancing Semaphore ──────────────────────────
const MAX_CONCURRENT_PIPELINES = 3;
let activePipelineCount = 0;

export function getActivePipelineLoad(): { active: number; max: number; canAcceptAuto: boolean } {
  return {
    active: activePipelineCount,
    max: MAX_CONCURRENT_PIPELINES,
    canAcceptAuto: activePipelineCount < MAX_CONCURRENT_PIPELINES,
  };
}

// ── Type Helpers ──────────────────────────────────────────────

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function toSearchPrefData(p: any): SearchPreferenceData {
  return {
    id: p.id,
    userId: p.userId,
    name: p.name,
    targetRoles:           (p.targetRoles as string[])           ?? [],
    searchKeywordsEn:      (p.searchKeywordsEn as string[])      ?? [],
    searchKeywordsRu:      (p.searchKeywordsRu as string[])      ?? [],
    requiredSkills:        (p.requiredSkills as string[])         ?? [],
    niceToHaveSkills:      (p.niceToHaveSkills as string[])       ?? [],
    experience:            (p.experience as string[])             ?? [],
    workFormat:            (p.workFormat as string[])             ?? [],
    salaryMinimum:         p.salaryMinimum ?? undefined,
    salaryCurrency:        p.salaryCurrency ?? "RUR",
    excludeKeywords:       (p.excludeKeywords as string[])        ?? [],
    redFlagKeywords:       (p.redFlagKeywords as string[])        ?? [],
    minimumScoreToNotify:  p.minimumScoreToNotify,
    maxNotificationsPerDay: p.maxNotificationsPerDay,
    aiProviderOrder:       (p.aiProviderOrder as string[])        ?? [],
    coverLetterLanguage:   p.coverLetterLanguage,
    resumeText:            p.resumeText,
    portfolioUrl:          p.portfolioUrl ?? undefined,
    isActive:              p.isActive,
  };
}

// ── Pipeline Result Type ──────────────────────────────────────

export interface PipelineResult {
  success: boolean;
  error?: string;
  data?: {
    processed: number;
    saved: number;
    ignored: number;
    analyzed: number;
    notified: number;
    notificationFailures?: number;
    errors: number;
    aiChargesUsed?: number;
  };
}

// ── Main Pipeline ─────────────────────────────────────────────

export async function runCollectionPipeline(
  userId: string,
  options?: { maxDurationMs?: number; maxAiCalls?: number; concurrency?: number }
): Promise<PipelineResult> {
  const maxDurationMs = options?.maxDurationMs ?? 240_000;
  const maxAiCalls = options?.maxAiCalls ?? 35;
  const deadline = Date.now() + maxDurationMs;

  // ── Step 1: Load user's active SearchPreference ───────────
  const prefRaw = await prisma.searchPreference.findFirst({
    where: { userId, isActive: true },
    orderBy: [{ updatedAt: "desc" }, { id: "desc" }],
  });

  if (!prefRaw) {
    return {
      success: false,
      error: "No active search profile found. Please configure one in Settings.",
    };
  }

  if (!isProfileConfigured(prefRaw)) {
    return {
      success: false,
      error: "Please configure your profile (Target Roles or Search Keywords) in Settings before running collection.",
    };
  }

  // Concurrency guard: prevent multiple concurrent crawls on the same profile
  const currentStatus = prefRaw.collectionStatus as {
    running?: boolean;
    startedAt?: string | null;
  } | null;

  if (currentStatus?.running && currentStatus.startedAt) {
    const elapsedMs = Date.now() - new Date(currentStatus.startedAt).getTime();
    const STALE_LOCK_TIMEOUT_MS = 5 * 60 * 1000;
    if (!isNaN(elapsedMs) && elapsedMs < STALE_LOCK_TIMEOUT_MS) {
      return {
        success: false,
        error: "A collection run is already in progress for this profile. Please wait for it to finish.",
      };
    }
    console.warn(`[Pipeline] Stale collection lock detected (${Math.round(elapsedMs / 1000)}s old), resetting.`);
  }

  const startedAt = new Date().toISOString();
  const claimed = await prisma.searchPreference.updateMany({
    where: { id: prefRaw.id, collectionStatus: { equals: prefRaw.collectionStatus ?? Prisma.DbNull } },
    data: { collectionStatus: { running: true, processed: 0, analyzed: 0, saved: 0, total: 0, startedAt } },
  });
  if (claimed.count !== 1) {
    return { success: false, error: "A collection run is already in progress for this profile." };
  }

  activePipelineCount++;
  const summary = { processed: 0, saved: 0, ignored: 0, analyzed: 0, notified: 0, notificationFailures: 0, errors: 0, aiChargesUsed: 0 };
  let vacancies: NormalizedVacancy[] = [];
  try {
    const pref = toSearchPrefData(prefRaw);

    // Pre-fetch candidate's portfolio text once for the entire batch (SSRF protected)
    if (pref.portfolioUrl && isSafePublicUrl(pref.portfolioUrl)) {
      try {
        const res = await fetchPublicPage(pref.portfolioUrl, 4000);
        if (res.ok) {
          const html = await res.text();
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          (pref as any).cachedPortfolioContent = html
            .replace(/<[^>]*>?/gm, " ")
            .replace(/\s\s+/g, " ")
            .trim()
            .slice(0, 1500);
        }
      } catch (err) {
        console.warn("[Pipeline] Failed to pre-fetch portfolio URL:", err);
      }
    }

    // Get user's linked Telegram chatId for notifications
    const telegramLink = await prisma.telegramLink.findFirst({
      where: { userId, isActive: true, telegramChatId: { not: null } },
    });
    const chatId = telegramLink?.telegramChatId ?? undefined;

    // ── Step 2: Collect vacancies from shared PoolVacancy vault ──
    try {
      vacancies = await getPoolVacancies(pref, buildSearchQueries(pref), { deadline });
    } catch (err) {
      console.error("[Pipeline] getPoolVacancies failed:", err);
      return {
        success: false,
        error: `Failed to collect vacancies: ${err instanceof Error ? err.message : String(err)}`,
      };
    }

    console.log(`[Pipeline] Collected ${vacancies.length} pool vacancies for user ${userId}`);

    await prisma.searchPreference.update({
      where: { id: prefRaw.id },
      data: { collectionStatus: { running: true, processed: 0, analyzed: 0, saved: 0, total: vacancies.length, startedAt } },
    });

    let notificationTail: Promise<unknown> = Promise.resolve();

    // ── Step 3: Per-vacancy concurrent pipeline ─────────────────
    const CONCURRENCY = options?.concurrency ?? 5;
    let lastDbStatusUpdate = Date.now();

    const reportProgress = async (force = false) => {
      const now = Date.now();
      if (force || now - lastDbStatusUpdate > 1000) {
        lastDbStatusUpdate = now;
        try {
          await prisma.searchPreference.update({
            where: { id: prefRaw.id },
            data: {
              collectionStatus: {
                running: true,
                processed: summary.processed,
                analyzed: summary.analyzed,
                saved: summary.saved,
                total: vacancies.length,
                startedAt,
              },
            },
          });
        } catch {
          // Ignore transient status reporting errors
        }
      }
    };

    // ── 200-vacancy cap guard per profile ──
    let activeVacancyCount = await prisma.vacancy.count({
      where: {
        userId,
        status: { notIn: ["ignored", "low_priority", "closed"] },
        NOT: { hhId: { startsWith: "manual-" } },
      },
    });

    // Rolling eviction: park lowest-scored unacted vacancies so fresh ones can enter
    if (activeVacancyCount >= MAX_VACANCIES_PER_USER) {
      const evict = await prisma.vacancy.findMany({
        where: { userId, status: { in: ["new", "analyzed"] }, NOT: { hhId: { startsWith: "manual-" } } },
        orderBy: [{ analysis: { matchScore: "asc" } }, { createdAt: "asc" }],
        take: activeVacancyCount - MAX_VACANCIES_PER_USER + 25,
        select: { id: true },
      });
      if (evict.length) {
        await prisma.vacancy.updateMany({
          where: { id: { in: evict.map((v) => v.id) } },
          data: { status: "low_priority" },
        });
        activeVacancyCount -= evict.length;
      }
    }

    const processSingleVacancy = async (vacancy: NormalizedVacancy) => {
      if (Date.now() > deadline) return;

      try {
        let dbVacancyId: string;

        const existing = await prisma.vacancy.findFirst({
          where: { hhId: vacancy.hhId, userId },
          select: { id: true, status: true, descriptionHash: true, analysis: { select: { id: true } } },
        });
        const reconsider = existing?.status === "low_priority" && !existing.analysis;

        // Soft cap reached: only already-stored vacancies may continue
        if ((!existing || reconsider) && activeVacancyCount >= MAX_VACANCIES_PER_USER) {
          summary.processed++;
          await reportProgress();
          return;
        }

        if (existing) {
          summary.processed++;
          await reportProgress();
          if (existing.status !== "new" && !reconsider) return;
          dbVacancyId = existing.id;

          if (reconsider || existing.descriptionHash !== (vacancy.descriptionHash ?? null)) await prisma.vacancy.update({
            where: { id: existing.id },
            data: {
              title:           vacancy.title,
              company:         vacancy.company          ?? null,
              area:            vacancy.area             ?? null,
              salary:          (vacancy.salary as object) ?? null,
              url:             vacancy.url              ?? null,
              applyUrl:        vacancy.applyUrl         ?? null,
              apiUrl:          vacancy.apiUrl           ?? null,
              experience:      vacancy.experience       ?? null,
              employment:      vacancy.employment       ?? null,
              schedule:        vacancy.schedule         ?? null,
              workFormat:      (vacancy.workFormat as object[]) ?? null,
              snippet:         (vacancy.snippet as object)      ?? null,
              description:     vacancy.description      ?? null,
              descriptionHash: vacancy.descriptionHash  ?? null,
              rawData:         (vacancy.rawData as object)      ?? null,
              sourceKeyword:   vacancy.sourceKeyword    ?? null,
              status:          "new",
              filterReason:    null,
            },
          });
          if (reconsider) activeVacancyCount++;
        } else {
          const created = await prisma.vacancy.create({
            data: {
              userId,
              hhId:            vacancy.hhId,
              title:           vacancy.title,
              company:         vacancy.company          ?? null,
              area:            vacancy.area             ?? null,
              salary:          (vacancy.salary as object) ?? null,
              url:             vacancy.url              ?? null,
              applyUrl:        vacancy.applyUrl         ?? null,
              apiUrl:          vacancy.apiUrl           ?? null,
              experience:      vacancy.experience       ?? null,
              employment:      vacancy.employment       ?? null,
              schedule:        vacancy.schedule         ?? null,
              workFormat:      (vacancy.workFormat as object[]) ?? null,
              snippet:         (vacancy.snippet as object)      ?? null,
              description:     vacancy.description      ?? null,
              descriptionHash: vacancy.descriptionHash  ?? null,
              rawData:         (vacancy.rawData as object)      ?? null,
              sourceKeyword:   vacancy.sourceKeyword    ?? null,
              status:          "new",
            },
          });
          dbVacancyId = created.id;
          activeVacancyCount++;
          summary.saved++;
          summary.processed++;
          await reportProgress();
        }

        // ── Basic rule filter ──────────────────────────────────
        const filterResult = passesBasicFilter(vacancy, pref);
        if (!filterResult.passes) {
          await prisma.vacancy.update({
            where: { id: dbVacancyId },
            data: {
              status: "ignored",
              filterReason: filterResult.reason ?? null,
            },
          });
          activeVacancyCount--;
          summary.ignored++;
          await reportProgress();
          return;
        }

        // ── Rule score pre-check on basic snippet/title ────────
        const preScore = calculateRuleScore(vacancy, pref);
        if (preScore.score < MIN_PRE_ANALYSIS_RULE_SCORE) {
          activeVacancyCount--;
          await prisma.vacancy.update({
            where: { id: dbVacancyId },
            data: { status: "low_priority", filterReason: `Initial rule score ${preScore.score}/100` },
          });
          await reportProgress();
          return;
        }

        // ── Enrich with full description if available ──────────
        if (vacancy.url && Date.now() + 20_000 < deadline && !(vacancy.rawData as { poolFull?: boolean } | undefined)?.poolFull) {
          const fullDesc = await fetchVacancyJsonLd(vacancy.url, deadline - 16_000);
          if (fullDesc && fullDesc.length > (vacancy.description?.length || 0)) {
            vacancy.description = fullDesc;
            vacancy.descriptionHash = crypto.createHash("md5").update(fullDesc).digest("hex");
            await prisma.poolVacancy
              .updateMany({
                where: { hhId: vacancy.hhId },
                data: {
                  description: fullDesc,
                  descriptionHash: vacancy.descriptionHash,
                  hasFullDescription: true,
                },
              })
              .catch(() => {});
            await prisma.vacancy.update({
              where: { id: dbVacancyId },
              data: { description: vacancy.description, descriptionHash: vacancy.descriptionHash },
            });
          }
        }

        // ── Rule score check after enrichment ──────────────────
        const ruleScore = calculateRuleScore(vacancy, pref);
        if (ruleScore.score < 20) {
          activeVacancyCount--;
          await prisma.vacancy.update({ where: { id: dbVacancyId }, data: {
            status: "low_priority", filterReason: `Enriched rule score ${ruleScore.score}/100`,
          } });
          await reportProgress();
          return;
        }

        // Save rule-based score immediately so vacancy is NEVER unanalyzed in database
        await prisma.vacancyAnalysis.upsert({
          where: { vacancyId: dbVacancyId },
          create: {
            vacancyId: dbVacancyId,
            matchScore: ruleScore.score,
            ruleScore: ruleScore.score,
            recommendation: ruleScore.score >= 70 ? "apply" : ruleScore.score >= 45 ? "maybe" : "skip",
            aiStatus: "pending_ai",
            bestLanguage: pref.coverLetterLanguage || "ru",
            summary: `Rule-based match score: ${ruleScore.score}/100.`,
            matchReasons: ruleScore.reasons,
          },
          update: {
            ruleScore: ruleScore.score,
          },
        });

        // Reserve delivery time even when analysis providers exhaust their time or quota.
        const aiDeadline = Math.min(Date.now() + 20_000, deadline - (chatId ? 14_000 : 4_000));
        let evaluation: Awaited<ReturnType<typeof analyzeVacancy>>;
        if (summary.aiChargesUsed < maxAiCalls && Date.now() + 1_000 < aiDeadline) {
          summary.aiChargesUsed++;
          const { positive, negative } = await getSimilarFeedbackExamples(vacancy, pref.userId);
          evaluation = await analyzeVacancy(vacancy, [...positive, ...negative], pref, { deadline: aiDeadline });
        } else {
          evaluation = { analysis: buildRuleBasedResult(vacancy, pref), provider: "rule_based", model: "local", aiStatus: "pending_limit" };
        }
        const { provider, model, aiStatus } = evaluation;
        const isPendingAi = aiStatus === "pending_ai" || aiStatus === "pending_limit";
        const analysis = isPendingAi ? buildRuleBasedResult(vacancy, pref) : evaluation.analysis;

        const analysisData = {
          matchScore:          analysis.match_score,
          ruleScore:           ruleScore.score,
          recommendation:      analysis.recommendation,
          bestLanguage:        analysis.best_language,
          summary:             analysis.summary,
          matchReasons:        analysis.match_reasons,
          missingRequirements: analysis.missing_requirements,
          redFlags:            analysis.red_flags as object[],
          coverLetter:         analysis.cover_letter,
          questions:           analysis.questions_to_recruiter,
          confidence:          analysis.confidence,
          aiStatus,
          providerUsed:        provider,
          modelUsed:           model,
        };

        await prisma.vacancyAnalysis.upsert({
          where:  { vacancyId: dbVacancyId },
          create: { vacancyId: dbVacancyId, ...analysisData },
          update: analysisData,
        });

        await prisma.vacancy.update({ where: { id: dbVacancyId }, data: { status: "analyzed" } });
        summary.analyzed++;
        await reportProgress();

        // ── Telegram notification ──────────────────────────────
        const safeRuleMatch = !isPendingAi || (passesBasicFilter(vacancy, pref).passes && analysis.recommendation !== "skip" &&
          !analysis.red_flags.some((flag) => flag.severity === "high"));
        if (safeRuleMatch && analysis.match_score >= pref.minimumScoreToNotify && chatId) {
          const userLang = telegramLink?.language || prefRaw.language || (pref.coverLetterLanguage === "Russian" ? "ru" : "en");
          const delivery = notificationTail.then(() => notifyAnalyzedVacancy({
            userId, profileId: prefRaw.id, vacancyId: dbVacancyId, vacancy, analysis, chatId, language: userLang,
            deadline,
            ...(isPendingAi ? { scoreSource: "rules" } : {}),
            notes: isPendingAi ? `Rule-based score: ${analysis.match_score}/100; AI pending`
              : `Score: ${analysis.match_score}/100, Provider: ${provider} (${model})`,
          }));
          notificationTail = delivery.catch(() => undefined);
          const outcome = await delivery;
          if (outcome === "sent") summary.notified++;
          if (outcome === "failed") {
            summary.notificationFailures++;
            summary.errors++;
          }
        }
      } catch (err) {
        console.error(`[Pipeline] Error processing "${vacancy.title}":`, err);
        summary.errors++;
        summary.processed++;
        await reportProgress();
      }
    };

    // Worker pool execution
    let nextIndex = 0;
    const workers = Array.from({ length: Math.min(CONCURRENCY, vacancies.length) }, async () => {
      while (nextIndex < vacancies.length) {
        if (Date.now() > deadline) {
          console.warn(`[Pipeline] Time budget reached (${maxDurationMs}ms). Worker exiting.`);
          break;
        }
        const itemIdx = nextIndex++;
        await processSingleVacancy(vacancies[itemIdx]);
      }
    });

    await Promise.all(workers);

    // Trim junk (ignored/low-priority/closed) older than 3 days so a profile stays near the cap
    await prisma.vacancy.deleteMany({
      where: {
        userId,
        status: { in: ["ignored", "low_priority", "closed"] },
        updatedAt: { lt: new Date(Date.now() - 3 * 24 * 60 * 60 * 1000) },
      },
    });
    await reportProgress(true);

    console.log("[Pipeline] Done —", summary);
    return { success: true, data: summary };
  } finally {
    activePipelineCount = Math.max(0, activePipelineCount - 1);
    try {
      await prisma.searchPreference.updateMany({
        where: { id: prefRaw.id, collectionStatus: { path: ["startedAt"], equals: startedAt } },
        data: {
          collectionStatus: {
            running: false,
            processed: summary.processed,
            analyzed: summary.analyzed,
            saved: summary.saved,
            total: vacancies.length,
            startedAt,
            finishedAt: new Date().toISOString(),
          },
        },
      });
    } catch (cleanupErr) {
      console.error("[Pipeline] Failed to update final collectionStatus:", cleanupErr);
    }
  }
}
