import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const mock = vi.hoisted(() => ({
  links: vi.fn(),
  profile: vi.fn(),
  notifyCount: vi.fn(),
  vacancies: vi.fn(),
  retryAi: vi.fn(),
  delivery: vi.fn(),
}));

vi.mock("@/lib/db", () => ({
  default: {
    telegramLink: { findMany: mock.links },
    searchPreference: { findFirst: mock.profile },
    vacancy: { findMany: mock.vacancies },
    applicationLog: { count: mock.notifyCount },
  },
}));
vi.mock("@/lib/pendingAiRetry", () => ({
  retryPendingAnalyses: mock.retryAi,
  PENDING_AI_STATUSES: ["pending_ai", "pending_limit"],
  PENDING_AI_MAX_AGE_MS: 3 * 24 * 60 * 60 * 1000,
}));
vi.mock("@/lib/collectionPipeline", () => ({ toSearchPrefData: (value: unknown) => value }));
vi.mock("@/lib/vacancyTelegramDelivery", () => ({
  notifyAnalyzedVacancy: mock.delivery,
  TELEGRAM_DELIVERY_ACTIONS: ["notified", "sent_to_telegram"],
}));

import { GET } from "@/app/api/cron/notify-pending/route";

const request = (authorized = true) => new NextRequest("https://example.test/api/cron/notify-pending", {
  headers: { Authorization: authorized ? "Bearer notify-test-secret" : "Bearer incorrect" },
});

const profile = {
  id: "active-profile",
  targetRoles: ["Frontend Engineer"], searchKeywordsEn: ["React"], searchKeywordsRu: [],
  requiredSkills: [], niceToHaveSkills: [], experience: [], workFormat: [],
  excludeKeywords: ["gambling"], redFlagKeywords: [], minimumScoreToNotify: 75,
  maxNotificationsPerDay: 2, language: "en",
};

const row = (id: string, title: string, options: Partial<{
  description: string; daysOld: number; sourceKeyword: string;
}> = {}) => ({
  id, title, hhId: id, status: "analyzed", company: null, area: null, salary: null,
  url: `https://hh.ru/vacancy/${id}`, applyUrl: null, apiUrl: null, experience: null, employment: null,
  schedule: null, workFormat: null, snippet: null, description: options.description ?? null,
  descriptionHash: null, sourceKeyword: options.sourceKeyword ?? null,
  createdAt: new Date(Date.now() - (options.daysOld ?? 0) * 86_400_000),
  analysis: { matchScore: 85, recommendation: "apply", bestLanguage: "en", aiStatus: "completed" },
});

beforeEach(() => {
  vi.clearAllMocks();
  process.env.CRON_SECRET = "notify-test-secret";
  mock.links.mockResolvedValue([{ userId: "owner", telegramChatId: "owned-chat", language: "en" }]);
  mock.profile.mockResolvedValue(profile);
  mock.notifyCount.mockResolvedValue(0);
  mock.vacancies.mockResolvedValue([]);
  mock.retryAi.mockResolvedValue({ retried: 0, completed: 0, expired: 0, errors: 0 });
  mock.delivery.mockReset().mockResolvedValue("sent");
});

