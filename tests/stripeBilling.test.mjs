// Stripe webhook status and payment rules (app/lib/stripeBilling.ts) and
// how app/api/stripe/webhook/route.ts uses them. A subscription only
// becomes Premium from a known, paid state; unknown statuses change
// nothing; a late update event can never restore a cancelled subscription;
// an unpaid checkout session activates nothing. No network, no database.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  PAST_DUE_FROM_STATUSES,
  accessAfterInvoicePaid,
  checkNewSaleSessionTotals,
  checkNewSalePriceDetails,
  checkoutActivation,
  eventCreatedIso,
  invoicePaidAtIso,
  isCheckoutSessionPaid,
  isStripeSubscriptionEnded,
  mapStripeSubscriptionStatus,
  mustCancelAtStripe,
  shouldApplySubscriptionUpdate,
  stripeAmountToMajor,
  stripeCheckoutConflict,
} from "../app/lib/stripeBilling.ts";

// === Status mapping ===

test("active and trialing subscriptions are Premium", () => {
  assert.equal(mapStripeSubscriptionStatus("active", false), "premium");
  assert.equal(mapStripeSubscriptionStatus("trialing", false), "premium");
});

test("active or trialing set to cancel at period end stay Premium as renewing", () => {
  assert.equal(mapStripeSubscriptionStatus("active", true), "renewing");
  assert.equal(mapStripeSubscriptionStatus("trialing", true), "renewing");
});

test("past_due stays past_due (not Premium), even when set to cancel at period end", () => {
  assert.equal(mapStripeSubscriptionStatus("past_due", false), "past_due");
  assert.equal(mapStripeSubscriptionStatus("past_due", true), "past_due");
});

test("canceled, unpaid and incomplete_expired are cancelled, whatever cancel_at_period_end says", () => {
  for (const status of ["canceled", "unpaid", "incomplete_expired"]) {
    assert.equal(mapStripeSubscriptionStatus(status, false), "cancelled", status);
    assert.equal(mapStripeSubscriptionStatus(status, true), "cancelled", status);
  }
});

test("unknown or unsupported statuses change nothing (null)", () => {
  for (const status of ["incomplete", "paused", "some_future_status", "", null, undefined]) {
    assert.equal(mapStripeSubscriptionStatus(status, false), null, String(status));
    assert.equal(mapStripeSubscriptionStatus(status, true), null, String(status));
  }
});

// === Out-of-order protection ===

test("a cancelled subscription only accepts another cancelled update", () => {
  assert.equal(shouldApplySubscriptionUpdate("cancelled", "premium"), false);
  assert.equal(shouldApplySubscriptionUpdate("cancelled", "renewing"), false);
  assert.equal(shouldApplySubscriptionUpdate("cancelled", "past_due"), false);
  assert.equal(shouldApplySubscriptionUpdate("cancelled", "cancelled"), true);
});

test("live subscriptions accept every known update", () => {
  for (const current of ["premium", "renewing", "past_due", "pending", null, undefined]) {
    for (const next of ["premium", "renewing", "past_due", "cancelled"]) {
      assert.equal(shouldApplySubscriptionUpdate(current, next), true, `${current} -> ${next}`);
    }
  }
});

// Replays the webhook's decision for a sequence of customer.subscription.*
// events against one subscription row, the way the route applies them.
function replay(startStatus, events) {
  let status = startStatus;
  for (const event of events) {
    if (event.type === "deleted") {
      status = "cancelled";
      continue;
    }
    const next = mapStripeSubscriptionStatus(event.status, event.cancelAtPeriodEnd);
    if (next && shouldApplySubscriptionUpdate(status, next)) status = next;
  }
  return status;
}

test("a late 'active' update delivered after the deletion cannot restore Premium", () => {
  assert.equal(
    replay("premium", [{ type: "deleted" }, { type: "updated", status: "active", cancelAtPeriodEnd: false }]),
    "cancelled"
  );
  assert.equal(
    replay("renewing", [{ type: "deleted" }, { type: "updated", status: "active", cancelAtPeriodEnd: true }]),
    "cancelled"
  );
});

