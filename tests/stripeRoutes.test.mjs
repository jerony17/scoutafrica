// Stripe checkout and webhook, run against the real route handlers with
// in-memory stand-ins (tests/helpers/routeHarness.mjs) and a Stripe client
// stand-in registered below. Covers the Step 1 safety rules: late or
// redelivered events never restore Premium, payment_failed never reopens a
// cancelled row, a second live Stripe subscription can't be bought, and
// payment_history records the invoice's own amount, currency and paid date.
// Nothing reaches Stripe or a database.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { resetState, captureLogs } from "./helpers/routeHarness.mjs";
import Stripe from "stripe";
import { readFileSync } from "node:fs";

// Registered after the harness, so it is asked first: the routes' relative
// import of app/lib/stripe resolves to this stand-in (the real module needs
// STRIPE_SECRET_KEY and would call Stripe). Every other import falls through.
const STRIPE_STUB = `data:text/javascript,${encodeURIComponent(`
  const state = () => globalThis.__routeTest;
  export const stripe = {
    // Signature tests plug in the real Stripe SDK verifier (state().verifySignature).
    webhooks: { constructEvent: (...args) => (state().verifySignature ? state().verifySignature(...args) : state().stripeEvent) },
    subscriptions: {
      retrieve: async (id) => { state().calls.push({ stripe: "subscriptions.retrieve", id }); return state().stripeSubscription(id); },
      cancel: async (id, params, options) => { state().calls.push({ stripe: "subscriptions.cancel", id, options }); return (state().cancelSubscription ?? (() => ({ id, status: "canceled" })))(id); },
    },
    charges: {
      retrieve: async (id) => { state().calls.push({ stripe: "charges.retrieve", id }); return state().stripeCharge(id); },
    },
    invoicePayments: {
      list: async (params) => { state().calls.push({ stripe: "invoicePayments.list", params }); return { data: state().invoicePayments(params.payment.payment_intent) }; },
    },
    invoices: {
      retrieve: async (id) => { state().calls.push({ stripe: "invoices.retrieve", id }); return state().stripeInvoice(id); },
    },
    checkout: {
      sessions: {
        // What Stripe returns for the USD 54 plan; state().checkoutSession overrides it.
        create: async (params) => {
          state().calls.push({ stripe: "checkout.sessions.create", params });
          const session = { id: "cs_NEW", url: "https://checkout.stripe.test/session", amount_total: 5400, currency: "usd", total_details: { amount_tax: 0 } };
          return state().checkoutSession ? state().checkoutSession(session) : session;
        },
        expire: async (id) => {
          state().calls.push({ stripe: "checkout.sessions.expire", id });
          if (state().expireFails) throw new Error("SIMULATED expire failure");
          return { id, status: "expired" };
        },
      },
    },
    prices: {
      retrieve: async (id, params) => { state().calls.push({ stripe: "prices.retrieve", id, params }); return state().stripePrice(id); },
    },
  };`)}`;

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith(".") && specifier.split("/").pop() === "stripe" && context.parentURL?.includes("/app/api/stripe/")) {
      return { url: STRIPE_STUB, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});

process.env.STRIPE_WEBHOOK_SECRET = "whsec_test_placeholder";
process.env.NEXT_PUBLIC_SITE_URL = "https://site.test";
// A Sandbox deployment with card checkout on (lib/stripeMode.ts). The key is
// a placeholder: the Stripe client is the stand-in above, nothing is sent.
process.env.STRIPE_SECRET_KEY = "sk_test_unit_placeholder_never_sent";
process.env.NEXT_PUBLIC_STRIPE_ENABLED = "true";
delete process.env.VERCEL_ENV;
const PRICE_54 = "price_NEW_SALE_54";
process.env.STRIPE_PRICE_ID_ANNUAL_54 = PRICE_54;

const route = (p) => import(new URL(`../app/api/${p}/route.ts`, import.meta.url).href);
const { POST: webhook } = await route("stripe/webhook");
const { POST: checkout } = await route("stripe/create-checkout-session");
const { clearNewSalePriceCache } = await import(new URL("../app/lib/stripeNewSalePrice.ts", import.meta.url).href);

// The USD 54 / year, tax-inclusive Stripe Price, as Stripe returns it.
const price54 = (over = {}) => ({
  id: PRICE_54, object: "price", active: true, type: "recurring", currency: "usd", unit_amount: 5400,
  billing_scheme: "per_unit", tax_behavior: "inclusive",
  recurring: { interval: "year", interval_count: 1, usage_type: "licensed", trial_period_days: null },
  product: { id: "prod_PREMIUM", active: true },
  ...over,
});

const USER = { id: "00000000-0000-4000-8000-000000000002", email: "stripe-test@example.test" };
const SUB = "sub_TEST1";
const FUTURE = () => new Date(Date.now() + 10 * 86400000).toISOString();
const PAST = () => new Date(Date.now() - 10 * 86400000).toISOString();
const PAID_AT = 1764547200; // 2025-12-01T00:00:00Z

const stripeSubscription = (status, over = {}) => ({
  id: SUB,
  status,
  cancel_at_period_end: false,
  items: { data: [{ current_period_end: Math.floor(Date.now() / 1000) + 30 * 86400, price: { id: "price_TEST", recurring: { interval: "month" } } }] },
  ...over,
});

const invoice = (over = {}) => ({
  id: "in_TEST1",
  customer: "cus_TEST",
  currency: "usd",
  amount_paid: 2000,
  status_transitions: { paid_at: PAID_AT },
  parent: { subscription_details: { subscription: SUB } },
  ...over,
});

const session = (over = {}) => ({
  id: "cs_TEST1",
  client_reference_id: USER.id,
  customer: "cus_TEST",
  subscription: SUB,
  payment_status: "paid",
  invoice: "in_TEST1",
  amount_total: 2000,
  currency: "usd",
  metadata: { currency: "USD", amount: "20", billing_cycle: "monthly" },
  ...over,
});

// --- database stand-in helpers (same shape as tests/paypalRoutes.test.mjs) ---
const opKind = (op) => (op.steps.some((s) => s[0] === "upsert") ? "upsert" : op.steps.some((s) => s[0] === "update") ? "update" : "select");
const db = (handlers) => (op) => {
  const key = `${op.table}:${opKind(op)}`;
  if (!handlers[key]) throw new Error(`unexpected database ${key}`);
  return handlers[key](op);
};
const writes = (state) => state.calls.filter((c) => c.table && opKind(c) !== "select");
const stripeCalls = (state) => state.calls.filter((c) => c.stripe).map((c) => c.stripe);
const step = (op, name) => op.steps.find((s) => s[0] === name);
const ok = (data = null) => ({ data, error: null });

let state;
beforeEach(() => {
  state = resetState({ user: USER, stripeSubscription: () => stripeSubscription("active"), stripePrice: () => price54() });
  clearNewSalePriceCache();
});

