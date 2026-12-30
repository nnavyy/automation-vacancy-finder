import { NextRequest, NextResponse } from "next/server";
import prisma, { withRetry } from "@/lib/db";
import { receiptId, removeSaved, undoSaved } from "@/lib/savedActions";
import { saveFeedback } from "@/lib/feedbackLearning";
import { buildRuleBasedResult, generateCoverLetter } from "@/lib/aiAnalyzer";
import { escapeHtml, sendMessage, truncateString } from "@/lib/telegram";
import { BRAND_NAME } from "@/lib/brand";
import { safeEqual } from "@/lib/timingSafe";
import type { NormalizedVacancy, HHSalary } from "@/types";
import { isWebhookSecretValid, parseTelegramCommand } from "@/lib/telegramCommands";

async function tgSend(chatId: string, text: string, markup?: object) {
  return sendMessage(text, markup, chatId);
}

async function tgAnswerCallback(
  callbackQueryId: string,
  text?: string,
  showAlert = false
): Promise<void> {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  if (!token) return;
  try {
    const response = await fetch(`https://api.telegram.org/bot${token}/answerCallbackQuery`, {
      method: "POST",
      signal: AbortSignal.timeout(3000),
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        callback_query_id: callbackQueryId,
        text: text ?? "",
        show_alert: showAlert,
      }),
    });
    if (!response.ok) console.warn("[TG] Callback acknowledgment failed", response.status);
  } catch {
    console.warn("[TG] Callback acknowledgment unavailable");
  }
}

async function sendDisconnectedNotice(chatId: string, isRu: boolean): Promise<void> {
  if (isRu) {
    await tgSend(
      chatId,
      `<b>[Бот отключён — Требуется подключение]</b>\n\n` +
        `Ваш Telegram-чат сейчас <b>не подключён</b> к аккаунту <b>${BRAND_NAME}</b>.\n` +
        `Вы не можете нажимать кнопки действий или выбирать команды меню, пока не привяжете свой аккаунт.\n\n` +
        `<b>Как подключить бота:</b>\n` +
        `1. Откройте раздел <b>Настройки → Уведомления через Telegram-бота</b> в веб-панели\n` +
        `2. Нажмите <b>Открыть бота</b> или скопируйте ваш <b>Токен синхронизации</b>\n` +
        `3. Отправьте сюда <code>/link ВАШ_ТОКЕН</code> (или просто вставьте токен в чат).`
    );
  } else {
    await tgSend(
      chatId,
      `<b>[Bot Disconnected — Connection Required]</b>\n\n` +
        `Your Telegram chat is currently <b>not connected</b> to a <b>${BRAND_NAME}</b> account.\n` +
        `You cannot click any buttons or use any menu commands until you connect your account first.\n\n` +
        `<b>How to connect:</b>\n` +
        `1. Go to <b>Settings → Telegram Bot Notifications</b> in your dashboard\n` +
        `2. Click <b>Connect in Telegram</b> or copy your <b>Profile Sync Token</b>\n` +
        `3. Send <code>/link YOUR_TOKEN</code> (or simply paste your token here in chat).`
    );
  }
}

// ── Types ─────────────────────────────────────────────────────

interface TelegramUpdate {
  update_id: number;
  message?: {
    message_id: number;
    chat: { id: number; type: string };
    from?: { id: number; username?: string; language_code?: string };
    text?: string;
    reply_to_message?: {
      message_id: number;
      text?: string;
    };
  };
  callback_query?: {
    id: string;
    from: { id: number; username?: string; language_code?: string };
    message?: { message_id: number; chat: { id: number }; reply_markup?: { inline_keyboard: Button[][] } };
    data?: string;
  };
}

// ── Helpers ───────────────────────────────────────────────────

