import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { describe, expect, it } from "vitest";

import { sessionLooksLive } from "../lib/auth/session-cookie";
import { signInMode } from "../lib/auth/sign-in-mode";

const read = (p: string) => readFileSync(resolve(import.meta.dirname, p), "utf8");

const token = (payload: object) =>
  `h.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.s`;

describe("sign-in mode", () => {
  const email = { available: true, channel: "email" as const };

  it("uses the owner's email while owner-only, even when SMS works", () => {
    expect(signInMode({ available: false, ownerOnly: true, email })).toBe("email");
    expect(signInMode({ available: true, ownerOnly: true, email })).toBe("email");
    expect(signInMode({ available: true, ownerOnly: true, email }, true)).toBe("owner-phone");
  });

  it("offers the owner's mobile only when SMS works", () => {
    const noEmail = { available: false, channel: null };
    expect(signInMode({ available: true, ownerOnly: true, email: noEmail })).toBe("owner-phone");
    expect(signInMode({ available: false, ownerOnly: true, email: noEmail })).toBe("owner-paused");
    expect(signInMode({ available: false, ownerOnly: true, email: noEmail }, true)).toBe(
      "owner-paused",
    );
  });

  it("keeps the client sign-in when the lock is off", () => {
    expect(signInMode({ available: true, ownerOnly: false, email })).toBe("client");
    expect(signInMode({ available: false, ownerOnly: false })).toBe("client-paused");
    expect(signInMode(undefined)).toBe("client");
  });
});

describe("optimistic session check for private screens", () => {
  const now = Date.UTC(2026, 10, 28);

  it("accepts an unexpired session and refuses missing, expired or garbled ones", () => {
    expect(sessionLooksLive(token({ exp: now / 1000 + 60 }), now)).toBe(true);
    expect(sessionLooksLive(token({ exp: now / 1000 - 1 }), now)).toBe(false);
    expect(sessionLooksLive(token({ sub: "x" }), now)).toBe(false);
    expect(sessionLooksLive(undefined, now)).toBe(false);
    expect(sessionLooksLive("not-a-token", now)).toBe(false);
    expect(sessionLooksLive("a.!!!.b", now)).toBe(false);
  });

  it("guards the staff, client and partner screens", () => {
    const proxy = read("../proxy.ts");
    for (const path of ["/admin/:path*", "/portal/:path*", "/traces/:path*", "/partners/dashboard/:path*"])
      expect(proxy).toContain(`"${path}"`);
    expect(proxy).toContain("export function proxy(");
  });
});

describe("owner email sign-in through the BFF", () => {
  it("allows the email code routes and moves the token into the httpOnly cookie", () => {
    const route = read("../app/api/v1/[...path]/route.ts");
    const match = route.match(/const ALLOWED =\s*(\/[^\n]+\/);/);
    const allowed = new RegExp(match![1]!.slice(1, -1));
    expect(allowed.test("auth/email-otp/request")).toBe(true);
    expect(allowed.test("auth/email-otp/verify")).toBe(true);
    expect(route).toMatch(/signsIn =[^\n]*"auth\/email-otp\/verify"/);
  });

  it("the gateway sends visitors to a Deeper Trace while sign-in is owner-only", () => {
    const dialog = read("../components/auth/login-gateway-dialog.tsx");
    expect(dialog).toContain("ownerOnly ?");
    expect(dialog).toContain("href={DEEPER_TRACE_HREF}");
    const form = read("../components/auth/login-form.tsx");
    expect(form).toContain('"auth/email-otp/request"');
    expect(form).toContain('"auth/email-otp/verify"');
  });

  it("closes partner sign-up while owner-only", () => {
    expect(read("../app/(app)/partners/join/page.tsx")).toMatch(
      /if \(await signInIsOwnerOnly\(\)\) redirect\("\/partners"\)/,
    );
    expect(read("../app/(marketing)/partners/page.tsx")).toContain("closed ?");
  });
});
