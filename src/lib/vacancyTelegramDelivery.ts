import type { Prisma } from "@prisma/client";
import prisma from "@/lib/db";
import { PENDING_AI_MAX_AGE_MS, PENDING_AI_STATUSES } from "@/lib/pendingAiRetry";
import { isProfileConfigured } from "@/lib/ruleFilter";
import { matchesProfileVacancyTitle } from "@/lib/scoring";
import { sendVacancyNotificationWithReceipt } from "@/lib/telegram";
import type { AIAnalysisResult, NormalizedVacancy } from "@/types";

const DELIVERY_LEASE_MS = 30_000;
const REPOST_WINDOW_MS = 14 * 24 * 60 * 60 * 1000;
export const TELEGRAM_DELIVERY_ACTIONS = ["notified", "sent_to_telegram"];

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

export async function notifyAnalyzedVacancy(input: Delivery): Promise<"sent" | "failed" | "skipped"> {
  const result = await deliverToLinkedChat(input, input.profileId);
  return result === "duplicate" ? "skipped" : result;
}

type LinkedDelivery = Omit<Delivery, "profileId">;
type DeliveryResult = "sent" | "duplicate" | "failed" | "skipped";

export async function notifyVacancyManually(input: LinkedDelivery): Promise<DeliveryResult> {
  return deliverToLinkedChat(input);
}

/** Serializes each account's attempts and reserves a durable identity before calling Telegram. */
async function deliverToLinkedChat(input: LinkedDelivery, profileId?: string): Promise<DeliveryResult> {
  const { userId, vacancyId, vacancy, analysis, chatId, language, notes, scoreSource, deadline = Infinity } = input;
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
      profileId ? prisma.searchPreference.findFirst({
        where: { id: profileId, userId, isActive: true },
        select: { targetRoles: true, searchKeywordsEn: true, searchKeywordsRu: true, minimumScoreToNotify: true, maxNotificationsPerDay: true },
      }) : Promise.resolve(null),
      prisma.telegramLink.findFirst({ where: { userId, isActive: true, telegramChatId: chatId }, select: { id: true } }),
    ]);
    if (!link || (profileId && (!profile || !isProfileConfigured(profile) || analysis.match_score < profile.minimumScoreToNotify))) return "skipped";

    const dayStart = new Date();
    dayStart.setUTCHours(0, 0, 0, 0);
    const [current, deliveredToday] = await Promise.all([
      prisma.vacancy.findFirst({
        where: {
          id: vacancyId, userId,
          OR: [{ sourceKeyword: null }, { sourceKeyword: { not: "hh-api" } }],
          ...(profile && {
            status: "analyzed", NOT: { hhId: { startsWith: "manual-" } },
            createdAt: { gte: new Date(Date.now() - PENDING_AI_MAX_AGE_MS) },
            analysis: scoreSource === "rules"
              ? { ruleScore: { gte: profile.minimumScoreToNotify }, aiStatus: { in: PENDING_AI_STATUSES } }
              : { matchScore: { gte: profile.minimumScoreToNotify }, aiStatus: { notIn: PENDING_AI_STATUSES } },
          }),
        },
        select: { hhId: true, title: true },
      }),
      profile ? prisma.applicationLog.count({ where: { action: "notified", createdAt: { gte: dayStart }, vacancy: { userId } } }) : 0,
    ]);
    if (!current || (profile && deliveredToday >= profile.maxNotificationsPerDay)) return "skipped";
    if (profile && !matchesProfileVacancyTitle(current.title, {
      targetRoles: strings(profile.targetRoles), searchKeywordsEn: strings(profile.searchKeywordsEn), searchKeywordsRu: strings(profile.searchKeywordsRu),
    })) return "skipped";

    const hhId = current.hhId.trim().replace(/^0+(?=\d+$)/u, "");
    if (!hhId) return "skipped";
    const [fingerprints, priorLog] = await Promise.all([
      prisma.$queryRaw<{ fingerprint: string | null }[]>`
        SELECT telegram_vacancy_fingerprint(title, company, area,
          concat_ws(' ', title, schedule, description, "workFormat"::text, snippet::text)) AS fingerprint
        FROM vacancies WHERE id = ${vacancyId} AND "userId" = ${userId}
      `,
      // Also cover a delivery recorded by an older deployment during the schema cutover.
      prisma.applicationLog.findFirst({ where: { vacancyId, action: { in: TELEGRAM_DELIVERY_ACTIONS } }, select: { id: true } }),
    ]);
    if (priorLog) return "duplicate";
    if (!fingerprints[0]) return "skipped";
    const { fingerprint } = fingerprints[0];
    const priorDelivery = await prisma.telegramVacancyDelivery.findFirst({
      where: { userId, OR: [
        { hhId },
        ...(fingerprint ? [{ fingerprint, reservedAt: { gte: new Date(Date.now() - REPOST_WINDOW_MS) } }] : []),
      ] },
      orderBy: { sentAt: { sort: "desc", nulls: "last" } },
      select: { sentAt: true },
    });
    if (priorDelivery) return priorDelivery.sentAt ? "duplicate" : "skipped";

    const enoughTimeToSend = () => Date.now() + 8_000 < Math.min(expiry.getTime(), deadline);
    if (!enoughTimeToSend()) return "skipped";
    const reservedAt = new Date();
    const reservation = await prisma.telegramVacancyDelivery.createMany({
      data: { userId, hhId, fingerprint, reservedAt }, skipDuplicates: true,
    });
    if (!reservation.count) return "skipped";

    const reserved = { userId, hhId, reservedAt, sentAt: null };
    if (!enoughTimeToSend()) {
      await prisma.telegramVacancyDelivery.deleteMany({ where: reserved });
      return "skipped";
    }
    const receipt = await sendVacancyNotificationWithReceipt(vacancy, analysis, vacancyId, chatId, language, scoreSource);
    if (receipt === "rejected") await prisma.telegramVacancyDelivery.deleteMany({ where: reserved });
    // A dropped response may still have delivered the message, so retain its reservation.
    if (receipt !== "sent") return "failed";
    await prisma.$transaction([
      prisma.telegramVacancyDelivery.update({ where: { userId_hhId: { userId, hhId } }, data: { sentAt: new Date() } }),
      prisma.vacancy.updateMany({
        where: { id: vacancyId, userId, status: profileId ? "analyzed" : { notIn: ["applied_manual", "applied_auto", "applied_hh"] } },
        data: { status: "notified" },
      }),
      prisma.applicationLog.create({ data: { vacancyId, action: profileId ? "notified" : "sent_to_telegram", notes } }),
    ]);
    return "sent";
  } finally {
    await prisma.poolQuery.deleteMany({ where: { key, fetchedAt: expiry } }).catch(() => {
      console.warn("[Telegram] Automatic delivery lease could not be released; it will expire.");
    });
  }
}
