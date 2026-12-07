// Registration email-verification rules (app/lib/signupVerification.ts):
// pending registration storage, resend cooldown and errors, and when the
// landing page may say "Email confirmed". No network, no storage.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  PENDING_SIGNUP_TTL_MS,
  RESEND_COOLDOWN_SECONDS,
  confirmationLandingState,
  createPendingSignup,
  interpretResendError,
  isConfirmedFor,
  parseConfirmationLink,
  parsePendingSignup,
  sameEmail,
  secondsUntil,
  serializePendingSignup,
  signinErrorState,
  signupErrorMessage,
} from "../app/lib/signupVerification.ts";

const NOW = 1_800_000_000_000;

// --- pending registration ---------------------------------------------------

test("pending registration stores only the email and timestamps - never a password or name", () => {
  const pending = createPendingSignup("  player@example.test ", NOW);
  assert.deepEqual(pending, { email: "player@example.test", createdAt: NOW, resendAvailableAt: NOW + RESEND_COOLDOWN_SECONDS * 1000 });
  const stored = JSON.parse(serializePendingSignup({ ...pending, password: "secret", full_name: "X" }));
  assert.deepEqual(Object.keys(stored).sort(), ["createdAt", "email", "resendAvailableAt"]);
});

test("a stored registration survives a refresh for 24 hours, then is dropped", () => {
  const raw = serializePendingSignup(createPendingSignup("player@example.test", NOW));
  assert.equal(parsePendingSignup(raw, NOW + 60_000)?.email, "player@example.test");
  assert.equal(parsePendingSignup(raw, NOW + PENDING_SIGNUP_TTL_MS - 1)?.email, "player@example.test");
  assert.equal(parsePendingSignup(raw, NOW + PENDING_SIGNUP_TTL_MS + 1), null);
});

test("malformed or tampered storage is ignored", () => {
  for (const raw of [null, "", "not json", "null", "[]", '{"email":5,"createdAt":1}', `{"email":"no-at-sign","createdAt":${NOW}}`,
    `{"email":"a@b.c"}`, `{"email":"a@b.c","createdAt":${NOW + 3_600_000}}`, `{"email":"a b@c.d","createdAt":${NOW}}`]) {
    assert.equal(parsePendingSignup(raw, NOW), null, String(raw));
  }
  const noCooldown = parsePendingSignup(`{"email":"a@b.c","createdAt":${NOW}}`, NOW);
  assert.equal(noCooldown.resendAvailableAt, NOW, "missing cooldown = available now");
});

test("cooldown countdown", () => {
  assert.equal(secondsUntil(NOW + 60_000, NOW), 60);
  assert.equal(secondsUntil(NOW + 59_001, NOW), 60);
  assert.equal(secondsUntil(NOW + 1, NOW), 1);
  assert.equal(secondsUntil(NOW, NOW), 0);
  assert.equal(secondsUntil(NOW - 5000, NOW), 0);
});

// --- confirmation never matches another account ---------------------------------

test("the pending registration is confirmed only for a confirmed user with THE SAME email", () => {
  const confirmed = { email: "Player@Example.test", email_confirmed_at: "2026-12-07T10:00:00Z" };
  assert.equal(isConfirmedFor(confirmed, "player@example.test"), true, "case-insensitive");
  assert.equal(isConfirmedFor(confirmed, "someone.else@example.test"), false, "another signed-in account");
  assert.equal(isConfirmedFor({ email: "player@example.test", email_confirmed_at: null }, "player@example.test"), false, "not confirmed yet");
  assert.equal(isConfirmedFor(null, "player@example.test"), false, "not signed in");
  assert.equal(isConfirmedFor(confirmed, null), false, "no pending registration");
  assert.equal(sameEmail("", ""), false);
});

// --- resend and sign-up / sign-in errors -----------------------------------------

test("resend: sent, Supabase's per-address wait, project rate limit, other errors", () => {
  assert.deepEqual(interpretResendError(null), { kind: "sent" });
  assert.deepEqual(interpretResendError({ status: 429, code: "over_email_send_rate_limit", message: "For security purposes, you can only request this after 42 seconds." }), { kind: "wait", seconds: 42 });
  assert.deepEqual(interpretResendError({ status: 429, code: "over_email_send_rate_limit", message: "email rate limit exceeded" }), { kind: "rate_limited" });
  assert.deepEqual(interpretResendError({ status: 429, message: "Too many requests" }), { kind: "rate_limited" });
  assert.equal(interpretResendError({ status: 400, code: "email_address_invalid", message: "x" }).kind, "error");
  assert.equal(interpretResendError({ status: 500, message: "boom" }).kind, "error");
});

