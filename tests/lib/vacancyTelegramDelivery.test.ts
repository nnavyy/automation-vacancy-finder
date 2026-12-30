import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  claim: vi.fn(), reclaim: vi.fn(), release: vi.fn(), findVacancy: vi.fn(),
  findLink: vi.fn(), findProfile: vi.fn(), count: vi.fn(), sentStatus: vi.fn(), log: vi.fn(),
  transaction: vi.fn(), send: vi.fn(), pastDelivery: vi.fn(), reserveNotice: vi.fn(),
  releaseNotice: vi.fn(), recordReceipt: vi.fn(), fingerprint: vi.fn(), priorLog: vi.fn(),
}));

vi.mock("@/lib/db", () => ({ default: {
  poolQuery: { createMany: mocks.claim, updateMany: mocks.reclaim, deleteMany: mocks.release },
  vacancy: { findFirst: mocks.findVacancy, updateMany: mocks.sentStatus },
  telegramLink: { findFirst: mocks.findLink },
  searchPreference: { findFirst: mocks.findProfile },
  applicationLog: { count: mocks.count, create: mocks.log, findFirst: mocks.priorLog },
  telegramVacancyDelivery: {
    findFirst: mocks.pastDelivery, createMany: mocks.reserveNotice,
    deleteMany: mocks.releaseNotice, update: mocks.recordReceipt,
  },
  $queryRaw: mocks.fingerprint,
  $transaction: mocks.transaction,
} }));
vi.mock("@/lib/telegram", () => ({ sendVacancyNotificationWithReceipt: mocks.send }));

import { notifyAnalyzedVacancy, notifyVacancyManually } from "@/lib/vacancyTelegramDelivery";
import type { AIAnalysisResult } from "@/types";

const analysis: AIAnalysisResult = {
  match_score: 85, recommendation: "apply", best_language: "english", summary: "Fixture",
  match_reasons: [], missing_requirements: [], red_flags: [], cover_letter: "", questions_to_recruiter: [], confidence: 90,
};
const input = {
  userId: "user-a", profileId: "profile-a", vacancyId: "vacancy-a", chatId: "linked-chat-a", language: "en",
  vacancy: { hhId: "500", title: "Frontend Engineer" }, analysis, notes: "Fixture delivery",
};

beforeEach(() => {
  vi.resetAllMocks();
  mocks.claim.mockResolvedValue({ count: 1 });
  mocks.reclaim.mockResolvedValue({ count: 0 });
  mocks.release.mockResolvedValue({ count: 1 });
  mocks.findVacancy.mockResolvedValue({ hhId: "500", title: input.vacancy.title, company: "Fixture Studio" });
  mocks.findLink.mockResolvedValue({ id: "link-a" });
  mocks.findProfile.mockResolvedValue({
    targetRoles: ["Frontend Engineer"], searchKeywordsEn: [], searchKeywordsRu: [],
    minimumScoreToNotify: 75, maxNotificationsPerDay: 2,
  });
  mocks.count.mockResolvedValue(1);
  mocks.send.mockResolvedValue("sent");
  mocks.sentStatus.mockResolvedValue({ count: 1 });
  mocks.log.mockResolvedValue({ id: "log-a" });
  mocks.priorLog.mockResolvedValue(null);
  mocks.pastDelivery.mockResolvedValue(null);
  mocks.reserveNotice.mockResolvedValue({ count: 1 });
  mocks.releaseNotice.mockResolvedValue({ count: 1 });
  mocks.recordReceipt.mockResolvedValue({});
  mocks.fingerprint.mockResolvedValue([{ fingerprint: "fixture-campaign" }]);
  mocks.transaction.mockImplementation((queries: Promise<unknown>[]) => Promise.all(queries));
});