const EVENT_CREATED = 1764633600; // 2025-12-02T00:00:00Z
// Sandbox events (livemode: false), matching the test key above.
const deliver = (type, object, id = `evt_${type.replaceAll(".", "_")}`, livemode = false) => {
  state.stripeEvent = { id, type, created: EVENT_CREATED, livemode, data: { object } };
  return webhook({ text: async () => "{}", headers: { get: (h) => (h === "stripe-signature" ? "t=1,v1=test" : null) } });
};

// Silences the expected console.warn lines while fn runs.
async function quietly(fn) {
  const { warn } = console;
  const warnings = [];
  console.warn = (...a) => warnings.push(a.map(String).join(" "));
  try {
    const { value, logs } = await captureLogs(fn);
    return { res: value, logs, warnings };
  } finally {
    console.warn = warn;
  }
}

// === database functions (migration 058) =====================================
// The access decision for renewals, refunds and disputes is made by the
// database functions (tested on the TEST project: supabase/tests/058_*.sql
// and 058_concurrency.mjs). These tests check what the route sends them and
// what it does with each outcome.

const rpcCalls = () => state.calls.filter((c) => c.rpc && c.rpc.startsWith("stripe_apply_"));
const applied = (outcome, extra = {}) => {
  state.rpc = () => ({ data: { outcome, needs_review: false, ...extra }, error: null });
};
const EVENT_TIME = "2025-12-02T00:00:00.000Z";

// === invoice.payment_succeeded =============================================

test("a renewal goes to stripe_apply_renewal with the event id, Stripe's current plan, and the invoice's own amount and paid date", async () => {
  applied("access_granted");
  const res = await deliver("invoice.payment_succeeded", invoice({ amount_paid: 5400, currency: "usd" }));
  assert.equal(res.status, 200);
  const [call] = rpcCalls();
  assert.equal(call.rpc, "stripe_apply_renewal");
  const periodEnd = new Date(stripeSubscription("active").items.data[0].current_period_end * 1000).toISOString();
  assert.deepEqual(call.args, {
    p_event_id: "evt_invoice_payment_succeeded", p_event_type: "invoice.payment_succeeded", p_event_created: EVENT_TIME,
    p_stripe_subscription_id: SUB, p_invoice_id: "in_TEST1", p_grant_status: "premium",
    p_plan: "premium_monthly", p_billing_cycle: "monthly", p_period_end: periodEnd,
    p_amount: 54, p_currency: "usd", p_paid_at: "2025-12-01T00:00:00.000Z",
  });
  assert.deepEqual(writes(state), [], "no direct table writes - the function does them");
  assert.deepEqual(stripeCalls(state), ["subscriptions.retrieve"]);
});

test("a renewal while Stripe reports the subscription ended asks for no access (payment recorded only)", async () => {
  for (const status of ["canceled", "unpaid", "past_due", "incomplete_expired", "paused"]) {
    state = resetState({ user: USER, stripeSubscription: () => stripeSubscription(status) });
    applied("payment_recorded_access_unchanged");
    const { res, warnings } = await quietly(() => deliver("invoice.payment_succeeded", invoice()));
    assert.equal(res.status, 200, status);
    assert.equal(rpcCalls()[0].args.p_grant_status, null, status);
    assert.ok(warnings.some((w) => /access NOT changed/.test(w)), status);
  }
});

test("a renewal of a subscription set to cancel at period end asks for 'renewing'", async () => {
  state.stripeSubscription = () => stripeSubscription("active", { cancel_at_period_end: true });
  applied("access_granted");
  await deliver("invoice.payment_succeeded", invoice());
  assert.equal(rpcCalls()[0].args.p_grant_status, "renewing");
});

test("zero-decimal invoice currencies are not divided by 100", async () => {
  applied("access_granted");
  await deliver("invoice.payment_succeeded", invoice({ amount_paid: 2500, currency: "jpy" }));
  assert.equal(rpcCalls()[0].args.p_amount, 2500);
  assert.equal(rpcCalls()[0].args.p_currency, "jpy");
});

test("a database error is retried (500) and never cancels anything at Stripe", async () => {
  state.rpc = () => ({ data: null, error: { code: "57014", message: "timeout" } });
  const { res } = await quietly(() => deliver("invoice.payment_succeeded", invoice()));
  assert.equal(res.status, 500);
  assert.deepEqual(stripeCalls(state), ["subscriptions.retrieve"]);
});

test("an invoice with no subscription never reaches the database", async () => {
  const { res } = await quietly(() => deliver("invoice.payment_succeeded", invoice({ parent: null })));
  assert.equal(res.status, 200);
  assert.deepEqual(rpcCalls(), []);
});

test("an invoice for a subscription not linked to any user changes nothing", async () => {
  applied("not_linked");
  const { res, warnings } = await quietly(() => deliver("invoice.payment_succeeded", invoice()));
  assert.equal(res.status, 200);
  assert.ok(warnings.some((w) => /not linked to a user/.test(w)));
  assert.deepEqual(stripeCalls(state), ["subscriptions.retrieve"]);
});

test("a case the database flags for review is logged as NEEDS REVIEW (e.g. the row is now PayPal)", async () => {
  applied("provider_mismatch", { needs_review: true });
  const { res, logs } = await quietly(() => deliver("invoice.payment_succeeded", invoice()));
  assert.equal(res.status, 200);
  assert.ok(logs.some(([kind, line]) => kind === "error" && /NEEDS REVIEW/.test(line) && /provider_mismatch/.test(line)));
  assert.equal(stripeCalls(state).includes("subscriptions.cancel"), false);
});

test("a late renewal after revocation is not restored, and the Stripe subscription is cancelled", async () => {
  applied("revoked_not_restored", { needs_review: true });
  const { res, logs } = await quietly(() => deliver("invoice.payment_succeeded", invoice()));
  assert.equal(res.status, 200);
  assert.deepEqual(stripeCalls(state), ["subscriptions.retrieve", "subscriptions.retrieve", "subscriptions.cancel"]);
  assert.ok(logs.some(([kind, line]) => kind === "error" && /revoked_not_restored/.test(line) && /NEEDS REVIEW/.test(line)));
});

test("a duplicate renewal event changes nothing further", async () => {
  applied("duplicate_event", { previous_outcome: "access_granted" });
  const res = await deliver("invoice.payment_succeeded", invoice());
  assert.equal(res.status, 200);
  assert.equal(stripeCalls(state).includes("subscriptions.cancel"), false);
});

// === charge.refunded ========================================================

const PI = "pi_TEST1";
const charge = (over = {}) => ({ id: "ch_TEST1", payment_intent: PI, currency: "usd", amount: 5400, amount_captured: 5400, amount_refunded: 5400, created: PAID_AT, ...over });
// Stripe stand-in for the charge -> invoice -> subscription chain.
const chain = ({ currentCharge = charge(), invoiceFor = { [PI]: "in_TEST1" }, theInvoice = invoice({ amount_paid: 5400 }) } = {}) => {
  state.stripeCharge = () => currentCharge;
  state.invoicePayments = (pi) => (invoiceFor[pi] ? [{ invoice: invoiceFor[pi] }] : []);
  state.stripeInvoice = () => theInvoice;
};

