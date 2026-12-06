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
import { buildRuleBasedResult } from "@/lib/aiAnalyzer";
import { isProfileConfigured, passesBasicFilter } from "@/lib/ruleFilter";
import { getProfileVacancyTitleKeywords, matchesProfileVacancyTitle } from "@/lib/scoring";
import { notifyAnalyzedVacancy, TELEGRAM_DELIVERY_ACTIONS } from "@/lib/vacancyTelegramDelivery";
import type { NormalizedVacancy, HHSalary, AIAnalysisResult, RedFlag, SearchPreferenceData } from "@/types";

export const maxDuration = 120;

const SWEEP_BUDGET_MS = 110_000;
const RETRY_RESERVE_MS = 20_000;
const READY_ACCOUNT_BUDGET_MS = 20_000;
const AI_ACCOUNT_BUDGET_MS = 12_000;
const DELIVERY_RESERVE_MS = 10_000;

type SweepSummary = {
  usersProcessed: number;
  usersDeferred: number;
  notificationsSent: number;
  ruleBasedNotificationsSent: number;
  deliveryFailures: number;
  candidates: number;
  aiRetried: number;
  aiCompleted: number;
  aiExpired: number;
  errors: number;
};

type LinkedAccount = {
  userId: string;
  chatId: string;
  language: string;
  profile: SearchPreferenceData;
  attemptedVacancies: Set<string>;
};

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

async function processWithinBudget<T>(
  items: readonly T[], workers: number, deadline: number, processItem: (item: T) => Promise<void>,
): Promise<void> {
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(workers, items.length) }, async () => {
    while (next < items.length && Date.now() < deadline) {
      await processItem(items[next++]);
    }
  }));
}

