import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SearchPreferenceData } from "@/types";

const get = vi.hoisted(() => vi.fn());
vi.mock("axios", () => ({ default: { get } }));

import { collectVacanciesForQuery, fetchVacancyJsonLd } from "@/lib/hhPublicVacancyClient";

const profile = {
  id: "profile-1", name: "Test", targetRoles: ["Frontend Developer"], searchKeywordsEn: ["React"],
  searchKeywordsRu: [], requiredSkills: ["React"], niceToHaveSkills: [], experience: [], workFormat: [],
  salaryCurrency: "RUR", excludeKeywords: [], redFlagKeywords: [], minimumScoreToNotify: 75,
  maxNotificationsPerDay: 5, aiProviderOrder: [], coverLetterLanguage: "en", isActive: true,
} satisfies SearchPreferenceData;

const rss = (ids: number[]) => `<rss><channel>${ids.map((id) => `
  <item><title>Teacher</title><link>https://hh.ru/vacancy/${id}</link></item>
`).join("")}</channel></rss>`;

beforeEach(() => get.mockReset());

describe("vacancy RSS deadline", () => {
  it("collects and labels only the requested query despite related terms in the profile", async () => {
    get.mockResolvedValue({ status: 200, data: rss([101]) });
    const run = await collectVacanciesForQuery(profile, "Teacher", Date.now() + 5_000);

    expect(get).toHaveBeenCalledOnce();
    expect(get).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({
      params: { text: "Teacher", page: 0, area: 113 },
      signal: expect.any(AbortSignal),
      timeout: expect.any(Number),
    }));
    expect(get.mock.calls[0][1].timeout).toBeLessThanOrEqual(5_000);
    expect(run).toEqual({
      vacancies: [expect.objectContaining({ hhId: "101", sourceKeyword: "Teacher" })],
      completed: true,
    });
  });

  it("does not start a request after its deadline or retry without enough time for backoff", async () => {
    expect(await collectVacanciesForQuery(profile, "Teacher", Date.now() - 1)).toEqual({ vacancies: [], completed: false });
    expect(get).not.toHaveBeenCalled();

    get.mockResolvedValue({ status: 429, data: "Rate limited" });
    expect(await collectVacanciesForQuery(profile, "Teacher", Date.now() + 500)).toEqual({ vacancies: [], completed: false });
    expect(get).toHaveBeenCalledOnce();
  });

  it("keeps earlier rows from an incomplete refresh and distinguishes empty RSS from a failed response", async () => {
    get.mockResolvedValueOnce({ status: 200, data: rss(Array.from({ length: 15 }, (_, index) => index + 1)) });
    get.mockResolvedValueOnce({ status: 403, data: "Denied" });
    const incomplete = await collectVacanciesForQuery(profile, "Teacher", Date.now() + 5_000);
    expect(incomplete.vacancies).toHaveLength(15);
    expect(incomplete.completed).toBe(false);

    get.mockResolvedValueOnce({ status: 200, data: "<html>Unexpected payload</html>" });
    expect(await collectVacanciesForQuery(profile, "Teacher", Date.now() + 5_000)).toEqual({ vacancies: [], completed: false });

    get.mockResolvedValueOnce({ status: 200, data: rss([]) });
    expect(await collectVacanciesForQuery(profile, "Teacher", Date.now() + 5_000)).toEqual({ vacancies: [], completed: true });
  });

  it("skips vacancy details when their budget is exhausted and bounds an eligible request", async () => {
    const url = "https://hh.ru/vacancy/101";
    expect(await fetchVacancyJsonLd(url, Date.now() - 1)).toBeNull();
    expect(get).not.toHaveBeenCalled();

    get.mockResolvedValue({ status: 200, data: '<script type="application/ld+json">{"description":"<p>Test</p>"}</script>' });
    expect(await fetchVacancyJsonLd(url, Date.now() + 900)).toBe("Test");
    expect(get.mock.calls[0][1].timeout).toBeLessThanOrEqual(900);
  });
});