function toNormalizedVacancy(v: {
  hhId: string;
  title: string;
  company: string | null;
  area: string | null;
  salary: unknown;
  url: string | null;
  applyUrl: string | null;
  apiUrl: string | null;
  experience: string | null;
  employment: string | null;
  schedule: string | null;
  workFormat: unknown;
  snippet: unknown;
  description: string | null;
  descriptionHash: string | null;
  sourceKeyword: string | null;
}): NormalizedVacancy {
  return {
    hhId: v.hhId,
    title: v.title,
    company: v.company ?? undefined,
    area: v.area ?? undefined,
    salary: (v.salary as HHSalary) ?? undefined,
    url: v.url ?? undefined,
    applyUrl: v.applyUrl ?? undefined,
    apiUrl: v.apiUrl ?? undefined,
    experience: v.experience ?? undefined,
    employment: v.employment ?? undefined,
    schedule: v.schedule ?? undefined,
    workFormat: (v.workFormat as { id: string; name: string }[]) ?? undefined,
    snippet: (v.snippet as { requirement?: string; responsibility?: string }) ?? undefined,
    description: v.description ?? undefined,
    descriptionHash: v.descriptionHash ?? undefined,
    sourceKeyword: v.sourceKeyword ?? undefined,
  };
}

function help(isRu: boolean) {
  return isRu
    ? `<b>Команды бота ${BRAND_NAME}</b>\n\n` +
      "/start — Статус подключения\n/saved — Сохранённые вакансии\n/applied — Отправленные отклики\n" +
      "/profiles — Выбрать поисковый профиль\n/lang ru или /lang en — Сменить язык\n" +
      "/link ТОКЕН — Подключить аккаунт\n/disconnect — Отключить бота\n/help — Справка"
    : `<b>Commands for ${BRAND_NAME}</b>\n\n` +
      "/start — Connection status\n/saved — Saved vacancies\n/applied — Applied vacancies\n" +
      "/profiles — Switch search profile\n/lang en or /lang ru — Switch language\n" +
      "/link TOKEN — Connect your account\n/disconnect — Disconnect your account\n/help — Show commands";
}

async function handleLinkAccount(token: string, chatId: string, username: string) {
  const link = await withRetry(() => prisma.telegramLink.findFirst({
    where: { token: token.trim().toUpperCase(), isActive: true },
  }));
  if (!link) return false;

  const pref = await withRetry(() => prisma.searchPreference.findFirst({
    where: { userId: link.userId, isActive: true },
    select: { language: true },
  }));
  const language = pref?.language ?? link.language;
  await prisma.$transaction([
    // Release the unique chat ID before binding it to the selected account.
    prisma.telegramLink.updateMany({
      where: { telegramChatId: chatId, id: { not: link.id } },
      data: { telegramChatId: null, linkedAt: null, telegramUsername: null },
    }),
    prisma.telegramLink.updateMany({
      where: { userId: link.userId, id: { not: link.id } },
      data: { telegramChatId: null, isActive: false },
    }),
    prisma.telegramLink.update({
      where: { id: link.id, isActive: true },
      data: { telegramChatId: chatId, telegramUsername: username, linkedAt: new Date(), language },
    }),
  ]);
  const isRu = language === "ru";
  const title = isRu ? "Успешно подключено" : "Successfully Connected";
  await tgSend(chatId, `<b>${title}</b>\n\n${help(isRu)}`);
  return true;
}

type Button = { text: string; callback_data: string };

// Keep the list and its buttons in sync. Telegram can refuse edits to older messages.
async function showList(chatId: string, messageId: number | undefined, text: string, rows: Button[][]) {
  const markup = { inline_keyboard: rows };
  if (messageId) {
    try {
      const response = await fetch(`https://api.telegram.org/bot${process.env.TELEGRAM_BOT_TOKEN}/editMessageText`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        signal: AbortSignal.timeout(5000),
        body: JSON.stringify({
          chat_id: chatId, message_id: messageId, text, parse_mode: "HTML",
          disable_web_page_preview: true, reply_markup: markup,
        }),
      });
      const result = await response.json();
      if (result.ok || result.description?.includes("message is not modified")) return true;
    } catch {
      console.warn("[Webhook] Could not edit the saved list");
    }
  }
  return tgSend(chatId, text, rows.length ? markup : undefined);
}

type Choice = { id: string; label: string; selected: boolean };
type ListUpdate = { messageId?: number; choosing?: boolean; undo?: { receipt: string; count: number; page: number } };

