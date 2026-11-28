import { randomUUID } from "node:crypto";

import type { INestApplication } from "@nestjs/common";
import { JwtService } from "@nestjs/jwt";
import pg from "pg";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createApp } from "../src/bootstrap.js";
import { ENV, type Env } from "../src/config/env.js";
import { EMAIL_SENDER, type ConsoleEmailSender } from "../src/common/providers/email-otp.provider.js";
import { ConsoleOtpSender, OTP_SENDER } from "../src/common/providers/otp.provider.js";

/** Test-only owner identities; never a real person's address or number. */
const OWNER_EMAIL = "owner.lock@example.in";
const OWNER_PHONE = "+919000000098";
const STRANGER_PHONE = "+919000000097";

let app: INestApplication;
let http: Parameters<typeof request>[0];
let mail: ConsoleEmailSender;
let sms: ConsoleOtpSender;
const saved = {
  emails: process.env.OWNER_ALLOWED_EMAILS,
  phones: process.env.OWNER_ALLOWED_PHONES,
};

const db = () => new pg.Client({ connectionString: process.env.DATABASE_URL });

async function challengesFor(key: string): Promise<number> {
  const c = db();
  await c.connect();
  try {
    const r = await c.query("SELECT count(*)::int AS n FROM otp_challenges WHERE phone = $1", [key]);
    return r.rows[0].n as number;
  } finally {
    await c.end();
  }
}

beforeAll(async () => {
  process.env.OWNER_ALLOWED_EMAILS = OWNER_EMAIL;
  process.env.OWNER_ALLOWED_PHONES = OWNER_PHONE;
  app = await createApp({ logger: false });
  await app.init();
  http = app.getHttpServer();
  mail = app.get(EMAIL_SENDER);
  sms = app.get(OTP_SENDER);
});

afterAll(async () => {
  await app?.close();
  for (const [k, v] of [
    ["OWNER_ALLOWED_EMAILS", saved.emails],
    ["OWNER_ALLOWED_PHONES", saved.phones],
  ] as const) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

describe("owner-only sign-in", () => {
  it("refuses an unlisted mobile with 403 before a code is made", async () => {
    const res = await request(http)
      .post("/api/v1/auth/otp/request")
      .send({ phone: STRANGER_PHONE, purpose: "LOGIN" })
      .expect(403);
    expect(res.body.message).toMatch(/limited to the Finsol Enterprises owner/);
    expect(await challengesFor(STRANGER_PHONE)).toBe(0);
    expect(sms.lastCode(STRANGER_PHONE)).toBeUndefined();
    await request(http)
      .post("/api/v1/auth/otp/verify")
      .send({ phone: STRANGER_PHONE, code: "123456", name: "Someone", email: "s@example.in" })
      .expect(403);
  });

  it("refuses an unlisted email with 403 before a code is made", async () => {
    await request(http)
      .post("/api/v1/auth/email-otp/request")
      .send({ email: "stranger@example.in" })
      .expect(403);
    expect(await challengesFor("email:stranger@example.in")).toBe(0);
    expect(mail.lastCode("stranger@example.in")).toBeUndefined();
  });

  it("reports the owner-only mode and the email channel", async () => {
    const res = await request(http).get("/api/v1/auth/otp/status").expect(200);
    expect(res.body).toMatchObject({ ownerOnly: true, email: { available: true, channel: "email" } });
  });

  it("signs the owner in by email as SUPER_ADMIN with an owner session", async () => {
    await request(http)
      .post("/api/v1/auth/email-otp/request")
      .send({ email: "Owner.Lock@Example.in" })
      .expect(200);
    const code = mail.lastCode(OWNER_EMAIL)!;
    expect(code).toMatch(/^\d{6}$/);
    await request(http)
      .post("/api/v1/auth/email-otp/verify")
      .send({ email: OWNER_EMAIL, code: code === "000000" ? "000001" : "000000" })
      .expect(400);
    const res = await request(http)
      .post("/api/v1/auth/email-otp/verify")
      .send({ email: OWNER_EMAIL, code, name: "Owner Lock" })
      .expect(200);
    expect(res.body.user.role).toBe("SUPER_ADMIN");
    const token = res.body.token as string;
    const claims = JSON.parse(Buffer.from(token.split(".")[1]!, "base64url").toString("utf8"));
    expect(claims.own).toBe(`email:${OWNER_EMAIL}`);
    const auth = { authorization: `Bearer ${token}` };
    await request(http).get("/api/v1/auth/me").set(auth).expect(200);
    await request(http).get("/api/v1/admin/traces").set(auth).expect(200);
    // A used code does not work twice.
    await request(http)
      .post("/api/v1/auth/email-otp/verify")
      .send({ email: OWNER_EMAIL, code })
      .expect(400);
    // Partner sign-up is closed, so the owner cannot be re-roled through it.
    await request(http)
      .post("/api/v1/associates/register")
      .set(auth)
      .send({ firmName: "Owner Lock & Co", profession: "CS", state: "PUNJAB", city: "Ludhiana" })
      .expect(403);
    const me = await request(http).get("/api/v1/auth/me").set(auth).expect(200);
    expect(me.body.role).toBe("SUPER_ADMIN");
  });

  it("opens a listed owner mobile as SUPER_ADMIN, never a new investor", async () => {
    await request(http)
      .post("/api/v1/auth/otp/request")
      .send({ phone: OWNER_PHONE, purpose: "LOGIN" })
      .expect(200);
    const res = await request(http)
      .post("/api/v1/auth/otp/verify")
      .send({ phone: OWNER_PHONE, code: sms.lastCode(OWNER_PHONE), name: "Owner Phone", email: "p@example.in" })
      .expect(200);
    expect(res.body.user.role).toBe("SUPER_ADMIN");
  });

  it("no longer honours a session that names no owner", async () => {
    const env = app.get<Env>(ENV);
    const legacy = app.get(JwtService).sign(
      { typ: "session", sub: randomUUID(), role: "SUPER_ADMIN", name: "Old Session" },
      { secret: env.JWT_SECRET, expiresIn: 3600, issuer: "finsol", audience: "finsol-session" },
    );
    const auth = { authorization: `Bearer ${legacy}` };
    await request(http).get("/api/v1/auth/me").set(auth).expect(401);
    await request(http).get("/api/v1/admin/traces").set(auth).expect(401);
  });

  it("keeps guest Deeper Trace intake open", async () => {
    const status = await request(http).get("/api/v1/intake/status").expect(200);
    expect(status.body).toMatchObject({ smsSignIn: false, guestTrace: true });
    const res = await request(http)
      .post("/api/v1/traces/guest")
      .send({
        requestId: randomUUID(),
        holderName: "Late Shri Owner Lock Guest",
        scope: "ALL_INDIA",
        relationship: "LEGAL_HEIR",
        certificateStatus: "LOST",
        consent: true,
        contact: { name: "Guest Visitor", phone: "98765 01299", email: "guest.lock@example.in" },
      })
      .expect(201);
    expect(res.body.reference).toMatch(/^FIN-TRC-/);
  });
});
