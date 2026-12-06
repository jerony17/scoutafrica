// New-sale vs legacy pricing and the PayPal plan registry (Step 2). The pure
// rules (app/lib/pricing.ts, app/lib/paypalBilling.ts) are tested directly;
// the registry wiring is tested through the real PayPal webhook and checkout
// routes with the same in-memory stand-ins as tests/paypalRoutes.test.mjs.
// Nothing reaches PayPal or a database.
import { test, beforeEach, mock } from "node:test";
import assert from "node:assert/strict";
import { resetState, captureLogs } from "./helpers/routeHarness.mjs";
import { readFileSync } from "node:fs";
import * as pricing from "../app/lib/pricing.ts";

const { LEGACY_PAYPAL_PRICES, NEW_SALE_PRICE, getNewSaleAmount, toStripeAmount } = pricing;
import { buildPlanRegistry, checkNewSalePlanDetails, lookupPlan, paidUntil } from "../app/lib/paypalBilling.ts";

// ============================================================================
// Pricing
// ============================================================================
test("new sales: USD 54 per year, tax included, nothing else", () => {
  assert.deepEqual(NEW_SALE_PRICE, { currency: "USD", cycle: "annual", amount: 54, taxInclusive: true });
  assert.equal(getNewSaleAmount("USD", "annual"), 54);
  assert.equal(getNewSaleAmount("USD", "monthly"), null, "no monthly plan for new sales");
  for (const currency of ["JPY", "NGN", "GBP", "EUR", "usd", ""]) {
    assert.equal(getNewSaleAmount(currency, "annual"), null, `${currency || "empty"} is not sold to new customers`);
  }
});

test("the old multi-currency price list is gone: nothing in pricing can sell at a legacy price", () => {
  for (const removed of ["PRICE_POINTS", "getPricePoint", "getAmountForCycle", "BASE_CURRENCY"]) {
    assert.equal(removed in pricing, false, `${removed} no longer exported`);
  }
  assert.equal(toStripeAmount(NEW_SALE_PRICE.amount, NEW_SALE_PRICE.currency), 5400);
});

test("legacy PayPal prices stay 16/month and 170/year (renewal recognition only)", () => {
  assert.deepEqual({ ...LEGACY_PAYPAL_PRICES }, { monthly: 16, annual: 170 });
  assert.ok(Object.isFrozen(LEGACY_PAYPAL_PRICES), "cannot be changed at runtime");
});

test("customer-facing new-sale pages show only USD 54/year, billed annually - no tax claim, old prices, toggles or currency picker", () => {
  const upgrade = readFileSync("app/upgrade/page.tsx", "utf8");
  assert.match(upgrade, /NEW_SALE_PRICE/);
  assert.equal(upgrade.split("{PRICE_LABEL} USD per year, billed annually.").length - 1, 2, "neutral wording on the plan card and the payment box");
  assert.doesNotMatch(upgrade, /tax included|tax-inclusive|incl. tax/i, "no tax-inclusive claim shown to customers");
  assert.match(upgrade, /body: JSON\.stringify\(\{ cycle: NEW_SALE_PRICE\.cycle, currency: NEW_SALE_PRICE\.currency \}\)/);
  for (const page of ["app/upgrade/page.tsx", "app/membership/page.tsx", "app/components/MembershipStatus.tsx"]) {
    const src = readFileSync(page, "utf8");
    assert.doesNotMatch(src, /\$16|\$170|\b170\b|\b2,?500\b|27,?000|PRICE_POINTS|detectCurrency|setCycle|setCurrency|"monthly"|JPY|NGN|GBP|EUR/, page);
  }
});

