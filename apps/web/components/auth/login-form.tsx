"use client";

import * as React from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { KeyRoundIcon, LoaderCircleIcon, MailIcon, ShieldCheckIcon } from "lucide-react";
import type { Role } from "@finsol/shared";

import { DEEPER_TRACE_HREF, TRACE_PATH } from "@/components/site/cta";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { homeFor } from "@/components/auth/account-link";
import { SignInFallback } from "@/components/auth/contact-fields";
import { callApi } from "@/lib/api/client";
import { signInMode, type SignInStatus } from "@/lib/auth/sign-in-mode";

const CODE_CLASS = "tnum text-center font-mono text-2xl tracking-[0.5em]";

/** GET auth/otp/status: undefined while checking, null when the check failed. */
export function useSignInStatus(enabled = true) {
  const [status, setStatus] = React.useState<SignInStatus | null | undefined>(undefined);
  React.useEffect(() => {
    if (!enabled) return;
    let live = true;
    callApi<SignInStatus>("auth/otp/status")
      .then((s) => live && setStatus(s))
      // If the check itself fails, let the request show the real error.
      .catch(() => live && setStatus(null));
    return () => {
      live = false;
    };
  }, [enabled]);
  return status;
}

/**
 * The Finsol Enterprises Login Gateway. While sign-in is owner-only it asks
 * for the owner's email and a 6-digit emailed code (and the owner's mobile
 * only when SMS works). Otherwise it is the client sign-in: name, mobile
 * (verified with a code) and email. On the login page it goes to the
 * visitor's home; inside the gateway modal it calls `onSignedIn` instead.
 */
