import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SearchPreferenceData } from "@/types";

const mocks = vi.hoisted(() => ({
  refreshMarkers: vi.fn(),
  shortlistQuery: vi.fn<(statement: TemplateStringsArray, ...params: unknown[]) => Promise<unknown[]>>(),
  readLegacyRows: vi.fn(),
}));

vi.mock("@/lib/db", () => ({
  default: {
    poolQuery: { findMany: mocks.refreshMarkers },
    poolVacancy: { findMany: mocks.readLegacyRows },
    $queryRaw: mocks.shortlistQuery,
  },
}));

vi.mock("@/lib/hhPublicVacancyClient", () => ({
  collectAllVacancies: vi.fn(),
  checkVacancyStillOpen: vi.fn(),
  MAX_VACANCIES_PER_USER: 200,
}));

import { getPoolVacancies } from "@/lib/vacancyPool";

const profile = {
  id: "p1",
  userId: "user-1",
  name: "Frontend",
  targetRoles: ["Frontend Developer", "PM"],
  searchKeywordsEn: ["React"],
  searchKeywordsRu: ["фронтенд"],
  requiredSkills: ["React"],
  niceToHaveSkills: [],
  workFormat: ["remote"],
  experience: [],
  salaryCurrency: "RUR",
  excludeKeywords: ["gambling"],
  redFlagKeywords: [],
  minimumScoreToNotify: 75,
  maxNotificationsPerDay: 20,
  aiProviderOrder: [],
  coverLetterLanguage: "English",
  isActive: true,
} satisfies SearchPreferenceData;

function listing(hhId: string, title: string, description: string) {
  return {
    hhId, title, description, company: null, area: null, salary: null,
    descriptionHash: null, hasFullDescription: false,
    url: `https://hh.ru/vacancy/${hhId}`, queries: ["Frontend Developer"],
  };
}

describe("vacancy pool shortlist", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.refreshMarkers.mockResolvedValue([{ key: "113|frontend developer", fetchedAt: new Date() }]);
  });

  it("prioritizes literal title matches inside the bounded database query", async () => {
    mocks.shortlistQuery.mockResolvedValue([]);
    mocks.readLegacyRows.mockResolvedValue([]);

    await getPoolVacancies(profile, ["Frontend Developer"]);

    expect(mocks.shortlistQuery).toHaveBeenCalledOnce();
    const [statement, ...values] = mocks.shortlistQuery.mock.calls[0];
    const query = statement.join("?");
    expect(query).toMatch(/ORDER BY.*title_match.*DESC[\s\S]*"lastSeenAt" DESC[\s\S]*"hhId" DESC[\s\S]*LIMIT/i);
    expect(query).toContain("NOT ('hh-api' = ANY(pool.queries))");
    expect(values).toContain(250);
    expect(values).toContainEqual(expect.arrayContaining([
      "frontend developer",
      expect.stringMatching(/\)pm\(/i),
    ]));
  });

  it("hands the pipeline viable matches in score order and skips noise before analysis", async () => {
    const rows = [
      listing("50", "Deployment Consultant", "Audit infrastructure"),
      listing("40", "Frontend Developer", "Gambling analytics team using React. Remote work."),
      listing("30", "Frontend Developer", "On-site maintenance role"),
      listing("20", "PM", "Maintain the CMS and React tools. Remote work with a junior opening."),
      listing("10", "Frontend Developer", "React and TypeScript. Remote work for a junior developer."),
    ];
    mocks.shortlistQuery.mockResolvedValue(rows);
    mocks.readLegacyRows.mockResolvedValue(rows);

    const candidates = await getPoolVacancies(profile, ["Frontend Developer"]);

    expect(candidates.map(({ hhId }) => hhId)).toEqual(["20", "10", "30"]);
  });
});
