// Email-verification rules for registration (app/signup), sign-in and the
// confirmation landing page (app/auth/confirmed). Pure - no network, no
// storage access - so every rule is unit-tested (tests/signupVerification.test.mjs).
//
// Trust model: an email is only ever shown as confirmed when Supabase Auth
// itself says so - a user returned by verifyOtp(), or the user from
// getUser() (validated by Supabase, not read from local storage) after the
// confirmation link signed this browser in. Visiting the landing page, or a
// code/token in the URL, proves nothing by itself.

// --- Pending registration (kept in the browser so the "Check your email"
// card survives a refresh). Only the email address and timestamps are
// stored: never the password, name or anything else.
export const PENDING_SIGNUP_KEY = "scoutafrica.pendingSignup.v1";
export const PENDING_SIGNUP_TTL_MS = 24 * 60 * 60 * 1000;
export const RESEND_COOLDOWN_SECONDS = 60;

export interface PendingSignup {
  email: string;
  createdAt: number; // ms since epoch
  resendAvailableAt: number; // ms since epoch
}

export function sameEmail(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a || !b) return false;
  return a.trim().toLowerCase() === b.trim().toLowerCase();
}

export function createPendingSignup(email: string, now: number): PendingSignup {
  return { email: email.trim(), createdAt: now, resendAvailableAt: now + RESEND_COOLDOWN_SECONDS * 1000 };
}

export function serializePendingSignup(pending: PendingSignup): string {
  const { email, createdAt, resendAvailableAt } = pending;
  return JSON.stringify({ email, createdAt, resendAvailableAt });
}

// A stored pending registration, or null if missing, malformed or older
// than PENDING_SIGNUP_TTL_MS.
export function parsePendingSignup(raw: string | null | undefined, now: number): PendingSignup | null {
  if (!raw) return null;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!value || typeof value !== "object") return null;
  const { email, createdAt, resendAvailableAt } = value as Record<string, unknown>;
  if (typeof email !== "string" || !/^[^\s@]+@[^\s@]+$/.test(email.trim())) return null;
  if (typeof createdAt !== "number" || !Number.isFinite(createdAt)) return null;
  if (createdAt > now + 60_000 || now - createdAt > PENDING_SIGNUP_TTL_MS) return null;
  const available = typeof resendAvailableAt === "number" && Number.isFinite(resendAvailableAt) ? resendAvailableAt : createdAt;
  return { email: email.trim(), createdAt, resendAvailableAt: available };
}

export function secondsUntil(timestamp: number, now: number): number {
  return Math.max(0, Math.ceil((timestamp - now) / 1000));
}

// --- Confirmation of the pending registration -----------------------------

export interface AuthUserLike {
  email?: string | null;
  email_confirmed_at?: string | null;
}

// The pending registration counts as confirmed only for a Supabase-validated
// user with a confirmed email that IS the pending email - never for another
// account that happens to be signed in on the same browser.
export function isConfirmedFor(user: AuthUserLike | null | undefined, pendingEmail: string | null | undefined): boolean {
  return Boolean(user && user.email_confirmed_at && sameEmail(user.email, pendingEmail));
}

// --- Supabase error messages -------------------------------------------------

export interface AuthErrorLike {
  message?: string | null;
  status?: number | null;
  code?: string | null;
}

const RATE_LIMIT_CODES = new Set(["over_email_send_rate_limit", "over_request_rate_limit"]);

export type ResendOutcome =
  | { kind: "sent" }
  | { kind: "wait"; seconds: number }
  | { kind: "rate_limited" }
  | { kind: "error"; message: string };

// What a resend() result means for the "Resend verification email" button.
// "For security purposes, you can only request this after 42 seconds." is
// Supabase's per-address cooldown; other 429s are the project email limit.
export function interpretResendError(error: AuthErrorLike | null | undefined): ResendOutcome {
  if (!error) return { kind: "sent" };
  const wait = error.message?.match(/after (\d+) seconds?/i);
  if (wait) return { kind: "wait", seconds: Number(wait[1]) };
  if (error.status === 429 || (error.code && RATE_LIMIT_CODES.has(error.code))) return { kind: "rate_limited" };
  if (error.code === "email_address_invalid" || error.code === "validation_failed") {
    return { kind: "error", message: "Please check the email address and try again." };
  }
  return { kind: "error", message: "We couldn't send the email right now. Please try again in a few minutes." };
}