test("a full refund goes to stripe_apply_payment_adjustment with the charge's current amounts, then cancels at Stripe", async () => {
  chain();
  applied("refund_full_access_revoked", { revoked: true });
  const res = await deliver("charge.refunded", charge());
  assert.equal(res.status, 200);
  const [call] = rpcCalls();
  assert.equal(call.rpc, "stripe_apply_payment_adjustment");
  assert.deepEqual(call.args, {
    p_event_id: "evt_charge_refunded", p_event_type: "charge.refunded", p_event_created: EVENT_TIME, p_adjustment: "refund",
    p_stripe_subscription_id: SUB, p_invoice_id: "in_TEST1", p_charge_id: "ch_TEST1", p_currency: "usd",
    p_invoice_amount: 54, p_invoice_paid_at: "2025-12-01T00:00:00.000Z",
    p_invoice_amount_paid_minor: 5400, p_amount_refunded_minor: 5400,
  });
  assert.deepEqual(stripeCalls(state), ["charges.retrieve", "invoicePayments.list", "invoices.retrieve", "subscriptions.retrieve", "subscriptions.cancel"]);
  assert.equal(state.calls.find((c) => c.stripe === "subscriptions.cancel").options, undefined, "no fixed idempotency key (a stored error would block retries)");
});

test("refund amounts come from the charge as it is NOW, so out-of-order refund events are judged correctly", async () => {
  chain({ currentCharge: charge({ amount_refunded: 5400 }) });
  applied("refund_full_access_revoked", { revoked: true });
  await deliver("charge.refunded", charge({ amount_refunded: 1000 })); // stale snapshot in the event
  assert.equal(rpcCalls()[0].args.p_amount_refunded_minor, 5400);
});

test("a partial refund, or a refund of an older invoice, keeps Premium and cancels nothing", async () => {
  for (const outcome of ["refund_partial_access_retained", "refund_older_invoice_access_retained"]) {
    state = resetState({ user: USER, stripeSubscription: () => stripeSubscription("active") });
    chain({ currentCharge: charge({ amount_refunded: 1000 }) });
    applied(outcome);
    const res = await deliver("charge.refunded", charge({ amount_refunded: 1000 }));
    assert.equal(res.status, 200, outcome);
    assert.equal(stripeCalls(state).some((c) => c.startsWith("subscriptions.")), false, outcome);
  }
});

test("a refund of a payment that is not a subscription invoice changes nothing", async () => {
  for (const currentCharge of [charge({ payment_intent: null }), charge({ payment_intent: "pi_OTHER" })]) {
    state = resetState({ user: USER, stripeSubscription: () => stripeSubscription("active") });
    chain({ currentCharge });
    const { res } = await quietly(() => deliver("charge.refunded", charge()));
    assert.equal(res.status, 200);
    assert.deepEqual(rpcCalls(), []);
  }
});

test("a refund arriving again after revocation (already_revoked) checks the subscription is cancelled", async () => {
  chain();
  applied("already_revoked");
  state.stripeSubscription = () => stripeSubscription("canceled");
  const res = await deliver("charge.refunded", charge());
  assert.equal(res.status, 200);
  assert.ok(stripeCalls(state).includes("subscriptions.retrieve"));
  assert.equal(stripeCalls(state).includes("subscriptions.cancel"), false, "already cancelled at Stripe - nothing to do");
});

// === charge.dispute.* =======================================================

const dispute = (status, over = {}) => ({ id: "dp_TEST1", charge: "ch_TEST1", payment_intent: PI, amount: 5400, currency: "usd", reason: "fraudulent", status, ...over });

test("a dispute goes to stripe_apply_payment_adjustment with its status and Stripe's event time (for ordering)", async () => {
  chain();
  applied("dispute_open_access_retained");
  const res = await deliver("charge.dispute.created", dispute("needs_response"));
  assert.equal(res.status, 200);
  assert.deepEqual(rpcCalls()[0].args, {
    p_event_id: "evt_charge_dispute_created", p_event_type: "charge.dispute.created", p_event_created: EVENT_TIME, p_adjustment: "dispute",
    p_stripe_subscription_id: SUB, p_invoice_id: "in_TEST1", p_charge_id: "ch_TEST1", p_currency: "usd",
    p_invoice_amount: 54, p_invoice_paid_at: "2025-12-01T00:00:00.000Z",
    p_dispute_id: "dp_TEST1", p_dispute_status: "needs_response", p_dispute_amount: 54, p_dispute_reason: "fraudulent",
  });
  assert.equal(stripeCalls(state).includes("subscriptions.cancel"), false, "open dispute: Premium kept");
});

test("dispute won or closed keeps Premium; lost revokes and cancels at Stripe", async () => {
  for (const [type, status, outcome, cancels] of [
    ["charge.dispute.closed", "won", "dispute_won_access_retained", false],
    ["charge.dispute.closed", "warning_closed", "dispute_closed_access_retained", false],
    ["charge.dispute.updated", "under_review", "dispute_open_access_retained", false],
    ["charge.dispute.updated", "under_review", "stale_event_ignored", false],
    ["charge.dispute.closed", "lost", "dispute_lost_access_revoked", true],
  ]) {
    state = resetState({ user: USER, stripeSubscription: () => stripeSubscription("active") });
    chain();
    applied(outcome, { revoked: cancels });
    const res = await deliver(type, dispute(status));
    assert.equal(res.status, 200, outcome);
    assert.equal(rpcCalls()[0].args.p_dispute_status, status);
    assert.equal(stripeCalls(state).includes("subscriptions.cancel"), cancels, outcome);
  }
});

test("a dispute without a payment intent finds it through the charge", async () => {
  chain();
  applied("dispute_open_access_retained");
  await deliver("charge.dispute.created", dispute("needs_response", { payment_intent: null }));
  assert.deepEqual(stripeCalls(state).slice(0, 3), ["charges.retrieve", "invoicePayments.list", "invoices.retrieve"]);
  assert.equal(rpcCalls().length, 1);
});

// === cancellation after revocation: retry behaviour ==========================

test("if Stripe cancellation fails after the revocation, the webhook answers 500; the redelivery retries it", async () => {
  chain();
  applied("refund_full_access_revoked", { revoked: true });
  state.cancelSubscription = () => { throw Object.assign(new Error("Stripe unavailable"), { type: "StripeAPIError" }); };
  const first = await captureLogs(() => deliver("charge.refunded", charge()));
  assert.equal(first.value.status, 500, "Stripe will redeliver");
  assert.ok(first.logs.some(([kind, line]) => kind === "error" && /could NOT be cancelled at Stripe/.test(line)));

  // Redelivery: the database already revoked (duplicate_event + first outcome); the cancel is retried and succeeds.
  state = resetState({ user: USER, stripeSubscription: () => stripeSubscription("active") });
  chain();
  applied("duplicate_event", { previous_outcome: "refund_full_access_revoked" });
  const second = await deliver("charge.refunded", charge());
  assert.equal(second.status, 200);
  assert.ok(stripeCalls(state).includes("subscriptions.cancel"), "cancellation retried");
});

