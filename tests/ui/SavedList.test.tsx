import "@testing-library/jest-dom/vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import SavedList from "@/app/dashboard/saved/SavedList";

const refresh = vi.hoisted(() => vi.fn());
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh }) }));
vi.mock("@/lib/i18n", () => ({ useLanguage: () => ({ language: "en" }) }));

const items = ["Engineer", "Designer", "Analyst"].map((title, i) => ({
  id: "r" + i, title, company: "Studio", area: "Remote", from: null, to: null,
  currency: "RUB", score: 80, recommendation: "apply", flags: 0,
  date: Date.UTC(2026, 1, 1), url: "https://hh.ru/vacancy/123",
}));
const request = vi.fn();

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubGlobal("fetch", request);
  request.mockImplementation(async () => Response.json({ ids: ["r0", "r2"], receipt: "a".repeat(32) }));
});
afterEach(() => vi.unstubAllGlobals());

it("marks roles, cancels without writing and submits the selected IDs together", async () => {
  const user = userEvent.setup();
  render(<SavedList items={items} page={1} pages={1} total={3} />);
  await user.click(screen.getByLabelText("Select all"));
  await user.click(screen.getByRole("button", { name: "Cancel" }));
  expect(request).not.toHaveBeenCalled();
  await user.click(screen.getByLabelText("Select Engineer"));
  await user.click(screen.getByLabelText("Select Analyst"));
  await user.click(screen.getByRole("button", { name: "Remove (2)" }));
  expect(request).toHaveBeenCalledOnce();
  expect(JSON.parse(request.mock.calls[0][1].body)).toEqual({ action: "remove", ids: ["r0","r2"] });
  await user.click(await screen.findByRole("button", { name: "Undo" }));
  expect(JSON.parse(request.mock.calls[1][1].body)).toEqual({ action: "undo", receipt: "a".repeat(32) });
  expect(refresh).not.toHaveBeenCalled();
  expect(screen.getAllByRole("article")).toHaveLength(3);
});

it("hides a single role immediately and restores it if the request fails", async () => {
  const user = userEvent.setup();
  let finish!: (value: Response) => void;
  request.mockImplementationOnce(() => new Promise<Response>(res => { finish = res; }));
  render(<SavedList items={items} page={1} pages={2} total={21} />);
  await user.click(screen.getByRole("button", { name: "Remove from Saved · Designer" }));
  expect(screen.queryByText("Designer")).not.toBeInTheDocument();
  expect(JSON.parse(request.mock.calls[0][1].body)).toEqual({ action: "remove", ids: ["r1"] });
  finish(new Response(null, { status: 500 }));
  await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("Could not update Saved"));
  expect(screen.getByText("Designer")).toBeInTheDocument();
  expect(refresh).not.toHaveBeenCalled();
});

it("keeps Undo available when the last item disappears from the server result", async () => {
  const user = userEvent.setup();
  const { rerender } = render(<SavedList items={items.slice(0, 1)} page={1} pages={1} total={1} />);
  await user.click(screen.getByRole("button", { name: /Remove from Saved/ }));
  rerender(<SavedList items={[]} page={1} pages={1} total={0} />);
  expect(screen.getByText("No saved vacancies")).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Undo" })).toBeEnabled();
});
