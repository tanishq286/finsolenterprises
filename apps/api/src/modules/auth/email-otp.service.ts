import { randomInt, timingSafeEqual } from "node:crypto";

import {
  BadGatewayException,
  BadRequestException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  Logger,
  ServiceUnavailableException,
} from "@nestjs/common";
import { BRAND_EMAILS } from "@finsol/shared";

import { ENV, type Env } from "../../config/env.js";
import { PrismaService } from "../../common/prisma.service.js";
import {
  OWNER_LOCK,
  OWNER_ONLY_MESSAGE,
  normalizeEmail,
  type OwnerId,
  type OwnerLock,
} from "../../common/auth/owner-lock.js";
import { EMAIL_SENDER, type EmailSender } from "../../common/providers/email-otp.provider.js";
import { otpCodeHash } from "./otp.service.js";

const TTL_MS = 5 * 60_000;
const RESEND_AFTER_MS = 30_000;
const MAX_PER_HOUR = 5;
const MAX_ATTEMPTS = 5;

export const EMAIL_OTP_PAUSED_MESSAGE = `Email sign-in is paused while our email provider is being connected. For help, email ${BRAND_EMAILS.support}.`;

/** Email challenges share otp_challenges; the key keeps them apart from mobile numbers. */
export function emailChallengeKey(email: string): string {
  return `email:${normalizeEmail(email)}`;
}

/**
 * Owner sign-in by an emailed code. Only an allowlisted owner email is ever
 * accepted: anyone else gets 403 before a code is made or sent, and email
 * sign-in never opens a client account. Codes are 6 digits, live 5 minutes,
 * allow 5 tries and are stored only as an HMAC, as for mobile codes.
 */
@Injectable()
export class EmailOtpService {
  constructor(
    private readonly prisma: PrismaService,
    @Inject(EMAIL_SENDER) private readonly sender: EmailSender,
    @Inject(OWNER_LOCK) private readonly lock: OwnerLock,
    @Inject(ENV) private readonly env: Env,
  ) {}

  private readonly log = new Logger("EmailOTP");

  status() {
    return { available: this.sender.available, channel: this.sender.available ? "email" : null };
  }

  /** Email sign-in exists only for listed owners, whether or not the lock is otherwise on. */
  private assertOwner(email: string): string {
    const normalized = normalizeEmail(email);
    if (!this.lock.emails.has(normalized)) throw new ForbiddenException(OWNER_ONLY_MESSAGE);
    return normalized;
  }

  private hash(key: string, code: string) {
    return otpCodeHash(this.env.OTP_SECRET, key, "LOGIN", code);
  }

  async request(rawEmail: string, ip: string | null) {
    const email = this.assertOwner(rawEmail);
    if (!this.sender.available) throw new ServiceUnavailableException(EMAIL_OTP_PAUSED_MESSAGE);
    const key = emailChallengeKey(email);
    const db = this.prisma.client;
    const recent = await db.otpChallenge.findMany({
      where: { phone: key, purpose: "LOGIN", createdAt: { gte: new Date(Date.now() - 3_600_000) } },
      orderBy: { createdAt: "desc" },
      select: { createdAt: true },
    });
    const latest = recent[0];
    if (latest && Date.now() - latest.createdAt.getTime() < RESEND_AFTER_MS) {
      const wait = Math.ceil((RESEND_AFTER_MS - (Date.now() - latest.createdAt.getTime())) / 1000);
      throw new HttpException(
        `Please wait ${wait} seconds before asking for another code.`,
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
    if (recent.length >= MAX_PER_HOUR)
      throw new HttpException(
        "Too many codes for this address. Try again in an hour.",
        HttpStatus.TOO_MANY_REQUESTS,
      );
    const code = String(randomInt(0, 1_000_000)).padStart(6, "0");
    const expiresAt = new Date(Date.now() + TTL_MS);
    const challenge = await db.otpChallenge.create({
      data: { phone: key, purpose: "LOGIN", codeHash: this.hash(key, code), expiresAt, requestIp: ip },
    });
    try {
      await this.sender.send(email, code);
    } catch (err) {
      await db.otpChallenge.update({
        where: { id: challenge.id },
        data: { consumedAt: new Date() },
      });
      this.log.error(`Email code delivery failed via ${this.sender.name}: ${(err as Error).message}`);
      throw new BadGatewayException(
        "We could not send the code just now. Please try again in a few minutes.",
      );
    }
    return {
      email,
      expiresAt: expiresAt.toISOString(),
      resendAfterSeconds: RESEND_AFTER_MS / 1000,
      channel: "email" as const,
    };
  }

  /** Consumes the code. One generic error for every failure after the owner check. */
  async verify(rawEmail: string, code: string): Promise<string> {
    const email = this.assertOwner(rawEmail);
    const key = emailChallengeKey(email);
    const invalid = new BadRequestException("That code is wrong or has expired. Ask for a new one.");
    if (!/^\d{6}$/.test(code)) throw invalid;
    const db = this.prisma.client;
    const challenge = await db.otpChallenge.findFirst({
      where: { phone: key, purpose: "LOGIN", consumedAt: null, expiresAt: { gt: new Date() } },
      orderBy: { createdAt: "desc" },
    });
    if (!challenge || challenge.attempts >= MAX_ATTEMPTS) throw invalid;
    await db.otpChallenge.update({
      where: { id: challenge.id },
      data: { attempts: { increment: 1 } },
    });
    const expected = Buffer.from(challenge.codeHash, "hex");
    const given = Buffer.from(this.hash(key, code), "hex");
    if (expected.length !== given.length || !timingSafeEqual(expected, given)) throw invalid;
    const consumed = await db.otpChallenge.updateMany({
      where: { id: challenge.id, consumedAt: null },
      data: { consumedAt: new Date() },
    });
    if (consumed.count !== 1) throw invalid;
    return email;
  }

  /**
   * The owner's account for a verified owner email: an existing account with
   * that email, else one holding a listed owner mobile, else a new one. It is
   * made SUPER_ADMIN (the owner runs every staff screen). Returns whether the
   * role changed so the caller can audit it.
   */
  async ownerAccount(email: string, name: string | undefined) {
    const db = this.prisma.client;
    const listedPhones = [...this.lock.phones];
    const byEmail = { email: { equals: email, mode: "insensitive" as const } };
    const existing =
      (await db.user.findFirst({
        where: { ...byEmail, role: "SUPER_ADMIN" },
        orderBy: { createdAt: "asc" },
      })) ??
      (await db.user.findFirst({ where: byEmail, orderBy: { createdAt: "asc" } })) ??
      (listedPhones.length
        ? await db.user.findFirst({ where: { phone: { in: listedPhones } } })
        : null);
    const now = new Date();
    if (!existing) {
      const user = await db.user.create({
        data: {
          // A placeholder that can never be a real mobile when no owner mobile is listed.
          phone: listedPhones[0] ?? emailChallengeKey(email),
          name: name?.trim() || email.split("@")[0]!,
          email,
          role: "SUPER_ADMIN",
          lastLoginAt: now,
        },
      });
      return { user, own: `email:${email}` as OwnerId, promotedFrom: null, created: true };
    }
    if (!existing.isActive) throw new ForbiddenException("This account is closed.");
    const user = await db.user.update({
      where: { id: existing.id },
      data: {
        lastLoginAt: now,
        role: "SUPER_ADMIN",
        ...(existing.email ? {} : { email }),
      },
    });
    return {
      user,
      own: `email:${email}` as OwnerId,
      promotedFrom: existing.role === "SUPER_ADMIN" ? null : existing.role,
      created: false,
    };
  }
}
