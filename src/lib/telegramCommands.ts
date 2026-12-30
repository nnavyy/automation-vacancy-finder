export const telegramCommands = [
  { command: "start", description: "Check connection status" },
  { command: "saved", description: "View saved vacancies" },
  { command: "applied", description: "View applied vacancies" },
  { command: "profiles", description: "Switch active search profile" },
  { command: "lang", description: "Switch language with /lang en or /lang ru" },
  { command: "link", description: "Connect with a token from Settings" },
  { command: "disconnect", description: "Disconnect your account" },
  { command: "help", description: "Show all commands" },
];

export function isWebhookSecretValid(value: string | undefined): value is string {
  return !!value && /^[A-Za-z0-9_-]{1,256}$/.test(value);
}

export function parseTelegramCommand(text: string) {
  const match = /^\/(\w+)(?:@(\w+))?(?:\s+([\s\S]*))?$/.exec(text);
  if (!match) return null;
  const username = process.env.TELEGRAM_BOT_USERNAME || "Wongkiisbot";
  if (match[2] && match[2].toLowerCase() !== username.toLowerCase()) return null;
  return { name: match[1].toLowerCase(), args: match[3]?.trim() || "" };
}