test("a late 'canceled' update after the deletion keeps it cancelled", () => {
  assert.equal(replay("premium", [{ type: "deleted" }, { type: "updated", status: "canceled" }]), "cancelled");
});

test("an unknown status in between leaves the record unchanged", () => {
  assert.equal(replay("premium", [{ type: "updated", status: "paused" }]), "premium");
  assert.equal(replay("past_due", [{ type: "updated", status: "incomplete" }]), "past_due");
});

test("normal lifecycle still works: renew, schedule cancel, fail, recover, unpaid", () => {
  assert.equal(replay("premium", [{ type: "updated", status: "active", cancelAtPeriodEnd: true }]), "renewing");
  assert.equal(replay("premium", [{ type: "updated", status: "past_due" }]), "past_due");
  assert.equal(replay("past_due", [{ type: "updated", status: "active" }]), "premium");
  assert.equal(replay("past_due", [{ type: "updated", status: "unpaid" }]), "cancelled");
});

// === Checkout payment ===

test("only a paid checkout session can activate Premium", () => {
  assert.equal(isCheckoutSessionPaid("paid"), true);
  for (const status of ["unpaid", "no_payment_required", "", null, undefined]) {
    assert.equal(isCheckoutSessionPaid(status), false, String(status));
  }
});

// === Route wiring ===

const route = readFileSync("app/api/stripe/webhook/route.ts", "utf8");
const fnBody = (name) => {
  const start = route.indexOf(`async function ${name}(`);
  const next = route.indexOf("\nasync function ", start + 1);
  return route.slice(start, next === -1 ? undefined : next);
};

