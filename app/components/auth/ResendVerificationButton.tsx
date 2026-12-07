"use client";

import { useEffect, useState } from "react";
import { supabase } from "../../lib/supabase";
import { RESEND_COOLDOWN_SECONDS, interpretResendError, secondsUntil } from "../../lib/signupVerification";

// Where verification links send people: the confirmation landing page.
export function confirmationRedirectUrl(): string {
  return `${window.location.origin}/auth/confirmed`;
}

// "Resend verification email" with a cooldown: RESEND_COOLDOWN_SECONDS after
// each send, or however long Supabase says to wait. availableAt (ms) is
// owned by the caller so it can be kept across a refresh.
export default function ResendVerificationButton({
  email,
  availableAt,
  onCooldown,
}: {
  email: string;
  availableAt: number;
  onCooldown: (nextAvailableAt: number) => void;
}) {
  const [now, setNow] = useState(() => Date.now());
  const [sending, setSending] = useState(false);
  const [status, setStatus] = useState<{ tone: "ok" | "warn"; text: string } | null>(null);
  const remaining = secondsUntil(availableAt, now);

  useEffect(() => {
    if (remaining <= 0) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [remaining]);

  async function resend() {
    if (sending || remaining > 0) return;
    setSending(true);
    setStatus(null);
    const { error } = await supabase.auth.resend({
      type: "signup",
      email,
      options: { emailRedirectTo: confirmationRedirectUrl() },
    });
    setSending(false);
    const outcome = interpretResendError(error);
    const at = Date.now();
    setNow(at);
    if (outcome.kind === "sent") {
      onCooldown(at + RESEND_COOLDOWN_SECONDS * 1000);
      setStatus({ tone: "ok", text: "Verification email sent again. Please check your inbox and your Spam or Junk folder." });
    } else if (outcome.kind === "wait") {
      onCooldown(at + outcome.seconds * 1000);
      setStatus({ tone: "warn", text: `Please wait ${outcome.seconds} seconds before requesting another email.` });
    } else if (outcome.kind === "rate_limited") {
      onCooldown(at + RESEND_COOLDOWN_SECONDS * 1000);
      setStatus({ tone: "warn", text: "Too many emails have been sent. Please wait a few minutes and try again." });
    } else {
      setStatus({ tone: "warn", text: outcome.message });
    }
  }

  return (
    <div>
      <button
        type="button"
        onClick={resend}
        disabled={sending || remaining > 0}
        className="min-h-11 w-full rounded-xl border-2 border-green-700 bg-white px-4 py-3 text-base font-semibold text-green-800 hover:bg-green-50 focus:outline-none focus:ring-2 focus:ring-green-600/50 disabled:cursor-not-allowed disabled:border-gray-400 disabled:text-gray-600"
      >
        {sending ? "Sending..." : remaining > 0 ? `Resend verification email (${remaining}s)` : "Resend verification email"}
      </button>
      <p role="status" aria-live="polite" className={`mt-2 min-h-5 text-sm ${status?.tone === "ok" ? "text-green-800" : "text-amber-800"}`}>
        {status?.text ?? ""}
      </p>
    </div>
  );
}