test("sign-up errors are readable and never reveal whether an email is registered", () => {
  assert.match(signupErrorMessage({ code: "weak_password", message: "Password should be at least 6 characters." }), /stronger password.*at least 6/);
  assert.match(signupErrorMessage({ code: "email_address_invalid" }), /valid email/);
  assert.match(signupErrorMessage({ status: 429, code: "over_email_send_rate_limit" }), /wait a few minutes/);
  assert.match(signupErrorMessage({ message: "For security purposes, you can only request this after 30 seconds." }), /wait 30 seconds/);
  for (const code of ["user_already_exists", "email_exists"]) {
    const message = signupErrorMessage({ code, message: "User already registered" });
    assert.doesNotMatch(message, /already registered|already exists/i);
    assert.match(message, /If you already have an account, please log in or reset your password/);
  }
});

test("sign-in: an unconfirmed email is explained and offered a new link", () => {
  assert.deepEqual(signinErrorState({ code: "email_not_confirmed", message: "Email not confirmed" }).needsConfirmation, true);
  assert.match(signinErrorState({ code: "email_not_confirmed" }).message, /confirm your email.*Spam or Junk/);
  assert.deepEqual(signinErrorState({ code: "invalid_credentials", message: "Invalid login credentials" }), { needsConfirmation: false, message: "Incorrect email or password." });
  assert.equal(signinErrorState({ status: 429 }).needsConfirmation, false);
});

// --- the landing page only trusts Supabase ---------------------------------------

test("landing URL parsing: code, token_hash, errors in query or fragment", () => {
  assert.deepEqual(parseConfirmationLink("?code=abc", ""), { code: "abc", tokenHash: null, type: null, error: null });
  assert.deepEqual(parseConfirmationLink("?token_hash=th&type=email", ""), { code: null, tokenHash: "th", type: "email", error: null });
  assert.equal(parseConfirmationLink("?token_hash=th&type=recovery", "").type, null, "only email/signup links are verified here");
  assert.deepEqual(parseConfirmationLink("", "#error=access_denied&error_code=otp_expired&error_description=Email+link+is+invalid+or+has+expired").error,
    { code: "otp_expired", description: "Email link is invalid or has expired" });
  assert.equal(parseConfirmationLink("?error=server_error", "").error.code, "server_error");
});

const confirmedUser = { email: "player@example.test", email_confirmed_at: "2026-12-07T10:00:00Z" };
const state = (search, extra = {}) => confirmationLandingState({ params: parseConfirmationLink(search, ""), ...extra });

test("landing: just visiting the page, or a code in the URL, is NEVER 'confirmed'", () => {
  assert.equal(state(""), "not_verified_here");
  assert.equal(state("?code=abc"), "not_verified_here", "code but no validated user");
  assert.equal(state("?code=abc", { pendingEmail: "player@example.test" }), "not_verified_here");
  assert.equal(state("?token_hash=th&type=email"), "link_problem", "token without a verification result");
});

test("landing, code link: confirmed only for the validated user who registered in this browser", () => {
  assert.equal(state("?code=abc", { validatedUser: confirmedUser, pendingEmail: "player@example.test" }), "confirmed");
  assert.equal(state("?code=abc", { validatedUser: confirmedUser, pendingEmail: "other@example.test" }), "not_verified_here", "another account signed in");
  assert.equal(state("?code=abc", { validatedUser: confirmedUser, pendingEmail: null }), "not_verified_here", "no registration pending here");
  assert.equal(state("?code=abc", { validatedUser: { ...confirmedUser, email_confirmed_at: null }, pendingEmail: "player@example.test" }), "not_verified_here");
});

test("landing, token_hash link: Supabase's verifyOtp result decides", () => {
  assert.equal(state("?token_hash=th&type=email", { otpResult: { user: confirmedUser, failed: false } }), "confirmed");
  assert.equal(state("?token_hash=th&type=signup", { otpResult: { user: confirmedUser, failed: false } }), "confirmed");
  assert.equal(state("?token_hash=th&type=email", { otpResult: { user: null, failed: true } }), "link_problem", "expired or used");
  assert.equal(state("?token_hash=th&type=email", { otpResult: { user: { ...confirmedUser, email_confirmed_at: null }, failed: false } }), "not_verified_here");
});

test("landing: an error from Supabase always wins", () => {
  assert.equal(confirmationLandingState({ params: parseConfirmationLink("?code=abc", "#error_code=otp_expired"), validatedUser: confirmedUser, pendingEmail: "player@example.test" }), "link_problem");
});
