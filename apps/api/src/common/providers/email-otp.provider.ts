import { Logger } from "@nestjs/common";

import { BRAND } from "@finsol/shared";

import type { Env } from "../../config/env.js";

export function emailOtpSubject(): string {
  return `Your ${BRAND.name} sign-in code`;
}

export function emailOtpText(code: string): string {
  return [
    `${code} is your ${BRAND.name} sign-in code.`,
    "",
    "It expires in 5 minutes. Never share it with anyone, including our staff.",
    "If you did not ask for it, ignore this email.",
  ].join("\n");
}

/** Sends a one-time code by email. Codes are generated and checked by EmailOtpService, never here. */
export interface EmailSender {
  readonly name: "console" | "disabled" | "resend";
  /** False when no provider can deliver: email sign-in is paused rather than weakened. */
  readonly available: boolean;
  send(email: string, code: string): Promise<void>;
}

export const EMAIL_SENDER = Symbol("EMAIL_SENDER");

/**
 * Development and tests only: logs the code and remembers the latest one per
 * address so end-to-end tests can read it. Refuses to run in production.
 */
export class ConsoleEmailSender implements EmailSender {
  readonly name = "console";
  readonly available = true;
  private readonly log = new Logger("EmailOTP");
  private readonly last = new Map<string, string>();

  async send(email: string, code: string) {
    if (process.env.NODE_ENV === "production")
      throw new Error("The console email sender cannot run in production.");
    this.last.set(email, code);
    this.log.warn(`Development email code for ${email}: ${code}`);
  }

  lastCode(email: string): string | undefined {
    return this.last.get(email);
  }
}

/** No email provider configured: codes are never generated, shown or logged. */
export class DisabledEmailSender implements EmailSender {
  readonly name = "disabled";
  readonly available = false;

  async send(): Promise<void> {
    throw new Error("No email provider is configured.");
  }
}

/** Resend's REST API (https://resend.com/docs/api-reference/emails/send-email). */
export class ResendEmailSender implements EmailSender {
  readonly name = "resend";
  readonly available = true;

  constructor(
    private readonly apiKey: string,
    private readonly from: string,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  async send(email: string, code: string) {
    const res = await this.fetchImpl("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        authorization: `Bearer ${this.apiKey}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        from: this.from,
        to: [email],
        subject: emailOtpSubject(),
        text: emailOtpText(code),
      }),
      signal: AbortSignal.timeout(10_000),
    });
    // The response body can echo the request; only the status is reported.
    if (!res.ok) throw new Error(`Resend answered ${res.status}`);
  }
}

export function createEmailSender(
  env: Pick<Env, "NODE_ENV" | "RESEND_API_KEY" | "RESEND_FROM">,
): EmailSender {
  if (env.RESEND_API_KEY) return new ResendEmailSender(env.RESEND_API_KEY, env.RESEND_FROM);
  return env.NODE_ENV === "production" ? new DisabledEmailSender() : new ConsoleEmailSender();
}
