// PayPal checkout, webhook and customer cancellation, run against the real
// route handlers and the real PayPal client (app/lib/paypal.ts) with in-memory
// stand-ins (tests/helpers/routeHarness.mjs). Every PayPal API request is
// answered by the fetch stub below; nothing reaches PayPal or a database.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { resetState, captureLogs } from "./helpers/routeHarness.mjs";
import { paidUntil } from "../app/lib/paypalBilling.ts";

const BASE_ENV = {
  PAYPAL_ENV: "sandbox",
  PAYPAL_CHECKOUT_ENABLED: "true",
  PAYPAL_CLIENT_ID: "test-client-id",
  PAYPAL_CLIENT_SECRET: "test-client-secret",
  PAYPAL_WEBHOOK_ID: "WH-TEST",
  PAYPAL_PLAN_ID_MONTHLY: "P-MONTHLY",
  PAYPAL_PLAN_ID_ANNUAL: "P-ANNUAL",
  PAYPAL_PLAN_ID_ANNUAL_54: "P-ANNUAL-54",
  NEXT_PUBLIC_SUPABASE_URL: "https://gdoadajmggmawiiyoaus.supabase.co",
  NEXT_PUBLIC_SITE_URL: "https://site.test",
};
function setEnv(overrides = {}) {
  delete process.env.VERCEL_ENV;
  for (const [k, v] of Object.entries({ ...BASE_ENV, ...overrides })) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
}
setEnv();

const route = (p) => import(new URL(`../app/api/${p}/route.ts`, import.meta.url).href);
const { POST: checkout } = await route("paypal/create-subscription");
const { POST: webhook } = await route("paypal/webhook");
const { POST: cancel } = await route("subscription/cancel");

const USER = { id: "00000000-0000-4000-8000-000000000001", email: "paypal-test@example.test" };
const SUB = "I-SUB1";
const FUTURE = () => new Date(Date.now() + 10 * 86400000).toISOString();
const PAST = () => new Date(Date.now() - 10 * 86400000).toISOString();

// --- PayPal API stand-in -----------------------------------------------------
let paypal;
let requests;
beforeEach(() => {
  setEnv();
  requests = [];
  paypal = {
    verify: "SUCCESS",
    subscription: { id: SUB, status: "ACTIVE", plan_id: "P-MONTHLY", custom_id: USER.id },
    transactions: [],
    cancelStatus: 204,
  };
  globalThis.fetch = async (url, init = {}) => {
    const u = new URL(url);
    const method = init.method ?? "GET";
    if (u.origin !== "https://api-m.sandbox.paypal.com") throw new Error(`unexpected host ${u.origin}`);
    const json = typeof init.body === "string" && init.body.startsWith("{") ? JSON.parse(init.body) : null; // the token request is form-encoded
    requests.push({ method, path: u.pathname, body: json, headers: init.headers ?? {} });
    const reply = (status, body) => ({ ok: status >= 200 && status < 300, status, text: async () => (body === undefined ? "" : JSON.stringify(body)) });
    if (u.pathname === "/v1/oauth2/token") return reply(200, { access_token: "test-token", expires_in: 3600 });
    if (u.pathname === "/v1/billing/subscriptions" && method === "POST") {
      return reply(201, { id: "I-NEW", status: "APPROVAL_PENDING", links: [{ rel: "approve", href: "https://www.sandbox.paypal.com/approve?ba_token=BA-1" }] });
    }
    if (u.pathname === "/v1/notifications/verify-webhook-signature") return reply(200, { verification_status: paypal.verify });
    // The USD 54 plan as PayPal reports it (checkout checks it exists, is ACTIVE and bills USD 54/year).
    if (u.pathname === "/v1/billing/plans/P-ANNUAL-54") return reply(200, { id: "P-ANNUAL-54", status: "ACTIVE", billing_cycles: [{ tenure_type: "REGULAR", frequency: { interval_unit: "YEAR", interval_count: 1 }, pricing_scheme: { fixed_price: { value: "54.00", currency_code: "USD" } } }] });
    const m = u.pathname.match(/^\/v1\/billing\/subscriptions\/([^/]+)(\/transactions|\/cancel)?$/);
    if (m && !m[2]) return reply(200, paypal.subscription);
    if (m && m[2] === "/transactions") return reply(200, { transactions: paypal.transactions });
    if (m && m[2] === "/cancel") return paypal.cancelStatus === 204 ? reply(204) : reply(paypal.cancelStatus, { name: "UNPROCESSABLE_ENTITY" });
    throw new Error(`unexpected PayPal call ${method} ${u.pathname}`);
  };
});
const apiCalls = () => requests.filter((r) => r.path !== "/v1/oauth2/token").map((r) => `${r.method} ${r.path}`);