function selectionRows(choices: Choice[], page: number, isRu: boolean): Button[][] {
  const n = choices.filter(c => c.selected).length;
  const all = n === choices.length;
  const rows = choices.map(c => [{
    text: `${c.selected ? "✓" : "◯"}  ${c.label}`,
    callback_data: `${c.selected ? "unpick" : "pick"}:${c.id}:${page}`,
  }]);
  rows.push([
    { text: isRu ? "‹ Назад" : "‹ Back", callback_data: `saved:${page}` },
    { text: all ? (isRu ? "Снять выбор" : "Clear") : (isRu ? "Выбрать все" : "Select all"),
      callback_data: `${all ? "clear" : "all"}:${page}` },
  ]);
  if (n) rows.push([{ text: `${isRu ? "Убрать" : "Remove"} (${n})`, callback_data: `remove:${page}` }]);
  return rows;
}

// Use the buttons on the actual message as a snapshot. A new vacancy arriving
// between taps must not change which IDs the user marked for removal.
function readChoices(cb: Callback, page: number): Choice[] {
  const choices: Choice[] = [];
  for (const button of cb.message?.reply_markup?.inline_keyboard.flat() ?? []) {
    const match = /^(pick|unpick):([\w-]{1,48}):(\d{1,7})$/.exec(button.callback_data);
    if (match && Number(match[3]) === page) {
      choices.push({ id: match[2], label: button.text.replace(/^[✓◯]\s*/, ""), selected: match[1] === "unpick" });
    }
  }
  return choices.length <= 5 ? choices : [];
}

async function editSelection(chatId: string, messageId: number, rows: Button[][]) {
  const response = await fetch(`https://api.telegram.org/bot${process.env.TELEGRAM_BOT_TOKEN}/editMessageReplyMarkup`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    signal: AbortSignal.timeout(4000),
    body: JSON.stringify({ chat_id: chatId, message_id: messageId, reply_markup: { inline_keyboard: rows } }),
  });
  const result = await response.json();
  if (!result.ok && !result.description?.includes("message is not modified")) throw new Error("Keyboard update failed");
}

async function sendVacancies(
  chatId: string, userId: string, list: "saved" | "applied", page: number, isRu: boolean, update: ListUpdate = {},
): Promise<boolean> {
  const saved = list === "saved";
  const listSize = saved ? 5 : 10;
  const vacancies = await withRetry(() => prisma.vacancy.findMany({
    where: { userId, status: saved ? "saved" : { in: ["applied_manual", "applied_hh", "applied_auto"] } },
    select: { id: true, title: true, company: true, url: true, hhId: true, analysis: { select: { matchScore: true } } },
    orderBy: [{ updatedAt: "desc" }, { id: "desc" }],
    skip: page * listSize,
    take: listSize + 1,
  }));

  if (!vacancies.length && page > 0) {
    // Removing the last entry can empty a page. Cap the fallback to one more query.
    const count = saved ? await prisma.vacancy.count({ where: { userId, status: "saved" } }) : 0;
    const lastPage = Math.max(0, Math.ceil(count / listSize) - 1);
    return sendVacancies(chatId, userId, list, Math.min(page - 1, lastPage), isRu, update);
  }

  const rows: Button[][] = [];
  if (update.undo) {
    const { count, receipt, page: originalPage } = update.undo;
    rows.push([{
      text: isRu ? `Отменить удаление (${count})` : `Undo removal (${count})`,
      callback_data: `undo:${receipt}:${originalPage}`,
    }]);
  }
  if (!vacancies.length) {
    const empty = saved
      ? (isRu ? "У вас пока нет сохранённых вакансий." : "No saved vacancies yet.")
      : (isRu ? "У вас пока нет вакансий с откликами." : "No applied vacancies yet.");
    return showList(chatId, update.messageId, empty, rows);
  }

  const title = saved ? (isRu ? "Сохранённые вакансии" : "Saved") : (isRu ? "Отправленные отклики" : "Applied");
  const visible = vacancies.slice(0, listSize);
  const lines = visible.map((v, i) => {
    const number = page * listSize + i + 1;
    const role = escapeHtml(truncateString(v.title, 120));
    const company = escapeHtml(truncateString(v.company || "—", 80));
    const url = v.url && /^https?:\/\/[^\s]+$/i.test(v.url) && v.url.length <= 1024
      ? v.url : (/^\d+$/.test(v.hhId) ? `https://hh.ru/vacancy/${v.hhId}` : "");
    const name = url ? `<a href="${escapeHtml(url).replace(/"/g, "&quot;")}">${role}</a>` : `<b>${role}</b>`;
    return `${number}. ${name}\n   ${company} • ${isRu ? "Оценка" : "Score"}: ${v.analysis?.matchScore ?? "—"}`;
  });
  const heading = `<b>${title}</b>  ·  ${isRu ? "Стр." : "Page"} ${page + 1}`;
  const text = `${heading}\n\n${lines.join("\n\n")}`;
  if (saved && update.choosing) {
    const choices = visible.map((v, i) => ({
      id: v.id, label: `${page * listSize + i + 1}. ${truncateString(v.title, 34)}`, selected: false,
    }));
    const hint = isRu ? "Выберите вакансии, которые хотите убрать." : "Select the roles to remove.";
    return showList(chatId, update.messageId, `${text}\n\n<i>${hint}</i>`, selectionRows(choices, page, isRu));
  }
  if (saved) {
    const quick = visible.map((v, i) => ({
      text: `${isRu ? "Убрать №" : "Remove #"}${page * listSize + i + 1}`,
      callback_data: `unsave:${v.id}:${page}`,
    }));
    // Keep controls short enough for narrow phone screens.
    const width = visible.length === 4 ? 2 : 3;
    for (let i = 0; i < quick.length; i += width) rows.push(quick.slice(i, i + width));
    if (visible.length > 1) rows.push([{
      text: isRu ? "Выбрать несколько" : "Select multiple", callback_data: `choose:${page}`,
    }]);
  }
  const nav = [];
  if (page > 0) nav.push({ text: isRu ? "Назад" : "Previous", callback_data: `${list}:${page - 1}` });
  if (vacancies.length > listSize) nav.push({ text: isRu ? "Далее" : "Next", callback_data: `${list}:${page + 1}` });
  if (nav.length) rows.push(nav);
  return showList(chatId, update.messageId, text, rows);
}