describe("automatic Telegram vacancy delivery", () => {
  it("keeps saved, skipped and applied decisions when a manual send finishes", async () => {
    expect(await notifyVacancyManually(input)).toBe("sent");
    expect(mocks.sentStatus).toHaveBeenCalledWith({
      where: { id: input.vacancyId, userId: input.userId, status: { in: ["new", "analyzed"] } },
      data: { status: "notified" },
    });
  });

  it("keeps a failed send available for retry and records only subsequent success", async () => {
    mocks.send.mockResolvedValueOnce("rejected");
    expect(await notifyAnalyzedVacancy(input)).toBe("failed");
    expect(mocks.releaseNotice).toHaveBeenCalledOnce();
    expect(mocks.sentStatus).not.toHaveBeenCalled();
    expect(mocks.log).not.toHaveBeenCalled();
    expect(await notifyAnalyzedVacancy(input)).toBe("sent");
    expect(mocks.sentStatus).toHaveBeenCalledWith({ where: {
      id: input.vacancyId, userId: input.userId, status: "analyzed",
    }, data: { status: "notified" } });
    expect(mocks.log).toHaveBeenCalledTimes(1);
    expect(mocks.release).toHaveBeenCalledTimes(2);
  });

  it("skips when another worker holds the lease or when the daily cap is reached", async () => {
    mocks.claim.mockResolvedValueOnce({ count: 0 });
    expect(await notifyAnalyzedVacancy(input)).toBe("skipped");
    expect(mocks.findVacancy).not.toHaveBeenCalled();
    mocks.count.mockResolvedValueOnce(2);
    expect(await notifyAnalyzedVacancy(input)).toBe("skipped");
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it("does not deliver a listing after the account link or profile match changes", async () => {
    mocks.findLink.mockResolvedValueOnce(null);
    expect(await notifyAnalyzedVacancy(input)).toBe("skipped");
    mocks.findVacancy.mockResolvedValueOnce({ title: "Teacher", sourceKeyword: "Teaching" });
    expect(await notifyAnalyzedVacancy(input)).toBe("skipped");
    expect(mocks.send).not.toHaveBeenCalled();
    expect(mocks.findLink).toHaveBeenCalledWith(expect.objectContaining({ where: {
      userId: input.userId, isActive: true, telegramChatId: input.chatId,
    } }));
  });

  it("requires a high stored rule score and labels a pending analysis as rule based", async () => {
    expect(await notifyAnalyzedVacancy({ ...input, scoreSource: "rules" })).toBe("sent");
    expect(mocks.findVacancy).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({
      analysis: { ruleScore: { gte: 75 }, aiStatus: { in: ["pending_ai", "pending_limit"] } },
    }) }));
    expect(mocks.send).toHaveBeenCalledWith(input.vacancy, analysis, input.vacancyId, input.chatId, "en", "rules");
  });

  it("does not send the same HH ID again after its local vacancy was recreated", async () => {
    mocks.pastDelivery.mockResolvedValueOnce({ sentAt: new Date("2026-12-04") });
    expect(await notifyAnalyzedVacancy({ ...input, vacancyId: "replacement-vacancy-row" })).toBe("skipped");
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it("checks the same company and role within fourteen days when the HH ID changes", async () => {
    mocks.findVacancy.mockResolvedValueOnce({ hhId: "000501", title: "Frontend Engineer", company: "Fixture Studio" });
    mocks.pastDelivery.mockResolvedValueOnce({ sentAt: new Date() });
    expect(await notifyVacancyManually(input)).toBe("duplicate");
    expect(mocks.pastDelivery).toHaveBeenCalledWith(expect.objectContaining({ where: {
      userId: input.userId,
      OR: [{ hhId: "501" }, { fingerprint: "fixture-campaign", reservedAt: { gte: expect.any(Date) } }],
    } }));
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it("keeps an ambiguous attempt reserved and does not retry it automatically", async () => {
    mocks.send.mockResolvedValueOnce("unknown");
    expect(await notifyAnalyzedVacancy(input)).toBe("failed");
    expect(mocks.reserveNotice).toHaveBeenCalledOnce();
    expect(mocks.releaseNotice).not.toHaveBeenCalled();
    expect(mocks.recordReceipt).not.toHaveBeenCalled();

    mocks.pastDelivery.mockResolvedValueOnce({ sentAt: null });
    expect(await notifyAnalyzedVacancy(input)).toBe("skipped");
    expect(mocks.send).toHaveBeenCalledTimes(1);
  });
});
