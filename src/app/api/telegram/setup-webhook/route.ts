import { NextRequest, NextResponse } from "next/server";
import { safeEqual } from "@/lib/timingSafe";
import { isWebhookSecretValid, telegramCommands } from "@/lib/telegramCommands";

function webhookUrl() {
  // The local development URL must never displace the public webhook.
  for (const origin of [process.env.APP_BASE_URL, process.env.NEXT_PUBLIC_APP_URL]) {
    if (!origin) continue;
    try {
      const url = new URL("/api/telegram/webhook", origin);
      if (url.protocol === "https:" && !url.username && !url.password &&
          !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) return url.href;
    } catch {
      continue;
    }
  }
}

export async function GET(req: NextRequest) {
  const authHeader = req.headers.get("authorization") || "";
  if (!process.env.CRON_SECRET || !safeEqual(authHeader, `Bearer ${process.env.CRON_SECRET}`)) {
    return NextResponse.json({ ok: false, error: "Unauthorized" }, { status: 401 });
  }

  const token = process.env.TELEGRAM_BOT_TOKEN;
  const secret = process.env.TELEGRAM_WEBHOOK_SECRET;
  const url = webhookUrl();
  if (!token || !url || !isWebhookSecretValid(secret)) {
    return NextResponse.json({
      ok: false, error: "Configure TELEGRAM_BOT_TOKEN, TELEGRAM_WEBHOOK_SECRET and a public HTTPS app URL.",
    }, { status: 503 });
  }

  const call = async (method: string, payload: object) => {
    const response = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
      method: "POST",
      signal: AbortSignal.timeout(10_000),
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    const body = await response.json();
    if (!response.ok || body?.ok !== true) throw new Error(method);
    return body.result;
  };

  const allowed = ["message", "callback_query"];
  let step = "setWebhook";
  try {
    await call(step, { url, secret_token: secret, allowed_updates: allowed });
    step = "setMyCommands";
    await call(step, { commands: telegramCommands });
    step = "getWebhookInfo";
    const info = await call(step, {});
    if (info.url !== url || !allowed.every(type => info.allowed_updates?.includes(type))) {
      throw new Error("Webhook registration mismatch");
    }
    return NextResponse.json({
      ok: true, webhookUrl: url, allowedUpdates: info.allowed_updates, pendingUpdates: info.pending_update_count,
    });
  } catch {
    return NextResponse.json({ ok: false, error: `Telegram setup failed at ${step}` }, { status: 502 });
  }
}