const actionDetails = {
  approve: { feedback: "apply", status: "applied_manual", en: "Marked as Applied", ru: "Отклик зарегистрирован" },
  skip: { feedback: "skip", status: "skipped", en: "Vacancy Skipped", ru: "Вакансия пропущена" },
  save: { feedback: "save", status: "saved", en: "Saved for Later", ru: "Сохранено в избранное" },
} as const;

function findLetterVacancy(id: string, userId: string) {
  return withRetry(() => prisma.vacancy.findFirst({ where: { id, userId }, include: { analysis: true } }));
}

type LetterVacancy = NonNullable<Awaited<ReturnType<typeof findLetterVacancy>>>;

async function saveLetter(vacancy: LetterVacancy, coverLetter: string, action: "manual_letter" | "regenerate_letter") {
  // Manually sent vacancies can have a rule-based preview without a stored analysis.
  const fallback = !vacancy.analysis && buildRuleBasedResult(toNormalizedVacancy(vacancy));
  await prisma.vacancy.update({
    where: { id: vacancy.id, userId: vacancy.userId },
    data: {
      analysis: fallback ? {
        upsert: {
          create: {
            matchScore: fallback.match_score, bestLanguage: fallback.best_language, recommendation: fallback.recommendation,
            aiStatus: "rule_based_only", summary: "Generated on demand", coverLetter,
          },
          update: { coverLetter },
        },
      } : { update: { coverLetter } },
      logs: { create: { action, notes: "Updated from Telegram" } },
    },
  });
}

function notFound(isRu: boolean) {
  return isRu ? "Вакансия не найдена или доступ ограничен." : "Vacancy not found or access denied.";
}

type Message = NonNullable<TelegramUpdate["message"]>;
type Callback = NonNullable<TelegramUpdate["callback_query"]>;

function findLink(chatId: string) {
  return withRetry(() => prisma.telegramLink.findFirst({
    where: { telegramChatId: chatId, isActive: true },
    select: { userId: true, id: true, language: true, telegramUsername: true },
  }));
}

