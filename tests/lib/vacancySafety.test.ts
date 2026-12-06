import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
const mocks = vi.hoisted(() => ({
  head: vi.fn(), owned: vi.fn(), analyze: vi.fn(), update: vi.fn(), updateMany: vi.fn(), notify: vi.fn(),
  notifyAutomatic: vi.fn(), notifyManual: vi.fn(),
  findFirst: vi.fn(), findMany: vi.fn().mockResolvedValue([]), count: vi.fn().mockResolvedValue(0),
}));
vi.mock("axios", () => ({ default: { head: mocks.head, create: () => ({}) } }));
vi.mock("@/lib/auth-helpers", () => ({ getApiUser: async () => ({ id: "user-1" }), getOwnedVacancy: mocks.owned }));
vi.mock("@/lib/db", () => ({ default: {
  searchPreference: { findFirst: mocks.findFirst },
  vacancy: { update: mocks.update, updateMany: mocks.updateMany, findMany: mocks.findMany, count: mocks.count },
  vacancyAnalysis: { upsert: vi.fn() },
  telegramLink: { findFirst: async () => ({ telegramChatId: "chat" }) },
} }));
vi.mock("@/lib/aiAnalyzer", () => ({ analyzeVacancy: mocks.analyze, buildRuleBasedResult: () => ({ match_score: 50 }) }));
vi.mock("@/lib/feedbackLearning", () => ({ getSimilarFeedbackExamples: async () => ({ positive: [], negative: [] }) }));
vi.mock("@/lib/scoring", () => ({ calculateRuleScore: () => ({ score: 75 }) }));
vi.mock("@/lib/telegram", () => ({ sendVacancyNotificationToUser: mocks.notify }));
vi.mock("@/lib/vacancyTelegramDelivery", () => ({
  notifyAnalyzedVacancy: mocks.notifyAutomatic,
  notifyVacancyManually: mocks.notifyManual,
}));
import { checkVacancyStillOpen } from "@/lib/hhPublicVacancyClient";
import { POST as analyze } from "@/app/api/vacancies/analyze/route";
import { POST as sendTelegram } from "@/app/api/vacancies/[id]/send-telegram/route";
import { GET as vacancies } from "@/app/api/vacancies/route";

beforeEach(() => { vi.clearAllMocks(); mocks.findFirst.mockResolvedValue({ id: "profile-1", minimumScoreToNotify: 70 }); });

const analysisRequest = () => new NextRequest("http://localhost/api/vacancies/analyze", { method: "POST", body: JSON.stringify({ vacancyId: "vacancy-1" }) });
const telegramRequest = () => new NextRequest("http://localhost/api/vacancies/vacancy-1/send-telegram", { method: "POST" });

describe("vacancy data safety", () => {
  it.each([403, 429, 500, 503])("does not treat HTTP %s as proof that a vacancy is closed", async (status) => {
    mocks.head.mockResolvedValue({ status });
    expect(await checkVacancyStillOpen("123")).toBe(true);
  });
  it.each([404, 410])("treats HTTP %s as closed", async (status) => {
    mocks.head.mockResolvedValue({ status });
    expect(await checkVacancyStillOpen("123")).toBe(false);
  });
  it("preserves an application's status when reanalyzing it", async () => {
    mocks.owned.mockResolvedValue({ id: "vacancy-1", hhId: "123", title: "Developer", status: "applied_hh" });
    mocks.analyze.mockResolvedValue({ analysis: { match_score: 50 }, provider: "groq", model: "test", aiStatus: "completed" });
    const response = await analyze(analysisRequest());
    expect(response.status).toBe(200);
    expect(mocks.update).not.toHaveBeenCalled();
    expect(mocks.updateMany).not.toHaveBeenCalled();
    expect(mocks.notifyAutomatic).not.toHaveBeenCalled();
  });
  it("advances an owned new vacancy before routing its alert through shared deduplication", async () => {
    mocks.owned.mockResolvedValue({ id: "vacancy-1", hhId: "123", title: "Developer", status: "new" });
    mocks.analyze.mockResolvedValue({ analysis: { match_score: 90 }, provider: "groq", model: "test", aiStatus: "completed" });
    mocks.notifyAutomatic.mockResolvedValue("skipped");
    const response = await analyze(analysisRequest());
    expect(response.status).toBe(200);
    expect(mocks.updateMany).toHaveBeenCalledWith({
      where: { id: "vacancy-1", userId: "user-1", status: "new" }, data: { status: "analyzed" },
    });
    expect(mocks.notifyAutomatic).toHaveBeenCalledWith(expect.objectContaining({
      userId: "user-1", profileId: "profile-1", vacancyId: "vacancy-1", chatId: "chat",
    }));
    expect(mocks.updateMany.mock.invocationCallOrder[0]).toBeLessThan(mocks.notifyAutomatic.mock.invocationCallOrder[0]);
    expect(mocks.update).not.toHaveBeenCalled();
    expect(mocks.notify).not.toHaveBeenCalled();
  });
  it("returns idempotent success when a manual Telegram alert was already delivered", async () => {
    mocks.owned.mockResolvedValue({ id: "vacancy-1", hhId: "123", title: "Developer" });
    mocks.notifyManual.mockResolvedValue("duplicate");
    const response = await sendTelegram(telegramRequest(), { params: Promise.resolve({ id: "vacancy-1" }) });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ success: true, alreadyDelivered: true });
    expect(mocks.notifyManual).toHaveBeenCalledWith(expect.objectContaining({
      userId: "user-1", vacancyId: "vacancy-1", chatId: "chat", vacancy: expect.objectContaining({ hhId: "123" }),
    }));
    expect(mocks.notify).not.toHaveBeenCalled();
    expect(mocks.update).not.toHaveBeenCalled();
  });
  it("rejects an unowned vacancy before routing a manual Telegram alert", async () => {
    mocks.owned.mockResolvedValue(null);
    const response = await sendTelegram(telegramRequest(), { params: Promise.resolve({ id: "vacancy-1" }) });
    expect(response.status).toBe(404);
    expect(mocks.owned).toHaveBeenCalledWith("vacancy-1", "user-1");
    expect(mocks.notifyManual).not.toHaveBeenCalled();
  });
  it.each(["page=bad", "limit=bad"])("returns a client error for invalid pagination: %s", async (query) => {
    const response = await vacancies(new NextRequest(`http://localhost/api/vacancies?${query}`));
    expect(response.status).toBe(400);
  });
});
