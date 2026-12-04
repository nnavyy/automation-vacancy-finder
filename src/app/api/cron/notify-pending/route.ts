// ============================================================
// HH Job Copilot -- Cron: Notify Pending Vacancies
// ============================================================
// GET /api/cron/notify-pending
// Protected by Authorization: Bearer {CRON_SECRET}
//
// Retries pending AI work and Telegram delivery for recent matches.
// The production schedule is configured in vercel.json.
// ============================================================

import { NextRequest, NextResponse } from "next/server";
import prisma from "@/lib/db";
import { safeEqual } from "@/lib/timingSafe";
import { retryPendingAnalyses, PENDING_AI_MAX_AGE_MS, PENDING_AI_STATUSES } from "@/lib/pendingAiRetry";
import { toSearchPrefData } from "@/lib/collectionPipeline";
import { isProfileConfigured, passesBasicFilter } from "@/lib/ruleFilter";
import { getProfileVacancyTitleKeywords, matchesProfileVacancyTitle } from "@/lib/scoring";
import { notifyAnalyzedVacancy } from "@/lib/vacancyTelegramDelivery";
import type { NormalizedVacancy, HHSalary, AIAnalysisResult, RedFlag } from "@/types";

export const maxDuration = 120;

// -- Helpers --

function toNormalizedVacancy(v: {
  hhId: string; title: string; company: string | null; area: string | null;
  salary: unknown; url: string | null; applyUrl: string | null; apiUrl: string | null;
  experience: string | null; employment: string | null; schedule: string | null;
  workFormat: unknown; snippet: unknown; description: string | null;
  descriptionHash: string | null; sourceKeyword: string | null;
}): NormalizedVacancy {
  return {
    hhId: v.hhId, title: v.title,
    company: v.company ?? undefined, area: v.area ?? undefined,
    salary: (v.salary as HHSalary) ?? undefined,
    url: v.url ?? undefined, applyUrl: v.applyUrl ?? undefined, apiUrl: v.apiUrl ?? undefined,
    experience: v.experience ?? undefined, employment: v.employment ?? undefined,
    schedule: v.schedule ?? undefined,
    workFormat: (v.workFormat as { id: string; name: string }[]) ?? undefined,
    snippet: (v.snippet as { requirement?: string; responsibility?: string }) ?? undefined,
    description: v.description ?? undefined, descriptionHash: v.descriptionHash ?? undefined,
    sourceKeyword: v.sourceKeyword ?? undefined,
  };
}

function readStrings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

function readRedFlags(value: unknown): RedFlag[] {
  return Array.isArray(value) ? value.filter((item: unknown): item is RedFlag => (
    typeof item === "object" && item !== null &&
    "trigger_text" in item && typeof item.trigger_text === "string" &&
    "reason" in item && typeof item.reason === "string" &&
    "severity" in item && (item.severity === "low" || item.severity === "medium" || item.severity === "high")
  )) : [];
}

// -- Route --

