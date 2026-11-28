import { describe, expect, it } from "vitest";

import { loadEnv } from "../src/config/env.js";
import { OwnerLock } from "../src/common/auth/owner-lock.js";
import {
  ConsoleEmailSender,
  createEmailSender,
  DisabledEmailSender,
  ResendEmailSender,
} from "../src/common/providers/email-otp.provider.js";
import { ConsoleOtpSender } from "../src/common/providers/otp.provider.js";
import { EmailOtpService } from "../src/modules/auth/email-otp.service.js";
import { OtpService } from "../src/modules/auth/otp.service.js";

const JWT = "a-production-session-secret-of-at-least-32-chars";

describe("OwnerLock", () => {
  it("is off in development/test with no list, so nothing is refused", () => {
    const lock = OwnerLock.fromEnv({ NODE_ENV: "test" });
    expect(lock.enabled).toBe(false);
    expect(lock.allowsEmail("anyone@example.in")).toBe(true);
    expect(lock.allowsSession(undefined)).toBe(true);
  });

  it("fails closed in production when no owner is listed", () => {
    const lock = OwnerLock.fromEnv({ NODE_ENV: "production" });
    expect(lock.enabled).toBe(true);
    expect(lock.allowsEmail("owner@example.in")).toBe(false);
    expect(lock.allowsPhone("+919876543210")).toBe(false);
    expect(lock.allowsSession(undefined)).toBe(false);
  });

  it("normalizes listed emails and mobiles and names the owner in sessions", () => {
    const lock = OwnerLock.fromEnv({
      NODE_ENV: "test",
      OWNER_ALLOWED_EMAILS: " Owner@Example.in , second@example.in",
      OWNER_ALLOWED_PHONES: "98765 43210",
    });
    expect(lock.enabled).toBe(true);
    expect(lock.allowsEmail("OWNER@example.IN")).toBe(true);
    expect(lock.allowsEmail("other@example.in")).toBe(false);
    expect(lock.allowsPhone("+919876543210")).toBe(true);
    expect(lock.ownerIdOf({ email: "owner@EXAMPLE.in" })).toBe("email:owner@example.in");
    expect(lock.ownerIdOf({ phone: "+919876543210" })).toBe("phone:+919876543210");
    expect(lock.ownerIdOf({ email: "x@example.in", phone: "+919000000002" })).toBeNull();
    expect(lock.allowsSession("email:owner@example.in")).toBe(true);
    // A session minted before an owner was removed, or before the lock, is not honoured.
    expect(lock.allowsSession("email:removed@example.in")).toBe(false);
    expect(lock.allowsSession(undefined)).toBe(false);
    expect(lock.assertEmail.bind(lock, "other@example.in")).toThrow(/limited to/);
  });
});

describe("email sender selection", () => {
  it("uses the console sender in development, none in production, Resend with a key", () => {
    expect(createEmailSender(loadEnv({ NODE_ENV: "test" }))).toBeInstanceOf(ConsoleEmailSender);
    const prod = loadEnv({ NODE_ENV: "production", JWT_SECRET: JWT });
    expect(createEmailSender(prod)).toBeInstanceOf(DisabledEmailSender);
    expect(
      createEmailSender(loadEnv({ NODE_ENV: "production", JWT_SECRET: JWT, RESEND_API_KEY: "re_x" })),
    ).toBeInstanceOf(ResendEmailSender);
  });

  it("posts the code to Resend with the key only in the Authorization header", async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const fake = (async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return new Response("{}", { status: 200 });
    }) as unknown as typeof fetch;
    await new ResendEmailSender("re_key", "Finsol <a@b.in>", fake).send("o@example.in", "123456");
    expect(calls[0]!.url).toBe("https://api.resend.com/emails");
    const headers = calls[0]!.init.headers as Record<string, string>;
    expect(headers.authorization).toBe("Bearer re_key");
    const body = JSON.parse(String(calls[0]!.init.body));
    expect(body).toMatchObject({ from: "Finsol <a@b.in>", to: ["o@example.in"] });
    expect(body.text).toContain("123456");
    expect(String(calls[0]!.init.body)).not.toContain("re_key");
  });

  it("reports a failed delivery without the response body", async () => {
    const fake = (async () => new Response("secret echo", { status: 422 })) as unknown as typeof fetch;
    await expect(
      new ResendEmailSender("re_key", "a@b.in", fake).send("o@example.in", "123456"),
    ).rejects.toThrow(/^Resend answered 422$/);
  });
});

function fakePrisma() {
  const created: unknown[] = [];
  let lookups = 0;
  const prisma = {
    client: {
      otpChallenge: {
        findMany: async () => {
          lookups += 1;
          return [];
        },
        create: async (a: unknown) => {
          created.push(a);
          return { id: "c1" };
        },
        update: async () => ({}),
        findFirst: async () => {
          lookups += 1;
          return null;
        },
      },
      user: { findUnique: async () => null },
    },
  };
  return { prisma, created, lookups: () => lookups };
}

describe("owner lock refuses before any code exists", () => {
  const env = loadEnv({ NODE_ENV: "test" });
  const lock = new OwnerLock({ enabled: true, emails: ["owner@example.in"], phones: [] });

  it("mobile: 403 with no challenge row, no lookup and nothing sent", async () => {
    const { prisma, created, lookups } = fakePrisma();
    const sender = new ConsoleOtpSender();
    const otp = new OtpService(prisma as never, sender, env, lock);
    await expect(otp.request("9876543210", "LOGIN", null)).rejects.toMatchObject({ status: 403 });
    await expect(otp.verify("9876543210", "LOGIN", "123456")).rejects.toMatchObject({
      status: 403,
    });
    await expect(otp.issueForCall("9876543210", "analyst")).rejects.toMatchObject({ status: 403 });
    expect(created).toHaveLength(0);
    expect(lookups()).toBe(0);
    expect(sender.lastCode("+919876543210")).toBeUndefined();
  });

  it("email: 403 for an unlisted address, a code for the owner", async () => {
    const { prisma, created } = fakePrisma();
    const sender = new ConsoleEmailSender();
    const mail = new EmailOtpService(prisma as never, sender, lock, env);
    await expect(mail.request("stranger@example.in", null)).rejects.toMatchObject({ status: 403 });
    await expect(mail.verify("stranger@example.in", "123456")).rejects.toMatchObject({
      status: 403,
    });
    expect(created).toHaveLength(0);
    expect(sender.lastCode("stranger@example.in")).toBeUndefined();

    const sent = await mail.request("Owner@Example.in", null);
    expect(sent).toMatchObject({ email: "owner@example.in", channel: "email" });
    expect(sent).not.toHaveProperty("code");
    expect(created).toHaveLength(1);
    expect(sender.lastCode("owner@example.in")).toMatch(/^\d{6}$/);
  });

  it("email sign-in is owner-only even when the lock is otherwise off", async () => {
    const { prisma } = fakePrisma();
    const off = new OwnerLock({ enabled: false, emails: [], phones: [] });
    const mail = new EmailOtpService(prisma as never, new ConsoleEmailSender(), off, env);
    await expect(mail.request("anyone@example.in", null)).rejects.toMatchObject({ status: 403 });
  });
});
