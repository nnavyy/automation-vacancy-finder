import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { POST } from "@/app/api/vacancies/saved/route";

const mocks = vi.hoisted(() => ({ user: vi.fn(), query: vi.fn() }));
vi.mock("@/lib/auth-helpers", () => ({ getApiUser: mocks.user }));
vi.mock("@/lib/db", () => ({ default: { $queryRaw: mocks.query } }));

const change = (body: object) => POST(new NextRequest("http://localhost/api/vacancies/saved", {
  method: "POST", body: JSON.stringify(body),
}));

beforeEach(() => {
  vi.resetAllMocks();
  mocks.user.mockResolvedValue({ id: "current-user" });
  mocks.query.mockResolvedValue([{ id: "r1" }, { id: "r2" }]);
});

describe("Saved batch changes", () => {
  it("requires a session", async () => {
    mocks.user.mockResolvedValueOnce(null);
    expect((await change({ action: "remove", ids: ["abc"] })).status).toBe(401);
    expect(mocks.query).not.toHaveBeenCalled();
  });

  it.each([
    { action: "remove", ids: [] },
    { action: "remove", ids: Array(21).fill("id") },
    { action: "remove", ids: ["1", ""] },
    { action: "remove", ids: [{ id: "a" }] },
    { action: "undo", receipt: "no" },
    { action: "delete", ids: ["1"] },
  ])("rejects invalid input %#", async body => {
    expect((await change(body)).status).toBe(400);
    expect(mocks.query).not.toHaveBeenCalled();
  });

  it("sends one write per batch and binds undo to the current user", async () => {
    const res = await change({ action: "remove", ids: ["r1", "r2", "r1"], userId: "someone-else" });
    const result = await res.json();
    expect(result.ids).toEqual(["r1", "r2"]);
    expect(result.receipt).toMatch(/^[a-f0-9]{32}$/);
    expect(mocks.query).toHaveBeenCalledOnce();
    expect(mocks.query.mock.calls[0][1]).toEqual("current-user");
    expect(mocks.query.mock.calls[0][2].values).toEqual(["r1", "r2"]);
    const undo = await change({ action: "undo", receipt: result.receipt });
    expect((await undo.json()).receipt).toBeNull();
    expect(mocks.query.mock.calls[1].slice(1)).toEqual([result.receipt, "current-user", result.receipt]);
  });

  it("does not offer Undo for stale selections or report a failed change as successful", async () => {
    mocks.query.mockResolvedValueOnce([]).mockRejectedValueOnce(new Error("DB offline"));
    expect(await (await change({ action: "remove", ids: ["expired"] })).json()).toEqual({ ids: [], receipt: null });
    expect((await change({ action: "remove", ids: ["r1"] })).status).toBe(500);
  });
});