export async function GET(req: NextRequest): Promise<NextResponse> {
  const cronSecret = process.env.CRON_SECRET;
  const authHeader = req.headers.get("authorization") || "";

  if (!cronSecret || !safeEqual(authHeader, `Bearer ${cronSecret}`)) {
    return NextResponse.json({ success: false, error: "Unauthorized" }, { status: 401 });
  }

  const summary = {
    usersProcessed: 0,
    notificationsSent: 0,
    deliveryFailures: 0,
    candidates: 0,
    aiRetried: 0,
    aiCompleted: 0,
    aiExpired: 0,
    errors: 0,
  };

  const deadline = Date.now() + 110_000;
  const cutoff = new Date(Date.now() - PENDING_AI_MAX_AGE_MS);

  try {
    const telegramLinks = await prisma.telegramLink.findMany({
      where: { isActive: true, telegramChatId: { not: null } },
      select: { userId: true, telegramChatId: true, language: true },
    });

    if (telegramLinks.length === 0) {
      return NextResponse.json({ success: true, message: "No linked Telegram users.", summary });
    }

    for (const link of telegramLinks) {
      if (Date.now() > deadline) {
        console.warn("[NotifyCron] Approaching deadline, stopping early.");
        break;
      }

      const { userId, telegramChatId, language } = link;
      if (!telegramChatId) continue;

      summary.usersProcessed++;

      try {
        const pref = await prisma.searchPreference.findFirst({
          where: { userId, isActive: true },
        });

        if (!pref || !isProfileConfigured(pref)) continue;
        const searchProfile = toSearchPrefData(pref);
        const titleKeywords = getProfileVacancyTitleKeywords(searchProfile);

        // Re-run AI for vacancies that hit a provider failure earlier, so they can be notified below.
        const retry = await retryPendingAnalyses({
          userId,
          pref: searchProfile,
          deadline,
        });
        summary.aiRetried += retry.retried;
        summary.aiCompleted += retry.completed;
        summary.aiExpired += retry.expired;
        summary.errors += retry.errors;

        const scoreThreshold = pref.minimumScoreToNotify ?? 70;
        const maxPerDay = pref.maxNotificationsPerDay ?? 20;
        const lang = language ?? pref.language ?? "en";

        const todayStart = new Date();
        todayStart.setUTCHours(0, 0, 0, 0);

        let todayNotifiedCount = await prisma.applicationLog.count({
          where: { action: "notified", createdAt: { gte: todayStart }, vacancy: { userId } },
        });

        if (todayNotifiedCount >= maxPerDay) continue;

        const pendingVacancies = await prisma.vacancy.findMany({
          where: {
            userId,
            status: "analyzed",
            createdAt: { gte: cutoff },
            NOT: { hhId: { startsWith: "manual-" } },
            AND: [
              { OR: [{ sourceKeyword: null }, { sourceKeyword: { not: "hh-api" } }] },
              { OR: titleKeywords.map((term) => ({
                title: { contains: term.replace(/[\\%_]/g, "\\$&"), mode: "insensitive" as const },
              })) },
            ],
            analysis: {
              matchScore: { gte: scoreThreshold },
              // Rows still waiting for AI keep a provisional rule score; never alert on those.
              aiStatus: { notIn: PENDING_AI_STATUSES },
            },
          },
          orderBy: [{ createdAt: "desc" }, { id: "desc" }],
          take: Math.min(100, (maxPerDay - todayNotifiedCount) * 3),
          include: {
            analysis: {
              select: {
                matchScore: true, recommendation: true, bestLanguage: true, summary: true,
                matchReasons: true, missingRequirements: true, redFlags: true,
                coverLetter: true, questions: true, confidence: true, aiStatus: true,
              },
            },
          },
        });

        summary.candidates += pendingVacancies.length;

        for (const dbVac of pendingVacancies) {
          if (Date.now() > deadline) break;
          if (todayNotifiedCount >= maxPerDay) break;

          if (dbVac.createdAt < cutoff || dbVac.sourceKeyword === "hh-api") continue;
          const vacancy = toNormalizedVacancy(dbVac);
          if (!matchesProfileVacancyTitle(vacancy.title, searchProfile) || !passesBasicFilter(vacancy, searchProfile).passes) continue;
          const stored = dbVac.analysis;
          if (!stored) continue;
          const recommendation = stored.recommendation;
          const analysis: AIAnalysisResult = {
            match_score: stored.matchScore,
            recommendation: recommendation === "apply" || recommendation === "skip" ? recommendation : "maybe",
            best_language: stored.bestLanguage === "russian" ? "russian" : "english",
            summary: stored.summary ?? "",
            match_reasons: readStrings(stored.matchReasons),
            missing_requirements: readStrings(stored.missingRequirements),
            red_flags: readRedFlags(stored.redFlags),
            cover_letter: stored.coverLetter ?? "",
            questions_to_recruiter: readStrings(stored.questions),
            confidence: stored.confidence ?? 100,
          };

          try {
            const delivery = await notifyAnalyzedVacancy({
              userId, profileId: pref.id, vacancyId: dbVac.id, vacancy, analysis, chatId: telegramChatId,
              language: lang, notes: `[NotifyCron] Score: ${stored.matchScore}/100`,
            });
            if (delivery === "sent") {
              todayNotifiedCount++;
              summary.notificationsSent++;
            } else if (delivery === "failed") {
              summary.deliveryFailures++;
              summary.errors++;
            }
          } catch (notifyErr) {
            console.error(`[NotifyCron] Failed to notify vacancy ${dbVac.id}:`, notifyErr);
            summary.deliveryFailures++;
            summary.errors++;
          }
        }
      } catch (userErr) {
        console.error(`[NotifyCron] Error processing user ${userId}:`, userErr);
        summary.errors++;
      }
    }

    console.log("[NotifyCron] Done --", summary);
    return NextResponse.json({ success: true, summary });
  } catch (err) {
    const message = err instanceof Error ? err.message : "Unknown error";
    return NextResponse.json({ success: false, error: message, summary }, { status: 500 });
  }
}
