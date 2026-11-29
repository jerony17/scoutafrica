// D2: a Paystack payment must not leave stale Stripe ids on the user's
// subscription row (the Stripe webhook matches rows by stripe_subscription_id).
// D3: the plain 056 rollback must refuse while migration 057 is applied.
// No network, no database.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { CLEARED_STRIPE_FIELDS, stripeLinkOnPaystackPayment } from "../app/lib/providerSwitch.ts";

const read = (p) => readFileSync(p, "utf8");
const NOW = Date.parse("2026-11-29T12:00:00Z");
const past = "2026-11-01T00:00:00Z";
const future = "2026-12-20T00:00:00Z";
const stripeRow = (over) => ({
  payment_provider: "stripe",
  status: "cancelled",
  expires_at: past,
  stripe_customer_id: "cus_old",
  stripe_subscription_id: "sub_old",
  price_id: "price_old",
  ...over,
});

test("first subscription or no Stripe ids: nothing to clear", () => {
  assert.deepEqual(stripeLinkOnPaystackPayment(null, NOW), { action: "none" });
  assert.deepEqual(
    stripeLinkOnPaystackPayment(stripeRow({ payment_provider: "paystack", stripe_customer_id: null, stripe_subscription_id: null, price_id: null }), NOW),
    { action: "none" }
  );
});

test("Stripe -> Paystack: ids cleared once the Stripe subscription can no longer bill", () => {
  for (const over of [
    { status: "cancelled" },
    { status: "expired" },
    { status: "free" },
    { status: "pending" },
    { status: "premium", expires_at: past }, // paid period over
    { status: "renewing", expires_at: past },
  ]) {
    const d = stripeLinkOnPaystackPayment(stripeRow(over), NOW);
    assert.equal(d.action, "clear", JSON.stringify(over));
    assert.deepEqual(d.cleared, { stripe_customer_id: "cus_old", stripe_subscription_id: "sub_old", price_id: "price_old" });
  }
});

test("Stripe subscription that may still bill is never disconnected: kept and flagged for review", () => {
  for (const over of [{ status: "past_due" }, { status: "premium", expires_at: future }, { status: "renewing", expires_at: future }, { status: "premium", expires_at: null }]) {
    const d = stripeLinkOnPaystackPayment(stripeRow(over), NOW);
    assert.equal(d.action, "keep_for_review", JSON.stringify(over));
    assert.match(d.reason, /may still be billing/);
  }
});

test("leftover Stripe ids on a row already switched away (the Production row 11 case) are cleared", () => {
  const d = stripeLinkOnPaystackPayment(stripeRow({ payment_provider: "paystack", status: "premium", expires_at: future }), NOW);
  assert.equal(d.action, "clear");
});

test("exactly the three Stripe link fields are cleared, nothing else", () => {
  assert.deepEqual(CLEARED_STRIPE_FIELDS, { stripe_customer_id: null, stripe_subscription_id: null, price_id: null });
});

const webhook = read("app/api/paystack/webhook/route.ts");
const charge = webhook.slice(webhook.indexOf("async function handleChargeSuccess"), webhook.indexOf("async function handleSubscriptionDisabled"));

test("Paystack webhook reads the previous row, then applies the decision inside the same upsert", () => {
  const read = charge.indexOf('.select("payment_provider, status, expires_at, stripe_customer_id, stripe_subscription_id, price_id")');
  const upsert = charge.indexOf(".upsert(");
  assert.ok(read > 0 && upsert > read, "previous row read before the upsert");
  assert.match(charge, /const stripeLink = priorError \? null : stripeLinkOnPaystackPayment\(prior\);/, "read failure keeps the old behaviour");
  assert.match(charge, /\.\.\.\(stripeLink\?\.action === "clear" \? CLEARED_STRIPE_FIELDS : \{\}\),/);
  assert.match(charge, /payment_provider: "paystack",/);
  assert.match(charge, /\{ onConflict: "user_id" \}/);
  assert.match(charge, /REVIEW NEEDED/);
});

test("payment history is preserved: only inserted/upserted by reference, never deleted or rewritten for old providers", () => {
  assert.doesNotMatch(webhook, /from\("payment_history"\)\s*\.(delete|update)/);
  assert.match(charge, /from\("payment_history"\)\.upsert\(/);
  assert.match(charge, /onConflict: "payment_provider,transaction_reference", ignoreDuplicates: false/);
});

test("other payment paths are unchanged by the fix", () => {
  for (const f of ["app/api/stripe/webhook/route.ts", "app/api/paypal/webhook/route.ts", "app/api/subscription/cancel/route.ts", "app/api/paystack/initialize/route.ts"]) {
    assert.doesNotMatch(read(f), /providerSwitch|CLEARED_STRIPE_FIELDS/, f);
  }
});

test("D3: plain 056 rollback refuses while 057 is applied, before dropping anything", () => {
  const sql = read("supabase/rollbacks/056_rollback.sql");
  const guard = sql.indexOf("DO $guard$");
  assert.ok(guard > sql.indexOf("BEGIN;") && guard < sql.indexOf("DROP TABLE"), "guard runs inside the transaction, before the drops");
  for (const obj of ["to_regclass('public.account_suspensions')", "to_regclass('public.admin_actions')", "to_regprocedure('public.is_account_suspended(uuid)')",
    "to_regprocedure('public.admin_delete_account(uuid,uuid,text,text,text)')", "to_regprocedure('public.admin_account_deletion_impact(uuid)')"]) {
    assert.ok(sql.includes(obj), obj);
  }
  assert.match(sql, /RAISE EXCEPTION '056 rollback refused: migration 057 is still applied - roll back 057 first';/);
  // the signatures in the guard must match what 057 creates
  const m = read("supabase/migrations/057_admin_account_management.sql");
  assert.match(m, /CREATE FUNCTION public\.admin_delete_account\(p_actor_id uuid, p_target_id uuid, p_confirm_email text, p_reason text, p_expected_fingerprint text\)/);
  assert.match(m, /CREATE FUNCTION public\.admin_account_deletion_impact\(p_target_id uuid\)/);
  assert.match(m, /CREATE FUNCTION public\.is_account_suspended\(p_user_id uuid\)/);
});