test("a cancellation that loses a race (already cancelled meanwhile) counts as done", async () => {
  chain();
  applied("dispute_lost_access_revoked", { revoked: true });
  let retrievals = 0;
  state.stripeSubscription = () => stripeSubscription(++retrievals === 1 ? "active" : "canceled");
  state.cancelSubscription = () => { throw new Error("This subscription is already canceled"); };
  const res = await deliver("charge.dispute.closed", dispute("lost"));
  assert.equal(res.status, 200);
});

test("a revoked subscription Stripe can't find is flagged for review, not retried forever", async () => {
  chain();
  applied("refund_full_access_revoked", { revoked: true });
  state.stripeSubscription = () => { throw Object.assign(new Error("No such subscription"), { code: "resource_missing" }); };
  const { value: res, logs } = await captureLogs(() => deliver("charge.refunded", charge()));
  assert.equal(res.status, 200);
  assert.ok(logs.some(([kind, line]) => kind === "error" && /was not found at Stripe - NEEDS REVIEW/.test(line)));
});

// === invoice.payment_failed ===================================================

test("payment failed only moves a live row to past_due (a cancelled row is not matched)", async () => {
  state.result = db({ "subscriptions:update": () => ok() });
  const res = await deliver("invoice.payment_failed", invoice());
  assert.equal(res.status, 200);
  const update = writes(state)[0];
  assert.equal(step(update, "update")[1].status, "past_due");
  assert.deepEqual(step(update, "in"), ["in", "status", ["premium", "renewing"]]);
});

// === customer.subscription.updated ===========================================

test("a subscription update writes with a 'not cancelled' guard unless it is itself a cancellation", async () => {
  state.result = db({
    "subscriptions:select": () => ok({ id: 7, status: "premium", cancelled_at: null }),
    "subscriptions:update": () => ok(),
  });
  await deliver("customer.subscription.updated", stripeSubscription("active"));
  assert.deepEqual(step(writes(state)[0], "neq"), ["neq", "status", "cancelled"]);

  state = resetState({ user: USER });
  state.result = db({
    "subscriptions:select": () => ok({ id: 7, status: "premium", cancelled_at: null }),
    "subscriptions:update": () => ok(),
  });
  await deliver("customer.subscription.updated", stripeSubscription("canceled"));
  assert.equal(step(writes(state)[0], "neq"), undefined);
});

// === checkout.session.completed =============================================

test("checkout redelivered after the subscription ended at Stripe activates nothing", async () => {
  state.stripeSubscription = () => stripeSubscription("canceled");
  state.result = db({ "subscriptions:select": () => ok(null) });
  const { res } = await quietly(() => deliver("checkout.session.completed", session()));
  assert.equal(res.status, 200);
  assert.deepEqual(writes(state), []);
});

test("checkout redelivered after this subscription was cancelled on ScoutAfrica activates nothing", async () => {
  state.result = db({
    "subscriptions:select": () => ok({ status: "cancelled", stripe_subscription_id: SUB, payment_provider: "stripe", expires_at: FUTURE(), started_at: PAST() }),
  });
  const { res } = await quietly(() => deliver("checkout.session.completed", session()));
  assert.equal(res.status, 200);
  assert.deepEqual(writes(state), []);
});

test("checkout for a user live on ANOTHER Stripe subscription does not overwrite it and needs review", async () => {
  state.result = db({
    "subscriptions:select": () => ok({ status: "premium", stripe_subscription_id: "sub_OTHER", payment_provider: "stripe", expires_at: FUTURE(), started_at: PAST() }),
  });
  const { res, logs } = await quietly(() => deliver("checkout.session.completed", session()));
  assert.equal(res.status, 200);
  assert.deepEqual(writes(state), []);
  assert.ok(logs.some(([kind, line]) => kind === "error" && /NEEDS REVIEW/.test(line)));
});

test("a first checkout activates Premium and records what Stripe charged", async () => {
  state.result = db({
    "subscriptions:select": () => ok(null),
    "subscriptions:upsert": () => ok({ id: 9 }),
    "payment_history:upsert": () => ok(),
  });
  const res = await deliver("checkout.session.completed", session({ amount_total: 2000, currency: "usd" }));
  assert.equal(res.status, 200);
  const [sub, history] = writes(state);
  assert.equal(step(sub, "upsert")[1].status, "premium");
  assert.equal(step(sub, "upsert")[1].stripe_subscription_id, SUB);
  const row = step(history, "upsert")[1];
  assert.equal(row.amount, 20);
  assert.equal(row.currency, "USD");
  assert.equal(row.transaction_reference, "in_TEST1");
});

test("a redelivered checkout for the same live subscription keeps the original start date", async () => {
  const started = "2026-11-01T00:00:00.000Z";
  state.result = db({
    "subscriptions:select": () => ok({ status: "premium", stripe_subscription_id: SUB, payment_provider: "stripe", expires_at: FUTURE(), started_at: started }),
    "subscriptions:upsert": () => ok({ id: 9 }),
    "payment_history:upsert": () => ok(),
  });
  await deliver("checkout.session.completed", session());
  assert.equal(step(writes(state)[0], "upsert")[1].started_at, started);
});

test("a failed row lookup on checkout is retried (500) before any write", async () => {
  state.result = db({ "subscriptions:select": () => ({ data: null, error: { message: "timeout" } }) });
  const { res } = await quietly(() => deliver("checkout.session.completed", session()));
  assert.equal(res.status, 500);
  assert.deepEqual(writes(state), []);
});

// === create-checkout-session ===============================================

const checkoutWith = (body) => checkout({ json: async () => body, nextUrl: { origin: "https://site.test" } });
const startCheckout = () => checkoutWith({ cycle: "annual", currency: "USD" });
const notSuspended = () => ({ data: false, error: null });

for (const [name, row, message] of [
  ["live Stripe subscription", { status: "premium", expires_at: FUTURE(), payment_provider: "stripe", stripe_subscription_id: SUB }, /You already have an active Premium membership\. You can subscribe again after it ends\./],
  ["Stripe subscription set to cancel at period end", { status: "renewing", expires_at: FUTURE(), payment_provider: "stripe", stripe_subscription_id: SUB }, /You already have an active Premium membership\./],
  ["Stripe renewal still being retried", { status: "past_due", expires_at: PAST(), payment_provider: "stripe", stripe_subscription_id: SUB }, /unpaid renewal/],
  ["live PayPal subscription", { status: "premium", expires_at: FUTURE(), payment_provider: "paypal", stripe_subscription_id: null }, /^You already have an active Premium membership through PayPal\.$/],
]) {
  test(`checkout is refused (409) for a user with a ${name}, before reaching Stripe`, async () => {
    state.rpc = notSuspended;
    state.result = db({ "subscriptions:select": () => ok(row) });
    const res = await startCheckout();
    assert.equal(res.status, 409);
    assert.match(res.body.error, message);
    assert.deepEqual(stripeCalls(state), []);
  });
}