// --- database stand-in helpers ----------------------------------------------
const opKind = (op) => (op.steps.some((s) => s[0] === "upsert") ? "upsert" : op.steps.some((s) => s[0] === "update") ? "update" : "select");
const db = (handlers) => (op) => {
  const key = `${op.table}:${opKind(op)}`;
  if (!handlers[key]) throw new Error(`unexpected database ${key}`);
  return handlers[key](op);
};
const writes = (state) =>
  state.calls
    .filter((c) => c.table && opKind(c) !== "select")
    .map((c) => ({ table: c.table, kind: opKind(c), data: c.steps.find((s) => s[0] === opKind(c))[1] }));
const notSuspended = (fn, args) => {
  assert.equal(fn, "is_account_suspended");
  assert.deepEqual(args, { p_user_id: USER.id });
  return { data: false, error: null };
};

// ============================================================================
// Checkout: /api/paypal/create-subscription
// ============================================================================
const checkoutRequest = (body) => ({ json: async () => body, nextUrl: { origin: "https://origin.test" } });

test("checkout: refused (503) while switched off or misconfigured - before sign-in and before any PayPal call", async () => {
  const cases = [
    ["checkout switch off", { PAYPAL_CHECKOUT_ENABLED: undefined }],
    ["checkout switch not exactly 'true'", { PAYPAL_CHECKOUT_ENABLED: "TRUE" }],
    ["PAYPAL_ENV unset", { PAYPAL_ENV: undefined }],
    ["Live on a non-production deployment", { PAYPAL_ENV: "live" }],
    ["Sandbox on the production deployment", { VERCEL_ENV: "production" }],
    ["Sandbox against the production database", { NEXT_PUBLIC_SUPABASE_URL: "https://dbleskorympnnhekbkgo.supabase.co" }],
    ["a plan id missing", { PAYPAL_PLAN_ID_ANNUAL: undefined }],
    ["the webhook id missing", { PAYPAL_WEBHOOK_ID: undefined }],
  ];
  for (const [label, env] of cases) {
    setEnv(env);
    const state = resetState({ user: USER });
    const { value: res } = await captureLogs(() => checkout(checkoutRequest({ cycle: "annual", currency: "USD" })));
    assert.equal(res.status, 503, label);
    assert.deepEqual(res.body, { error: "PayPal is not available." }, label);
    assert.deepEqual(state.calls, [], `${label}: no sign-in, suspension or database call`);
    assert.equal(requests.length, 0, `${label}: PayPal never contacted`);
  }
});

test("checkout: signed out -> 401; invalid cycle or non-USD -> 400; never reaches PayPal", async () => {
  resetState({ user: null });
  assert.equal((await checkout(checkoutRequest({ cycle: "annual", currency: "USD" }))).status, 401);
  resetState({ user: USER });
  assert.equal((await checkout(checkoutRequest({ cycle: "weekly", currency: "USD" }))).status, 400);
  const eur = await checkout(checkoutRequest({ cycle: "annual", currency: "EUR" }));
  assert.equal(eur.status, 400);
  assert.deepEqual(eur.body, { error: "ScoutAfrica Premium is now available as one plan: $54 USD per year, billed annually." });
  assert.equal(requests.length, 0);
});

