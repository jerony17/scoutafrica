// Paystack is no longer a payment provider. No route may start a Paystack
// checkout, receive its webhooks or call its API, and no code reads its keys.
// Historical Paystack rows stay readable: the database columns, constraints and
// migrations are kept, and the admin panel still recognises such rows.
// No network, no database.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";

const read = (p) => readFileSync(p, "utf8");
const sourceFiles = (dir) =>
  readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    return e.isDirectory() ? sourceFiles(p) : /\.(ts|tsx)$/.test(e.name) ? [p] : [];
  });

test("no Paystack routes or helpers remain", () => {
  assert.equal(existsSync("app/api/paystack"), false, "app/api/paystack must not exist");
  assert.equal(existsSync("app/lib/providerSwitch.ts"), false);
});

test("no application code calls Paystack, reads its keys or links to its routes", () => {
  for (const file of [...sourceFiles("app"), "proxy.ts", "next.config.ts"]) {
    const src = read(file);
    assert.doesNotMatch(src, /api\.paystack\.co|PAYSTACK_[A-Z_]+|\/api\/paystack|toPaystackAmount/, file);
  }
});

test("the payment picker offers PayPal and a Stripe card option (Visa, Mastercard) only", () => {
  const page = read("app/upgrade/page.tsx");
  assert.match(page, /label: "💳 Credit or debit card \(Visa, Mastercard\)", provider: "stripe"/);
  assert.doesNotMatch(page, /American Express|Amex|JCB|Diners|Discover|Apple Pay"|Google Pay"/, "no other card brand or wallet is advertised");
  assert.match(page, /\[\.\.\.\(paypalAvailable \? \[PAYPAL_METHOD\] : \[\]\), \.\.\.\(STRIPE_ENABLED \? \[CARD_METHOD\] : \[\]\)\]/, "PayPal first, card second");
  assert.match(page, /type PaymentProvider = "stripe" \| "paypal";/);
  assert.doesNotMatch(page, /paystack/i);
  assert.match(page, /stripe: "\/api\/stripe\/create-checkout-session",/);
  assert.match(page, /paypal: "\/api\/paypal\/create-subscription",/);
  assert.match(page, /const PAYPAL_ENABLED = process\.env\.NEXT_PUBLIC_PAYPAL_ENABLED === "true";/, "PayPal stays behind its flag");
});

test("cancellation keeps the Stripe and PayPal branches; a historical Paystack row is not sent anywhere", () => {
  const cancel = read("app/api/subscription/cancel/route.ts");
  assert.match(cancel, /subscription\.payment_provider === "stripe" && subscription\.stripe_subscription_id/);
  assert.match(cancel, /subscription\.payment_provider === "paypal" && subscription\.paypal_subscription_id/);
  assert.match(cancel, /\{ error: "Subscription has no linked provider reference to cancel" \}/);
  assert.doesNotMatch(cancel, /fetch\(/, "no direct provider HTTP calls remain in this route");
});

test("historical Paystack data stays readable: types, admin views and migrations are kept", () => {
  const types = read("app/lib/types.ts");
  assert.match(types, /payment_provider: "stripe" \| "paystack" \| "paypal" \| null;/);
  assert.match(types, /paystack_subscription_code: string \| null;/);
  assert.match(read("app/lib/adminAccounts.ts"), /paystack_subscription_code/);
  for (const m of ["028_subscriptions_system.sql", "044_payment_history_dedupe.sql", "049_paypal_provider.sql"]) {
    assert.ok(existsSync(path.join("supabase/migrations", m)), m);
  }
});