for (const [name, row] of [
  ["no subscription row", null],
  ["cancelled Stripe subscription", { status: "cancelled", expires_at: FUTURE(), payment_provider: "stripe", stripe_subscription_id: SUB }],
  ["lapsed Stripe subscription", { status: "premium", expires_at: PAST(), payment_provider: "stripe", stripe_subscription_id: SUB }],
]) {
  test(`checkout still starts for a user with a ${name}`, async () => {
    state.rpc = notSuspended;
    state.result = db({ "subscriptions:select": () => ok(row) });
    const res = await startCheckout();
    assert.equal(res.status, 200);
    assert.equal(res.body.url, "https://checkout.stripe.test/session");
    assert.deepEqual(stripeCalls(state), ["prices.retrieve", "checkout.sessions.create"]);
  });
}

test("checkout is not started (503) when the existing-subscription lookup fails", async () => {
  state.rpc = notSuspended;
  state.result = db({ "subscriptions:select": () => ({ data: null, error: { message: "timeout" } }) });
  const { value: res } = await captureLogs(() => startCheckout());
  assert.equal(res.status, 503);
  assert.deepEqual(stripeCalls(state), []);
});

// === legacy subscriptions (Step 2) =========================================
// Stripe renewals never read app/lib/pricing.ts: plan and cycle come from the
// subscription's own price at Stripe, and the amount from the invoice. So the
// new-sale price can't reprice or misread an existing subscription.

for (const [label, interval, amountPaid, currency, major, plan, cycle] of [
  ["monthly USD 16", "month", 1600, "usd", 16, "premium_monthly", "monthly"],
  ["monthly JPY 2500", "month", 2500, "jpy", 2500, "premium_monthly", "monthly"],
  ["annual USD 170", "year", 17000, "usd", 170, "premium_annual", "annual"],
]) {
  test(`an existing ${label} Stripe renewal is still recognised, at its own price, without rewriting the row's price`, async () => {
    state.stripeSubscription = () =>
      stripeSubscription("active", {
        items: { data: [{ current_period_end: Math.floor(Date.now() / 1000) + 30 * 86400, price: { id: "price_LEGACY", recurring: { interval } } }] },
      });
    applied("access_granted");
    const res = await deliver("invoice.payment_succeeded", invoice({ amount_paid: amountPaid, currency }));
    assert.equal(res.status, 200);

    // stripe_apply_renewal sets only status, plan, billing_cycle and expiry
    // (never amount, currency or started_at) and inserts the payment once,
    // never overwriting an existing record (supabase/tests/058_*.sql S1).
    const { args } = rpcCalls()[0];
    assert.equal(args.p_grant_status, "premium");
    assert.equal(args.p_plan, plan);
    assert.equal(args.p_billing_cycle, cycle);
    assert.equal(args.p_amount, major, "recorded at what Stripe charged, not the new-sale price");
    assert.equal(args.p_currency, currency);
    assert.deepEqual(writes(state), [], "no direct writes to the row's stored price");
  });
}

// === new-sale pricing (Step 6) ==============================================

test("checkout charges the configured USD 54/year price (checked at Stripe first), with automatic tax off", async () => {
  state.rpc = notSuspended;
  state.result = db({ "subscriptions:select": () => ok(null) });
  const res = await startCheckout();
  assert.equal(res.status, 200);
  const lookup = state.calls.find((c) => c.stripe === "prices.retrieve");
  assert.deepEqual([lookup.id, lookup.params], [PRICE_54, { expand: ["product"] }]);
  const params = state.calls.find((c) => c.stripe === "checkout.sessions.create").params;
  assert.deepEqual(params.line_items, [{ price: PRICE_54, quantity: 1 }]);
  assert.equal(params.mode, "subscription");
  assert.deepEqual(params.automatic_tax, { enabled: false });
  assert.deepEqual(params.payment_method_types, ["card"], "cards only");
  assert.deepEqual(params.payment_method_options, { card: { restrictions: { brands_blocked: ["american_express", "discover_global_network"] } } }, "Visa and Mastercard only");
  assert.deepEqual(params.metadata, { user_id: USER.id, billing_cycle: "annual", currency: "USD", amount: "54" });
  assert.deepEqual(params.subscription_data.metadata, params.metadata);
  assert.equal(params.client_reference_id, USER.id);
});

test("checkout with no cycle or currency sent sells the one plan (USD 54/year)", async () => {
  state.rpc = notSuspended;
  state.result = db({ "subscriptions:select": () => ok(null) });
  const res = await checkoutWith({});
  assert.equal(res.status, 200);
  const params = state.calls.find((c) => c.stripe === "checkout.sessions.create").params;
  assert.deepEqual(params.line_items, [{ price: PRICE_54, quantity: 1 }]);
});

// A wrong, missing or unreachable price closes card checkout (503) - it never
// falls back to another price or builds one, so no other amount is charged.
for (const [name, setup, reason] of [
  ["the price id is not configured", () => { delete process.env.STRIPE_PRICE_ID_ANNUAL_54; }, /not configured/],
  ["the configured id is a legacy monthly USD 16 price", () => { state.stripePrice = () => price54({ unit_amount: 1600, recurring: { interval: "month", interval_count: 1, usage_type: "licensed" } }); }, /every 1 month/],
  ["the configured id is the legacy annual USD 170 price", () => { state.stripePrice = () => price54({ unit_amount: 17000 }); }, /amount is 17000/],
  ["the price is in another currency", () => { state.stripePrice = () => price54({ currency: "jpy" }); }, /currency is jpy/],
  ["the price is archived", () => { state.stripePrice = () => price54({ active: false }); }, /not active/],
  ["the price's product is archived", () => { state.stripePrice = () => price54({ product: { id: "prod_PREMIUM", active: false } }); }, /product is not active/],
  ["the price adds tax on top", () => { state.stripePrice = () => price54({ tax_behavior: "exclusive" }); }, /tax behavior is exclusive/],
  ["the price has a trial", () => { state.stripePrice = () => price54({ recurring: { interval: "year", interval_count: 1, usage_type: "licensed", trial_period_days: 7 } }); }, /trial/],
  ["the price bills every 2 years", () => { state.stripePrice = () => price54({ recurring: { interval: "year", interval_count: 2, usage_type: "licensed" } }); }, /every 2 year/],
  ["the price is one-off, not recurring", () => { state.stripePrice = () => price54({ type: "one_time", recurring: null }); }, /expected recurring/],
  ["the price does not exist at Stripe", () => { state.stripePrice = () => { throw Object.assign(new Error("No such price"), { code: "resource_missing" }); }; }, /does not exist/],
  ["Stripe is unreachable", () => { state.stripePrice = () => { throw new Error("ECONNRESET"); }; }, /price check failed/],
]) {
  test(`checkout is closed (503) and no session is created when ${name}`, async () => {
    const saved = process.env.STRIPE_PRICE_ID_ANNUAL_54;
    try {
      state.rpc = notSuspended;
      state.result = db({ "subscriptions:select": () => ok(null) });
      setup();
      const { res, logs, warnings } = await quietly(() => startCheckout());
      assert.equal(res.status, 503);
      assert.equal(res.body.error, "Card checkout is temporarily unavailable. Please try again later.");
      assert.ok(!stripeCalls(state).includes("checkout.sessions.create"));
      assert.ok([...logs.map(([, l]) => l), ...warnings].some((l) => reason.test(l)), `logged reason matching ${reason}`);
    } finally {
      process.env.STRIPE_PRICE_ID_ANNUAL_54 = saved;
    }
  });
}

