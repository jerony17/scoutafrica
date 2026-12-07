// Registration, sign-in, player profile form and the confirmation landing
// page: what the source guarantees (labels, contrast, no auto-dismissing
// success, trusted confirmation only, unchanged sign-up data). No network.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = (p) => readFileSync(p, "utf8");
const signup = read("app/signup/page.tsx");
const signin = read("app/signin/page.tsx");
const registerPlayer = read("app/register-player/page.tsx");
const landing = read("app/auth/confirmed/page.tsx");
const card = read("app/components/auth/VerifyEmailCard.tsx");
const field = read("app/components/auth/FormField.tsx");
const resend = read("app/components/auth/ResendVerificationButton.tsx");
const css = read("app/globals.css");

test("site-wide: no dark-mode colour override; pages declare a light colour scheme", () => {
  assert.doesNotMatch(css, /@media\s*\(prefers-color-scheme:\s*dark\)/);
  assert.match(css, /color-scheme:\s*light/);
  assert.match(css, /--foreground:\s*#171717/);
});

test("fields: explicit dark text, darker placeholder, visible border, 16px text - never inherited colours", () => {
  for (const cls of ["text-gray-900", "placeholder:text-gray-600", "border-gray-500", "bg-white", "text-base", "focus:ring-green-600/40"]) {
    assert.ok(field.includes(cls), cls);
  }
  assert.match(field, /<label htmlFor=\{id\}/, "label linked to its input");
});

test("registration: a permanent label for every field, linked by id", () => {
  for (const [id, label] of [["signup-account-type", "I am a"], ["signup-full-name", "Full Name"], ["signup-country", "Country"], ["signup-email", "Email"], ["signup-password", "Password"]]) {
    assert.ok(signup.includes(`id="${id}"`), id);
    assert.ok(signup.includes(label), label);
  }
  assert.match(signup, /<label htmlFor="signup-account-type"/);
  assert.match(signup, /autoComplete="new-password"/);
  assert.match(signup, /autoComplete="email"/);
});

test("registration: sign-up data and account types unchanged", () => {
  assert.match(signup, /data: \{\s*full_name: fullName,\s*country,\s*account_type: accountType,\s*\}/);
  for (const type of ["player", "scout", "club", "agent", "academy"]) assert.ok(signup.includes(`<option value="${type}">`), type);
  assert.match(signup, /\.from\("account_verifications"\)\s*\.insert\(/, "verification record insert kept as is");
  assert.doesNotMatch(signup, /id="signup-full-name"[\s\S]{0,200}required/, "Full Name stays optional, as before");
});

test("registration: success shows the persistent card - no alert, no timer; errors never show it", () => {
  assert.doesNotMatch(signup, /alert\(/);
  assert.doesNotMatch(signup + card, /setTimeout/, "nothing closes the card on a timer");
  assert.doesNotMatch(card, /onClick=\{[^}]*onRestart[^}]*\}[\s\S]{0,40}fixed inset-0/, "not an overlay that closes on outside tap");
  assert.doesNotMatch(card, /fixed inset-0|backdrop/, "the card is part of the page, not a pop-up");
  const errorReturn = signup.indexOf("setError(signupErrorMessage(signUpError));");
  const showCard = signup.indexOf("setPending(next);");
  assert.ok(errorReturn > 0 && showCard > errorReturn, "error path returns before the card is shown");
  assert.match(signup.slice(errorReturn, errorReturn + 80), /return;/);
  assert.match(signup, /emailRedirectTo: confirmationRedirectUrl\(\)/);
});

test("the card shows the required content and actions", () => {
  for (const text of ["Check your email!", "received your registration for:", "{pending.email}",
    "If this is a new ScoutAfrica account, we&apos;ve sent a verification link to this address.", "activate your account before logging in.",
    "Spam</strong> or <strong>Junk</strong>", "Waiting for email confirmation", "Already confirmed? Log in", "Already have an account with this email?",
    "Wrong email address? Start again", "Yes, start again"]) {
    assert.ok(card.includes(text), text);
  }
  // Neutral for new and existing addresses: no false "created" claim, no disclosure.
  const shown = card.replace(/\{\/\*[\s\S]*?\*\/\}/g, "").replace(/^\s*\/\/.*$/gm, ""); // without code comments
  assert.doesNotMatch(shown, /successfully created|We have sent a verification link to:|already registered|already exists/i);
  assert.match(card, /role="status" aria-live="polite"/);
  assert.match(card, /isConfirmedFor\(data\.user, pending\.email\)/, "confirmed only for the same, validated user");
  assert.match(card, /supabase\.auth\.getUser\(\)/, "validated by Supabase, not read from local storage");
});

test("resend: Supabase signup resend to the landing page, with a cooldown", () => {
  assert.match(resend, /supabase\.auth\.resend\(\{\s*type: "signup",\s*email,\s*options: \{ emailRedirectTo: confirmationRedirectUrl\(\) \}/);
  assert.match(resend, /\/auth\/confirmed/);
  assert.match(resend, /disabled=\{sending \|\| remaining > 0\}/);
});

test("landing page: 'confirmed' only from verifyOtp or Supabase's validated user; the code is removed from the URL", () => {
  assert.match(landing, /supabase\.auth\.verifyOtp\(\{ token_hash: params\.tokenHash, type: params\.type \}\)/);
  assert.match(landing, /supabase\.auth\.getUser\(\)/);
  assert.match(landing, /confirmationLandingState\(\{ params, otpResult, validatedUser, pendingEmail: pending\?\.email \?\? null \}\)/);
  assert.match(landing, /window\.history\.replaceState\(null, "", window\.location\.pathname\)/);
  assert.doesNotMatch(landing, /exchangeCodeForSession/, "the shared client exchanges the code itself - no second, competing exchange");
  assert.match(landing, /if \(lastCheck\?\.href === href\) return lastCheck\.result;/, "one verification per landing URL (a one-time token is never verified twice)");
  assert.match(landing, /if \(cancelled\) return;[\s\S]{0,300}window\.history\.replaceState/, "only the live render cleans the URL");
});

test("sign-in: labels, readable errors, unconfirmed email gets a resend - login flow unchanged", () => {
  assert.match(signin, /id="signin-email"/);
  assert.match(signin, /id="signin-password"/);
  assert.match(signin, /autoComplete="current-password"/);
  assert.doesNotMatch(signin, /alert\(/);
  assert.match(signin, /supabase\.auth\.signInWithPassword\(\{\s*email,\s*password,\s*\}\)/);
  assert.match(signin, /const home = getAccountHome\(data\.user\);/);
  assert.match(signin, /needsConfirmation\) setUnconfirmedEmail/);
});

test("player profile form: labelled, high-contrast fields; save logic untouched", () => {
  for (const [id, label] of [["player-full-name", "Full Name"], ["player-age", "Age"], ["player-nationality", "Nationality"], ["player-position", "Position"], ["player-current-club", "Current Club"], ["player-photo", "Player Photo"]]) {
    assert.ok(registerPlayer.includes(`id="${id}"`), id);
    assert.ok(registerPlayer.includes(label), label);
  }
  assert.doesNotMatch(registerPlayer, /className="w-full border p-3 rounded mb-4"/, "old low-contrast inputs gone");
  assert.match(registerPlayer, /supabase\.from\("player"\)\.insert\(\[/);
});
