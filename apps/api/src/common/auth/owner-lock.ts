import { ForbiddenException } from "@nestjs/common";
import { normalizeIndianMobile } from "@finsol/shared";

import type { Env } from "../../config/env.js";

export const OWNER_LOCK = Symbol("OWNER_LOCK");

export const OWNER_ONLY_MESSAGE =
  "Sign-in is limited to the Finsol Enterprises owner. You can still search and request a Deeper Trace without an account.";

/** How an owner is named inside a session token: `email:<address>` or `phone:<+91…>`. */
export type OwnerId = `email:${string}` | `phone:${string}`;

function list(raw: string | undefined): string[] {
  return (raw ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

export function normalizeEmail(raw: string): string {
  return raw.trim().toLowerCase();
}

/**
 * Owner-only sign-in. When enabled, only the listed emails and mobiles may
 * ask for a code, verify one, or hold a session; everyone else is refused
 * before any code is made. It is on in production, where empty lists refuse
 * everyone (fail closed), and anywhere either list is set.
 */
export class OwnerLock {
  readonly enabled: boolean;
  readonly emails: ReadonlySet<string>;
  readonly phones: ReadonlySet<string>;

  constructor(opts: { enabled: boolean; emails: Iterable<string>; phones: Iterable<string> }) {
    this.enabled = opts.enabled;
    this.emails = new Set([...opts.emails].map(normalizeEmail));
    this.phones = new Set(
      [...opts.phones].map((p) => normalizeIndianMobile(p)).filter((p): p is string => Boolean(p)),
    );
  }

  static fromEnv(
    env: Pick<Env, "NODE_ENV" | "OWNER_ALLOWED_EMAILS" | "OWNER_ALLOWED_PHONES">,
  ): OwnerLock {
    const emails = list(env.OWNER_ALLOWED_EMAILS);
    const phones = list(env.OWNER_ALLOWED_PHONES);
    return new OwnerLock({
      enabled: env.NODE_ENV === "production" || emails.length > 0 || phones.length > 0,
      emails,
      phones,
    });
  }

  allowsEmail(email: string | null | undefined): boolean {
    if (!this.enabled) return true;
    return Boolean(email) && this.emails.has(normalizeEmail(email!));
  }

  /** `phone` must already be normalized (+91XXXXXXXXXX). */
  allowsPhone(phone: string | null | undefined): boolean {
    if (!this.enabled) return true;
    return Boolean(phone) && this.phones.has(phone!);
  }

  assertEmail(email: string): void {
    if (!this.allowsEmail(email)) throw new ForbiddenException(OWNER_ONLY_MESSAGE);
  }

  assertPhone(phone: string): void {
    if (!this.allowsPhone(phone)) throw new ForbiddenException(OWNER_ONLY_MESSAGE);
  }

  /** The owner id to put in a session for this account, or null when it is not an owner. */
  ownerIdOf(user: { email?: string | null; phone?: string | null }): OwnerId | null {
    if (user.email && this.emails.has(normalizeEmail(user.email)))
      return `email:${normalizeEmail(user.email)}`;
    if (user.phone && this.phones.has(user.phone)) return `phone:${user.phone}`;
    return null;
  }

  /** Whether a session carrying this owner id is still honoured. Removing an owner revokes it. */
  allowsSession(own: string | undefined): boolean {
    if (!this.enabled) return true;
    if (!own) return false;
    if (own.startsWith("email:")) return this.emails.has(own.slice(6));
    if (own.startsWith("phone:")) return this.phones.has(own.slice(6));
    return false;
  }
}