async function deliverReadyVacancies(
  account: LinkedAccount, cutoff: Date, deadline: number, summary: SweepSummary,
): Promise<void> {
  const { userId, chatId, language, profile, attemptedVacancies } = account;
  const accountDeadline = Math.min(deadline, Date.now() + READY_ACCOUNT_BUDGET_MS);
  if (Date.now() + DELIVERY_RESERVE_MS >= accountDeadline) return;

  const threshold = profile.minimumScoreToNotify ?? 70;
  const maxPerDay = profile.maxNotificationsPerDay ?? 20;
  const todayStart = new Date();
  todayStart.setUTCHours(0, 0, 0, 0);
  let deliveredToday = await prisma.applicationLog.count({
    where: { action: "notified", createdAt: { gte: todayStart }, vacancy: { userId } },
  });
  if (deliveredToday >= maxPerDay) return;

  const pendingVacancies = await prisma.vacancy.findMany({
    where: {
      userId,
      status: "analyzed",
      createdAt: { gte: cutoff },
      logs: { none: { action: { in: TELEGRAM_DELIVERY_ACTIONS } } },
      NOT: { hhId: { startsWith: "manual-" } },
      ...(attemptedVacancies.size ? { id: { notIn: [...attemptedVacancies] } } : {}),
      AND: [
        { OR: [{ sourceKeyword: null }, { sourceKeyword: { not: "hh-api" } }] },
        { OR: getProfileVacancyTitleKeywords(profile).map((term) => ({
          title: { contains: term.replace(/[\\%_]/g, "\\$&"), mode: "insensitive" as const },
        })) },
      ],
      analysis: { OR: [
        { matchScore: { gte: threshold }, aiStatus: { notIn: PENDING_AI_STATUSES } },
        { ruleScore: { gte: threshold }, aiStatus: { in: PENDING_AI_STATUSES } },
      ] },
    },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    take: Math.min(100, (maxPerDay - deliveredToday) * 3),
    include: {
      analysis: {
        select: {
          matchScore: true, ruleScore: true, recommendation: true, bestLanguage: true, summary: true,
          matchReasons: true, missingRequirements: true, redFlags: true,
          coverLetter: true, questions: true, confidence: true, aiStatus: true,
        },
      },
    },
  });

  summary.candidates += pendingVacancies.length;
  for (const dbVac of pendingVacancies) {
    if (Date.now() + DELIVERY_RESERVE_MS >= accountDeadline || deliveredToday >= maxPerDay) break;
    if (dbVac.createdAt < cutoff || dbVac.sourceKeyword === "hh-api" || attemptedVacancies.has(dbVac.id)) continue;
    const vacancy = toNormalizedVacancy(dbVac);
    if (!matchesProfileVacancyTitle(vacancy.title, profile) || !passesBasicFilter(vacancy, profile).passes) continue;

    const stored = dbVac.analysis;
    if (!stored) continue;
    const useRules = PENDING_AI_STATUSES.includes(stored.aiStatus);
    if (useRules && (stored.ruleScore ?? -1) < threshold) continue;

    const recommendation = stored.recommendation;
    const analysis: AIAnalysisResult = useRules ? buildRuleBasedResult(vacancy, profile) : {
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
    if (analysis.match_score < threshold) continue;

    attemptedVacancies.add(dbVac.id);
    try {
      const delivery = await notifyAnalyzedVacancy({
        userId, profileId: profile.id, vacancyId: dbVac.id, vacancy, analysis, chatId, language,
        notes: `[NotifyCron] Score: ${analysis.match_score}/100`, deadline: accountDeadline,
        ...(useRules ? { scoreSource: "rules" as const } : {}),
      });
      if (delivery === "sent") {
        deliveredToday++;
        summary.notificationsSent++;
        if (useRules) summary.ruleBasedNotificationsSent++;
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
}

// -- Route --

export async function GET(req: NextRequest): Promise<NextResponse> {
  const cronSecret = process.env.CRON_SECRET;
  const authHeader = req.headers.get("authorization") || "";

  if (!cronSecret || !safeEqual(authHeader, `Bearer ${cronSecret}`)) {
    return NextResponse.json({ success: false, error: "Unauthorized" }, { status: 401 });
  }

  const summary: SweepSummary = {
    usersProcessed: 0,
    usersDeferred: 0,
    notificationsSent: 0,
    ruleBasedNotificationsSent: 0,
    deliveryFailures: 0,
    candidates: 0,
    aiRetried: 0,
    aiCompleted: 0,
    aiExpired: 0,
    errors: 0,
  };

  const deadline = Date.now() + SWEEP_BUDGET_MS;
  const cutoff = new Date(Date.now() - PENDING_AI_MAX_AGE_MS);

  try {
    const telegramLinks = await prisma.telegramLink.findMany({
      where: { isActive: true, telegramChatId: { not: null } },
      distinct: ["userId"],
      orderBy: [{ userId: "asc" }, { linkedAt: { sort: "desc", nulls: "last" } }, { id: "asc" }],
      select: { userId: true, telegramChatId: true, language: true },
    });

    if (telegramLinks.length === 0) {
      return NextResponse.json({ success: true, message: "No linked Telegram users.", summary });
    }

    const offset = Math.floor(Date.now() / 86_400_000) % telegramLinks.length;
    const linksInOrder = [...telegramLinks.slice(offset), ...telegramLinks.slice(0, offset)];
    const prepared = new Map<string, LinkedAccount>();
    const readyDeadline = deadline - RETRY_RESERVE_MS;
    await processWithinBudget(linksInOrder, 3, readyDeadline - DELIVERY_RESERVE_MS, async (link) => {
      const { userId, telegramChatId } = link;
      summary.usersProcessed++;
      if (!telegramChatId) return;

      try {
        const pref = await prisma.searchPreference.findFirst({
          where: { userId, isActive: true },
          orderBy: [{ updatedAt: "desc" }, { id: "asc" }],
        });
        if (!pref || !isProfileConfigured(pref)) return;
        const account: LinkedAccount = {
          userId, chatId: telegramChatId, language: link.language ?? pref.language ?? "en",
          profile: toSearchPrefData(pref), attemptedVacancies: new Set(),
        };
        prepared.set(userId, account);
        await deliverReadyVacancies(account, cutoff, readyDeadline, summary);
      } catch (userErr) {
        console.error(`[NotifyCron] Ready delivery failed for user ${userId}:`, userErr);
        summary.errors++;
      }
    });
    summary.usersDeferred = telegramLinks.length - summary.usersProcessed;

    // Network-based AI recovery must never consume the budget for another account's ready alert.
    const retryOrder = linksInOrder.flatMap(({ userId }) => prepared.get(userId) ?? []);
    await processWithinBudget(retryOrder, 2, deadline - DELIVERY_RESERVE_MS, async (account) => {
      try {
        const retry = await retryPendingAnalyses({
          userId: account.userId,
          pref: account.profile,
          deadline: Math.min(Date.now() + AI_ACCOUNT_BUDGET_MS, deadline - DELIVERY_RESERVE_MS),
          limit: 1,
        });
        summary.aiRetried += retry.retried;
        summary.aiCompleted += retry.completed;
        summary.aiExpired += retry.expired;
        summary.errors += retry.errors;
        if (retry.completed > 0) await deliverReadyVacancies(account, cutoff, deadline, summary);
      } catch (userErr) {
        console.error(`[NotifyCron] AI recovery failed for user ${account.userId}:`, userErr);
        summary.errors++;
      }
    });

    console.log("[NotifyCron] Done --", summary);
    return NextResponse.json({ success: true, summary });
  } catch (err) {
    const message = err instanceof Error ? err.message : "Unknown error";
    return NextResponse.json({ success: false, error: message, summary }, { status: 500 });
  }
}