test("checkout: suspended account -> 403, and a failed suspension lookup -> 503; PayPal never contacted", async () => {
  let state = resetState({ user: USER, rpc: () => ({ data: true, error: null }) });
  const res = await checkout(checkoutRequest({ cycle: "annual", currency: "USD" }));
  assert.equal(res.status, 403);
  assert.deepEqual(state.calls.map((c) => c.rpc ?? c.rateLimit ?? c.table), ["is_account_suspended"]);
  state = resetState({ user: USER, rpc: () => ({ data: null, error: { code: "08006", message: "connection" } }) });
  const { value: failed } = await captureLogs(() => checkout(checkoutRequest({ cycle: "annual", currency: "USD" })));
  assert.equal(failed.status, 503);
  assert.equal(requests.length, 0);
});

test("checkout: no second subscription on top of live Premium (any provider) or an unpaid card renewal", async () => {
  for (const row of [
    { status: "premium", expires_at: FUTURE(), payment_provider: "stripe" },
    { status: "renewing", expires_at: FUTURE(), payment_provider: "paypal" },
    { status: "past_due", expires_at: PAST(), payment_provider: "stripe" },
  ]) {
    resetState({ user: USER, rpc: notSuspended, result: db({ "subscriptions:select": () => ({ data: row, error: null }) }) });
    const res = await checkout(checkoutRequest({ cycle: "annual", currency: "USD" }));
    assert.equal(res.status, 409, JSON.stringify(row));
  }
  assert.equal(requests.length, 0);
});

test("checkout: active account gets PayPal's approval link; the subscription carries its user id; nothing is written", async () => {
  for (const [cycle, planId] of [["annual", "P-ANNUAL-54"]]) {
    requests.length = 0;
    const state = resetState({ user: USER, rpc: notSuspended, result: db({ "subscriptions:select": () => ({ data: { status: "expired", expires_at: PAST(), payment_provider: "paystack" }, error: null }) }) });
    const res = await checkout(checkoutRequest({ cycle, currency: "USD" }));
    assert.equal(res.status, 200, cycle);
    assert.deepEqual(res.body, { url: "https://www.sandbox.paypal.com/approve?ba_token=BA-1" });
    assert.deepEqual(writes(state), [], "checkout grants nothing and writes nothing");

    const create = requests.find((r) => r.path === "/v1/billing/subscriptions");
    assert.equal(create.body.plan_id, planId);
    assert.equal(create.body.custom_id, USER.id);
    assert.equal(create.body.application_context.return_url, "https://site.test/payment/success?provider=paypal");
    assert.equal(create.body.application_context.cancel_url, "https://site.test/payment/cancelled");
    assert.match(create.headers["PayPal-Request-Id"], /^[0-9a-f-]{36}$/, "idempotency key on every create");
  }
});

test("checkout: a PayPal API failure is reported as 502 without detail", async () => {
  resetState({ user: USER, rpc: notSuspended, result: db({ "subscriptions:select": () => ({ data: null, error: null }) }) });
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => (String(url).endsWith("/v1/billing/subscriptions")
    ? { ok: false, status: 422, text: async () => JSON.stringify({ name: "UNPROCESSABLE_ENTITY", details: [{ issue: "PLAN_INACTIVE" }] }) }
    : realFetch(url, init));
  const { value: res } = await captureLogs(() => checkout(checkoutRequest({ cycle: "annual", currency: "USD" })));
  assert.equal(res.status, 502);
  assert.deepEqual(res.body, { error: "Failed to start PayPal checkout" });
});

// ============================================================================
// Webhook: /api/paypal/webhook
// ============================================================================
const SIGNED_HEADERS = {
  "paypal-auth-algo": "SHA256withRSA",
  "paypal-cert-url": "https://api.sandbox.paypal.com/v1/notifications/certs/CERT-1",
  "paypal-transmission-id": "TX-1",
  "paypal-transmission-sig": "sig",
  "paypal-transmission-time": "2026-11-29T12:00:00Z",
};
const hookRequest = (event, headers = SIGNED_HEADERS) => ({ text: async () => JSON.stringify(event), headers: new Headers(headers) });
const sale = (over = {}) => ({ id: "SALE-1", status: "COMPLETED", time: new Date(Date.now() - 3600000).toISOString(), amount_with_breakdown: { gross_amount: { currency_code: "USD", value: "16.00" } }, ...over });
const saleEvent = { id: "EV-SALE", event_type: "PAYMENT.SALE.COMPLETED", resource: { id: "SALE-1", billing_agreement_id: SUB } };
const lifecycleEvent = (type) => ({ id: "EV-LIFE", event_type: type, resource: { id: SUB } });

