import { beforeEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  profile: vi.fn(), profileUpdate: vi.fn(), profileClaim: vi.fn(), link: vi.fn(), pool: vi.fn(),
  prior: vi.fn(), count: vi.fn(), vacancyUpdate: vi.fn(), deleteOld: vi.fn(), analysisUpsert: vi.fn(),
  analyze: vi.fn(), notify: vi.fn(),
}));

vi.mock("@/lib/db", () => ({ default: {
  searchPreference: { findFirst: mocks.profile, update: mocks.profileUpdate, updateMany: mocks.profileClaim },
  telegramLink: { findFirst: mocks.link },
  vacancy: { findFirst: mocks.prior, count: mocks.count, update: mocks.vacancyUpdate, deleteMany: mocks.deleteOld },
  vacancyAnalysis: { upsert: mocks.analysisUpsert },
} }));
vi.mock("@/lib/vacancyPool", () => ({ getPoolVacancies: mocks.pool }));
vi.mock("@/lib/feedbackLearning", () => ({ getSimilarFeedbackExamples: async () => ({ positive: [], negative: [] }) }));
vi.mock("@/lib/aiAnalyzer", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/aiAnalyzer")>(), analyzeVacancy: mocks.analyze,
}));
vi.mock("@/lib/vacancyTelegramDelivery", () => ({ notifyAnalyzedVacancy: mocks.notify }));

import { runCollectionPipeline } from "@/lib/collectionPipeline";
import type { AIAnalysisResult } from "@/types";

const candidate = {
  hhId: "800", title: "Frontend Engineer", description: "Remote TypeScript development",
  descriptionHash: "same-snapshot", rawData: { poolFull: true },
};
const analysis: AIAnalysisResult = {
  match_score: 87, recommendation: "apply", best_language: "english", summary: "Fixture",
  match_reasons: [], missing_requirements: [], red_flags: [], cover_letter: "", questions_to_recruiter: [], confidence: 90,
};

beforeEach(() => {
  vi.resetAllMocks();
  mocks.profile.mockResolvedValue({ id: "profile-a", userId: "user-a", targetRoles: ["Frontend Engineer"], minimumScoreToNotify: 75 });
  mocks.profileClaim.mockResolvedValue({ count: 1 });
  mocks.link.mockResolvedValue({ telegramChatId: "chat-a", language: "en" });
  mocks.pool.mockResolvedValue([candidate]);
  mocks.count.mockResolvedValue(1);
  mocks.prior.mockResolvedValue({ id: "vacancy-a", status: "new", descriptionHash: candidate.descriptionHash, analysis: null });
  mocks.analyze.mockResolvedValue({ analysis, aiStatus: "completed", provider: "fixture", model: "fixture" });
  mocks.notify.mockResolvedValue("sent");
});

it("resumes an unfinished matching vacancy even when its description is unchanged", async () => {
  expect(await runCollectionPipeline("user-a")).toMatchObject({ success: true, data: { analyzed: 1, notified: 1 } });
  expect(mocks.notify).toHaveBeenCalledWith(expect.objectContaining({
    userId: "user-a", profileId: "profile-a", vacancyId: "vacancy-a", chatId: "chat-a",
  }));
});

it("reconsiders a previously unscored low-priority vacancy and records a transport failure", async () => {
  mocks.prior.mockResolvedValue({ id: "vacancy-a", status: "low_priority", descriptionHash: candidate.descriptionHash, analysis: null });
  mocks.notify.mockResolvedValue("failed");
  const result = await runCollectionPipeline("user-a");
  expect(result).toMatchObject({ success: true, data: { analyzed: 1, notified: 0, notificationFailures: 1 } });
  expect(mocks.vacancyUpdate).toHaveBeenLastCalledWith({ where: { id: "vacancy-a" }, data: { status: "analyzed" } });
});

it("does not send when analysis is still pending or when the score is below the profile threshold", async () => {
  mocks.analyze.mockResolvedValueOnce({ analysis, aiStatus: "pending_ai" });
  await runCollectionPipeline("user-a");
  mocks.analyze.mockResolvedValueOnce({ analysis: { ...analysis, match_score: 74 }, aiStatus: "completed" });
  await runCollectionPipeline("user-a");
  expect(mocks.notify).not.toHaveBeenCalled();
});

it("sends a qualifying rule-based alert after reserving time for delivery", async () => {
  mocks.profile.mockResolvedValueOnce({
    id: "profile-a", userId: "user-a", targetRoles: ["Frontend Engineer"], minimumScoreToNotify: 75,
    requiredSkills: ["TypeScript"], experience: ["between1And3"], workFormat: ["remote"],
  });
  mocks.pool.mockResolvedValueOnce([{ ...candidate, experience: "between1And3", schedule: "remote", salary: { from: 100_000, currency: "RUR" } }]);
  mocks.analyze.mockResolvedValueOnce({ analysis, aiStatus: "pending_ai", provider: "rule_based", model: "local" });
  expect(await runCollectionPipeline("user-a", { maxDurationMs: 45_000, concurrency: 2 })).toMatchObject({
    success: true, data: { analyzed: 1, notified: 1 },
  });
  expect(mocks.pool).toHaveBeenCalledWith(expect.anything(), expect.anything(), { deadline: expect.any(Number) });
  expect(mocks.analyze).toHaveBeenCalledWith(expect.anything(), [], expect.anything(), { deadline: expect.any(Number) });
  expect(mocks.notify).toHaveBeenCalledWith(expect.objectContaining({
    scoreSource: "rules", deadline: expect.any(Number), analysis: expect.objectContaining({ match_score: 85 }),
  }));
});