async function handleMessage(message: Message, chatId: string) {
  const text = message.text?.trim();
  if (!text) return;
  const command = parseTelegramCommand(text);
  if (!command && text.startsWith("/")) return;
  const linked = await findLink(chatId);
  const isRu = linked ? linked.language === "ru" : message.from?.language_code?.toLowerCase().startsWith("ru") ?? false;
  const username = message.from?.username ?? "unknown";
  const replyText = message.reply_to_message?.text || "";
  const manual = /(?:edit cover letter for Vacancy ID:|изменить сопроводительное письмо для ID:)\n([\w-]+)$/.exec(replyText);

  // Dashboard tokens are 24 random bytes encoded as 48 hex characters. Keep older tokens usable.
  const directToken = !manual && /^(?:[a-zA-Z0-9]{4,32}|[a-fA-F0-9]{48})$/.test(text);
  if (command?.name === "link" || (command?.name === "start" && command.args) || directToken) {
    const token = command?.args || (directToken ? text : "");
    if (!token) return sendDisconnectedNotice(chatId, isRu);
    if (await handleLinkAccount(token, chatId, username)) return;
    if (command || text.length === 48) {
      return tgSend(chatId, isRu
        ? "Токен не найден. Скопируйте актуальный токен в разделе Настройки → Telegram."
        : "Token not found. Copy your current token from Settings → Telegram.");
    }
  }
  if (!linked) return sendDisconnectedNotice(chatId, isRu);
  const { userId } = linked;

  if (manual && !command) {
    const vacancy = await findLetterVacancy(manual[1], userId);
    if (!vacancy) return tgSend(chatId, notFound(isRu));
    await saveLetter(vacancy, text, "manual_letter");
    const title = escapeHtml(truncateString(vacancy.title, 160));
    return tgSend(chatId, isRu
      ? `<b>[Сопроводительное письмо сохранено]</b>\n${title}`
      : `<b>[Cover Letter Saved]</b>\n${title}`);
  }

  switch (command?.name) {
    case "start": {
      const name = escapeHtml(linked.telegramUsername || username);
      const greeting = isRu ? `Добро пожаловать в ${BRAND_NAME}! Подключён (@${name})`
        : `Welcome to ${BRAND_NAME}! Connected (@${name})`;
      return tgSend(chatId, `${greeting}\n\n${help(isRu)}`);
    }
    case "disconnect":
    case "unlink":
      await prisma.telegramLink.update({
        where: { id: linked.id, telegramChatId: chatId },
        data: { telegramChatId: null, telegramUsername: null, linkedAt: null },
      });
      return sendDisconnectedNotice(chatId, isRu);
    case "lang": {
      const language = command.args.toLowerCase();
      if (language !== "ru" && language !== "en") {
        return tgSend(chatId, isRu ? "Используйте /lang ru или /lang en" : "Use /lang en or /lang ru");
      }
      await prisma.$transaction([
        prisma.telegramLink.update({ where: { id: linked.id, telegramChatId: chatId }, data: { language } }),
        prisma.searchPreference.updateMany({ where: { userId, isActive: true }, data: { language } }),
      ]);
      return tgSend(chatId, language === "ru" ? "Язык бота изменён на русский." : "Bot language set to English.");
    }
    case "profiles": {
      const profiles = await withRetry(() => prisma.searchPreference.findMany({
        where: { userId }, select: { id: true, name: true, isActive: true },
      }));
      if (!profiles.length) {
        return tgSend(chatId, isRu ? "Создайте профиль в веб-панели управления." : "Create a search profile in the dashboard first.");
      }
      const keyboard = profiles.map(p => [{
        text: `${p.isActive ? (isRu ? "[Активен] " : "[Active] ") : ""}${p.name}`,
        callback_data: `profile:${p.id}`,
      }]);
      return tgSend(chatId, isRu ? "Выберите активный профиль поиска:" : "Select your active profile:", { inline_keyboard: keyboard });
    }
    case "saved":
    case "applied":
      return sendVacancies(chatId, userId, command.name, 0, isRu);
    default:
      return tgSend(chatId, help(isRu));
  }
}