// Database for a payment: nothing recorded yet, no revoked refund, row as given.
const paymentDb = (row) => db({
  "payment_history:select": () => ({ data: null, error: null }),
  "paypal_refund_events:select": () => ({ data: [], error: null }),
  "subscriptions:select": () => ({ data: row, error: null }),
  "subscriptions:upsert": () => ({ data: { id: 7 }, error: null }),
  "payment_history:upsert": () => ({ error: null }),
});
async function deliver(event, { row = null, result, headers } = {}) {
  const state = resetState({ result: result ?? paymentDb(row) });
  const { value: res, logs } = await captureLogs(() => webhook(hookRequest(event, headers)));
  return { res, state, logs };
}

test("webhook: an unverified delivery is rejected (400) before PayPal or the database is consulted", async () => {
  paypal.verify = "FAILURE";
  let run = await deliver(saleEvent, { result: () => { throw new Error("no database access expected"); } });
  assert.equal(run.res.status, 400);
  assert.deepEqual(apiCalls(), ["POST /v1/notifications/verify-webhook-signature"]);
  assert.deepEqual(run.state.calls, []);

  requests.length = 0;
  run = await deliver(saleEvent, { headers: {}, result: () => { throw new Error("no database access expected"); } });
  assert.equal(run.res.status, 400, "missing PayPal signature headers");
  assert.deepEqual(apiCalls(), [], "not even sent for verification");
});

test("webhook: verification is sent with the configured webhook id and the body exactly as received", async () => {
  await deliver(lifecycleEvent("BILLING.SUBSCRIPTION.CREATED"));
  const verify = requests.find((r) => r.path === "/v1/notifications/verify-webhook-signature");
  assert.equal(verify.body.webhook_id, "WH-TEST");
  assert.equal(verify.body.transmission_id, "TX-1");
  assert.deepEqual(verify.body.webhook_event, lifecycleEvent("BILLING.SUBSCRIPTION.CREATED"));
});

test("webhook: refused (503) when PayPal is not configured for this deployment", async () => {
  setEnv({ VERCEL_ENV: "production" }); // Sandbox on the production deployment
  const run = await deliver(saleEvent, { result: () => { throw new Error("no database access expected"); } });
  assert.equal(run.res.status, 503);
  assert.equal(requests.length, 0);
});

test("webhook: a confirmed payment grants Premium until payment time + one period + grace, and records it", async () => {
  for (const [cycle, planId, value, amount, plan] of [["monthly", "P-MONTHLY", "16.00", 16, "premium_monthly"], ["annual", "P-ANNUAL", "170.00", 170, "premium_annual"]]) {
    paypal.subscription = { id: SUB, status: "ACTIVE", plan_id: planId, custom_id: USER.id };
    const paid = sale({ amount_with_breakdown: { gross_amount: { currency_code: "USD", value } } });
    paypal.transactions = [paid];
    const { res, state } = await deliver(saleEvent);
    assert.equal(res.status, 200, cycle);
    const [sub, history] = writes(state);
    assert.equal(sub.table, "subscriptions");
    assert.deepEqual(
      { ...sub.data, updated_at: undefined },
      {
        user_id: USER.id, status: "premium", plan, billing_cycle: cycle, amount, currency: "USD",
        payment_provider: "paypal", payment_method: "paypal", paypal_subscription_id: SUB, paypal_plan_id: planId,
        started_at: paid.time, expires_at: paidUntil(paid.time, cycle).toISOString(), cancelled_at: null, updated_at: undefined,
      },
    );
    assert.equal(history.table, "payment_history");
    assert.deepEqual(history.data, {
      subscription_id: 7, payment_provider: "paypal", payment_method: "paypal", amount, currency: "USD",
      transaction_reference: "SALE-1", payment_status: "success", payment_date: paid.time,
    });
  }
});