test("Renew / Upgrade buttons only lead to /upgrade; they never start a checkout themselves", () => {
  for (const page of ["app/membership/page.tsx", "app/components/MembershipStatus.tsx"]) {
    const src = readFileSync(page, "utf8");
    assert.match(src, /<Link\s+href="\/upgrade"/, page);
    assert.doesNotMatch(src, /create-checkout-session|create-subscription/, `${page}: no direct checkout call`);
    assert.match(src, /\{(showUpgradeLink|!isActive) && \(/, `${page}: hidden while membership is active`);
  }
});

// ============================================================================
// Plan registry (pure)
// ============================================================================
const ENTRIES = (ids) => [
  { planId: ids.monthly, cycle: "monthly", amount: 16, currency: "USD", generation: "legacy" },
  { planId: ids.annual, cycle: "annual", amount: 170, currency: "USD", generation: "legacy" },
  { planId: ids.annual54, cycle: "annual", amount: 54, currency: "USD", generation: "new" },
];

test("registry: each plan id maps to its own cycle, amount and generation", () => {
  const registry = buildPlanRegistry(ENTRIES({ monthly: "P-M", annual: "P-A", annual54: "P-54" }));
  assert.deepEqual(lookupPlan(registry, "P-M"), { planId: "P-M", cycle: "monthly", amount: 16, currency: "USD", generation: "legacy" });
  assert.deepEqual(lookupPlan(registry, "P-A"), { planId: "P-A", cycle: "annual", amount: 170, currency: "USD", generation: "legacy" });
  assert.deepEqual(lookupPlan(registry, "P-54"), { planId: "P-54", cycle: "annual", amount: 54, currency: "USD", generation: "new" });
  assert.deepEqual(registry.rejected, []);
  assert.ok(Object.isFrozen(lookupPlan(registry, "P-54")));
});

test("registry: unknown, empty or missing plan ids resolve to nothing", () => {
  const registry = buildPlanRegistry(ENTRIES({ monthly: "P-M", annual: "P-A", annual54: "P-54" }));
  for (const id of ["P-OTHER", "p-m", "P-M ", "", null, undefined]) {
    assert.equal(lookupPlan(registry, id), null, JSON.stringify(id));
  }
});

test("registry: the new plan is optional - unset, only the legacy plans are recognised", () => {
  const registry = buildPlanRegistry(ENTRIES({ monthly: "P-M", annual: "P-A", annual54: undefined }));
  assert.equal(registry.plans.size, 2);
  assert.equal(lookupPlan(registry, "P-A").amount, 170);
  assert.deepEqual(registry.rejected, [{ planId: "", generation: "new", cycle: "annual", reason: "not_configured" }]);
});

test("registry: a new plan id that repeats a legacy id is ignored - the legacy amount still applies", () => {
  const registry = buildPlanRegistry(ENTRIES({ monthly: "P-M", annual: "P-A", annual54: "P-A" }));
  assert.equal(lookupPlan(registry, "P-A").amount, 170);
  assert.equal(lookupPlan(registry, "P-A").generation, "legacy");
  assert.deepEqual(registry.rejected, [{ planId: "P-A", generation: "new", cycle: "annual", reason: "duplicate_plan_id" }]);
});

// ============================================================================
// Real routes
// ============================================================================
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

const USER = { id: "00000000-0000-4000-8000-000000000003", email: "plans-test@example.test" };
const SUB = "I-SUB-PLANS";
const FUTURE = () => new Date(Date.now() + 10 * 86400000).toISOString();
const PAST = () => new Date(Date.now() - 10 * 86400000).toISOString();

// --- PayPal API stand-in -----------------------------------------------------
// A PayPal plan as GET /v1/billing/plans/{id} returns it: by default the valid
// USD 54/year plan.
function paypalPlan(id, over = {}, cycleOver = {}) {
  return {
    id,
    status: "ACTIVE",
    billing_cycles: [{
      tenure_type: "REGULAR", sequence: 1, total_cycles: 0,
      frequency: { interval_unit: "YEAR", interval_count: 1 },
      pricing_scheme: { fixed_price: { value: "54.00", currency_code: "USD" } },
      ...cycleOver,
    }],
    ...over,
  };
}
let paypal;
let requests;
beforeEach(() => {
  setEnv();
  requests = [];
  // plans: what GET /v1/billing/plans/{id} answers ("error" = PayPal 500, absent = 404).
  paypal = { subscription: null, transactions: [], plans: { "P-ANNUAL-54": paypalPlan("P-ANNUAL-54") } };
  globalThis.fetch = async (url, init = {}) => {
    const u = new URL(url);
    const method = init.method ?? "GET";
    if (u.origin !== "https://api-m.sandbox.paypal.com") throw new Error(`unexpected host ${u.origin}`);
    const json = typeof init.body === "string" && init.body.startsWith("{") ? JSON.parse(init.body) : null;
    requests.push({ method, path: u.pathname, body: json });
    const reply = (status, body) => ({ ok: status >= 200 && status < 300, status, text: async () => (body === undefined ? "" : JSON.stringify(body)) });
    if (u.pathname === "/v1/oauth2/token") return reply(200, { access_token: "test-token", expires_in: 3600 });
    if (u.pathname === "/v1/billing/subscriptions" && method === "POST") {
      return reply(201, { id: "I-NEW", status: "APPROVAL_PENDING", links: [{ rel: "approve", href: "https://www.sandbox.paypal.com/approve?ba_token=BA-1" }] });
    }
    if (u.pathname === "/v1/notifications/verify-webhook-signature") return reply(200, { verification_status: "SUCCESS" });
    const planPath = u.pathname.match(/^\/v1\/billing\/plans\/([^/]+)$/);
    if (planPath) {
      const plan = paypal.plans[decodeURIComponent(planPath[1])];
      if (plan === "error") return reply(500, { name: "INTERNAL_SERVICE_ERROR", debug_id: "raw-provider-detail" });
      return plan ? reply(200, plan) : reply(404, { name: "RESOURCE_NOT_FOUND", details: [{ issue: "INVALID_RESOURCE_ID" }] });
    }
    const m = u.pathname.match(/^\/v1\/billing\/subscriptions\/([^/]+)(\/transactions)?$/);
    if (m && !m[2]) return reply(200, paypal.subscription);
    if (m && m[2] === "/transactions") return reply(200, { transactions: paypal.transactions });
    throw new Error(`unexpected PayPal call ${method} ${u.pathname}`);
  };
});

// --- database stand-in helpers ----------------------------------------------
const KINDS = ["upsert", "update", "insert", "delete"];
const opKind = (op) => KINDS.find((k) => op.steps.some((s) => s[0] === k)) ?? "select";
const db = (handlers) => (op) => {
  const key = `${op.table}:${opKind(op)}`;
  if (!handlers[key]) throw new Error(`unexpected database ${key}`);
  return handlers[key](op);
};
const writes = (state) =>
  state.calls
    .filter((c) => c.table && opKind(c) !== "select")
    .map((c) => {
      const step = c.steps.find((s) => s[0] === opKind(c));
      return { table: c.table, kind: opKind(c), data: step[1], options: step[2] };
    });

const SIGNED_HEADERS = {
  "paypal-auth-algo": "SHA256withRSA",
  "paypal-cert-url": "https://api.sandbox.paypal.com/v1/notifications/certs/CERT-1",
  "paypal-transmission-id": "TX-1",
  "paypal-transmission-sig": "sig",
  "paypal-transmission-time": "2026-11-29T12:00:00Z",
};
const hookRequest = (event) => ({ text: async () => JSON.stringify(event), headers: new Headers(SIGNED_HEADERS) });
const saleEvent = { id: "EV-SALE", event_type: "PAYMENT.SALE.COMPLETED", resource: { id: "SALE-1", billing_agreement_id: SUB } };
const sale = (value) => ({
  id: "SALE-1",
  status: "COMPLETED",
  time: new Date(Date.now() - 3600000).toISOString(),
  amount_with_breakdown: { gross_amount: { currency_code: "USD", value } },
});
const onPlan = (planId) => ({ id: SUB, status: "ACTIVE", plan_id: planId, custom_id: USER.id });

// An existing legacy subscriber's row, as stored before this change.
const legacyRow = (planId, cycle, amount) => ({
  id: 7, status: "premium", expires_at: FUTURE(), payment_provider: "paypal", paypal_subscription_id: SUB,
  paypal_plan_id: planId, plan: cycle === "monthly" ? "premium_monthly" : "premium_annual", billing_cycle: cycle, amount,
  started_at: "2025-01-15T10:00:00.000Z", cancelled_at: null,
});

const paymentDb = (row) => db({
  "payment_history:select": () => ({ data: null, error: null }),
  "paypal_refund_events:select": () => ({ data: [], error: null }),
  "subscriptions:select": () => ({ data: row, error: null }),
  "subscriptions:upsert": () => ({ data: { id: 7 }, error: null }),
  "payment_history:upsert": () => ({ error: null }),
});

async function deliverSale(planId, value, row = null) {
  paypal.subscription = onPlan(planId);
  const paid = sale(value);
  paypal.transactions = [paid];
  const state = resetState({ result: paymentDb(row) });
  const { value: res, logs } = await captureLogs(() => webhook(hookRequest(saleEvent)));
  return { res, state, logs, paid };
}

// --- legacy renewals ---------------------------------------------------------
for (const [label, planId, cycle, value, amount, plan] of [
  ["legacy $16 monthly", "P-MONTHLY", "monthly", "16.00", 16, "premium_monthly"],
  ["legacy $170 annual", "P-ANNUAL", "annual", "170.00", 170, "premium_annual"],
]) {
  test(`${label} renewal still extends Premium and keeps the subscriber's original plan, price and start date`, async () => {
    const row = legacyRow(planId, cycle, amount);
    const { res, state, paid } = await deliverSale(planId, value, row);
    assert.equal(res.status, 200);
    const [sub, history] = writes(state);
    assert.equal(sub.table, "subscriptions");
    assert.equal(sub.data.status, "premium");
    assert.equal(sub.data.plan, plan);
    assert.equal(sub.data.billing_cycle, cycle);
    assert.equal(sub.data.amount, amount, "legacy price kept, not repriced to 54");
    assert.equal(sub.data.currency, "USD");
    assert.equal(sub.data.paypal_plan_id, planId, "still on the legacy plan");
    assert.equal(sub.data.started_at, row.started_at, "original start date kept");
    assert.equal(sub.data.expires_at, paidUntil(paid.time, cycle).toISOString());
    assert.equal(history.table, "payment_history");
    assert.equal(history.data.amount, amount);
    assert.equal(history.data.transaction_reference, "SALE-1");
    assert.deepEqual(history.options, { onConflict: "payment_provider,transaction_reference", ignoreDuplicates: true },
      "an already-recorded payment is never overwritten");
  });

  test(`${label} renewal works even while the new plan id is not configured`, async () => {
    setEnv({ PAYPAL_PLAN_ID_ANNUAL_54: undefined });
    const { res, state } = await deliverSale(planId, value, legacyRow(planId, cycle, amount));
    assert.equal(res.status, 200);
    assert.equal(writes(state)[0].data.amount, amount);
  });
}

// --- new plan ----------------------------------------------------------------
test("new plan: exactly $54 grants a year of Premium, recorded at $54 on the new plan", async () => {
  const { res, state, paid } = await deliverSale("P-ANNUAL-54", "54.00");
  assert.equal(res.status, 200);
  const [sub, history] = writes(state);
  assert.equal(sub.data.status, "premium");
  assert.equal(sub.data.plan, "premium_annual");
  assert.equal(sub.data.billing_cycle, "annual");
  assert.equal(sub.data.amount, 54);
  assert.equal(sub.data.paypal_plan_id, "P-ANNUAL-54");
  assert.equal(sub.data.expires_at, paidUntil(paid.time, "annual").toISOString());
  assert.equal(history.data.amount, 54);
});

// --- rejected payments -------------------------------------------------------
const rejected = async (label, planId, value) => {
  const { res, state, logs } = await deliverSale(planId, value);
  assert.equal(res.status, 200, `${label}: acknowledged so PayPal stops redelivering`);
  assert.deepEqual(writes(state), [], `${label}: nothing written, no Premium`);
  const delivery = logs.map(([, text]) => text).find((t) => t.includes('"paypal_webhook"'));
  assert.match(delivery, /payment rejected: amount /, `${label}: rejected for the amount`);
};

test("a $54 payment on a legacy plan id is rejected", async () => {
  await rejected("$54 on legacy annual", "P-ANNUAL", "54.00");
  await rejected("$54 on legacy monthly", "P-MONTHLY", "54.00");
});

test("a $170 (or $16) payment on the new plan id is rejected", async () => {
  await rejected("$170 on new plan", "P-ANNUAL-54", "170.00");
  await rejected("$16 on new plan", "P-ANNUAL-54", "16.00");
  await rejected("$53.99 on new plan", "P-ANNUAL-54", "53.99");
  await rejected("$54.01 on new plan", "P-ANNUAL-54", "54.01");
});

test("legacy plans reject anything but their own amount", async () => {
  await rejected("$170 on legacy monthly", "P-MONTHLY", "170.00");
  await rejected("$16 on legacy annual", "P-ANNUAL", "16.00");
});

test("unknown plan ids are ignored without touching the database", async () => {
  for (const planId of ["P-SOMEONE-ELSE", "p-annual-54", ""]) {
    paypal.subscription = onPlan(planId);
    paypal.transactions = [sale("54.00")];
    const state = resetState({ result: () => { throw new Error("no database access expected"); } });
    const { value: res } = await captureLogs(() => webhook(hookRequest(saleEvent)));
    assert.equal(res.status, 200, JSON.stringify(planId));
    assert.deepEqual(state.calls, [], JSON.stringify(planId));
  }
});

test("the new plan is unknown (ignored) while PAYPAL_PLAN_ID_ANNUAL_54 is not configured", async () => {
  setEnv({ PAYPAL_PLAN_ID_ANNUAL_54: undefined });
  paypal.subscription = onPlan("P-ANNUAL-54");
  paypal.transactions = [sale("54.00")];
  const state = resetState({ result: () => { throw new Error("no database access expected"); } });
  const { value: res } = await captureLogs(() => webhook(hookRequest(saleEvent)));
  assert.equal(res.status, 200);
  assert.deepEqual(state.calls, []);
});

test("a new plan id misconfigured as a legacy id: legacy $170 still renews, $54 is rejected, the error names variables only", async () => {
  setEnv({ PAYPAL_PLAN_ID_ANNUAL_54: "P-ANNUAL" });
  const ok = await deliverSale("P-ANNUAL", "170.00", legacyRow("P-ANNUAL", "annual", 170));
  assert.equal(ok.res.status, 200);
  assert.equal(writes(ok.state)[0].data.amount, 170);
  const errors = ok.logs.filter(([kind]) => kind === "error").map(([, text]) => text).join("\n");
  assert.match(errors, /PAYPAL_PLAN_ID_ANNUAL_54/);
  assert.doesNotMatch(errors, /P-ANNUAL|test-client/, "no plan id or credential values in logs");

  await rejected("$54 on the duplicated id", "P-ANNUAL", "54.00");
});

// --- lifecycle and failed-payment records ------------------------------------
test("lifecycle events on a legacy subscription change only status fields, never plan or price", async () => {
  paypal.subscription = { ...onPlan("P-MONTHLY"), status: "CANCELLED" };
  const state = resetState({
    result: db({ "subscriptions:select": () => ({ data: legacyRow("P-MONTHLY", "monthly", 16), error: null }), "subscriptions:update": () => ({ error: null }) }),
  });
  const { value: res } = await captureLogs(() => webhook(hookRequest({ id: "EV-C", event_type: "BILLING.SUBSCRIPTION.CANCELLED", resource: { id: SUB } })));
  assert.equal(res.status, 200);
  const [update, ...rest] = writes(state);
  assert.deepEqual(rest, []);
  assert.deepEqual(Object.keys(update.data).sort(), ["cancelled_at", "status", "updated_at"]);
});

test("a failed legacy renewal is recorded at the legacy plan's amount, without overwriting earlier records", async () => {
  for (const [planId, cycle, amount] of [["P-MONTHLY", "monthly", 16], ["P-ANNUAL", "annual", 170], ["P-ANNUAL-54", "annual", 54]]) {
    paypal.subscription = onPlan(planId);
    const state = resetState({
      result: db({ "subscriptions:select": () => ({ data: legacyRow(planId, cycle, amount), error: null }), "payment_history:upsert": () => ({ error: null }) }),
    });
    const { value: res } = await captureLogs(() => webhook(hookRequest({ id: "EV-F", event_type: "BILLING.SUBSCRIPTION.PAYMENT.FAILED", resource: { id: SUB } })));
    assert.equal(res.status, 200);
    const [failed, ...rest] = writes(state);
    assert.deepEqual(rest, [], planId);
    assert.equal(failed.data.amount, amount, planId);
    assert.equal(failed.data.payment_status, "failed");
    assert.equal(failed.options.ignoreDuplicates, true);
  }
});

// --- checkout is unchanged ---------------------------------------------------
// --- checkout: new sales only on the USD 54 plan (Step 6) ---------------------
const notSuspended = () => ({ data: false, error: null });
const lapsed = () => db({ "subscriptions:select": () => ({ data: { status: "expired", expires_at: PAST(), payment_provider: "paypal" }, error: null }) });
const startCheckout = (body) => checkout({ json: async () => body, nextUrl: { origin: "https://origin.test" } });

test("checkout creates new PayPal subscriptions only on the USD 54 plan", async () => {
  const state = resetState({ user: USER, rpc: notSuspended, result: lapsed() });
  const res = await startCheckout({ cycle: "annual", currency: "USD" });
  assert.equal(res.status, 200);
  assert.equal(requests.find((r) => r.path === "/v1/billing/subscriptions").body.plan_id, "P-ANNUAL-54");
  assert.deepEqual(writes(state), []);
});

test("checkout never falls back to a legacy plan: monthly, non-USD or old-tab requests are refused before PayPal", async () => {
  for (const body of [{ cycle: "monthly", currency: "USD" }, { cycle: "annual", currency: "EUR" }, { cycle: "monthly", currency: "JPY" }, { cycle: 12 }]) {
    requests.length = 0;
    const state = resetState({ user: USER, rpc: notSuspended, result: lapsed() });
    const res = await startCheckout(body);
    assert.equal(res.status, 400, JSON.stringify(body));
    assert.equal(res.body.error, "ScoutAfrica Premium is now available as one plan: $54 USD per year, billed annually.");
    assert.deepEqual(state.calls, [], "no sign-in or database call");
    assert.equal(requests.length, 0, "PayPal never contacted");
  }
});

test("without PAYPAL_PLAN_ID_ANNUAL_54 PayPal checkout is unavailable (503) - never a legacy plan", async () => {
  for (const env of [{ PAYPAL_PLAN_ID_ANNUAL_54: undefined }, { PAYPAL_PLAN_ID_ANNUAL_54: "P-ANNUAL" }, { PAYPAL_PLAN_ID_ANNUAL_54: "P-MONTHLY" }]) {
    setEnv(env);
    requests.length = 0;
    const state = resetState({ user: USER, rpc: notSuspended, result: lapsed() });
    const { value: res } = await captureLogs(() => startCheckout({ cycle: "annual", currency: "USD" }));
    assert.equal(res.status, 503, JSON.stringify(env));
    assert.deepEqual(res.body, { error: "PayPal is not available." });
    assert.deepEqual(state.calls, []);
    assert.equal(requests.length, 0, "no subscription created on any plan");
  }
});

test("checkout-status: PayPal is offered only when configured, switched on and the USD 54 plan is set", async () => {
  const { GET: status } = await route("paypal/checkout-status");
  for (const [env, available] of [
    [{}, true],
    [{ PAYPAL_PLAN_ID_ANNUAL_54: undefined }, false],
    [{ PAYPAL_PLAN_ID_ANNUAL_54: "P-ANNUAL" }, false], // misconfigured as a legacy id
    [{ PAYPAL_CHECKOUT_ENABLED: undefined }, false],
    [{ PAYPAL_ENV: undefined }, false],
    [{ VERCEL_ENV: "production" }, false], // Sandbox on the production deployment
  ]) {
    setEnv(env);
    requests.length = 0;
    const { value: res } = await captureLogs(() => status());
    assert.deepEqual(res.body, { available }, JSON.stringify(env));
    assert.equal(res.headers["Cache-Control"], "no-store");
    assert.equal(requests.length, 0, "no PayPal call");
  }
});

// --- the USD 54 plan must really exist at PayPal (remediation after Step 7) ---
const EXPECTED = { planId: "P-X", amount: 54, currency: "USD" };

test("plan check: only an ACTIVE plan billing exactly USD 54 once a year, no trial, no tax on top, passes", () => {
  assert.deepEqual(checkNewSalePlanDetails(paypalPlan("P-X"), EXPECTED), { ok: true });
  assert.deepEqual(checkNewSalePlanDetails(paypalPlan("P-X", {}, { pricing_scheme: { fixed_price: { value: "54", currency_code: "USD" } } }), EXPECTED), { ok: true });
  assert.deepEqual(checkNewSalePlanDetails(paypalPlan("P-X", { taxes: { percentage: "10", inclusive: true } }), EXPECTED), { ok: true }, "tax included in the price is fine");
  for (const [label, plan, why] of [
    ["missing", null, /not returned/],
    ["another plan's id", paypalPlan("P-OTHER"), /not returned/],
    ["inactive", paypalPlan("P-X", { status: "INACTIVE" }), /INACTIVE/],
    ["created, not activated", paypalPlan("P-X", { status: "CREATED" }), /CREATED/],
    ["wrong price", paypalPlan("P-X", {}, { pricing_scheme: { fixed_price: { value: "170.00", currency_code: "USD" } } }), /price is 170.00/],
    ["one cent off", paypalPlan("P-X", {}, { pricing_scheme: { fixed_price: { value: "53.99", currency_code: "USD" } } }), /price is 53.99/],
    ["wrong currency", paypalPlan("P-X", {}, { pricing_scheme: { fixed_price: { value: "54.00", currency_code: "EUR" } } }), /currency is EUR/],
    ["monthly", paypalPlan("P-X", {}, { frequency: { interval_unit: "MONTH", interval_count: 1 } }), /every 1 MONTH/],
    ["every 2 years", paypalPlan("P-X", {}, { frequency: { interval_unit: "YEAR", interval_count: 2 } }), /every 2 YEAR/],
    ["trial first", { ...paypalPlan("P-X"), billing_cycles: [{ tenure_type: "TRIAL", frequency: { interval_unit: "MONTH", interval_count: 1 }, pricing_scheme: { fixed_price: { value: "0", currency_code: "USD" } } }, ...paypalPlan("P-X").billing_cycles] }, /trial/],
    ["no price", paypalPlan("P-X", {}, { pricing_scheme: {} }), /currency is missing/],
    ["tax added on top", paypalPlan("P-X", { taxes: { percentage: "10", inclusive: false } }), /tax on top/],
  ]) {
    const check = checkNewSalePlanDetails(plan, EXPECTED);
    assert.equal(check.ok, false, label);
    assert.match(check.reason, why, label);
  }
});

const buyRequest = () => startCheckout({ cycle: "annual", currency: "USD" });
const statusRoute = async () => (await route("paypal/checkout-status")).GET;

test("plan missing, inactive, wrongly priced or unreadable at PayPal: unavailable, no subscription created, no provider detail shown", async () => {
  const GET = await statusRoute();
  for (const [planId, plan] of [
    ["P-T-MISSING", undefined],
    ["P-T-INACTIVE", paypalPlan("P-T-INACTIVE", { status: "INACTIVE" })],
    ["P-T-PRICE", paypalPlan("P-T-PRICE", {}, { pricing_scheme: { fixed_price: { value: "170.00", currency_code: "USD" } } })],
    ["P-T-CURRENCY", paypalPlan("P-T-CURRENCY", {}, { pricing_scheme: { fixed_price: { value: "54.00", currency_code: "GBP" } } })],
    ["P-T-MONTHLY", paypalPlan("P-T-MONTHLY", {}, { frequency: { interval_unit: "MONTH", interval_count: 1 } })],
    ["P-T-ERROR", "error"],
  ]) {
    setEnv({ PAYPAL_PLAN_ID_ANNUAL_54: planId });
    if (plan !== undefined) paypal.plans[planId] = plan;
    requests.length = 0;
    const { value: status, logs } = await captureLogs(() => GET());
    assert.deepEqual(status.body, { available: false }, planId);
    assert.doesNotMatch(JSON.stringify(status.body) + JSON.stringify(logs), /raw-provider-detail|test-client-secret|test-token/, `${planId}: no provider detail or credential leaked`);

    requests.length = 0;
    resetState({ user: USER, rpc: notSuspended, result: lapsed() });
    const { value: res } = await captureLogs(() => buyRequest());
    assert.deepEqual([res.status, res.body], [503, { error: "PayPal is not available." }], planId);
    assert.equal(requests.some((r) => r.path === "/v1/billing/subscriptions"), false, `${planId}: no subscription created on any plan`);
  }
});

test("a valid USD 54 plan at PayPal: available, and checkout creates the subscription on it", async () => {
  setEnv({ PAYPAL_PLAN_ID_ANNUAL_54: "P-T-VALID" });
  paypal.plans["P-T-VALID"] = paypalPlan("P-T-VALID");
  const GET = await statusRoute();
  assert.deepEqual((await GET()).body, { available: true });
  resetState({ user: USER, rpc: notSuspended, result: lapsed() });
  const res = await buyRequest();
  assert.equal(res.status, 200);
  assert.equal(requests.find((r) => r.path === "/v1/billing/subscriptions").body.plan_id, "P-T-VALID");
});

test("plan check cache: a valid plan is re-checked within 5 minutes, a failed one within 30 seconds", async () => {
  mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 11, 3, 12, 0, 0) });
  try {
    const GET = await statusRoute();
    const lookups = () => requests.filter((r) => r.path === "/v1/billing/plans/P-T-CACHE").length;
    setEnv({ PAYPAL_PLAN_ID_ANNUAL_54: "P-T-CACHE" });
    paypal.plans["P-T-CACHE"] = paypalPlan("P-T-CACHE");
    assert.deepEqual((await GET()).body, { available: true });
    paypal.plans["P-T-CACHE"] = paypalPlan("P-T-CACHE", { status: "INACTIVE" }); // deactivated at PayPal
    mock.timers.tick(4 * 60 * 1000);
    assert.deepEqual((await GET()).body, { available: true }, "still cached at 4 minutes");
    assert.equal(lookups(), 1);
    mock.timers.tick(61 * 1000);
    const { value: after } = await captureLogs(() => GET());
    assert.deepEqual(after.body, { available: false }, "re-checked after 5 minutes: no longer offered");
    assert.equal(lookups(), 2);

    paypal.plans["P-T-CACHE"] = paypalPlan("P-T-CACHE"); // re-activated
    mock.timers.tick(20 * 1000);
    assert.deepEqual((await captureLogs(() => GET())).value.body, { available: false }, "failed result cached for 30 seconds");
    mock.timers.tick(11 * 1000);
    assert.deepEqual((await GET()).body, { available: true }, "re-checked after 30 seconds");
    assert.equal(lookups(), 3);
  } finally {
    mock.timers.reset();
  }
});

test("membership pages log nothing to the browser console (no subscription data) and keep clear of the notification bell", () => {
  for (const page of ["app/membership/page.tsx", "app/components/MembershipStatus.tsx"]) {
    const src = readFileSync(page, "utf8");
    assert.doesNotMatch(src, /console\.(log|info|debug|warn|error)\(/, `${page}: no console output`);
    assert.match(src, /justify-between gap-3 mb-6 pr-14"/, `${page}: header row reserves the bell's space`);
  }
  assert.match(readFileSync("app/upgrade/page.tsx", "utf8"), /pt-16 sm:p-8/, "upgrade: heading starts below the bell on mobile");
});
