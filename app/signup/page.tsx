"use client";

import { useMemo, useState, type FormEvent } from "react";
import Link from "next/link";
import { supabase } from "../lib/supabase";
import FormField, { fieldInputClass, fieldLabelClass } from "../components/auth/FormField";
import VerifyEmailCard from "../components/auth/VerifyEmailCard";
import { confirmationRedirectUrl } from "../components/auth/ResendVerificationButton";
import { createPendingSignup, signupErrorMessage, type PendingSignup } from "../lib/signupVerification";
import { clearPendingSignup, readPendingSignup, writePendingSignup } from "../lib/pendingSignupStorage";
import { useHydrated } from "../lib/useHydrated";

export default function Signup() {
  const [accountType, setAccountType] = useState("player");
  const [fullName, setFullName] = useState("");
  const [country, setCountry] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [agreedToTerms, setAgreedToTerms] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // A registration waiting for email confirmation: shows the
  // "Check your email!" card instead of the form, also after a refresh
  // (read from this browser once hydrated; undefined = use what's stored).
  const hydrated = useHydrated();
  const storedPending = useMemo(() => (hydrated ? readPendingSignup() : null), [hydrated]);
  const [pendingState, setPending] = useState<PendingSignup | null | undefined>(undefined);
  const pending = pendingState === undefined ? storedPending : pendingState;

  async function handleSignup(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setError(null);

    if (!agreedToTerms) {
      setError("Please agree to the Terms of Service and Privacy Policy to continue.");
      return;
    }

    setLoading(true);

    const { data, error: signUpError } = await supabase.auth.signUp({
      email,
      password,
      options: {
        emailRedirectTo: confirmationRedirectUrl(),
        data: {
          full_name: fullName,
          country,
          account_type: accountType,
        },
      },
    });

    if (signUpError) {
      setLoading(false);
      setError(signupErrorMessage(signUpError));
      return;
    }

    // Club and Scout accounts have no profile table of their own (only
    // player does) - this is the record the Admin Control Center's
    // verification queue reads from. Best-effort: if there's no active
    // session yet (email confirmation required), this silently doesn't
    // insert - the row isn't required for signup itself to succeed, and
    // account_type is still stored on the auth user either way.

    if ((accountType === "club" || accountType === "scout" || accountType === "academy") && data.user) {
      const { error: verificationError } = await supabase
        .from("account_verifications")
        .insert({
          user_id: data.user.id,
          account_type: accountType,
          display_name: fullName,
          email,
        });

      if (verificationError) {
        console.error("signup: could not create verification record:", verificationError);
      }
    }

    setLoading(false);

    // The same card for every successful response: Supabase answers an
    // already-registered address the same way (no error), so the page never
    // reveals whether an email has an account.
    const next = createPendingSignup(email, Date.now());
    writePendingSignup(next);
    setPassword("");
    setPending(next);
  }

  function updateCooldown(nextAvailableAt: number) {
    if (!pending) return;
    const next = { ...pending, resendAvailableAt: nextAvailableAt };
    writePendingSignup(next);
    setPending(next);
  }

  function restart() {
    clearPendingSignup();
    setPending(null);
    setEmail("");
    setPassword("");
    setError(null);
  }

  if (!hydrated) {
    return <main className="min-h-screen bg-gray-100" />;
  }

  if (pending) {
    return (
      <main className="flex min-h-screen items-center justify-center bg-gray-100 px-4 py-10 [color-scheme:light]">
        <VerifyEmailCard pending={pending} onCooldown={updateCooldown} onRestart={restart} />
      </main>
    );
  }

  return (
    <main className="flex min-h-screen items-center justify-center bg-gray-100 px-4 py-10 [color-scheme:light]">

      <form
        onSubmit={handleSignup}
        className="w-full max-w-lg rounded-3xl bg-white p-6 text-gray-900 shadow-xl sm:p-10"
      >

        <h1 className="mb-3 text-center text-4xl font-bold text-green-700">
          ScoutAfrica
        </h1>

        <p className="mb-8 text-center text-gray-700">
          Create your account
        </p>

        <div className="mb-4">
          <label htmlFor="signup-account-type" className={fieldLabelClass}>
            I am a
          </label>
          <select
            id="signup-account-type"
            className={fieldInputClass}
            value={accountType}
            onChange={(e) => setAccountType(e.target.value)}
          >
            <option value="player">Football Player</option>
            <option value="scout">Scout</option>
            <option value="club">Football Club</option>
            <option value="agent">Football Agent</option>
            <option value="academy">Football Academy</option>
          </select>
        </div>

        <FormField
          id="signup-full-name"
          label="Full Name"
          placeholder="e.g. Amara Okafor"
          autoComplete="name"
          value={fullName}
          onChange={(e) => setFullName(e.target.value)}
        />

        <FormField
          id="signup-country"
          label="Country"
          placeholder="e.g. Ghana"
          autoComplete="country-name"
          value={country}
          onChange={(e) => setCountry(e.target.value)}
        />

        <FormField
          id="signup-email"
          label="Email"
          type="email"
          inputMode="email"
          placeholder="you@example.com"
          autoComplete="email"
          autoCapitalize="none"
          spellCheck={false}
          required
          value={email}
          onChange={(e) => setEmail(e.target.value)}
        />

        <FormField
          id="signup-password"
          label="Password"
          type={showPassword ? "text" : "password"}
          placeholder="Create a password"
          autoComplete="new-password"
          required
          className="mb-6"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          trailing={
            <button
              type="button"
              onClick={() => setShowPassword((v) => !v)}
              aria-controls="signup-password"
              aria-pressed={showPassword}
              className="min-h-9 rounded-md px-2 text-sm font-semibold text-green-800 hover:bg-green-50 focus:outline-none focus:ring-2 focus:ring-green-600/40"
            >
              {showPassword ? "Hide" : "Show"}
            </button>
          }
        />

        <label className="mb-6 flex items-start gap-2 text-sm text-gray-700">
          <input
            type="checkbox"
            checked={agreedToTerms}
            onChange={(e) => setAgreedToTerms(e.target.checked)}
            className="mt-1 h-4 w-4 accent-green-700"
          />
          <span>
            I agree to the{" "}
            <Link href="/terms-of-service" target="_blank" className="text-green-800 underline">
              Terms of Service
            </Link>{" "}
            and{" "}
            <Link href="/privacy-policy" target="_blank" className="text-green-800 underline">
              Privacy Policy
            </Link>
            . If I am under 18, I confirm a parent or guardian has reviewed
            and consented to these terms on my behalf.
          </span>
        </label>

        {error && (
          <p role="alert" className="mb-4 rounded-lg border border-red-300 bg-red-50 px-3 py-2 text-sm text-red-800">
            {error}
          </p>
        )}

        <button
          type="submit"
          disabled={loading || !agreedToTerms}
          className="min-h-11 w-full rounded-xl bg-green-600 p-3 text-base font-semibold text-white hover:bg-green-700 disabled:cursor-not-allowed disabled:opacity-50"
        >
          {loading ? "Creating..." : "Create Account"}
        </button>

        <p className="mt-5 text-center text-sm text-gray-700">
          Already have an account?{" "}
          <Link href="/signin" className="font-semibold text-green-800 underline">
            Log in
          </Link>
        </p>

      </form>

    </main>
  );
}
