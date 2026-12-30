import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { GET, POST } from "@/app/api/telegram/webhook/route";
import { GET as setup } from "@/app/api/telegram/setup-webhook/route";
import { buildVacancyNotificationPayload } from "@/lib/telegram";

const mocks = vi.hoisted(() => ({
  link: { findFirst: vi.fn(), update: vi.fn(), updateMany: vi.fn() },
  vacancy: { findFirst: vi.fn(), findMany: vi.fn(), update: vi.fn(), updateMany: vi.fn(), count: vi.fn() },
  profile: { findFirst: vi.fn(), findMany: vi.fn(), update: vi.fn(), updateMany: vi.fn() },
  generate: vi.fn(), remove: vi.fn(), undo: vi.fn(),
}));
vi.mock("@/lib/savedActions", async importOriginal => ({
  ...await importOriginal<typeof import("@/lib/savedActions")>(),
  removeSaved: mocks.remove, undoSaved: mocks.undo,
}));
const receipt = "ab".repeat(16);
vi.mock("@/lib/db", () => ({
  default: {
    telegramLink: mocks.link, vacancy: mocks.vacancy, searchPreference: mocks.profile,
    $transaction: (actions: Promise<unknown>[]) => Promise.all(actions),
  },
  withRetry: <T,>(fn: () => Promise<T>) => fn(),
}));
vi.mock("@/lib/aiAnalyzer", () => ({
  generateCoverLetter: mocks.generate,
  buildRuleBasedResult: () => ({ match_score: 62, best_language: "english", recommendation: "maybe" }),
}));

const chat = { id: 45, type: "private" };
const from = { id: 45, username: "fixture", language_code: "ru" };
const link = { id: "link-a", userId: "user-a", language: "en" };
const vacancy = {
  id: "role-1", userId: link.userId, hhId: "12345", title: "C++ <Lead>", company: "R&D",
  url: "https://hh.ru/vacancy/12345?a=b&c=d", analysis: { matchScore: 88, bestLanguage: "english" },
};
const endpoint = "https://app.example/api/telegram/webhook";
const botFetch = vi.fn();
const buttonRows = (buildVacancyNotificationPayload(vacancy, null, vacancy.id).replyMarkup as {
  inline_keyboard: { text: string; callback_data?: string; url?: string }[][];
}).inline_keyboard;
const buttons = buttonRows.flat();