test("webhook: pending, failed, refunded, wrong-amount or unlisted payments never grant Premium", async () => {
  const cases = [
    ["PENDING (retry later)", [sale({ status: "PENDING" })], 500],
    ["not yet listed (retry later)", [], 500],
    ["DENIED", [sale({ status: "DENIED" })], 200],
    ["REFUNDED", [sale({ status: "REFUNDED" })], 200],
    ["amount short by one cent", [sale({ amount_with_breakdown: { gross_amount: { currency_code: "USD", value: "15.99" } } })], 200],
    ["wrong currency", [sale({ amount_with_breakdown: { gross_amount: { currency_code: "EUR", value: "16.00" } } })], 200],
    ["a different transaction id", [sale({ id: "SALE-OTHER" })], 500],
  ];
  for (const [label, transactions, status] of cases) {
    paypal.transactions = transactions;
    const { res, state } = await deliver(saleEvent);
    assert.equal(res.status, status, label);
    assert.deepEqual(writes(state), [], `${label}: nothing written`);
  }
});

test("webhook: a sale already recorded as refunded is never re-applied on redelivery", async () => {
  paypal.transactions = [sale()];
  const { res, state } = await deliver(saleEvent, {
    result: db({ "payment_history:select": () => ({ data: { payment_status: "refunded" }, error: null }) }),
  });
  assert.equal(res.status, 200);
  assert.deepEqual(writes(state), []);
});

test("webhook: subscriptions that are not ScoutAfrica's are ignored without touching the database", async () => {
  for (const subscription of [
    { id: SUB, status: "ACTIVE", plan_id: "P-SOMEONE-ELSE", custom_id: USER.id },
    { id: SUB, status: "ACTIVE", plan_id: "P-MONTHLY", custom_id: "not-a-user-id" },
  ]) {
    paypal.subscription = subscription;
    paypal.transactions = [sale()];
    const { res, state } = await deliver(saleEvent, { result: () => { throw new Error("no database access expected"); } });
    assert.equal(res.status, 200);
    assert.deepEqual(state.calls, []);
  }
});

test("webhook: approval or activation alone grants nothing", async () => {
  for (const type of ["BILLING.SUBSCRIPTION.CREATED", "BILLING.SUBSCRIPTION.ACTIVATED"]) {
    const { res, state } = await deliver(lifecycleEvent(type), { result: db({ "subscriptions:select": () => ({ data: null, error: null }) }) });
    assert.equal(res.status, 200, type);
    assert.deepEqual(writes(state), [], `${type}: no row is created`);
  }
});

test("webhook: cancelled or suspended subscriptions keep only time already paid for; expired ends access; ACTIVE without paid time is not Premium", async () => {
  const linked = (expires) => ({ id: 7, status: "premium", expires_at: expires, payment_provider: "paypal", paypal_subscription_id: SUB, started_at: PAST(), cancelled_at: null });
  for (const [paypalStatus, expires, expected, eventType] of [
    ["CANCELLED", FUTURE(), "renewing"],
    ["SUSPENDED", FUTURE(), "renewing"],
    ["CANCELLED", PAST(), "cancelled"],
    ["EXPIRED", FUTURE(), "expired"],
    ["ACTIVE", PAST(), "pending", "BILLING.SUBSCRIPTION.RE-ACTIVATED"],
  ]) {
    paypal.subscription = { id: SUB, status: paypalStatus, plan_id: "P-MONTHLY", custom_id: USER.id };
    const { res, state } = await deliver(lifecycleEvent(eventType ?? `BILLING.SUBSCRIPTION.${paypalStatus}`), {
      result: db({ "subscriptions:select": () => ({ data: linked(expires), error: null }), "subscriptions:update": () => ({ error: null }) }),
    });
    assert.equal(res.status, 200);
    const [update] = writes(state);
    assert.equal(update.data.status, expected, `${paypalStatus} with ${expires > new Date().toISOString() ? "paid time left" : "no paid time"}`);
    if (paypalStatus === "CANCELLED" || paypalStatus === "SUSPENDED") assert.ok(update.data.cancelled_at, "cancellation time recorded");
  }
});