async function handleCallback(cb: Callback, chatId: string, answer: (text?: string, alert?: boolean) => Promise<void>) {
  const linked = await findLink(chatId);
  const isRu = linked ? linked.language === "ru" : cb.from.language_code?.toLowerCase().startsWith("ru") ?? false;
  if (!linked) {
    await answer(isRu ? "Сначала подключите аккаунт через /link." : "Connect your account first via /link.", true);
    return sendDisconnectedNotice(chatId, isRu);
  }
  const { userId } = linked;
  const parsed = /^(\w+):([\w-]+)(?::(\d{1,7}))?$/.exec(cb.data ?? "");
  if (!parsed) return answer(isRu ? "Неверная команда" : "Invalid action", true);
  const [, action, targetId, page] = parsed;
  const messageId = cb.message?.message_id;
  if (page && !["unsave", "restore", "undo", "pick", "unpick"].includes(action)) return answer("Invalid action", true);

  async function finishSelection(result: Awaited<ReturnType<typeof removeSaved>>, originalPage: number) {
    const count = result.ids.length;
    const receipt = result.receipt;
    const label = receipt ? (isRu ? "Убрано из сохранённых" : "Removed from Saved")
      : (isRu ? "Восстановлено" : "Restored to Saved");
    await Promise.all([
      answer(count ? `${label} · ${count}` : (isRu ? "Запись уже изменилась." : "Selection already changed."), !count),
      sendVacancies(chatId, userId, "saved", originalPage, isRu, {
        messageId, undo: receipt ? { receipt, count, page: originalPage } : undefined,
      }),
    ]);
  }

  switch (action) {
    case "choose":
    case "saved":
    case "applied": {
      if (!/^\d{1,7}$/.test(targetId)) return answer("Invalid page", true);
      return Promise.all([
        answer(),
        sendVacancies(chatId, userId, action === "applied" ? action : "saved", Number(targetId), isRu, {
          messageId, choosing: action === "choose",
        }),
      ]);
    }
    case "pick":
    case "unpick":
    case "all":
    case "clear":
    case "remove": {
      const toggling = action === "pick" || action === "unpick";
      const rawPage = toggling ? page : targetId;
      if (!rawPage || !/^\d{1,7}$/.test(rawPage)) return answer("Invalid page", true);
      const index = Number(rawPage);
      const choices = readChoices(cb, index);
      if (!messageId || !choices.length || (toggling && !choices.some(c => c.id === targetId))) {
        await answer(isRu ? "Обновите список через /saved" : "Refresh the list with /saved", true);
        return sendVacancies(chatId, userId, "saved", index, isRu, { messageId });
      }
      if (action === "remove") {
        const ids = choices.filter(c => c.selected).map(c => c.id);
        if (!ids.length) return answer(isRu ? "Сначала выберите вакансии" : "Select a role first", true);
        return finishSelection(await removeSaved(userId, ids), index);
      }
      for (const choice of choices) {
        if (!toggling || choice.id === targetId) choice.selected = action === "all" || action === "pick";
      }
      return Promise.all([answer(), editSelection(chatId, messageId, selectionRows(choices, index, isRu))]);
    }
    case "unsave":
      return finishSelection(await removeSaved(userId, [targetId]), Number(page ?? 0));
    case "undo":
      if (!receiptId.test(targetId)) return answer("Invalid action", true);
      return finishSelection(await undoSaved(userId, targetId), Number(page ?? 0));
    case "restore": {
      // Keep Undo buttons in messages sent before batch removal usable.
      const restored = await prisma.vacancy.updateMany({
        where: { id: targetId, userId, status: "new" }, data: { status: "saved" },
      });
      return finishSelection({ ids: restored.count ? [targetId] : [], receipt: null }, Number(page ?? 0));
    }
    case "approve":
    case "skip":
    case "save": {
      const vacancy = await withRetry(() => prisma.vacancy.findFirst({
        where: { id: targetId, userId }, select: { title: true, company: true, status: true },
      }));
      if (!vacancy) return answer(notFound(isRu), true);
      const detail = actionDetails[action];
      if (vacancy.status !== detail.status) {
        await saveFeedback(targetId, detail.feedback);
      }
      const title = isRu ? detail.ru : detail.en;
      await answer(title);
      const role = escapeHtml(truncateString(vacancy.title, 160));
      const company = escapeHtml(truncateString(vacancy.company ?? "—", 100));
      const markup = action === "save" ? { inline_keyboard: [
        [{ text: isRu ? "Убрать из сохранённых" : "Remove from Saved", callback_data: `unsave:${targetId}:0` }],
        [{ text: isRu ? "Сохранённые вакансии" : "View Saved", callback_data: "saved:0" }],
      ] } : undefined;
      return tgSend(chatId, `<b>[${title}]</b>\n\n${role}\n${company}`, markup);
    }
    case "profile": {
      const pref = await withRetry(() => prisma.searchPreference.findFirst({
        where: { id: targetId, userId }, select: { name: true },
      }));
      if (!pref) return answer(isRu ? "Профиль не найден" : "Profile not found", true);
      await prisma.$transaction([
        prisma.searchPreference.updateMany({ where: { userId, isActive: true }, data: { isActive: false } }),
        prisma.searchPreference.update({ where: { id: targetId, userId }, data: { isActive: true } }),
      ]);
      await answer(isRu ? "Профиль обновлён" : "Profile updated");
      return tgSend(chatId, `${isRu ? "[Активен] Профиль" : "[Active] Profile"}: ${escapeHtml(pref.name)}`);
    }
    case "edit_man":
    case "edit": {
      const vacancy = await findLetterVacancy(targetId, userId);
      if (!vacancy) return answer(notFound(isRu), true);
      if (action === "edit_man") {
        await answer(isRu ? "Введите текст письма" : "Please type your cover letter");
        return tgSend(chatId, isRu
          ? `Ответьте на это сообщение, чтобы вручную изменить сопроводительное письмо для ID:\n${targetId}`
          : `Reply to this message to manually edit cover letter for Vacancy ID:\n${targetId}`,
          { force_reply: true });
      }
      await answer(isRu ? "Генерация нового письма..." : "Regenerating...");
      const pref = await withRetry(() => prisma.searchPreference.findFirst({ where: { userId, isActive: true } }));
      if (!pref) return tgSend(chatId, isRu ? "Нет активного профиля поиска." : "No active search profile.");
      const analysis = vacancy.analysis;
      const coverLetter = await generateCoverLetter(toNormalizedVacancy(vacancy), {
        best_language: analysis?.bestLanguage as "english" | "russian" | undefined,
        match_reasons: Array.isArray(analysis?.matchReasons) ? analysis.matchReasons.map(String) : [],
      }, pref);
      if (!coverLetter.trim()) throw new Error("Empty cover letter");
      await saveLetter(vacancy, coverLetter, "regenerate_letter");
      const title = escapeHtml(truncateString(vacancy.title, 160));
      const label = isRu ? "Новое сопроводительное письмо" : "New Cover Letter";
      return tgSend(chatId, `<b>[${label}] ${title}</b>\n\n<i>${escapeHtml(truncateString(coverLetter, 3500))}</i>`);
    }
    default:
      return answer(isRu ? "Неизвестное действие" : "Unknown action", true);
  }
}