export function LoginForm({
  next,
  onSignedIn,
  idPrefix = "l",
}: {
  next?: string;
  onSignedIn?: () => void;
  idPrefix?: string;
}) {
  const router = useRouter();
  const [form, setForm] = React.useState({ name: "", phone: "", email: "", code: "" });
  const [sent, setSent] = React.useState(false);
  const status = useSignInStatus();
  const [usePhone, setUsePhone] = React.useState(false);
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const set = (k: keyof typeof form, v: string) => setForm((f) => ({ ...f, [k]: v }));

  const mode = signInMode(status, usePhone);

  function finish(role: Role) {
    if (onSignedIn) {
      onSignedIn();
      router.refresh();
      return;
    }
    // Only same-site paths are followed after sign-in.
    const target = next && /^\/(?![/\\])/.test(next) && !next.includes("\\") ? next : homeFor(role);
    router.push(target);
    router.refresh();
  }

  async function run(fn: () => Promise<void>, keepBusy = false) {
    setBusy(true);
    setError(null);
    try {
      await fn();
      if (!keepBusy) setBusy(false);
    } catch (err) {
      setError((err as Error).message);
      setBusy(false);
    }
  }

  const send = (e: React.FormEvent) => {
    e.preventDefault();
    void run(async () => {
      if (mode === "email")
        await callApi("auth/email-otp/request", { body: { email: form.email.trim() } });
      else await callApi("auth/otp/request", { body: { phone: form.phone, purpose: "LOGIN" } });
      setSent(true);
    });
  };

  const verify = (e: React.FormEvent) => {
    e.preventDefault();
    void run(async () => {
      const res =
        mode === "email"
          ? await callApi<{ user: { role: Role } }>("auth/email-otp/verify", {
              body: { email: form.email.trim(), code: form.code },
            })
          : await callApi<{ user: { role: Role } }>("auth/otp/verify", {
              body: {
                phone: form.phone,
                code: form.code,
                name: form.name.trim(),
                email: form.email.trim(),
              },
            });
      finish(res.user.role);
    }, true);
  };

  const id = (k: string) => `${idPrefix}-${k}`;
  const field = (
    k: "name" | "phone" | "email",
    label: string,
    extra: React.ComponentProps<typeof Input>,
    prefix = "",
  ) => (
    <div key={k}>
      <label htmlFor={id(prefix + k)} className="mb-1.5 block text-sm text-fg-2">
        {label}
      </label>
      <Input
        id={id(prefix + k)}
        required
        value={form[k]}
        onChange={(e) => set(k, e.target.value)}
        {...extra}
      />
    </div>
  );
  const nameField = (prefix = "") =>
    field("name", "Full name *", { minLength: 2, maxLength: 120, autoComplete: "name" }, prefix);
  const phoneField = (label: string, prefix = "") =>
    field(
      "phone",
      label,
      { inputMode: "tel", autoComplete: "tel-national", maxLength: 20, className: "tnum" },
      prefix,
    );
  const emailField = (label: string, prefix = "") =>
    field("email", label, { type: "email", autoComplete: "email", maxLength: 200 }, prefix);
  const codeField = (label: string, k = "code") => (
    <div>
      <label htmlFor={id(k)} className="mb-1.5 block text-sm text-fg-2">
        {label}
      </label>
      <Input
        id={id(k)}
        required
        autoFocus={k === "code"}
        inputMode="numeric"
        autoComplete="one-time-code"
        maxLength={6}
        value={form.code}
        onChange={(e) => set("code", e.target.value.replace(/\D/g, ""))}
        className={CODE_CLASS}
      />
    </div>
  );
  const spinner = <LoaderCircleIcon className="animate-spin" aria-hidden="true" />;

  return (
    <div>
      {error && (
        <Alert variant="blocker" role="alert" className="mb-5">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}
      {mode === "owner-paused" ? (
        <div className="grid gap-4" data-testid="owner-paused">
          <p className="text-sm text-fg-2">
            Sign-in is limited to the Finsol Enterprises owner and is paused while email codes
            are being connected. You can still{" "}
            <Link href={TRACE_PATH} className="link">
              search unclaimed records
            </Link>{" "}
            and{" "}
            <Link href={DEEPER_TRACE_HREF} className="link">
              request a Deeper Trace
            </Link>{" "}
            without an account.
          </p>
        </div>
      ) : mode === "client-paused" ? (
        <div className="grid gap-5">
          <SignInFallback message="Sign-in codes by SMS are switched off while our SMS sender registration completes. Everything else works, and our team can verify your number by phone." />
          <details
            className="group rounded-[10px] border border-line bg-white/60 p-3"
            data-testid="call-code"
          >
            <summary className="cursor-pointer text-sm font-medium text-fg">
              A Finsol analyst gave you a sign-in code on a call?
            </summary>
            <form onSubmit={verify} className="mt-4 grid gap-4">
              {nameField("cc-")}
              {phoneField("Mobile number the analyst called *", "cc-")}
              {emailField("Email *", "cc-")}
              {codeField("6-digit code from your analyst", "cc-code")}
              <Button type="submit" size="lg" disabled={busy || form.code.length !== 6}>
                {busy && spinner}
                Sign in
              </Button>
            </form>
          </details>
        </div>
      ) : !sent ? (
        <form onSubmit={send} className="grid gap-4" aria-busy={status === undefined}>
          {mode === "email" ? (
            <>
              <p className="text-sm text-fg-2" data-testid="owner-only">
                Sign-in is for the Finsol Enterprises owner. Visitors can search and request a
                Deeper Trace without an account.
              </p>
              {emailField("Owner email *")}
            </>
          ) : mode === "owner-phone" ? (
            phoneField("Owner mobile number *")
          ) : (
            <>
              {nameField()}
              {phoneField("Mobile number *")}
              {emailField("Email *")}
            </>
          )}
          <Button type="submit" size="lg" disabled={busy || status === undefined}>
            {busy ? spinner : mode === "email" ? <MailIcon aria-hidden="true" /> : <KeyRoundIcon aria-hidden="true" />}
            {mode === "email" ? "Email me a code" : "Send me a code"}
          </Button>
          {status?.ownerOnly && status.available && status.email?.available && (
            <button
              type="button"
              className="link justify-self-start text-sm text-fg-2"
              onClick={() => setUsePhone((p) => !p)}
            >
              {usePhone ? "Use my email instead" : "Use my mobile instead"}
            </button>
          )}
        </form>
      ) : (
        <form onSubmit={verify} className="grid gap-4">
          {codeField(`6-digit code sent to ${mode === "email" ? form.email.trim() : form.phone}`)}
          <Button type="submit" size="lg" disabled={busy || form.code.length !== 6}>
            {busy && spinner}
            Verify and sign in
          </Button>
          <button
            type="button"
            className="link justify-self-start text-sm text-fg-2"
            onClick={() => {
              setSent(false);
              set("code", "");
            }}
          >
            Change my details
          </button>
        </form>
      )}
      <p className="mt-5 flex items-start gap-2 border-t border-(--glass-border) pt-4 text-sm text-fg-3">
        <ShieldCheckIcon className="mt-0.5 size-4 shrink-0 text-signal" aria-hidden="true" />
        <span>
          Type a code only into this page. We never ask you to read a code back to us by phone,
          WhatsApp or email. We use your details only to handle your request; see our{" "}
          <Link href="/privacy" className="link">
            privacy notice
          </Link>{" "}
          and{" "}
          <Link href="/terms" className="link">
            terms
          </Link>
          .
        </span>
      </p>
    </div>
  );
}
