import type { Prisma } from "@prisma/client";
import prisma from "@/lib/db";
import { PENDING_AI_MAX_AGE_MS, PENDING_AI_STATUSES } from "@/lib/pendingAiRetry";
import { isProfileConfigured } from "@/lib/ruleFilter";
import { matchesProfileVacancyTitle } from "@/lib/scoring";
import { sendVacancyNotificationToUser } from "@/lib/telegram";
import type { AIAnalysisResult, NormalizedVacancy } from "@/types";

const DELIVERY_LEASE_MS = 30_000;

type Delivery = {
  userId: string;
  profileId: string;
  vacancyId: string;
  vacancy: NormalizedVacancy;
  analysis: AIAnalysisResult;
  chatId: string;
  language: string;
  notes: string;
  scoreSource?: "rules";
  deadline?: number;
};

function strings(value: Prisma.JsonValue): string[] {
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : [];
}

/** Serializes automatic sends per account across collection and the retry cron. */
export async function notifyAnalyzedVacancy(input: Delivery): Promise<"sent" | "failed" | "skipped"> {
  const { userId, profileId, vacancyId, vacancy, analysis, chatId, language, notes, scoreSource, deadline = Infinity } = input;
  if (!chatId || vacancy.sourceKeyword === "hh-api" || Date.now() + 8_000 >= deadline) return "skipped";
  if (scoreSource === "rules" && (analysis.recommendation === "skip" || analysis.red_flags.some((flag) => flag.severity === "high"))) return "skipped";

  const key = `telegram-notify:user:${userId}`;
  const expiry = new Date(Date.now() + DELIVERY_LEASE_MS);
  const created = await prisma.poolQuery.createMany({ data: { key, fetchedAt: expiry }, skipDuplicates: true });
  if (!created.count) {
    const claimed = await prisma.poolQuery.updateMany({
      where: { key, fetchedAt: { lte: new Date() } }, data: { fetchedAt: expiry },
    });
    if (!claimed.count) return "skipped";
  }

  try {
    const [profile, link] = await Promise.all([
      prisma.searchPreference.findFirst({
        where: { id: profileId, userId, isActive: true },
        select: { targetRoles: true, searchKeywordsEn: true, searchKeywordsRu: true, minimumScoreToNotify: true, maxNotificationsPerDay: true },
      }),
      prisma.telegramLink.findFirst({ where: { userId, isActive: true, telegramChatId: chatId }, select: { id: true } }),
    ]);
    if (!profile || !link || !isProfileConfigured(profile) || analysis.match_score < profile.minimumScoreToNotify) return "skipped";

    const dayStart = new Date();
    dayStart.setUTCHours(0, 0, 0, 0);
    const [current, deliveredToday] = await Promise.all([
      prisma.vacancy.findFirst({
        where: {
          id: vacancyId, userId, status: "analyzed", NOT: { hhId: { startsWith: "manual-" } },
          createdAt: { gte: new Date(Date.now() - PENDING_AI_MAX_AGE_MS) },
          OR: [{ sourceKeyword: null }, { sourceKeyword: { not: "hh-api" } }],
          analysis: scoreSource === "rules"
            ? { ruleScore: { gte: profile.minimumScoreToNotify }, aiStatus: { in: PENDING_AI_STATUSES } }
            : { matchScore: { gte: profile.minimumScoreToNotify }, aiStatus: { notIn: PENDING_AI_STATUSES } },
        },
        select: { title: true },
      }),
      prisma.applicationLog.count({ where: { action: "notified", createdAt: { gte: dayStart }, vacancy: { userId } } }),
    ]);
    if (!current || deliveredToday >= profile.maxNotificationsPerDay || Date.now() + 8_000 >= Math.min(expiry.getTime(), deadline)) return "skipped";
    if (!matchesProfileVacancyTitle(current.title, {
      targetRoles: strings(profile.targetRoles), searchKeywordsEn: strings(profile.searchKeywordsEn), searchKeywordsRu: strings(profile.searchKeywordsRu),
    })) return "skipped";

    if (!(await sendVacancyNotificationToUser(vacancy, analysis, vacancyId, chatId, language, scoreSource))) return "failed";
    await prisma.$transaction([
      prisma.vacancy.updateMany({ where: { id: vacancyId, userId, status: "analyzed" }, data: { status: "notified" } }),
      prisma.applicationLog.create({ data: { vacancyId, action: "notified", notes } }),
    ]);
    return "sent";
  } finally {
    await prisma.poolQuery.deleteMany({ where: { key, fetchedAt: expiry } }).catch(() => {
      console.warn("[Telegram] Automatic delivery lease could not be released; it will expire.");
    });
  }
}
