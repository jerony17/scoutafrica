"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import type { User } from "@supabase/supabase-js";
import { supabase } from "../../lib/supabase";
import { getAccountHome } from "../../lib/accountHome";
import { isConfirmedFor, type PendingSignup } from "../../lib/signupVerification";
import { clearPendingSignup } from "../../lib/pendingSignupStorage";
import ResendVerificationButton from "./ResendVerificationButton";

// "Check your email!" - shown in place of the registration form after a
// successful sign-up, and again after a refresh while the registration is
// pending (lib/pendingSignupStorage.ts). It is part of the page, not a pop-up:
// it never closes by itself and there is nothing to tap outside of.
//
// It switches to "Email confirmed" only when Supabase reports a validated,
// signed-in user (getUser()) whose email is confirmed AND is this pending
// email - e.g. after the link was opened in another tab of this browser.
// Confirmation in another browser or the mail app can't be seen from here,
// so "Already confirmed? Log in" is always offered.
export default function VerifyEmailCard({
  pending,
  onCooldown,
  onRestart,
}: {
  pending: PendingSignup;
  onCooldown: (nextAvailableAt: number) => void;
  onRestart: () => void;
}) {
  const headingRef = useRef<HTMLHeadingElement>(null);
  const [confirmedUser, setConfirmedUser] = useState<User | null>(null);
  const [confirmingRestart, setConfirmingRestart] = useState(false);

  const checkConfirmed = useCallback(async () => {
    const { data } = await supabase.auth.getUser();
    if (isConfirmedFor(data.user, pending.email)) {
      setConfirmedUser(data.user);
      clearPendingSignup();
    }
  }, [pending.email]);

  useEffect(() => {
    headingRef.current?.focus();
  }, [confirmedUser]);

  useEffect(() => {
    // INITIAL_SESSION fires right after subscribing, so the current state is
    // checked once on show, then again on every sign-in in this browser.
    const { data: listener } = supabase.auth.onAuthStateChange((event) => {
      if (event === "INITIAL_SESSION" || event === "SIGNED_IN" || event === "USER_UPDATED" || event === "TOKEN_REFRESHED") checkConfirmed();
    });
    const onVisible = () => {
      if (document.visibilityState === "visible") checkConfirmed();
    };
    window.addEventListener("focus", onVisible);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      listener.subscription.unsubscribe();
      window.removeEventListener("focus", onVisible);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [checkConfirmed]);

  if (confirmedUser) {
    return (
      <section aria-labelledby="verify-heading" className="w-full max-w-md rounded-3xl border-2 border-green-600 bg-white p-6 text-center shadow-xl sm:p-8">
        <div className="mx-auto mb-4 flex h-16 w-16 items-center justify-center rounded-full bg-green-100 text-3xl text-green-700" aria-hidden="true">
          ✓
        </div>
        <h1 id="verify-heading" ref={headingRef} tabIndex={-1} className="text-2xl font-bold text-green-800 focus:outline-none sm:text-3xl">
          Email confirmed!
        </h1>
        <p className="mt-3 text-base text-gray-800">Your ScoutAfrica account is now active.</p>
        <Link
          href={getAccountHome(confirmedUser) ?? "/signin"}
          className="mt-6 flex min-h-11 w-full items-center justify-center rounded-xl bg-green-700 px-4 py-3 text-base font-semibold text-white hover:bg-green-800 focus:outline-none focus:ring-2 focus:ring-green-600/50"
        >
          Continue to your account
        </Link>
      </section>
    );
  }

  return (
    <section aria-labelledby="verify-heading" className="w-full max-w-md rounded-3xl border-2 border-green-600 bg-white p-6 text-center shadow-xl sm:p-8">
      <div className="mx-auto mb-4 flex h-16 w-16 items-center justify-center rounded-full bg-green-100" aria-hidden="true">
        <svg viewBox="0 0 24 24" className="h-8 w-8 text-green-700" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          <rect x="3" y="5" width="18" height="14" rx="2" />
          <path d="m3 7 9 6 9-6" />
        </svg>
      </div>

      <h1 id="verify-heading" ref={headingRef} tabIndex={-1} className="text-2xl font-bold text-green-800 focus:outline-none sm:text-3xl">
        Check your email!
      </h1>
      {/* Neutral on purpose: Supabase answers a new and an already-registered
          address the same way (and sends no email to an existing account), so
          the card neither claims an account was created nor reveals whether
          one already exists. */}
      <p className="mt-3 text-base text-gray-800">We&apos;ve received your registration for:</p>
      <p className="mt-1 break-all rounded-lg bg-green-50 px-3 py-2 text-lg font-semibold text-gray-900">{pending.email}</p>

      <p className="mt-4 text-base text-gray-800">
        If this is a new ScoutAfrica account, we&apos;ve sent a verification link to this address. Please open your email and click
        the link to activate your account before logging in.
      </p>
      <p className="mt-3 rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-900">
        Can&apos;t find the email? Please check your <strong>Spam</strong> or <strong>Junk</strong> folder.
      </p>

      <p role="status" aria-live="polite" className="mt-4 flex items-center justify-center gap-2 text-sm font-medium text-gray-800">
        <span className="inline-block h-2.5 w-2.5 animate-pulse rounded-full bg-amber-500" aria-hidden="true" />
        Waiting for email confirmation…
      </p>

      <div className="mt-5 text-left">
        <ResendVerificationButton email={pending.email} availableAt={pending.resendAvailableAt} onCooldown={onCooldown} />
      </div>

      <Link
        href="/signin"
        className="mt-2 flex min-h-11 w-full items-center justify-center rounded-xl bg-green-700 px-4 py-3 text-base font-semibold text-white hover:bg-green-800 focus:outline-none focus:ring-2 focus:ring-green-600/50"
      >
        Already confirmed? Log in
      </Link>

      <p className="mt-4 text-sm text-gray-700">
        Already have an account with this email? <Link href="/signin" className="font-semibold text-green-800 underline">Log in</Link> or{" "}
        <Link href="/forgot-password" className="font-semibold text-green-800 underline">reset your password</Link>.
      </p>

      <div className="mt-5 border-t border-gray-200 pt-4">
        {confirmingRestart ? (
          <div role="group" aria-label="Start again with a different email" className="text-left">
            <p className="text-sm text-gray-800">
              Start again with a different email? This clears this page so you can register again. It doesn&apos;t delete anything.
            </p>
            <div className="mt-3 flex gap-2">
              <button
                type="button"
                onClick={onRestart}
                className="min-h-11 flex-1 rounded-xl bg-gray-800 px-4 py-2 text-sm font-semibold text-white hover:bg-gray-900 focus:outline-none focus:ring-2 focus:ring-gray-500"
              >
                Yes, start again
              </button>
              <button
                type="button"
                onClick={() => setConfirmingRestart(false)}
                className="min-h-11 flex-1 rounded-xl border border-gray-500 bg-white px-4 py-2 text-sm font-semibold text-gray-900 hover:bg-gray-50 focus:outline-none focus:ring-2 focus:ring-gray-500"
              >
                Cancel
              </button>
            </div>
          </div>
        ) : (
          <button
            type="button"
            onClick={() => setConfirmingRestart(true)}
            className="min-h-11 text-sm font-semibold text-gray-800 underline hover:text-gray-950"
          >
            Wrong email address? Start again
          </button>
        )}
      </div>
    </section>
  );
}