function calls(method: string) {
  return botFetch.mock.calls.filter(([url]) => url.endsWith("/" + method)).map(([, opts]) => JSON.parse(opts.body));
}
function lastMessage() {
  return calls("sendMessage").at(-1);
}
function deliver(update: object, secret = "test-secret") {
  return POST(new NextRequest(endpoint, {
    method: "POST", headers: { "x-telegram-bot-api-secret-token": secret }, body: JSON.stringify(update),
  }));
}
function message(text: string, replyText?: string) {
  return deliver({ message: { chat, from, text, reply_to_message: replyText ? { text: replyText } : undefined } });
}
function click(data: string, message_id?: number, reply_markup?: object) {
  return deliver({ callback_query: { id: "cb", from, message: { chat, message_id, reply_markup }, data } });
}
function button(text: string) {
  const data = buttons.find(b => b.text === text)?.callback_data;
  if (!data) throw new Error("Missing button " + text);
  return click(data);
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv("TELEGRAM_BOT_TOKEN", "test-token");
  vi.stubEnv("TELEGRAM_WEBHOOK_SECRET", "test-secret");
  vi.stubEnv("TELEGRAM_BOT_USERNAME", "TestBot");
  vi.stubEnv("CRON_SECRET", "test-cron");
  vi.stubEnv("APP_BASE_URL", "http://localhost:3000");
  vi.stubEnv("NEXT_PUBLIC_APP_URL", "https://app.example");
  vi.stubGlobal("fetch", botFetch);
  botFetch.mockImplementation(async (url: string) => Response.json({ ok: true, result:
    url.endsWith("getWebhookInfo") ? { url: endpoint, allowed_updates: ["message", "callback_query"] } : true }));
  mocks.link.findFirst.mockResolvedValue(link);
  mocks.profile.findFirst.mockResolvedValue({ id: "pref-b", name: "AI & Data" });
  mocks.profile.findMany.mockResolvedValue([{ id: "pref-b", name: "AI & Data", isActive: false }]);
  mocks.vacancy.findFirst.mockResolvedValue(vacancy);
  mocks.vacancy.findMany.mockResolvedValue([]);
  mocks.vacancy.count.mockResolvedValue(0);
  mocks.remove.mockResolvedValue({ ids: [vacancy.id], receipt });
  mocks.undo.mockResolvedValue({ ids: [vacancy.id], receipt: null });
  mocks.generate.mockResolvedValue("Letter <A>");
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("Telegram webhook setup", () => {
  const register = () => setup(new NextRequest("https://app.example/api/telegram/setup-webhook", {
    headers: { authorization: "Bearer test-cron" },
  }));

  it("registers the public HTTPS endpoint for messages and clicks and lists every command", async () => {
    const res = await register();
    expect(res.status).toBe(200);
    expect(calls("setWebhook")).toEqual([{ url: endpoint, secret_token: "test-secret", allowed_updates: ["message", "callback_query"] }]);
    expect(calls("setMyCommands")[0].commands.map((c: { command: string }) => c.command).sort()).toEqual(
      ["applied", "disconnect", "help", "lang", "link", "profiles", "saved", "start"]);
    expect(await res.text()).not.toContain("test-secret");
    expect((await GET()).status).toBe(200);
  });

  it.each(["", "invalid secret"])("does not report a working webhook with invalid configuration", async secret => {
    vi.stubEnv("TELEGRAM_WEBHOOK_SECRET", secret);
    expect((await GET()).status).toBe(503);
    expect((await register()).status).toBe(503);
    expect(botFetch).not.toHaveBeenCalled();
  });
  it("reports failed command registration", async () => {
    botFetch.mockResolvedValueOnce(Response.json({ ok: true })).mockResolvedValueOnce(Response.json({ ok: false }));
    expect((await register()).status).toBe(502);
  });
  it("rejects a wrong secret before accessing data", async () => {
    expect((await deliver({ message: { chat, text: "/saved" } }, "wrong")).status).toBe(401);
    expect(mocks.link.findFirst).not.toHaveBeenCalled();
    expect(botFetch).not.toHaveBeenCalled();
  });
});

describe("Telegram account and profile commands", () => {
  it.each(["/start ", "/link ", ""])("accepts dashboard tokens with prefix '%s'", async prefix => {
    const token = "a1".repeat(24);
    mocks.link.findFirst.mockResolvedValueOnce(null);
    await message(prefix + token);
    expect(mocks.link.findFirst).toHaveBeenLastCalledWith({ where: { token: token.toUpperCase(), isActive: true } });
    expect(mocks.link.update).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ telegramChatId: "45", telegramUsername: "fixture" }),
    }));
    expect(lastMessage().text).toContain("Successfully Connected");
  });
  it.each(["/start", "/help"])("shows the connected menu for %s in the chosen language", async command => {
    await message(command);
    expect(lastMessage().text).toContain("/saved");
    expect(lastMessage().text).toContain("Applied vacancies");
  });
  it.each(["/disconnect", "/unlink"])("disconnects only this chat via %s", async command => {
    await message(command);
    expect(mocks.link.update).toHaveBeenCalledWith({
      where: { id: link.id, telegramChatId: "45" }, data: { telegramChatId: null, telegramUsername: null, linkedAt: null },
    });
  });
  it("blocks commands and buttons when unlinked", async () => {
    mocks.link.findFirst.mockResolvedValue(null);
    await message("/saved");
    await button("Save");
    expect(calls("answerCallbackQuery")[0].show_alert).toBe(true);
    expect(mocks.vacancy.findMany).not.toHaveBeenCalled();
    expect(mocks.vacancy.update).not.toHaveBeenCalled();
    expect(lastMessage().text).toContain("/link");
  });
  it("switches the account's language and profile without treating the profile name as HTML", async () => {
    await message("/lang ru");
    expect(mocks.profile.updateMany).toHaveBeenCalledWith({ where: { userId: link.userId, isActive: true }, data: { language: "ru" } });
    expect(lastMessage().text).toContain("русский");
    await message("/profiles");
    await click(lastMessage().reply_markup.inline_keyboard[0][0].callback_data);
    expect(mocks.profile.update).toHaveBeenCalledWith({ where: { id: "pref-b", userId: link.userId }, data: { isActive: true } });
    expect(lastMessage().text).toContain("AI &amp; Data");
  });
});