// A readable message for a failed signUp(). Deliberately never says whether
// an email is already registered (account enumeration protection).
export function signupErrorMessage(error: AuthErrorLike): string {
  const wait = error.message?.match(/after (\d+) seconds?/i);
  if (wait) return `Please wait ${wait[1]} seconds before trying again.`;
  if (error.status === 429 || (error.code && RATE_LIMIT_CODES.has(error.code))) {
    return "Too many sign-up attempts. Please wait a few minutes and try again.";
  }
  switch (error.code) {
    case "weak_password":
      return error.message ? `Please choose a stronger password. ${error.message}` : "Please choose a stronger password.";
    case "email_address_invalid":
    case "validation_failed":
      return "Please enter a valid email address.";
    case "user_already_exists":
    case "email_exists":
      return "We couldn't create an account with this email. If you already have an account, please log in or reset your password.";
    case "signup_disabled":
      return "New registrations are temporarily unavailable. Please try again later.";
    default:
      return error.message || "We couldn't create your account. Please try again.";
  }
}

// A readable message for a failed signInWithPassword(), and whether the
// email still needs confirming.
export function signinErrorState(error: AuthErrorLike): { needsConfirmation: boolean; message: string } {
  if (error.code === "email_not_confirmed") {
    return { needsConfirmation: true, message: "Please confirm your email address before logging in. Check your inbox (and your Spam or Junk folder) for the verification link." };
  }
  if (error.status === 429 || (error.code && RATE_LIMIT_CODES.has(error.code))) {
    return { needsConfirmation: false, message: "Too many attempts. Please wait a few minutes and try again." };
  }
  if (error.code === "invalid_credentials") {
    return { needsConfirmation: false, message: "Incorrect email or password." };
  }
  return { needsConfirmation: false, message: error.message || "We couldn't sign you in. Please try again." };
}

// --- Confirmation landing page (/auth/confirmed) ---------------------------

const OTP_TYPES = new Set(["email", "signup"]);

export interface ConfirmationLinkParams {
  code: string | null;
  tokenHash: string | null;
  type: "email" | "signup" | null;
  error: { code: string | null; description: string | null } | null;
}

// Reads what Supabase put on the landing URL: a PKCE ?code=, a
// ?token_hash=&type= (email template link), or an error (in the query or the
// #fragment, e.g. error_code=otp_expired).
export function parseConfirmationLink(search: string, hash: string): ConfirmationLinkParams {
  const query = new URLSearchParams(search.startsWith("?") ? search.slice(1) : search);
  const fragment = new URLSearchParams(hash.startsWith("#") ? hash.slice(1) : hash);
  const pick = (key: string) => query.get(key) ?? fragment.get(key);
  const errorCode = pick("error_code");
  const errorName = pick("error");
  const type = pick("type");
  return {
    code: query.get("code"),
    tokenHash: query.get("token_hash"),
    type: type && OTP_TYPES.has(type) ? (type as "email" | "signup") : null,
    error: errorCode || errorName ? { code: errorCode ?? errorName, description: pick("error_description") } : null,
  };
}

export type ConfirmationState = "confirmed" | "not_verified_here" | "link_problem";

// What the landing page may show. "confirmed" ONLY with a trusted Supabase
// result:
//   - token_hash links: the user verifyOtp() returned, email confirmed;
//   - code links: the Supabase-validated signed-in user (getUser()) has a
//     confirmed email AND is the registration pending in this browser - the
//     code can only sign in the browser that registered, so any other
//     signed-in account must not be shown as confirmed.
// A failed verification is a link problem (expired or already used); a code
// that could not sign this browser in is "not verified here" (e.g. opened in
// another browser or the mail app) - the page then asks the user to log in,
// which tells them if the email still needs confirming.
export function confirmationLandingState(input: {
  params: ConfirmationLinkParams;
  otpResult?: { user: AuthUserLike | null; failed: boolean } | null;
  validatedUser?: AuthUserLike | null;
  pendingEmail?: string | null;
}): ConfirmationState {
  const { params, otpResult, validatedUser, pendingEmail } = input;
  if (params.error) return "link_problem";
  if (params.tokenHash && params.type) {
    if (!otpResult || otpResult.failed) return "link_problem";
    return otpResult.user?.email_confirmed_at ? "confirmed" : "not_verified_here";
  }
  if (params.code) {
    return isConfirmedFor(validatedUser, pendingEmail) ? "confirmed" : "not_verified_here";
  }
  return "not_verified_here";
}