test("a confirmed price is cached briefly: a second checkout does not look it up again", async () => {
  state.rpc = notSuspended;
  state.result = db({ "subscriptions:select": () => ok(null) });
  await startCheckout();
  await startCheckout();
  assert.deepEqual(stripeCalls(state), ["prices.retrieve", "checkout.sessions.create", "checkout.sessions.create"]);
});

test("monthly, non-USD or malformed requests (e.g. an old browser tab) are refused before sign-in or Stripe", async () => {
  for (const body of [
    { cycle: "monthly", currency: "USD" },
    { cycle: "annual", currency: "JPY" },
    { cycle: "monthly", currency: "JPY" },
    { cycle: "annual", currency: "EUR" },
    { cycle: "annual", currency: "usd" },
    { cycle: "weekly", currency: "USD" },
    { cycle: ["annual"], currency: "USD" },
    { cycle: "annual", currency: 54 },
  ]) {
    state = resetState({ user: USER, stripeSubscription: () => stripeSubscription("active") });
    const res = await checkoutWith(body);
    assert.equal(res.status, 400, JSON.stringify(body));
    assert.equal(res.body.error, "ScoutAfrica Premium is now available as one plan: $54 USD per year, billed annually.");
    assert.deepEqual(state.calls, [], `${JSON.stringify(body)}: no sign-in, database or Stripe call`);
  }
});

test("the price never comes from the request: an inflated or reduced amount in the body is ignored", async () => {
  state.rpc = notSuspended;
  state.result = db({ "subscriptions:select": () => ok(null) });
  await checkoutWith({ cycle: "annual", currency: "USD", amount: 1, unit_amount: 100, price: "price_LEGACY_170" });
  assert.deepEqual(state.calls.find((c) => c.stripe === "checkout.sessions.create").params.line_items, [{ price: PRICE_54, quantity: 1 }]);
});

// === webhook signature ======================================================
// The real Stripe SDK verifier (no network) checks every delivery against
// STRIPE_WEBHOOK_SECRET. A request that fails it is refused with 400 before
// anything is read from the database or Stripe, and nothing is written.

const realWebhooks = new Stripe("sk_test_placeholder").webhooks;
const signedDelivery = (payload, { secret = process.env.STRIPE_WEBHOOK_SECRET, timestamp, body = payload } = {}) => {
  const header = realWebhooks.generateTestHeaderString({ payload, secret, ...(timestamp ? { timestamp } : {}) });
  return webhook({ text: async () => body, headers: { get: (h) => (h === "stripe-signature" ? header : null) } });
};
const paidCheckoutEvent = JSON.stringify({
  id: "evt_forged", object: "event", type: "checkout.session.completed", created: EVENT_CREATED,
  data: { object: { id: "cs_forged", client_reference_id: USER.id, subscription: "sub_forged", payment_status: "paid" } },
});

for (const [name, send] of [
  ["signed with the wrong secret", () => signedDelivery(paidCheckoutEvent, { secret: "whsec_not_the_real_secret" })],
  ["body changed after signing", () => signedDelivery(paidCheckoutEvent, { body: paidCheckoutEvent.replace("cs_forged", "cs_tampered") })],
  ["signature older than Stripe's 5-minute tolerance (replay)", () => signedDelivery(paidCheckoutEvent, { timestamp: Math.floor(Date.now() / 1000) - 600 })],
  ["garbage signature header", () => webhook({ text: async () => paidCheckoutEvent, headers: { get: (h) => (h === "stripe-signature" ? "t=1,v1=deadbeef" : null) } })],
]) {
  test(`webhook: ${name} -> 400, nothing read or written`, async () => {
    state.verifySignature = (...args) => realWebhooks.constructEvent(...args);
    const { error } = console;
    console.error = () => {}; // the route logs the rejection
    let res;
    try { res = await send(); } finally { console.error = error; }
    assert.equal(res.status, 400);
    assert.deepEqual(res.body, { error: "Invalid signature" });
    assert.deepEqual(state.calls, [], "no database or Stripe call");
  });
}

test("webhook: no stripe-signature header -> 400, nothing read or written", async () => {
  state.verifySignature = (...args) => realWebhooks.constructEvent(...args);
  const res = await webhook({ text: async () => paidCheckoutEvent, headers: { get: () => null } });
  assert.equal(res.status, 400);
  assert.deepEqual(res.body, { error: "Missing stripe-signature header" });
  assert.deepEqual(state.calls, []);
});

test("webhook: a correctly signed delivery passes the same verifier (control)", async () => {
  state.verifySignature = (...args) => realWebhooks.constructEvent(...args);
  const ignored = JSON.stringify({ id: "evt_ok", object: "event", type: "customer.created", created: EVENT_CREATED, livemode: false, data: { object: { id: "cus_ok" } } });
  const res = await signedDelivery(ignored);
  assert.equal(res.status, 200);
  assert.deepEqual(state.calls, [], "an ignored event type touches nothing");
});

// === Stripe mode: checkout gate and Sandbox events (lib/stripeMode.ts) ======