test("checkout handler returns before any write when the session is not paid", () => {
  const body = fnBody("handleCheckoutCompleted");
  const check = body.indexOf("if (!isCheckoutSessionPaid(session.payment_status))");
  assert.ok(check > 0, "payment check missing");
  assert.ok(check < body.indexOf("stripe.subscriptions.retrieve"), "payment check must come before the Stripe lookup");
  assert.ok(check < body.indexOf(".upsert("), "payment check must come before the subscriptions upsert");
  assert.match(body.slice(check, body.indexOf(".upsert(")), /Premium NOT activated\.`\s*\);\s*return;/);
});

test("checkout handler still activates a paid session as premium with the Stripe ids", () => {
  const body = fnBody("handleCheckoutCompleted");
  // The status comes from checkoutActivation(), decided before the upsert.
  const decision = body.indexOf("const activation = checkoutActivation(");
  assert.ok(decision > 0 && decision < body.indexOf(".upsert("), "activation decision must come before the upsert");
  assert.match(body.slice(decision, body.indexOf(".upsert(")), /if \(!activation\.activate\) \{[\s\S]*?return;\s*\}/);
  assert.match(body, /status: activation\.activate,/);
  assert.match(body, /payment_provider: "stripe"/);
  assert.match(body, /stripe_subscription_id: subscriptionId/);
  assert.match(body, /\{ onConflict: "user_id" \}/);
});

test("update handler maps status first, skips unknown statuses, and never writes past the guard", () => {
  const body = fnBody("handleSubscriptionUpdated");
  assert.match(body, /const status = mapStripeSubscriptionStatus\(subscription\.status, subscription\.cancel_at_period_end\);\s*if \(!status\) \{[\s\S]*?return;\s*\}/);
  const guard = body.indexOf("if (!shouldApplySubscriptionUpdate(row.status, status))");
  assert.ok(guard > 0, "out-of-order guard missing");
  assert.ok(guard < body.indexOf(".update("), "guard must come before the update");
  // The old fallback that turned any other status into premium is gone.
  assert.doesNotMatch(body, /: "premium";/);
});

// === Older subscription events vs a newer subscription ===
// Scenario: the customer's first Stripe subscription (sub_OLD) ended and
// they bought again; their one subscriptions row now holds sub_NEW, same
// Stripe customer. Each handler's row filter is read from the route and
// applied to that row with a sub_OLD event: it must not match.

const newerRow = { stripe_customer_id: "cus_1", stripe_subscription_id: "sub_NEW" };
const olderEvent = { customerId: "cus_1", subscriptionId: "sub_OLD" };
const currentEvent = { customerId: "cus_1", subscriptionId: "sub_NEW" };

// The column and the event value every write in a handler filters on.
function writeFilters(name, subscriptionExpr) {
  const body = fnBody(name);
  const filters = [...body.matchAll(/\.update\([\s\S]*?\}\)\s*\.eq\("([a-z_]+)", ([a-zA-Z.]+)\)/g)].map((m) => ({
    column: m[1],
    usesEventSubscription: m[2] === subscriptionExpr,
  }));
  assert.ok(filters.length > 0, `${name}: no update found`);
  return filters;
}

function matches(filter, row, event) {
  if (filter.column === "stripe_subscription_id" && filter.usesEventSubscription) {
    return row.stripe_subscription_id === event.subscriptionId;
  }
  if (filter.column === "stripe_customer_id") return row.stripe_customer_id === event.customerId;
  throw new Error(`unexpected filter ${filter.column}`);
}

for (const [name, expr] of [
  ["handleSubscriptionDeleted", "subscription.id"],
  ["handleInvoicePaymentFailed", "subscriptionId"],
]) {
  test(`${name}: an event from an older subscription cannot change the newer subscription`, () => {
    for (const filter of writeFilters(name, expr)) {
      assert.equal(matches(filter, newerRow, olderEvent), false, `${name} would update the newer row`);
      assert.equal(matches(filter, newerRow, currentEvent), true, `${name} no longer updates its own row`);
    }
  });
}

test("invoice handlers take the subscription id from the invoice and stop when there is none", () => {
  assert.match(route, /function invoiceSubscriptionId\(invoice: Stripe\.Invoice\): string \| null \{\s*return typeof invoice\.parent\?\.subscription_details\?\.subscription === "string"/);
  for (const name of ["handleInvoicePaymentSucceeded", "handleInvoicePaymentFailed"]) {
    assert.match(fnBody(name), /const subscriptionId = invoiceSubscriptionId\(invoice\);\s*if \(!subscriptionId\) \{?[\s\S]*?return;/, name);
  }
  // payment_succeeded no longer writes rows itself: the database function
  // (stripe_apply_renewal) finds the row by this invoice's own subscription
  // id, so an older subscription's invoice can't change a newer row.
  const body = fnBody("handleInvoicePaymentSucceeded");
  assert.match(body, /applyInDatabase\("stripe_apply_renewal", \{[\s\S]*?p_stripe_subscription_id: subscriptionId,/);
  assert.doesNotMatch(body, /\.from\("subscriptions"\)|\.from\("payment_history"\)/);
});

test("no Stripe webhook write matches rows by customer id any more", () => {
  for (const name of ["handleSubscriptionUpdated", "handleSubscriptionDeleted", "handleInvoicePaymentSucceeded", "handleInvoicePaymentFailed"]) {
    assert.doesNotMatch(fnBody(name), /\.eq\("stripe_customer_id"/, name);
  }
});

test("update handler only touches the row of this subscription, never a PayPal row", () => {
  const body = fnBody("handleSubscriptionUpdated");
  assert.match(body, /\.eq\("stripe_subscription_id", subscription\.id\)\s*\.or\(NOT_A_PAYPAL_ROW\)/);
  assert.match(body, /\.update\(\{[\s\S]*?\}\)\s*\.eq\("id", row\.id\);/);
});

// === Late or duplicate invoice.payment_succeeded ===

test("a paid invoice never brings back a row already cancelled for this subscription", () => {
  for (const [stripeStatus, cap] of [["active", false], ["active", true], ["trialing", false], ["canceled", false]]) {
    assert.equal(accessAfterInvoicePaid("cancelled", stripeStatus, cap), null, `${stripeStatus}/${cap}`);
  }
});

test("a paid invoice grants nothing once Stripe reports the subscription as ended or unpaid", () => {
  for (const status of ["canceled", "unpaid", "incomplete_expired", "past_due", "incomplete", "paused", null]) {
    for (const row of ["premium", "renewing", "past_due"]) {
      assert.equal(accessAfterInvoicePaid(row, status, false), null, `${row} / ${status}`);
    }
  }
});

test("a paid invoice on a live subscription keeps or restores Premium, respecting cancel at period end", () => {
  assert.equal(accessAfterInvoicePaid("premium", "active", false), "premium");
  assert.equal(accessAfterInvoicePaid("past_due", "active", false), "premium"); // recovered after a failed attempt
  assert.equal(accessAfterInvoicePaid("renewing", "active", true), "renewing"); // no longer flipped back to premium
});

// === Redelivered checkout.session.completed ===

const SUB_A = "sub_A";
const FUTURE = new Date(Date.now() + 10 * 86400000).toISOString();
const PAST = new Date(Date.now() - 10 * 86400000).toISOString();

test("checkout: a first purchase or a new purchase after a lapse activates Premium", () => {
  assert.deepEqual(checkoutActivation(null, SUB_A, "active", false), { activate: "premium" });
  for (const row of [
    { status: "cancelled", stripe_subscription_id: "sub_OLD", payment_provider: "stripe", expires_at: FUTURE },
    { status: "premium", stripe_subscription_id: "sub_OLD", payment_provider: "stripe", expires_at: PAST },
    { status: "expired", stripe_subscription_id: null, payment_provider: "paypal", expires_at: PAST },
    { status: "free", stripe_subscription_id: null, payment_provider: null, expires_at: null },
  ]) {
    assert.deepEqual(checkoutActivation(row, SUB_A, "active", false), { activate: "premium" }, JSON.stringify(row));
  }
});

test("checkout: a redelivery after the subscription ended at Stripe activates nothing", () => {
  for (const status of ["canceled", "unpaid", "incomplete_expired", "past_due", "incomplete"]) {
    const result = checkoutActivation(null, SUB_A, status, false);
    assert.equal(result.activate, null, status);
    assert.equal(result.needsReview, false, status);
  }
});

test("checkout: a redelivery never restores a row already cancelled for the same subscription", () => {
  const row = { status: "cancelled", stripe_subscription_id: SUB_A, payment_provider: "stripe", expires_at: FUTURE };
  const result = checkoutActivation(row, SUB_A, "active", false);
  assert.equal(result.activate, null);
  assert.equal(result.needsReview, false);
});

test("checkout: a redelivery for the same live subscription is applied again (idempotent)", () => {
  const row = { status: "premium", stripe_subscription_id: SUB_A, payment_provider: "stripe", expires_at: FUTURE };
  assert.deepEqual(checkoutActivation(row, SUB_A, "active", false), { activate: "premium" });
  assert.deepEqual(checkoutActivation({ ...row, status: "renewing" }, SUB_A, "active", true), { activate: "renewing" });
});

test("checkout: a row live through another subscription is never overwritten, and is flagged for review", () => {
  for (const row of [
    { status: "premium", stripe_subscription_id: "sub_OTHER", payment_provider: "stripe", expires_at: FUTURE },
    { status: "renewing", stripe_subscription_id: "sub_OTHER", payment_provider: "stripe", expires_at: null },
    { status: "past_due", stripe_subscription_id: "sub_OTHER", payment_provider: "stripe", expires_at: PAST },
    { status: "premium", stripe_subscription_id: null, payment_provider: "paypal", expires_at: FUTURE },
  ]) {
    const result = checkoutActivation(row, SUB_A, "active", false);
    assert.equal(result.activate, null, JSON.stringify(row));
    assert.equal(result.needsReview, true, JSON.stringify(row));
  }
});

// === invoice.payment_failed ===

test("payment failed moves only live rows to past_due, never a cancelled one", () => {
  assert.deepEqual([...PAST_DUE_FROM_STATUSES], ["premium", "renewing"]);
  for (const status of ["cancelled", "expired", "free", "pending"]) {
    assert.equal(PAST_DUE_FROM_STATUSES.includes(status), false, status);
  }
});

// Replays row status through the webhook rules for mixed event sequences.
function replayAll(start, events) {
  let status = start;
  for (const e of events) {
    if (e.type === "deleted") status = "cancelled";
    else if (e.type === "failed") status = PAST_DUE_FROM_STATUSES.includes(status) ? "past_due" : status;
    else if (e.type === "paid") status = accessAfterInvoicePaid(status, e.stripe, false) ?? status;
    else if (e.type === "updated") {
      const next = mapStripeSubscriptionStatus(e.stripe, false);
      if (next && shouldApplySubscriptionUpdate(status, next)) status = next;
    }
  }
  return status;
}

test("no late event sequence after deletion restores Premium", () => {
  const sequences = [
    [{ type: "deleted" }, { type: "paid", stripe: "active" }],
    [{ type: "deleted" }, { type: "failed" }, { type: "updated", stripe: "active" }],
    [{ type: "deleted" }, { type: "failed" }, { type: "paid", stripe: "active" }],
    [{ type: "deleted" }, { type: "paid", stripe: "active" }, { type: "paid", stripe: "active" }],
  ];
  for (const seq of sequences) assert.equal(replayAll("premium", seq), "cancelled", JSON.stringify(seq));
});

test("the normal failed-then-recovered renewal still works", () => {
  assert.equal(replayAll("premium", [{ type: "failed" }, { type: "paid", stripe: "active" }]), "premium");
  assert.equal(replayAll("premium", [{ type: "failed" }, { type: "updated", stripe: "active" }]), "premium");
});

// === Second Stripe subscription ===

test("checkout conflicts: live Stripe, retrying Stripe and live PayPal rows are blocked", () => {
  const stripeRow = { payment_provider: "stripe", stripe_subscription_id: "sub_1" };
  assert.equal(stripeCheckoutConflict({ ...stripeRow, status: "premium", expires_at: FUTURE }), "active_stripe");
  assert.equal(stripeCheckoutConflict({ ...stripeRow, status: "renewing", expires_at: FUTURE }), "active_stripe");
  assert.equal(stripeCheckoutConflict({ ...stripeRow, status: "premium", expires_at: null }), "active_stripe");
  assert.equal(stripeCheckoutConflict({ ...stripeRow, status: "past_due", expires_at: PAST }), "unpaid_stripe_renewal");
  // A Paystack-recorded row that carries a Stripe subscription id is a Stripe subscription too.
  assert.equal(stripeCheckoutConflict({ payment_provider: "paystack", stripe_subscription_id: "sub_1", status: "premium", expires_at: FUTURE }), "active_stripe");
  assert.equal(stripeCheckoutConflict({ payment_provider: "paypal", stripe_subscription_id: null, status: "premium", expires_at: FUTURE }), "active_paypal");
});

test("checkout conflicts: no row, lapsed, cancelled or provider-less rows may subscribe", () => {
  const stripeRow = { payment_provider: "stripe", stripe_subscription_id: "sub_1" };
  assert.equal(stripeCheckoutConflict(null), null);
  assert.equal(stripeCheckoutConflict({ ...stripeRow, status: "cancelled", expires_at: FUTURE }), null);
  assert.equal(stripeCheckoutConflict({ ...stripeRow, status: "premium", expires_at: PAST }), null);
  assert.equal(stripeCheckoutConflict({ ...stripeRow, status: "renewing", expires_at: PAST }), null);
  assert.equal(stripeCheckoutConflict({ ...stripeRow, status: "expired", expires_at: PAST }), null);
  assert.equal(stripeCheckoutConflict({ payment_provider: "paypal", status: "past_due", expires_at: PAST }), null);
  assert.equal(stripeCheckoutConflict({ payment_provider: null, stripe_subscription_id: null, status: "premium", expires_at: FUTURE }), null);
});

// === Payment history amounts and dates ===

test("Stripe amounts convert from minor units by the invoice's own currency", () => {
  assert.equal(stripeAmountToMajor(2000, "usd"), 20);
  assert.equal(stripeAmountToMajor(5400, "USD"), 54);
  assert.equal(stripeAmountToMajor(2500000, "ngn"), 25000);
  assert.equal(stripeAmountToMajor(1350, "gbp"), 13.5);
  assert.equal(stripeAmountToMajor(2500, "jpy"), 2500);
  assert.equal(stripeAmountToMajor(2500, "JPY"), 2500);
  assert.equal(stripeAmountToMajor(0, "usd"), 0);
});

test("payment date is when Stripe says the invoice was paid, with a fallback", () => {
  const fallback = new Date("2026-12-02T00:00:00.000Z");
  assert.equal(invoicePaidAtIso(1764547200, fallback), "2025-12-01T00:00:00.000Z");
  for (const missing of [null, undefined, 0]) {
    assert.equal(invoicePaidAtIso(missing, fallback), fallback.toISOString(), String(missing));
  }
});

test("payment_failed only updates live rows, and the update write refuses cancelled rows", () => {
  assert.match(fnBody("handleInvoicePaymentFailed"), /\.or\(NOT_A_PAYPAL_ROW\)\s*\.in\("status", \[\.\.\.PAST_DUE_FROM_STATUSES\]\);/);
  assert.match(fnBody("handleSubscriptionUpdated"), /if \(status !== "cancelled"\) update = update\.neq\("status", "cancelled"\);/);
});

// === Step 4: revocation follow-up ===

test("the Stripe subscription is cancelled after any revoked outcome, including a redelivery of one", () => {
  for (const outcome of ["refund_full_access_revoked", "dispute_lost_access_revoked", "already_revoked", "revoked_not_restored"]) {
    assert.equal(mustCancelAtStripe({ outcome }), true, outcome);
    assert.equal(mustCancelAtStripe({ outcome: "duplicate_event", previous_outcome: outcome }), true, `redelivered ${outcome}`);
  }
  for (const outcome of [
    "access_granted", "payment_recorded_access_unchanged", "cancelled_not_restored", "invoice_refunded_not_restored",
    "not_linked", "provider_mismatch", "refund_partial_access_retained", "refund_older_invoice_access_retained",
    "dispute_open_access_retained", "dispute_won_access_retained", "dispute_closed_access_retained",
    "stale_event_ignored", "needs_review",
  ]) {
    assert.equal(mustCancelAtStripe({ outcome }), false, outcome);
    assert.equal(mustCancelAtStripe({ outcome: "duplicate_event", previous_outcome: outcome }), false, `redelivered ${outcome}`);
  }
  assert.equal(mustCancelAtStripe({ outcome: "duplicate_event" }), false);
  assert.equal(mustCancelAtStripe(null), false);
});

test("only an ended Stripe subscription needs no cancellation", () => {
  for (const s of ["canceled", "incomplete_expired"]) assert.equal(isStripeSubscriptionEnded(s), true, s);
  for (const s of ["active", "trialing", "past_due", "unpaid", "incomplete", "paused", null, undefined]) {
    assert.equal(isStripeSubscriptionEnded(s), false, String(s));
  }
});

test("Stripe event time converts from unix seconds", () => {
  assert.equal(eventCreatedIso(1764633600), "2025-12-02T00:00:00.000Z");
});

test("every outcome the database can return is one the route knows", () => {
  const migration = readFileSync("supabase/migrations/058_stripe_payment_safety.sql", "utf8");
  const listed = migration.match(/stripe_webhook_events_outcome_check CHECK \(outcome IN \(([\s\S]*?)\)\)/)[1];
  const outcomes = [...listed.matchAll(/'([a-z_]+)'/g)].map((m) => m[1]);
  assert.ok(outcomes.length >= 17);
  const revoked = outcomes.filter((o) => mustCancelAtStripe({ outcome: o }));
  assert.deepEqual(revoked.sort(), ["already_revoked", "dispute_lost_access_revoked", "refund_full_access_revoked", "revoked_not_restored"]);
});

// === New-sale price and session totals (USD 54 / year, no tax added) ===

const EXPECTED_PRICE = { priceId: "price_54", amountMinor: 5400, currency: "USD" };
const price54 = (over = {}) => ({
  id: "price_54", active: true, type: "recurring", currency: "usd", unit_amount: 5400, billing_scheme: "per_unit",
  tax_behavior: "inclusive", recurring: { interval: "year", interval_count: 1, usage_type: "licensed", trial_period_days: null },
  product: { active: true }, ...over,
});

test("price tax behaviour: inclusive and unspecified are accepted (no tax is calculated at checkout)", () => {
  assert.deepEqual(checkNewSalePriceDetails(price54({ tax_behavior: "inclusive" }), EXPECTED_PRICE), { ok: true });
  assert.deepEqual(checkNewSalePriceDetails(price54({ tax_behavior: "unspecified" }), EXPECTED_PRICE), { ok: true });
});

test("price tax behaviour: exclusive, null, missing or anything else is refused", () => {
  for (const [label, over] of [["exclusive", { tax_behavior: "exclusive" }], ["null", { tax_behavior: null }], ["missing", { tax_behavior: undefined }], ["unknown value", { tax_behavior: "INCLUSIVE" }]]) {
    const check = checkNewSalePriceDetails(price54(over), EXPECTED_PRICE);
    assert.equal(check.ok, false, label);
    assert.match(check.reason, /tax behavior is .*expected inclusive or unspecified/, label);
  }
});

test("an unspecified-tax price must still pass every other check", () => {
  for (const over of [
    { unit_amount: 6000 }, { currency: "jpy" }, { active: false }, { recurring: { interval: "month", interval_count: 1 } },
    { recurring: { interval: "year", interval_count: 2 } }, { recurring: { interval: "year", interval_count: 1, trial_period_days: 7 } },
    { type: "one_time", recurring: null }, { product: { active: false } }, { id: "price_other" },
  ]) {
    assert.equal(checkNewSalePriceDetails(price54({ tax_behavior: "unspecified", ...over }), EXPECTED_PRICE).ok, false, JSON.stringify(over));
  }
});

test("session totals: exactly 5400 USD with tax reported as 0 is the only accepted session", () => {
  const ok = { amount_total: 5400, currency: "usd", total_details: { amount_tax: 0 } };
  const expected = { amountMinor: 5400, currency: "USD" };
  assert.deepEqual(checkNewSaleSessionTotals(ok, expected), { ok: true });
  for (const [label, session, reason] of [
    ["more than 54", { ...ok, amount_total: 5940 }, /total is 5940/],
    ["less than 54", { ...ok, amount_total: 100 }, /total is 100/],
    ["total missing", { ...ok, amount_total: null }, /total is missing/],
    ["other currency", { ...ok, currency: "eur" }, /currency is eur/],
    ["tax added", { ...ok, total_details: { amount_tax: 540 } }, /tax is 540/],
    ["tax not reported", { ...ok, total_details: null }, /tax is missing/],
    ["no session", null, /no session/],
  ]) {
    const check = checkNewSaleSessionTotals(session, expected);
    assert.equal(check.ok, false, label);
    assert.match(check.reason, reason, label);
  }
});