test("webhook: a failed renewal is recorded as failed and changes no access by itself", async () => {
  const row = { id: 7, status: "premium", expires_at: FUTURE(), payment_provider: "paypal", paypal_subscription_id: SUB, started_at: PAST(), cancelled_at: null };
  const { res, state } = await deliver(lifecycleEvent("BILLING.SUBSCRIPTION.PAYMENT.FAILED"), {
    result: db({ "subscriptions:select": () => ({ data: row, error: null }), "payment_history:upsert": () => ({ error: null }) }),
  });
  assert.equal(res.status, 200);
  assert.deepEqual(writes(state).map((w) => [w.table, w.kind, w.data.payment_status, w.data.transaction_reference]), [
    ["payment_history", "upsert", "failed", "failed:EV-LIFE"],
  ]);
});

test("webhook: a payment on a second subscription while another is live is not applied, and that subscription is cancelled at PayPal", async () => {
  paypal.transactions = [sale()];
  for (const row of [
    { status: "premium", expires_at: FUTURE(), payment_provider: "stripe", paypal_subscription_id: null },
    { status: "premium", expires_at: FUTURE(), payment_provider: "paypal", paypal_subscription_id: "I-FIRST" },
  ]) {
    requests.length = 0;
    const { res, state } = await deliver(saleEvent, { row });
    assert.equal(res.status, 200);
    assert.deepEqual(writes(state), [], `${row.payment_provider}: no takeover`);
    assert.ok(apiCalls().includes(`POST /v1/billing/subscriptions/${SUB}/cancel`), "rejected subscription cancelled so it cannot keep billing");
  }
});

// ============================================================================
// Customer cancellation: /api/subscription/cancel (PayPal branch)
// ============================================================================
const paypalRow = { id: 7, status: "premium", payment_provider: "paypal", paypal_subscription_id: SUB, stripe_subscription_id: null, expires_at: FUTURE() };

test("cancel: a PayPal subscription is cancelled at PayPal and keeps the paid time ('renewing')", async () => {
  for (const cancelStatus of [204, 422]) {
    requests.length = 0;
    paypal.cancelStatus = cancelStatus; // 422 = PayPal says it is already cancelled
    const state = resetState({ user: USER, result: db({ "subscriptions:select": () => ({ data: paypalRow, error: null }), "subscriptions:update": () => ({ error: null }) }) });
    const res = await cancel({});
    assert.equal(res.status, 200, `PayPal answered ${cancelStatus}`);
    assert.deepEqual(res.body, { success: true });
    assert.deepEqual(apiCalls(), [`POST /v1/billing/subscriptions/${SUB}/cancel`]);
    const [update] = writes(state);
    assert.equal(update.data.status, "renewing");
    assert.ok(update.data.cancelled_at);
    assert.equal("expires_at" in update.data, false, "paid time is never shortened");
  }
});

test("cancel: when PayPal is unavailable or refuses, nothing is changed locally", async () => {
  setEnv({ PAYPAL_ENV: undefined });
  let state = resetState({ user: USER, result: db({ "subscriptions:select": () => ({ data: paypalRow, error: null }) }) });
  let { value: res } = await captureLogs(() => cancel({}));
  assert.equal(res.status, 503);
  assert.deepEqual(writes(state), []);
  assert.equal(requests.length, 0);

  setEnv();
  paypal.cancelStatus = 500;
  state = resetState({ user: USER, result: db({ "subscriptions:select": () => ({ data: paypalRow, error: null }) }) });
  ({ value: res } = await captureLogs(() => cancel({})));
  assert.equal(res.status, 500);
  assert.deepEqual(writes(state), []);
});

test("cancel: signed out -> 401 without any lookup", async () => {
  const state = resetState({ user: null });
  assert.equal((await cancel({})).status, 401);
  assert.deepEqual(state.calls, []);
});
