import { NextRequest } from "next/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ profiles: vi.fn(), collect: vi.fn(), purge: vi.fn() }));
vi.mock("@/lib/db", () => ({ default: { searchPreference: { findMany: mocks.profiles } } }));
vi.mock("@/lib/collectionPipeline", () => ({ runCollectionPipeline: mocks.collect }));
vi.mock("@/lib/vacancyPool", () => ({ purgePool: mocks.purge }));

import { GET } from "@/app/api/cron/collect-vacancies/route";

const request = (token = "fixture-secret") => new NextRequest("https://example.test/api/cron/collect-vacancies", {
  headers: { authorization: `Bearer ${token}` },
});

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv("CRON_SECRET", "fixture-secret");
  mocks.purge.mockResolvedValue({ stale: 0, closed: 0, capped: 0 });
});
afterEach(() => vi.unstubAllEnvs());

it("skips unconfigured accounts and continues after a failed account", async () => {
  mocks.profiles.mockResolvedValue([
    { userId: "configured-recent", targetRoles: ["Teacher"], collectionStatus: { finishedAt: "2026-12-04T00:00:00Z" } },
    { userId: "empty", targetRoles: [], collectionStatus: null },
    { userId: "configured-first", targetRoles: ["Courier"], collectionStatus: null },
  ]);
  mocks.collect.mockRejectedValueOnce(new Error("Fixture account fails")).mockResolvedValueOnce({ success: true });

  const result = await GET(request());
  expect(result.status).toBe(200);
  expect(await result.json()).toMatchObject({ users: 2, completed: 1, failed: 1, deferred: 0 });
  expect(mocks.collect.mock.calls.map(([id]) => id)).toEqual(["configured-first", "configured-recent"]);
  expect(mocks.collect).toHaveBeenCalledWith("configured-first", expect.objectContaining({ concurrency: 2, maxDurationMs: expect.any(Number) }));
});

it("rejects unauthorized calls before looking up tenant profiles", async () => {
  expect((await GET(request("wrong"))).status).toBe(401);
  expect(mocks.profiles).not.toHaveBeenCalled();
});