export async function GET() {
  const configured = !!process.env.TELEGRAM_BOT_TOKEN && isWebhookSecretValid(process.env.TELEGRAM_WEBHOOK_SECRET);
  return NextResponse.json({ ok: configured, webhook: configured ? "configured" : "unconfigured" },
    { status: configured ? 200 : 503 });
}

export async function POST(req: NextRequest) {
  const secret = process.env.TELEGRAM_WEBHOOK_SECRET;
  const header = req.headers.get("x-telegram-bot-api-secret-token") || "";
  if (!isWebhookSecretValid(secret) || !safeEqual(header, secret)) {
    console.warn("[Webhook] Invalid secret token header");
    return NextResponse.json({ ok: false, error: "Unauthorized" }, { status: 401 });
  }
  if (!process.env.TELEGRAM_BOT_TOKEN) return NextResponse.json({ ok: false }, { status: 503 });

  const update: TelegramUpdate | null = await req.json().catch(() => null);
  const cb = update?.callback_query;
  const message = update?.message;
  const chatId = (cb?.message?.chat?.id ?? cb?.from?.id ?? message?.chat?.id)?.toString();
  if (!chatId) return NextResponse.json({ ok: true });

  let answered = false;
  const answer = async (text?: string, alert = false) => {
    if (!cb || answered) return;
    answered = true;
    await tgAnswerCallback(cb.id, text, alert);
  };
  try {
    if (cb) await handleCallback(cb, chatId, answer);
    else if (message) await handleMessage(message, chatId);
  } catch (error) {
    // Avoid logging chat contents, link tokens, or database records.
    console.error("[Webhook] Update failed", error instanceof Error ? error.name : "UnknownError");
    const ru = (cb?.from ?? message?.from)?.language_code?.startsWith("ru");
    const notice = ru ? "Не удалось выполнить действие. Попробуйте ещё раз." : "Action failed. Please try again.";
    if (cb && !answered) await answer(notice, true);
    else await tgSend(chatId, notice);
  }
  return NextResponse.json({ ok: true });
}