describe("Telegram vacancy actions", () => {
  it("reads the exact Save button back through /saved, without duplicating a second click", async () => {
    let status = "notified";
    mocks.vacancy.findFirst.mockImplementation(async () => ({ ...vacancy, status }));
    mocks.vacancy.update.mockImplementation(async ({ data }) => { status = data.status; });
    mocks.vacancy.findMany.mockImplementation(async ({ where }) => where.status === status ? [vacancy] : []);
    await button("Save");
    await button("Save");
    expect(mocks.vacancy.update).toHaveBeenCalledTimes(1);
    expect(mocks.vacancy.update).toHaveBeenCalledWith({
      where: { id: vacancy.id },
      data: { status: "saved", feedbacks: { create: { userAction: "save" } }, logs: { create: { action: "save" } } },
    });
    expect(calls("answerCallbackQuery")[0]).toMatchObject({ show_alert: false, text: "Saved for Later" });
    expect(lastMessage().reply_markup.inline_keyboard[0][0]).toMatchObject({ text: "Remove from Saved", callback_data: "unsave:role-1:0" });
    await message("/saved");
    expect(mocks.vacancy.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { userId: link.userId, status: "saved" } }));
    expect(lastMessage()).toMatchObject({ chat_id: "45", text: expect.stringContaining("C++ &lt;Lead&gt;") });
    expect(lastMessage().text).toContain("R&amp;D");
    expect(lastMessage().text).toContain("a=b&amp;c=d");
    expect(buttons.find(b => b.text === "Open Vacancy")?.url).toBe(vacancy.url);
  });

  it("handles paginated lists, command mentions, long titles and absent analysis", async () => {
    const rows = Array.from({ length: 6 }, () => ({ ...vacancy, title: "A".repeat(1000), analysis: null }));
    mocks.vacancy.findMany.mockResolvedValueOnce(rows).mockResolvedValueOnce(rows.slice(5));
    await message(" /SAVED@TestBot ");
    expect(lastMessage().text.length).toBeLessThanOrEqual(4096);
    await click(lastMessage().reply_markup.inline_keyboard.at(-1)[0].callback_data);
    expect(mocks.vacancy.findMany).toHaveBeenLastCalledWith(expect.objectContaining({ skip: 5, take: 6 }));
    expect(lastMessage().text).toContain("6.");
    expect(lastMessage().reply_markup.inline_keyboard.at(-1)[0].callback_data).toBe("saved:0");
  });
  it("removes exactly the selected role, refreshes the same message and can undo an empty list", async () => {
    mocks.vacancy.findMany.mockResolvedValueOnce([vacancy]).mockResolvedValueOnce([]).mockResolvedValueOnce([vacancy]);
    await message("/saved");
    const remove = lastMessage().reply_markup.inline_keyboard[0][0];
    expect(remove.text).toContain("Remove #1");
    await click(remove.callback_data, 71);
    expect(mocks.remove).toHaveBeenCalledWith(link.userId, [vacancy.id]);
    const empty = calls("editMessageText")[0];
    expect(empty).toMatchObject({ message_id: 71, chat_id: "45", text: "No saved vacancies yet." });
    expect(empty.reply_markup.inline_keyboard[0][0].text).toBe("Undo removal (1)");
    await click(empty.reply_markup.inline_keyboard[0][0].callback_data, 71);
    expect(mocks.undo).toHaveBeenCalledWith(link.userId, receipt);
    expect(calls("editMessageText")[1].text).toContain("Lead");
    expect(calls("sendMessage")).toHaveLength(1);
  });
  it("goes back when the last role on a page is removed, including Russian chat buttons", async () => {
    mocks.link.findFirst.mockResolvedValue({ ...link, language: "ru" });
    mocks.vacancy.count.mockResolvedValueOnce(5);
    mocks.vacancy.findMany.mockResolvedValueOnce([]).mockResolvedValueOnce([vacancy]);
    await click("unsave:role-6:1", 17);
    expect(mocks.vacancy.findMany).toHaveBeenLastCalledWith(expect.objectContaining({ skip: 0 }));
    const rows = calls("editMessageText")[0].reply_markup.inline_keyboard;
    expect(rows[0][0]).toEqual({ text: "Отменить удаление (1)", callback_data: "undo:" + receipt + ":1" });
    expect(rows[1][0].text).toContain("Убрать №1");
  });
  it.each(["unsave", "restore"])("rejects stale or foreign %s buttons without changing applied records", async action => {
    mocks.remove.mockResolvedValueOnce({ ids: [], receipt: null });
    mocks.vacancy.updateMany.mockResolvedValueOnce({ count: 0 });
    await click(action + ":role-2:0", 16);
    if (action === "restore") expect(mocks.vacancy.updateMany).toHaveBeenCalledWith({
      where: { id: "role-2", userId: link.userId, status: "new" }, data: { status: "saved" },
    });
    expect(calls("answerCallbackQuery")[0].show_alert).toBe(true);
    expect(calls("editMessageText")[0].reply_markup.inline_keyboard).toEqual([]);
  });
  it("falls back to a new message if Telegram refuses to edit the original", async () => {
    botFetch.mockResolvedValueOnce(Response.json({ ok: true })).mockResolvedValueOnce(Response.json({ ok: false }, { status: 400 }));
    await click("unsave:role-1:0", 17);
    expect(lastMessage().reply_markup.inline_keyboard[0][0].callback_data).toBe("undo:" + receipt + ":0");
  });
  it("toggles just the keyboard, removes marked IDs even after reordering, then undoes the batch", async () => {
    const roles = [vacancy, { ...vacancy, id: "b" }, { ...vacancy, id: "c" }];
    mocks.vacancy.findMany.mockResolvedValue(roles);
    await message("/saved");
    await click(lastMessage().reply_markup.inline_keyboard.at(-1)[0].callback_data, 17);
    const initial = calls("editMessageText").at(-1).reply_markup;
    await click(initial.inline_keyboard[0][0].callback_data, 17, initial);
    const one = calls("editMessageReplyMarkup").at(-1).reply_markup;
    await click(one.inline_keyboard[2][0].callback_data, 17, one);
    const two = calls("editMessageReplyMarkup").at(-1).reply_markup;
    expect(two.inline_keyboard.at(-1)[0].text).toBe("Remove (2)");
    expect(mocks.vacancy.findMany).toHaveBeenCalledTimes(2);
    expect(mocks.remove).not.toHaveBeenCalled();
    mocks.vacancy.findMany.mockResolvedValueOnce([{ ...vacancy, id: "d" }, roles[1]]);
    mocks.remove.mockResolvedValueOnce({ ids: [vacancy.id, "c"], receipt });
    await click(two.inline_keyboard.at(-1)[0].callback_data, 17, two);
    expect(mocks.remove).toHaveBeenCalledWith(link.userId, [vacancy.id, "c"]);
    const undo = calls("editMessageText").at(-1).reply_markup.inline_keyboard[0][0];
    expect(undo.text).toBe("Undo removal (2)");
    expect(undo.callback_data.length).toBeLessThanOrEqual(64);
    await click(undo.callback_data, 17);
    expect(mocks.undo).toHaveBeenCalledWith(link.userId, receipt);
    expect(calls("sendMessage")).toHaveLength(1);
  });

  it("selects and clears the current page and goes back without a write", async () => {
    mocks.vacancy.findMany.mockResolvedValue([vacancy, { ...vacancy, id: "b" }]);
    await click("choose:3", 91);
    const initial = calls("editMessageText").at(-1).reply_markup;
    await click("all:3", 91, initial);
    const selected = calls("editMessageReplyMarkup").at(-1).reply_markup;
    expect(selected.inline_keyboard.at(-1)[0].text).toBe("Remove (2)");
    await click("clear:3", 91, selected);
    const cleared = calls("editMessageReplyMarkup").at(-1).reply_markup;
    expect(cleared).toEqual(initial);
    await click(cleared.inline_keyboard.at(-1)[0].callback_data, 91, cleared);
    expect(mocks.vacancy.findMany).toHaveBeenLastCalledWith(expect.objectContaining({ skip: 15 }));
    expect(mocks.remove).not.toHaveBeenCalled();
  });

  it("never guesses which rows were selected when a message is inaccessible", async () => {
    await click("remove:0", 12);
    expect(mocks.remove).not.toHaveBeenCalled();
    expect(calls("answerCallbackQuery")[0].show_alert).toBe(true);
  });

  it("serves empty lists and checks all application statuses", async () => {
    await message("/saved");
    expect(lastMessage().text).toContain("No saved");
    await message("/applied");
    expect(mocks.vacancy.findMany).toHaveBeenLastCalledWith(expect.objectContaining({
      where: { userId: link.userId, status: { in: ["applied_manual", "applied_hh", "applied_auto"] } },
    }));
    expect(lastMessage().text).toContain("No applied");
  });
  it.each([["Skip", "skipped"], ["Mark Applied", "applied_manual"]])("persists %s", async (label, status) => {
    await button(label);
    expect(mocks.vacancy.update).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ status }) }));
    expect(calls("answerCallbackQuery")).toHaveLength(1);
  });
  it.each(["Save", "Skip", "Mark Applied", "Regenerate", "Type Manual"])("refuses %s for another user's record", async label => {
    mocks.vacancy.findFirst.mockResolvedValue(null);
    await button(label);
    expect(mocks.vacancy.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { id: vacancy.id, userId: link.userId } }));
    expect(mocks.vacancy.update).not.toHaveBeenCalled();
    expect(calls("answerCallbackQuery")[0].show_alert).toBe(true);
    expect(lastMessage()).toBeUndefined();
  });
  it("never acknowledges a database failure as Saved", async () => {
    mocks.vacancy.update.mockRejectedValueOnce(new Error("DB offline"));
    await button("Save");
    expect(calls("answerCallbackQuery")[0]).toMatchObject({ show_alert: true });
    expect(JSON.stringify(botFetch.mock.calls)).not.toContain("Saved");
  });
  it("saves an edited letter from a forced reply without swallowing /saved", async () => {
    await button("Type Manual");
    const prompt = lastMessage();
    expect(prompt.reply_markup).toEqual({ force_reply: true });
    await message("/saved", prompt.text);
    expect(mocks.vacancy.update).not.toHaveBeenCalled();
    await message("Hello", prompt.text);
    expect(mocks.vacancy.update).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ analysis: { update: { coverLetter: "Hello" } } }),
    }));
    expect(lastMessage().text).toContain("Cover Letter Saved");
  });
  it("regenerates a letter even when a manually sent card has no stored analysis", async () => {
    mocks.vacancy.findFirst.mockResolvedValueOnce({ ...vacancy, analysis: null });
    await button("Regenerate");
    expect(mocks.generate).toHaveBeenCalledOnce();
    expect(calls("answerCallbackQuery")).toHaveLength(1);
    expect(mocks.vacancy.update).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ analysis: { upsert: expect.objectContaining({ update: { coverLetter: "Letter <A>" } }) } }),
    }));
    expect(lastMessage().text).toContain("Letter &lt;A&gt;");
  });
});
