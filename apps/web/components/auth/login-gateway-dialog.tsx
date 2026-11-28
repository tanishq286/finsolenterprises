"use client";

import Link from "next/link";
import { ArrowRightIcon, LockKeyholeIcon } from "lucide-react";

import { DEEPER_TRACE_HREF } from "@/components/site/cta";
import { LoginForm, useSignInStatus } from "@/components/auth/login-form";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";

/**
 * The in-page Login Gateway: signs in without leaving the page, then
 * refreshes it. While sign-in is owner-only, visitors are pointed to a
 * Deeper Trace (no account needed) and the owner's sign-in is tucked away.
 */
export function LoginGatewayDialog({
  open,
  onOpenChange,
  reason = "to see company names, share counts and values",
  onSignedIn,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  reason?: string;
  /** Runs after a successful sign-in, e.g. to retry what needed it. */
  onSignedIn?: () => void;
}) {
  const status = useSignInStatus(open);
  const ownerOnly = status?.ownerOnly === true;
  const form = (
    <LoginForm
      idPrefix="g"
      onSignedIn={() => {
        onOpenChange(false);
        onSignedIn?.();
      }}
    />
  );
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogTitle className="flex items-center gap-2">
          <LockKeyholeIcon className="size-5 text-signal" aria-hidden="true" />
          Finsol Enterprises Login Gateway
        </DialogTitle>
        {ownerOnly ? (
          <>
            <DialogDescription>
              Full details open once a Finsol analyst has traced and verified the claim. Request a
              Deeper Trace: no account is needed and nothing is payable upfront.
            </DialogDescription>
            <div className="mt-5 grid gap-4">
              <Button asChild size="lg">
                <Link href={DEEPER_TRACE_HREF} onClick={() => onOpenChange(false)}>
                  Request a Deeper Trace
                  <ArrowRightIcon aria-hidden="true" />
                </Link>
              </Button>
              <details className="rounded-[10px] border border-line bg-white/60 p-3">
                <summary className="cursor-pointer text-sm font-medium text-fg">
                  Finsol Enterprises owner sign-in
                </summary>
                <div className="mt-4">{form}</div>
              </details>
            </div>
          </>
        ) : (
          <>
            <DialogDescription>Sign in {reason}. It is free and takes a minute.</DialogDescription>
            <div className="mt-5">{form}</div>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}