const LIVE_KEY = "sk_live_unit_placeholder_never_sent";
const TEST_KEY = "sk_test_unit_placeholder_never_sent";
// Runs fn with these environment variables (undefined = unset), then restores them.
async function withEnv(vars, fn) {
  const saved = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
  const apply = (values) => {
    for (const [k, v] of Object.entries(values)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  };
  apply(vars);
  try {
    return await fn();
  } finally {
    apply(saved);
  }
}
// Captures the route's warn/error lines while fn runs.
async function quietWarn(fn) {
  const { warn, error } = console;
  const lines = [];
  console.warn = console.error = (...a) => lines.push(a.map(String).join(" "));
  try {
    return { value: await fn(), lines };
  } finally {
    Object.assign(console, { warn, error });
  }
}

for (const flag of [undefined, "", "false", "TRUE", "1", " true"]) {
  test(`checkout: NEXT_PUBLIC_STRIPE_ENABLED=${JSON.stringify(flag)} -> 503 before sign-in, rate limit, database or Stripe`, async () => {
    state.rpc = notSuspended;
    state.result = db({ "subscriptions:select": () => ok(null) });
    const { value: res, lines } = await quietWarn(() => withEnv({ NEXT_PUBLIC_STRIPE_ENABLED: flag }, () => startCheckout()));
    assert.equal(res.status, 503);
    assert.deepEqual(res.body, { error: "Card payment is not available." });
    assert.deepEqual(state.calls, [], "nothing called at all");
    assert.ok(lines.some((l) => l.includes("card_checkout_disabled")));
  });
}

for (const [name, key, reason] of [
  ["a Sandbox key", TEST_KEY, "production_requires_live_key"],
  ["a Sandbox restricted key", "rk_test_unit_placeholder", "production_requires_live_key"],
  ["no key", undefined, "stripe_key_not_configured"],
  ["an invalid key", "not_a_stripe_key", "stripe_key_not_configured"],
]) {
  test(`checkout on the Production deployment with ${name} -> 503, no Sandbox session can be sold`, async () => {
    state.rpc = notSuspended;
    state.result = db({ "subscriptions:select": () => ok(null) });
    const { value: res, lines } = await quietWarn(() =>
      withEnv({ VERCEL_ENV: "production", STRIPE_SECRET_KEY: key, NEXT_PUBLIC_STRIPE_ENABLED: "true" }, () => startCheckout())
    );
    assert.equal(res.status, 503);
    assert.deepEqual(state.calls, []);
    assert.ok(lines.some((l) => l.includes(reason)), lines.join("\n"));
  });
}

for (const key of [LIVE_KEY, "rk_live_unit_placeholder"]) {
  test(`checkout on the Production deployment with a Live key (${key.slice(0, 8)}) and the flag on proceeds to Stripe`, async () => {
    state.rpc = notSuspended;
    state.result = db({ "subscriptions:select": () => ok(null) });
    const res = await withEnv({ VERCEL_ENV: "production", STRIPE_SECRET_KEY: key, NEXT_PUBLIC_STRIPE_ENABLED: "true" }, () => startCheckout());
    assert.equal(res.status, 200);
    assert.deepEqual(stripeCalls(state), ["prices.retrieve", "checkout.sessions.create"]);
  });
}

// Sandbox events of every handled type - including the paid checkout that
// would grant Premium.
const sandboxEvents = [
  ["checkout.session.completed (paid)", () => deliver("checkout.session.completed", session(), "evt_sbx_cs", false)],
  ["invoice.payment_succeeded (renewal)", () => deliver("invoice.payment_succeeded", invoice(), "evt_sbx_inv", false)],
  ["invoice.payment_failed", () => deliver("invoice.payment_failed", invoice(), "evt_sbx_fail", false)],
  ["customer.subscription.updated", () => deliver("customer.subscription.updated", stripeSubscription("active"), "evt_sbx_upd", false)],
  ["customer.subscription.deleted", () => deliver("customer.subscription.deleted", stripeSubscription("canceled"), "evt_sbx_del", false)],
  ["charge.refunded", () => deliver("charge.refunded", { id: "ch_SBX", payment_intent: "pi_SBX" }, "evt_sbx_ref", false)],
  ["charge.dispute.closed (lost)", () => deliver("charge.dispute.closed", { id: "dp_SBX", charge: "ch_SBX", payment_intent: "pi_SBX", status: "lost", amount: 5400, currency: "usd" }, "evt_sbx_dp", false)],
];
for (const key of [TEST_KEY, LIVE_KEY, undefined]) {
  for (const [name, send] of sandboxEvents) {
    test(`Production webhook, ${key ? key.slice(0, 8) : "no"} key: Sandbox ${name} -> 200 ignored, nothing read, written or granted`, async () => {
      state.result = db({}); // any database call would throw
      const { value: res, lines } = await quietWarn(() => withEnv({ VERCEL_ENV: "production", STRIPE_SECRET_KEY: key }, send));
      assert.equal(res.status, 200);
      assert.deepEqual(res.body, { received: true, ignored: "mode_mismatch" });
      assert.deepEqual(state.calls, [], "no database, RPC or Stripe call");
      assert.ok(lines.some((l) => l.includes("stripe_webhook_ignored")));
    });
  }
}

for (const [name, key] of [["a Sandbox key", TEST_KEY], ["no key", undefined], ["an invalid key", "garbage"]]) {
  test(`Production webhook with ${name}: a LIVE event -> 500 so Stripe redelivers it (never silently dropped), nothing written`, async () => {
    state.result = db({});
    const { value: res, lines } = await quietWarn(() =>
      withEnv({ VERCEL_ENV: "production", STRIPE_SECRET_KEY: key }, () => deliver("checkout.session.completed", session(), "evt_live_cs", true))
    );
    assert.equal(res.status, 500);
    assert.deepEqual(state.calls, []);
    assert.ok(lines.some((l) => l.includes("stripe_webhook_not_processed") && l.includes("NEEDS ATTENTION")));
  });
}

test("Production webhook with a Live key: a LIVE paid checkout is processed and grants Premium as before", async () => {
  state.result = db({
    "subscriptions:select": () => ok(null),
    "subscriptions:upsert": () => ok({ id: 9 }),
    "payment_history:upsert": () => ok(),
  });
  const res = await withEnv({ VERCEL_ENV: "production", STRIPE_SECRET_KEY: LIVE_KEY }, () =>
    deliver("checkout.session.completed", session(), "evt_live_cs", true)
  );
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, { received: true });
  const [sub, history] = writes(state);
  assert.equal(step(sub, "upsert")[1].status, "premium");
  assert.equal(step(history, "upsert")[1].transaction_reference, "in_TEST1");
});

test("Production webhook with a Live key: a LIVE renewal reaches the database function as before", async () => {
  state.rpc = (fn) => (fn === "stripe_apply_renewal" ? { data: { outcome: "renewed" }, error: null } : { data: null, error: null });
  const { value: res } = await quietWarn(() =>
    withEnv({ VERCEL_ENV: "production", STRIPE_SECRET_KEY: LIVE_KEY }, () => deliver("invoice.payment_succeeded", invoice(), "evt_live_inv", true))
  );
  assert.equal(res.status, 200);
  assert.ok(state.calls.some((c) => c.rpc === "stripe_apply_renewal"));
});

test("non-Production deployment with a Live key: a Sandbox event is ignored; with a Sandbox key it is processed", async () => {
  state.result = db({});
  const { value: ignored } = await quietWarn(() =>
    withEnv({ VERCEL_ENV: "preview", STRIPE_SECRET_KEY: LIVE_KEY }, () => deliver("customer.subscription.deleted", stripeSubscription("canceled"), "evt_p1", false))
  );
  assert.equal(ignored.status, 200);
  assert.deepEqual(ignored.body, { received: true, ignored: "mode_mismatch" });
  assert.deepEqual(state.calls, []);

  state.result = db({ "subscriptions:update": () => ok() });
  const processed = await withEnv({ VERCEL_ENV: "preview", STRIPE_SECRET_KEY: TEST_KEY }, () =>
    deliver("customer.subscription.deleted", stripeSubscription("canceled"), "evt_p2", false)
  );
  assert.equal(processed.status, 200);
  assert.deepEqual(processed.body, { received: true });
  assert.equal(writes(state).length, 1, "the cancellation was applied");
});

