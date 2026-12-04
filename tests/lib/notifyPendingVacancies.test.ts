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
vi.mock("@/lib/vacancyTelegramDelivery", () => ({ notifyAnalyzedVacancy: mock.delivery }));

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
});
