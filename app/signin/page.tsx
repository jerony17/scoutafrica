"use client";

import { useMemo, useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import { supabase } from "../lib/supabase";
import { getAccountHome } from "../lib/accountHome";
import Link from "next/link";
import FormField from "../components/auth/FormField";
import ResendVerificationButton from "../components/auth/ResendVerificationButton";
import { sameEmail, signinErrorState } from "../lib/signupVerification";
import { clearPendingSignup, readPendingSignup, writePendingSignup } from "../lib/pendingSignupStorage";
import { useHydrated } from "../lib/useHydrated";

export default function SignIn() {
  const router = useRouter();

  // Coming from the "Check your email!" card: the registered email is
  // pre-filled (read from this browser's pending registration, never from
  // the URL) until the user types their own.
  const hydrated = useHydrated();
  const storedPending = useMemo(() => (hydrated ? readPendingSignup() : null), [hydrated]);
  const [typedEmail, setEmail] = useState<string | null>(null);
  const email = typedEmail ?? storedPending?.email ?? "";
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Set when Supabase says the email isn't confirmed yet: offer a new link.
  const [unconfirmedEmail, setUnconfirmedEmail] = useState<string | null>(null);
  const [cooldownAt, setResendAvailableAt] = useState<number | null>(null);
  const resendAvailableAt = cooldownAt ?? storedPending?.resendAvailableAt ?? 0;

  async function handleLogin(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setError(null);
    setUnconfirmedEmail(null);
    setLoading(true);

    const { data, error: signInError } = await supabase.auth.signInWithPassword({
      email,
      password,
    });

    setLoading(false);

    if (signInError) {
      const { needsConfirmation, message } = signinErrorState(signInError);
      setError(message);
      if (needsConfirmation) setUnconfirmedEmail(email.trim());
      return;
    }

    const pending = readPendingSignup();
    if (pending && sameEmail(pending.email, data.user?.email)) clearPendingSignup();

    // Admins go to /admin before account_type is looked at (see accountHome.ts).
    const home = getAccountHome(data.user);

    if (home) {
      router.push(home);
    } else {
      setError("Unknown account type.");
    }
  }

  function updateCooldown(nextAvailableAt: number) {
    setResendAvailableAt(nextAvailableAt);
    const pending = readPendingSignup();
    if (pending && sameEmail(pending.email, unconfirmedEmail)) writePendingSignup({ ...pending, resendAvailableAt: nextAvailableAt });
  }

  return (
    <main className="flex min-h-screen items-center justify-center bg-gray-100 px-4 py-10 [color-scheme:light]">

      <form
        onSubmit={handleLogin}
        className="w-full max-w-lg rounded-3xl bg-white p-6 text-gray-900 shadow-xl sm:p-10"
      >

        <h1 className="mb-3 text-center text-4xl font-bold text-green-700">
          Welcome Back
        </h1>

        <p className="mb-8 text-center text-gray-700">
          Sign in to ScoutAfrica
        </p>

        <FormField
          id="signin-email"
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
          id="signin-password"
          label="Password"
          type={showPassword ? "text" : "password"}
          placeholder="Your password"
          autoComplete="current-password"
          required
          className="mb-2"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          trailing={
            <button
              type="button"
              onClick={() => setShowPassword((v) => !v)}
              aria-controls="signin-password"
              aria-pressed={showPassword}
              className="min-h-9 rounded-md px-2 text-sm font-semibold text-green-800 hover:bg-green-50 focus:outline-none focus:ring-2 focus:ring-green-600/40"
            >
              {showPassword ? "Hide" : "Show"}
            </button>
          }
        />

        <div className="mb-6 text-right">
          <Link
            href="/forgot-password"
            className="text-sm font-semibold text-green-800 hover:underline"
          >
            Forgot Password?
          </Link>
        </div>

        {error && (
          <div role="alert" className="mb-4 rounded-lg border border-amber-300 bg-amber-50 px-3 py-3 text-sm text-amber-900">
            <p>{error}</p>
            {unconfirmedEmail && (
              <div className="mt-3">
                <ResendVerificationButton
                  email={unconfirmedEmail}
                  availableAt={resendAvailableAt}
                  onCooldown={updateCooldown}
                />
              </div>
            )}
          </div>
        )}

        <button
          type="submit"
          disabled={loading}
          className="min-h-11 w-full rounded-xl bg-green-600 p-3 text-base font-semibold text-white hover:bg-green-700 disabled:cursor-not-allowed disabled:opacity-50"
        >
          {loading ? "Signing In..." : "Sign In"}
        </button>

        <p className="mt-5 text-center text-sm text-gray-700">
          New to ScoutAfrica?{" "}
          <Link href="/signup" className="font-semibold text-green-800 underline">
            Create an account
          </Link>
        </p>

      </form>

    </main>
  );
}
