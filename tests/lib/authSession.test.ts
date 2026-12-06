import { Auth } from "@auth/core";
import { decode, encode } from "@auth/core/jwt";
import NextAuth from "next-auth";
import { afterEach, expect, it, vi } from "vitest";
import "@/lib/auth";

vi.mock("next-auth", () => ({ default: vi.fn(() => ({})) }));
vi.mock("@/lib/db", () => ({
  default: { user: { findUnique: vi.fn(async () => ({
    id: "fixture-user", email: "applicant@example.test", name: "Applicant", passwordHash: "fixture-hash",
  })) } },
}));
vi.mock("bcryptjs", () => ({ default: { compare: vi.fn(async () => true) } }));
vi.mock("@/lib/verificationCode", () => ({ verifySubmittedCode: vi.fn(async () => ({ success: true })) }));

afterEach(() => vi.useRealTimers());

const config = vi.mocked(NextAuth).mock.calls[0]?.[0];
if (!config || typeof config === "function") throw new Error("Expected the app's static Auth.js configuration");
const secret = "auth-session-test-fixture-secret-not-for-production";
const options = { ...config, basePath: "/api/auth", secret };
const baseUrl = "https://app.example.test/api/auth";
const sessionCookieName = "__Secure-authjs.session-token";

it("issues an app JWT and secure session cookie valid for fourteen days", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-06T00:00:00Z"));

  const csrf = await Auth(new Request(`${baseUrl}/csrf`), options);
  const { csrfToken }: { csrfToken: string } = await csrf.json();
  const csrfCookie = csrf.headers.getSetCookie().find((cookie) => cookie.startsWith("__Host-authjs.csrf-token="));
  expect(csrfCookie).toBeDefined();

  const signedIn = await Auth(new Request(`${baseUrl}/callback/credentials`, {
    method: "POST",
    headers: { cookie: csrfCookie?.split(";")[0] ?? "" },
    body: new URLSearchParams({ email: "applicant@example.test", password: "fixture", code: "123456", csrfToken }),
  }), options);
  const sessionCookie = signedIn.headers.getSetCookie().find((cookie) => cookie.startsWith(`${sessionCookieName}=`));
  expect(sessionCookie).toBeDefined();
  const [encryptedCookie, ...attributes] = sessionCookie?.split("; ") ?? [];
  expect(attributes).toContain("Expires=Sun, 20 Dec 2026 00:00:00 GMT");
  expect(attributes).toContain("HttpOnly");
  const encryptedToken = encryptedCookie?.slice(sessionCookieName.length + 1);
  const decoded = await decode({ token: encryptedToken, salt: sessionCookieName, secret });
  expect(decoded).toMatchObject({ id: "fixture-user", exp: Date.now() / 1000 + 14 * 24 * 60 * 60 });
});

it("renews a still-valid seven-day session for fourteen days", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-06T00:00:00Z"));
  const previousToken = await encode({
    token: { id: "fixture-user", email: "applicant@example.test" },
    maxAge: 7 * 24 * 60 * 60,
    salt: sessionCookieName,
    secret,
  });

  vi.setSystemTime(new Date("2026-12-12T00:00:00Z"));
  const renewed = await Auth(new Request(`${baseUrl}/session`, {
    headers: { cookie: `${sessionCookieName}=${previousToken}` },
  }), options);
  expect(await renewed.json()).toMatchObject({
    user: { id: "fixture-user" }, expires: "2026-12-26T00:00:00.000Z",
  });
});
