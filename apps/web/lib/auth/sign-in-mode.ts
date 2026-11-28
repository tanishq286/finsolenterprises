/** What GET /api/v1/auth/otp/status reports. */
export type SignInStatus = {
  /** SMS codes can be delivered. */
  available: boolean;
  message?: string | null;
  /** Only the listed owner may sign in. */
  ownerOnly?: boolean;
  email?: { available: boolean; channel: "email" | null };
};

/**
 * Which sign-in form to show:
 * - "email": owner-only, by an emailed code (the production channel);
 * - "owner-phone": owner-only, by SMS (only when SMS works);
 * - "owner-paused": owner-only, but no channel can deliver a code;
 * - "client": the client sign-in by mobile code;
 * - "client-paused": client sign-in while SMS is off.
 * An unknown status (still loading, or the check failed) shows the default form.
 */
export type SignInMode = "email" | "owner-phone" | "owner-paused" | "client" | "client-paused";

export function signInMode(
  status: SignInStatus | null | undefined,
  preferPhone = false,
): SignInMode {
  if (!status) return "client";
  if (status.ownerOnly) {
    const email = Boolean(status.email?.available);
    if (status.available && (preferPhone || !email)) return "owner-phone";
    return email ? "email" : "owner-paused";
  }
  return status.available ? "client" : "client-paused";
}
