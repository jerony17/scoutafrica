"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import type { User } from "@supabase/supabase-js";
import { supabase } from "../../lib/supabase";
import { getAccountHome } from "../../lib/accountHome";
import FormField from "../../components/auth/FormField";
import ResendVerificationButton from "../../components/auth/ResendVerificationButton";
import { confirmationLandingState, parseConfirmationLink, type ConfirmationState } from "../../lib/signupVerification";
import { clearPendingSignup, readPendingSignup } from "../../lib/pendingSignupStorage";

interface CheckResult {
  state: ConfirmationState;
  user: User | null;
  pendingEmail: string | null;
}

// One check per landing URL, shared by every render of this page: React may
// run the effect twice (development Strict Mode), and a one-time token must
// only be verified once.
let lastCheck: { href: string; result: Promise<CheckResult> } | null = null;

function checkConfirmationOnce(): Promise<CheckResult> {
  const href = window.location.href;
  if (lastCheck?.href === href) return lastCheck.result;
  const params = parseConfirmationLink(window.location.search, window.location.hash);
  const result = (async (): Promise<CheckResult> => {
    const pending = readPendingSignup();
    let otpResult: { user: User | null; failed: boolean } | null = null;
    let validatedUser: User | null = null;

    if (!params.error && params.tokenHash && params.type) {
      const { data, error } = await supabase.auth.verifyOtp({ token_hash: params.tokenHash, type: params.type });
      otpResult = { user: data.user ?? null, failed: Boolean(error) || !data.user };
      validatedUser = data.user ?? null;
    } else if (!params.error && params.code) {
      // Waits for the client's own start-up, which exchanges the code.
      await supabase.auth.getSession();
      const { data } = await supabase.auth.getUser();
      validatedUser = data.user ?? null;
    }

    const state = confirmationLandingState({ params, otpResult, validatedUser, pendingEmail: pending?.email ?? null });
    if (state === "confirmed") clearPendingSignup();
    return { state, user: state === "confirmed" ? validatedUser : null, pendingEmail: pending?.email ?? null };
  })();
  lastCheck = { href, result };
  return result;
}

// Where verification emails send people (emailRedirectTo). It shows
// "Email confirmed" ONLY on a trusted Supabase result
// (lib/signupVerification.ts confirmationLandingState):
//   - ?token_hash=&type= (custom email template): verifyOtp() itself;
//   - ?code= (default PKCE link): the shared Supabase client exchanges the
//     code while it starts; the page then asks Supabase for the validated
//     user (getUser()) and requires it to be the registration pending in
//     this browser.
// Merely opening this page, or a code in the URL, never counts.
export default function EmailConfirmedPage() {
  const [state, setState] = useState<ConfirmationState | "checking">("checking");
  const [user, setUser] = useState<User | null>(null);
  const [resendEmail, setResendEmail] = useState("");
  const [resendAvailableAt, setResendAvailableAt] = useState(0);
  const headingRef = useRef<HTMLHeadingElement>(null);

  useEffect(() => {
    let cancelled = false;
    checkConfirmationOnce().then(({ state: next, user: confirmedUser, pendingEmail }) => {
      if (cancelled) return;
      setUser(confirmedUser);
      if (pendingEmail) setResendEmail(pendingEmail);
      setState(next);
      // The one-time code/token is not needed any more - keep it out of the
      // address bar, history and anything the user might share.
      window.history.replaceState(null, "", window.location.pathname);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (state !== "checking") headingRef.current?.focus();
  }, [state]);

  const primaryButton =
    "mt-6 flex min-h-11 w-full items-center justify-center rounded-xl bg-green-700 px-4 py-3 text-base font-semibold text-white hover:bg-green-800 focus:outline-none focus:ring-2 focus:ring-green-600/50";
  const card = "w-full max-w-md rounded-3xl border-2 bg-white p-6 text-center shadow-xl sm:p-8";
  const heading = "text-2xl font-bold focus:outline-none sm:text-3xl";

  return (
    <main className="flex min-h-screen items-center justify-center bg-gray-100 px-4 py-10 text-gray-900 [color-scheme:light]">
      {state === "checking" && (
        <section className={`${card} border-gray-200`} aria-busy="true">
          <p role="status" className="text-base text-gray-800">
            Checking your confirmation link…
          </p>
        </section>
      )}

      {state === "confirmed" && (
        <section aria-labelledby="confirmed-heading" className={`${card} border-green-600`}>
          <div className="mx-auto mb-4 flex h-16 w-16 items-center justify-center rounded-full bg-green-100 text-3xl text-green-700" aria-hidden="true">
            ✓
          </div>
          <h1 id="confirmed-heading" ref={headingRef} tabIndex={-1} className={`${heading} text-green-800`}>
            Email confirmed!
          </h1>
          <p className="mt-3 text-base text-gray-800">Your ScoutAfrica account is now active.</p>
          {user?.email && <p className="mt-3 break-all rounded-lg bg-green-50 px-3 py-2 font-semibold text-gray-900">{user.email}</p>}
          <Link href={getAccountHome(user) ?? "/signin"} className={primaryButton}>
            Continue to your account
          </Link>
        </section>
      )}

      {state === "not_verified_here" && (
        <section aria-labelledby="login-heading" className={`${card} border-green-600`}>
          <h1 id="login-heading" ref={headingRef} tabIndex={-1} className={`${heading} text-green-800`}>
            Please log in to continue
          </h1>
          <p className="mt-3 text-base text-gray-800">
            If you just opened the link from your verification email - for example in your email app or on another device -
            please log in to your ScoutAfrica account.
          </p>
          <p className="mt-3 text-base text-gray-800">
            If your email still needs confirming, the login page will tell you and let you send a new link.
          </p>
          <Link href="/signin" className={primaryButton}>
            Log in
          </Link>
        </section>
      )}

      {state === "link_problem" && (
        <section aria-labelledby="problem-heading" className={`${card} border-amber-500`}>
          <h1 id="problem-heading" ref={headingRef} tabIndex={-1} className={`${heading} text-gray-900`}>
            This link has expired or was already used
          </h1>
          <p className="mt-3 text-base text-gray-800">
            Verification links can only be used once and expire after a while. If you already confirmed your email, just log in.
            Otherwise, send yourself a new link below.
          </p>
          <div className="mt-5 text-left">
            <FormField
              id="confirm-resend-email"
              label="Email"
              type="email"
              inputMode="email"
              placeholder="you@example.com"
              autoComplete="email"
              autoCapitalize="none"
              spellCheck={false}
              value={resendEmail}
              onChange={(e) => setResendEmail(e.target.value)}
            />
            {/^[^\s@]+@[^\s@]+$/.test(resendEmail.trim()) ? (
              <ResendVerificationButton email={resendEmail.trim()} availableAt={resendAvailableAt} onCooldown={setResendAvailableAt} />
            ) : (
              <p className="text-sm text-gray-700">Enter the email address you registered with to get a new link.</p>
            )}
          </div>
          <Link href="/signin" className={primaryButton}>
            Log in
          </Link>
        </section>
      )}
    </main>
  );
}
