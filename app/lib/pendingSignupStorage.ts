import { PENDING_SIGNUP_KEY, parsePendingSignup, serializePendingSignup, type PendingSignup } from "./signupVerification";

// Browser storage for the pending registration (lib/signupVerification.ts).
// Storage can be unavailable (private browsing, blocked site data): every
// access is wrapped, and the pages still work without it - the card simply
// won't reappear after a refresh.

export function readPendingSignup(now = Date.now()): PendingSignup | null {
  try {
    const pending = parsePendingSignup(window.localStorage.getItem(PENDING_SIGNUP_KEY), now);
    if (!pending) window.localStorage.removeItem(PENDING_SIGNUP_KEY);
    return pending;
  } catch {
    return null;
  }
}

export function writePendingSignup(pending: PendingSignup): void {
  try {
    window.localStorage.setItem(PENDING_SIGNUP_KEY, serializePendingSignup(pending));
  } catch {
    // Storage unavailable - the card still shows for this page view.
  }
}

export function clearPendingSignup(): void {
  try {
    window.localStorage.removeItem(PENDING_SIGNUP_KEY);
  } catch {
    // Nothing stored, or storage unavailable.
  }
}