test("an event without livemode is not processed (500, redelivered)", async () => {
  state.result = db({});
  state.stripeEvent = { id: "evt_nomode", type: "checkout.session.completed", created: EVENT_CREATED, data: { object: session() } };
  const { value: res } = await quietWarn(() =>
    webhook({ text: async () => "{}", headers: { get: (h) => (h === "stripe-signature" ? "t=1,v1=test" : null) } })
  );
  assert.equal(res.status, 500);
  assert.deepEqual(state.calls, []);
});

test("signature is verified BEFORE the mode check: a forged Sandbox event in Production gets 400, not 200", async () => {
  state.verifySignature = (...args) => realWebhooks.constructEvent(...args);
  const forged = JSON.stringify({ id: "evt_forged_sbx", object: "event", type: "checkout.session.completed", created: EVENT_CREATED, livemode: false, data: { object: session() } });
  const { value: res } = await quietWarn(() =>
    withEnv({ VERCEL_ENV: "production", STRIPE_SECRET_KEY: LIVE_KEY }, () => signedDelivery(forged, { secret: "whsec_not_the_real_secret" }))
  );
  assert.equal(res.status, 400);
  assert.deepEqual(res.body, { error: "Invalid signature" });
  assert.deepEqual(state.calls, []);
});

test("source: the checkout gate runs before the request body, sign-in and every call; the mode check after the signature", () => {
  const checkoutSrc = readFileSync(new URL("../app/api/stripe/create-checkout-session/route.ts", import.meta.url), "utf8");
  const gate = checkoutSrc.indexOf("checkoutBlockReason({");
  assert.ok(gate > 0);
  for (const later of ["await request.json()", "supabase.auth.getUser()", "await checkAccountSuspended(", "await checkRateLimit(", "await supabaseAdmin", "stripe.checkout.sessions.create("]) {
    assert.ok(checkoutSrc.indexOf(later) > gate, `${later} must come after the gate`);
  }
  const webhookSrc = readFileSync(new URL("../app/api/stripe/webhook/route.ts", import.meta.url), "utf8");
  const verify = webhookSrc.indexOf("stripe.webhooks.constructEvent(");
  const mode = webhookSrc.indexOf("webhookModeDecision(event.livemode");
  const firstHandler = webhookSrc.indexOf("switch (event.type)");
  assert.ok(verify > 0 && mode > verify && firstHandler > mode, "signature -> mode check -> handlers");
});

// === New-sale tax behaviour and the session amount guard ====================

test("checkout with the Live-style price (tax behaviour unspecified) proceeds; automatic tax stays off", async () => {
  state.rpc = notSuspended;
  state.result = db({ "subscriptions:select": () => ok(null) });
  state.stripePrice = () => price54({ tax_behavior: "unspecified" });
  const res = await startCheckout();
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, { url: "https://checkout.stripe.test/session" });
  const params = state.calls.find((c) => c.stripe === "checkout.sessions.create").params;
  assert.deepEqual(params.automatic_tax, { enabled: false });
  assert.deepEqual(params.line_items, [{ price: PRICE_54, quantity: 1 }]);
  assert.ok(!stripeCalls(state).includes("checkout.sessions.expire"));
});

for (const [name, over] of [["null", { tax_behavior: null }], ["missing", { tax_behavior: undefined }]]) {
  test(`checkout with a price whose tax behaviour is ${name} -> 503, no session created`, async () => {
    state.rpc = notSuspended;
    state.result = db({ "subscriptions:select": () => ok(null) });
    state.stripePrice = () => price54(over);
    const { res } = await quietly(() => startCheckout());
    assert.equal(res.status, 503);
    assert.ok(!stripeCalls(state).includes("checkout.sessions.create"));
  });
}

for (const [name, session, reason] of [
  ["charges more than USD 54 (e.g. tax added on top)", (s) => ({ ...s, amount_total: 5940, total_details: { amount_tax: 540 } }), /session total is 5940/],
  ["adds tax inside the same total", (s) => ({ ...s, total_details: { amount_tax: 491 } }), /session tax is 491/],
  ["charges less than USD 54", (s) => ({ ...s, amount_total: 100 }), /session total is 100/],
  ["is in another currency", (s) => ({ ...s, currency: "eur" }), /session currency is eur/],
  ["does not report its tax", (s) => ({ ...s, total_details: null }), /session tax is missing/],
]) {
  test(`a created session that ${name} is expired at once and the customer is not sent to it (503)`, async () => {
    state.rpc = notSuspended;
    state.result = db({ "subscriptions:select": () => ok(null) });
    state.checkoutSession = session;
    const { value: res, lines } = await quietWarn(() => startCheckout());
    assert.equal(res.status, 503);
    assert.deepEqual(res.body, { error: "Card checkout is temporarily unavailable. Please try again later." });
    assert.ok(!JSON.stringify(res.body).includes("checkout.stripe.test"), "no checkout URL returned");
    assert.deepEqual(stripeCalls(state), ["prices.retrieve", "checkout.sessions.create", "checkout.sessions.expire"]);
    assert.equal(state.calls.find((c) => c.stripe === "checkout.sessions.expire").id, "cs_NEW");
    assert.ok(lines.some((l) => reason.test(l)), lines.join("\n"));
  });
}

test("if expiring a refused session fails, the customer is still not sent to it (503) and the failure is logged", async () => {
  state.rpc = notSuspended;
  state.result = db({ "subscriptions:select": () => ok(null) });
  state.checkoutSession = (s) => ({ ...s, amount_total: 5940 });
  state.expireFails = true;
  const { value: res, lines } = await quietWarn(() => startCheckout());
  assert.equal(res.status, 503);
  assert.ok(!JSON.stringify(res.body).includes("checkout.stripe.test"));
  assert.ok(lines.some((l) => l.includes("Could not expire refused Stripe checkout session cs_NEW")));
});

test("source: the amount guard runs after the session is created and before its URL is returned", () => {
  const src = readFileSync(new URL("../app/api/stripe/create-checkout-session/route.ts", import.meta.url), "utf8");
  const created = src.indexOf("stripe.checkout.sessions.create(");
  const guard = src.indexOf("checkNewSaleSessionTotals(session");
  const urlReturned = src.indexOf("NextResponse.json({ url: session.url })");
  assert.ok(created > 0 && guard > created && urlReturned > guard, "create -> amount guard -> URL");
  assert.match(src, /automatic_tax: \{ enabled: false \}/);
});