describe("scheduled Telegram notifications", () => {
  it("checks authentication before loading a linked chat", async () => {
    expect((await GET(request(false))).status).toBe(401);
    expect(mock.links).not.toHaveBeenCalled();
    expect(mock.delivery).not.toHaveBeenCalled();
  });

  it("sends only recent vacancies matching the current profile and excludes official records", async () => {
    mock.vacancies.mockResolvedValue([
      row("1", "Designer", { sourceKeyword: "React" }),
      row("2", "Reactive Biologist"),
      row("3", "Frontend Engineer", { description: "Gambling apps" }),
      row("4", "Frontend Engineer", { sourceKeyword: "hh-api" }),
      row("5", "Frontend Engineer", { daysOld: 4 }),
      row("6", "Senior Frontend Engineer"),
    ]);
    const response = await GET(request());

    expect(response.status).toBe(200);
    expect(mock.vacancies).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ userId: "owner", status: "analyzed", createdAt: { gte: expect.any(Date) } }),
    }));
    expect(mock.delivery).toHaveBeenCalledTimes(1);
    expect(mock.delivery).toHaveBeenCalledWith(expect.objectContaining({
      userId: "owner", profileId: "active-profile", vacancyId: "6", chatId: "owned-chat",
    }));
    expect(await response.json()).toMatchObject({ summary: { notificationsSent: 1, deliveryFailures: 0, errors: 0 } });
  });

  it("counts a rejected send and continues without consuming the daily allowance", async () => {
    mock.notifyCount.mockResolvedValue(1);
    mock.vacancies.mockResolvedValue([row("1", "React Developer"), row("2", "Frontend Engineer"), row("3", "React Engineer")]);
    mock.delivery.mockResolvedValueOnce("failed").mockResolvedValueOnce("sent");
    const response = await GET(request());

    expect(await response.json()).toMatchObject({ summary: { notificationsSent: 1, deliveryFailures: 1, errors: 1 } });
    expect(mock.delivery.mock.calls.map(([input]) => input.vacancyId)).toEqual(["1", "2"]);
  });

  it("does not send or analyze a historical backlog when the active profile has no role terms", async () => {
    mock.profile.mockResolvedValue({ ...profile, targetRoles: [], searchKeywordsEn: [] });
    await GET(request());
    expect(mock.retryAi).not.toHaveBeenCalled();
    expect(mock.vacancies).not.toHaveBeenCalled();
    expect(mock.delivery).not.toHaveBeenCalled();
  });

  it("delivers the same posting independently to each eligible account's linked chat", async () => {
    const configuredLinks = [
      { userId: "a", telegramChatId: "chat-a", language: "en", isActive: true },
      { userId: "b", telegramChatId: "chat-b", language: "ru", isActive: true },
      { userId: "inactive", telegramChatId: "stale-chat", language: "en", isActive: false },
      { userId: "unlinked", telegramChatId: null, language: "en", isActive: true },
    ];
    mock.links.mockImplementation(async ({ where }) => configuredLinks.filter((link) => (
      link.isActive === where.isActive && link.telegramChatId !== where.telegramChatId.not
    )));
    mock.profile.mockImplementation(async ({ where }) => ({ ...profile, id: `profile-${where.userId}` }));
    mock.vacancies.mockImplementation(async ({ where }) => [
      { ...row(`stored-${where.userId}`, "Senior Frontend Engineer"), hhId: "12345" },
      row(`off-profile-${where.userId}`, "Designer"),
      row(`old-${where.userId}`, "Frontend Engineer", { daysOld: 4 }),
    ]);

    const response = await GET(request());

    expect(await response.json()).toMatchObject({ summary: { usersProcessed: 2, notificationsSent: 2, deliveryFailures: 0 } });
    expect(mock.delivery).toHaveBeenCalledTimes(2);
    expect(mock.delivery).toHaveBeenCalledWith(expect.objectContaining({
      userId: "a", profileId: "profile-a", vacancyId: "stored-a", chatId: "chat-a", language: "en",
      vacancy: expect.objectContaining({ hhId: "12345" }),
    }));
    expect(mock.delivery).toHaveBeenCalledWith(expect.objectContaining({
      userId: "b", profileId: "profile-b", vacancyId: "stored-b", chatId: "chat-b", language: "ru",
      vacancy: expect.objectContaining({ hhId: "12345" }),
    }));
  });

  it("processes ready alerts for all linked accounts before a slow AI retry can exhaust the run", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-04T06:00:00Z"));
    try {
      mock.links.mockResolvedValue([
        { userId: "a", telegramChatId: "chat-a", language: "en" },
        { userId: "b", telegramChatId: "chat-b", language: "en" },
      ]);
      mock.profile.mockImplementation(async ({ where }) => ({ ...profile, id: `profile-${where.userId}` }));
      mock.vacancies.mockImplementation(async ({ where }) => [row(`ready-${where.userId}`, "Frontend Engineer")]);
      mock.delivery.mockImplementation(async (input) => input.userId === "a" ? "failed" : "sent");
      mock.retryAi.mockImplementationOnce(async () => {
        vi.setSystemTime(Date.now() + 111_000);
        return { retried: 1, completed: 0, expired: 0, errors: 0 };
      });

      const response = await GET(request());

      expect(await response.json()).toMatchObject({ summary: { usersProcessed: 2, notificationsSent: 1, deliveryFailures: 1 } });
      expect(mock.delivery).toHaveBeenCalledWith(expect.objectContaining({ vacancyId: "ready-b", chatId: "chat-b" }));
      expect(mock.retryAi).toHaveBeenCalled();
      expect(Math.max(...mock.delivery.mock.invocationCallOrder)).toBeLessThan(mock.retryAi.mock.invocationCallOrder[0]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("alerts on a fresh pending analysis only when current rules meet the account threshold", async () => {
    const strongMatch = {
      ...row("rules-match", "Frontend Engineer", { description: "English-speaking remote intern role using React" }),
      salary: { from: 140000, currency: "RUR" },
    };
    const pending = { ...strongMatch.analysis, aiStatus: "pending_ai", ruleScore: 90 };
    mock.vacancies.mockResolvedValue([
      { ...strongMatch, analysis: pending },
      { ...row("stale-rules", "Frontend Engineer", { daysOld: 4 }), analysis: pending },
      { ...row("off-profile-rules", "Designer"), analysis: pending },
      { ...row("weak-rules", "Frontend Engineer"), analysis: pending },
      { ...strongMatch, id: "stored-below-threshold", analysis: { ...pending, ruleScore: 74 } },
    ]);

    const response = await GET(request());

    expect(mock.vacancies).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({
      analysis: { OR: [
        { matchScore: { gte: 75 }, aiStatus: { notIn: ["pending_ai", "pending_limit"] } },
        { ruleScore: { gte: 75 }, aiStatus: { in: ["pending_ai", "pending_limit"] } },
      ] },
    }) }));
    expect(mock.delivery).toHaveBeenCalledTimes(1);
    expect(mock.delivery).toHaveBeenCalledWith(expect.objectContaining({
      vacancyId: "rules-match", scoreSource: "rules", analysis: expect.objectContaining({ match_score: 90 }),
    }));
    expect(await response.json()).toMatchObject({ summary: { notificationsSent: 1 } });
  });
});
