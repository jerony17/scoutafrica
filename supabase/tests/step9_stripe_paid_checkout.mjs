// Stripe SANDBOX + TEST Supabase (gdoadajmggmawiiyoaus) ONLY. A REAL, PAID
// sandbox checkout of the USD 54 / year plan, end to end:
//   1. the real checkout route creates a Checkout Session for the TEST
//      fixture account (step9_create_checkout.mjs, child process) charging
//      the configured sandbox price;
//   2. the hosted Stripe Checkout page is paid in headless Microsoft Edge
//      with Stripe's test card 4242 4242 4242 4242 (sandbox: no money moves),
//      after an American Express test card (blocked brand) and Stripe's
//      "declined" test card are each refused without completing the session;
//   3. the REAL events Stripe produced (checkout.session.completed,
//      invoice.payment_succeeded, later customer.subscription.deleted) are
//      fetched through the Stripe CLI and delivered to the real webhook route
//      (app/api/stripe/webhook/route.ts) against the TEST database - signed
//      with a throwaway local secret, so delivery order and duplicates are
//      controlled;
//   4. Premium activation, duplicates, cancellation and late events after the
//      cancellation are checked in the database.
// Database rows: on the fixture test account only, deleted at the end.
// Stripe objects: sandbox only, listed in the output.
//
//   node supabase/tests/step9_stripe_paid_checkout.mjs <screenshot dir>
import { registerHooks, stripTypeScriptTypes } from "node:module";
import { readFileSync, writeFileSync, mkdirSync, mkdtempSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { randomBytes } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";

const TEST_REF = "gdoadajmggmawiiyoaus";
const FIXTURE_USER = "d2fa8740-bc0f-472b-9aaf-f3dd0c7de49f";
// The sandbox's USD 54 / year price with tax behaviour unspecified - the same
// configuration as the Live price (price_1UiywoRgRed87rZG2CSNmurm).
const SANDBOX_PRICE_54 = "price_1UjdbJQpfkmvLNfzQEMgaIeH";
const SITE = "https://scoutafrica-step9.test";
const EDGE = "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe";
const root = new URL("../../", import.meta.url);
const shots = process.argv[2] ?? mkdtempSync(join(tmpdir(), "step9-"));
mkdirSync(shots, { recursive: true });

// --- environment: TEST database only ------------------------------------------
const envFile = Object.fromEntries(
  readFileSync(new URL(".env.local", root), "utf8").split(/\r?\n/)
    .filter((l) => /^[A-Z0-9_]+=/.test(l))
    .map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1).trim().replace(/^["']|["']$/g, "")])
);
const origin = new URL(envFile.NEXT_PUBLIC_SUPABASE_URL).origin;
if (origin !== `https://${TEST_REF}.supabase.co`) {
  console.error("refused: .env.local does not point at the TEST project");
  process.exit(2);
}
process.env.NEXT_PUBLIC_SUPABASE_URL = origin;
process.env.SUPABASE_SERVICE_ROLE_KEY = envFile.SUPABASE_SERVICE_ROLE_KEY;
process.env.STRIPE_WEBHOOK_SECRET = `whsec_step9${randomBytes(16).toString("hex")}`;
// Sandbox mode for the app's Stripe mode rules (app/lib/stripeMode.ts). A mode
// marker, not a credential: the routes' Stripe client is replaced by
// 058_stripe_cli.mjs, whose real API calls use the logged-in Sandbox CLI (or
// the Sandbox restricted key); this value is never sent anywhere.
process.env.STRIPE_SECRET_KEY = "sk_test_mode_marker_not_a_credential";
delete process.env.VERCEL_ENV; // never the Production deployment
process.env.NEXT_PUBLIC_STRIPE_ENABLED = "true"; // card checkout on, as when activated

// --- the real webhook route; only next/server, server-only and lib/stripe replaced
const ADAPTER = new URL("supabase/tests/058_stripe_cli.mjs", root).href;
const stub = (src) => `data:text/javascript,${encodeURIComponent(src)}`;
const STUBS = {
  "next/server": stub(`export class NextRequest {}
    export class NextResponse { static json(body, init = {}) { return { body, status: init.status ?? 200 }; } }`),
  "server-only": stub("export {};"),
};
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (STUBS[specifier]) return { url: STUBS[specifier], shortCircuit: true };
    const base = specifier.split("/").pop();
    if (specifier.startsWith(".") && base === "stripe" && context.parentURL?.includes("/app/api/stripe/")) {
      return { url: ADAPTER, shortCircuit: true };
    }
    if (specifier.startsWith(".") && !/\.[a-z]+$/i.test(base) && context.parentURL?.endsWith(".ts")) {
      return nextResolve(`${specifier}.ts`, context);
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url.startsWith("file:") && url.endsWith(".ts")) {
      const source = stripTypeScriptTypes(readFileSync(fileURLToPath(url), "utf8"), { mode: "transform", sourceUrl: url });
      return { format: "module", source, shortCircuit: true };
    }
    return nextLoad(url, context);
  },
});
const { POST: webhook } = await import(new URL("app/api/stripe/webhook/route.ts", root).href);
const { supabaseAdmin: db } = await import(new URL("app/lib/supabaseAdmin.ts", root).href);
const { cli, stripe } = await import(ADAPTER);

// --- helpers -------------------------------------------------------------------
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const created = { stripe: [], dbRowsDeleted: null };
const check = (label, actual, expected) => {
  const pass = JSON.stringify(actual) === JSON.stringify(expected);
  results.push({ label, pass, ...(pass ? {} : { actual, expected }) });
  return pass;
};
const routeLogs = [];
async function deliver(event) {
  const payload = JSON.stringify(event);
  const sig = stripe.webhooks.generateTestHeaderString({ payload, secret: process.env.STRIPE_WEBHOOK_SECRET });
  const saved = { log: console.log, warn: console.warn, error: console.error };
  for (const k of ["log", "warn", "error"]) console[k] = (...a) => routeLogs.push(`[${k}] ${a.map(String).join(" ")}`.slice(0, 300));
  try {
    return (await webhook({ text: async () => payload, headers: { get: (h) => (h === "stripe-signature" ? sig : null) } })).status;
  } finally {
    Object.assign(console, saved);
  }
}
async function findEvent(type, match, timeoutMs = 120000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const hits = cli("get", "/v1/events", { type, limit: 100 }).data.filter((e) => match(e.data.object)).sort((a, b) => a.created - b.created);
    if (hits.length) return hits;
    await sleep(3000);
  }
  throw new Error(`no ${type} event found in time`);
}
async function rowState() {
  const { data: row } = await db.from("subscriptions")
    .select("id, status, plan, billing_cycle, amount, currency, payment_provider, stripe_subscription_id, expires_at, cancelled_at")
    .eq("user_id", FIXTURE_USER).maybeSingle();
  const { data: premium } = await db.rpc("is_user_premium", { p_user_id: FIXTURE_USER });
  return { row, premium };
}

// --- precondition: fixture has no subscription row ---------------------------
const { data: existingRows } = await db.from("subscriptions").select("id").eq("user_id", FIXTURE_USER);
if (existingRows.length) {
  console.error("refused: the fixture account already has a subscription row");
  process.exit(2);
}
const { data: fixture } = await db.auth.admin.getUserById(FIXTURE_USER);

let rowId = null;
let subId = null;
try {
  // 1. Real route -> real sandbox Checkout Session (child process).
  const child = spawnSync(process.execPath, [fileURLToPath(new URL("supabase/tests/step9_create_checkout.mjs", root)), FIXTURE_USER, fixture.user.email, SANDBOX_PRICE_54, SITE], { encoding: "utf8" });
  const answer = JSON.parse(child.stdout.trim().split("\n").at(-1));
  check("checkout route: 200 with a Stripe-hosted URL", [answer.status, /^https:\/\/checkout\.stripe\.com\//.test(answer.url ?? "")], [200, true]);
  const sessionId = answer.url.match(/(cs_test_[A-Za-z0-9]+)/)[1];
  created.stripe.push(sessionId);
  const s0 = cli("get", `/v1/checkout/sessions/${sessionId}`, { "expand[]": "line_items" });
  check("session: USD 54.00/year via the configured price (tax behaviour unspecified, like Live), no tax added, test mode",
    [s0.livemode, s0.amount_total, s0.currency, s0.line_items.data[0].price.id, s0.line_items.data[0].price.recurring.interval, s0.line_items.data[0].price.tax_behavior, s0.automatic_tax.enabled, s0.client_reference_id],
    [false, 5400, "usd", SANDBOX_PRICE_54, "year", "unspecified", false, FIXTURE_USER]);

  // 2. Pay the hosted page in headless Edge with the Stripe test card.
  // The card form lives in Stripe's cross-origin "Secure payment input frame".
  // Site isolation is off in this throwaway test browser only, so that frame
  // stays in the page's process and is reachable through its own JavaScript
  // context (Runtime.executionContextCreated) - nothing here bypasses Stripe.
  const edge = spawn(EDGE, ["--headless=new", "--remote-debugging-port=9336", `--user-data-dir=${mkdtempSync(join(tmpdir(), "step9-edge-"))}`, "--no-first-run", "--disable-gpu", "--window-size=1280,1000",
    "--disable-site-isolation-trials", "--disable-features=IsolateOrigins,site-per-process", "about:blank"], { stdio: "ignore" });
  let wsUrl;
  for (let i = 0; i < 50 && !wsUrl; i++) {
    try { wsUrl = (await (await fetch("http://127.0.0.1:9336/json/version")).json()).webSocketDebuggerUrl; } catch { await sleep(300); }
  }
  const ws = new WebSocket(wsUrl);
  await new Promise((r) => ws.addEventListener("open", r, { once: true }));
  let seq = 0;
  const pending = new Map();
  const stripeContexts = [];
  ws.addEventListener("message", (m) => {
    const msg = JSON.parse(m.data);
    if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); }
    if (msg.method === "Runtime.executionContextCreated" && /(js|checkout)\.stripe\.com/.test(msg.params.context.origin)) stripeContexts.push(msg.params.context.id);
  });
  const send = (method, params = {}, sessionId2) => new Promise((resolve, reject) => {
    const id = ++seq;
    pending.set(id, (msg) => (msg.error ? reject(new Error(`${method}: ${msg.error.message}`)) : resolve(msg.result)));
    ws.send(JSON.stringify({ id, method, params, ...(sessionId2 ? { sessionId: sessionId2 } : {}) }));
  });
  const { targetId } = await send("Target.createTarget", { url: "about:blank" });
  const { sessionId: S } = await send("Target.attachToTarget", { targetId, flatten: true });
  await send("Page.enable", {}, S);
  await send("Runtime.enable", {}, S);
  await send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 1000, deviceScaleFactor: 1, mobile: false }, S);
  const evaluateIn = async (contextId, expr) =>
    (await send("Runtime.evaluate", { expression: expr, returnByValue: true, awaitPromise: true, ...(contextId ? { contextId } : {}) }, S)).result.value;
  const evaluate = (expr) => evaluateIn(null, expr);
  const shot = async (name) => writeFileSync(join(shots, `${name}.png`), Buffer.from((await send("Page.captureScreenshot", { format: "png" }, S)).data, "base64"));
  // Stripe shows one of two card forms: the payment element (several payment
  // methods, inside a js.stripe.com frame) or, when the session allows cards
  // only, its own card form in the checkout.stripe.com page.
  const FORMS = [
    { number: "#payment-numberInput", expiry: "#payment-expiryInput", cvc: "#payment-cvcInput", name: "#payment-nameInput", postal: "#payment-postalCodeInput", linkOptIn: "#payment-linkOptInInput", submit: '[data-testid="payment-form-submit-button"]' },
    { number: "#cardNumber", expiry: "#cardExpiry", cvc: "#cardCvc", name: "#billingName", postal: "#billingPostalCode", linkOptIn: "#enableStripePass", submit: '[data-testid="hosted-payment-submit-button"]' },
  ];
  // The JavaScript context of the frame holding the card form, and which form it is.
  const formContext = async () => {
    for (let i = 0; i < 60; i++) {
      for (const id of [...stripeContexts].reverse()) {
        for (const form of FORMS) {
          const found = await evaluateIn(id, `!!document.querySelector(${JSON.stringify(form.number)})`).catch(() => false);
          if (found) return { ctx: id, form };
        }
      }
      await sleep(500);
    }
    await shot("timeout-card-form");
    throw new Error("timed out waiting for the card form");
  };
  // Replaces the field's current text (selected first, then typed over).
  const typeInto = async (ctx, selector, text) => {
    await evaluateIn(ctx, `(() => { const e = document.querySelector(${JSON.stringify(selector)}); e.scrollIntoView({ block: "center" }); e.focus(); e.select?.(); return true; })()`);
    await send("Input.insertText", { text }, S);
    await sleep(200);
  };

  try {
    await send("Page.navigate", { url: answer.url }, S);
    const { ctx, form } = await formContext();
    check("hosted page shows USD 54.00 per year", await evaluate(`/\\$54\\.00/.test(document.body.innerText) && /per\\s*year/i.test(document.body.innerText)`), true);
    const pageText = () => evaluateIn(ctx, "document.body.innerText");
    check("card form: no non-card payment method listed", /konbini|bank transfer|paypay|cash app|amazon pay/i.test(await pageText()), false);
    const pay = async (card, cvc, label) => {
      await typeInto(ctx, form.number, card);
      await typeInto(ctx, form.expiry, "1234");
      await typeInto(ctx, form.cvc, cvc);
      if (await evaluateIn(ctx, `!!document.querySelector(${JSON.stringify(form.name)})`)) await typeInto(ctx, form.name, "Step9 Sandbox Tester");
      if (await evaluateIn(ctx, `!!document.querySelector(${JSON.stringify(form.postal)})`)) await typeInto(ctx, form.postal, "10001");
      // Don't enrol the test buyer in Link (it would ask for a phone number).
      await evaluateIn(ctx, `(() => { const c = document.querySelector(${JSON.stringify(form.linkOptIn)}); if (c && c.checked) c.click(); return true; })()`);
      await shot(`1-filled-${label}`);
      await evaluateIn(ctx, `document.querySelector(${JSON.stringify(form.submit)}).click()`);
    };
    // Refused cards first: the session must stay open and unpaid after each.
    const refused = async (card, cvc, label, message) => {
      await pay(card, cvc, label);
      let text = "";
      for (let i = 0; i < 20 && !message.test(text); i++) { await sleep(1000); text = await pageText(); }
      await shot(`1-refused-${label}`);
      const s = cli("get", `/v1/checkout/sessions/${sessionId}`);
      check(`${label}: refused on the page, session still open and unpaid`, [message.test(text), s.status, s.payment_status], [true, "open", "unpaid"]);
      if (!message.test(text)) results.push({ label: `${label}: page text`, pass: false, actual: text.slice(0, 400) });
    };
    // American Express test card - blocked by the session (brands_blocked).
    await refused("378282246310005", "1234", "american-express", /not (supported|accepted)|does not accept|doesn't accept|isn't supported|not allowed/i);
    // Stripe's "generic decline" test card.
    await refused("4000000000000002", "123", "declined-card", /declined/i);
    await pay("4242424242424242", "123", "visa");
  } finally {
    // Paid when Stripe says so - read from Stripe, not the page.
    let paid = null;
    for (let i = 0; i < 40 && !paid; i++) {
      const s = cli("get", `/v1/checkout/sessions/${sessionId}`);
      if (s.status === "complete") paid = s;
      else await sleep(3000);
    }
    await shot("2-after-submit").catch(() => {});
    ws.close();
    edge.kill();
    if (!paid) throw new Error("Checkout Session was not completed");
    check("Stripe: session complete and paid; subscription created", [paid.status, paid.payment_status, typeof paid.subscription], ["complete", "paid", "string"]);
    subId = paid.subscription;
    created.stripe.push(subId, paid.customer);
  }

  const sub = cli("get", `/v1/subscriptions/${subId}`);
  const item = sub.items.data[0];
  check("Stripe subscription: active, USD 54/year on the configured price",
    [sub.status, item.price.id, item.price.unit_amount, item.price.recurring.interval, sub.livemode], ["active", SANDBOX_PRICE_54, 5400, "year", false]);
  const latestInvoice = cli("get", `/v1/invoices/${sub.latest_invoice}`);
  check("Stripe invoice: paid USD 54.00, no tax added", [latestInvoice.status, latestInvoice.amount_paid, latestInvoice.currency, latestInvoice.total_taxes?.length ?? 0], ["paid", 5400, "usd", 0]);

  // Before any webhook: no Premium.
  check("before the webhook: no Premium yet (nothing granted by the redirect alone)", (await rowState()).premium, false);

  // 3. Real events -> real webhook route -> TEST database.
  const [csEvent] = await findEvent("checkout.session.completed", (o) => o.id === sessionId);
  const [invEvent] = await findEvent("invoice.payment_succeeded", (o) => o.id === sub.latest_invoice);
  check("real checkout.session.completed delivered (signed) -> 200", await deliver(csEvent), 200);
  let st = await rowState();
  rowId = st.row?.id ?? null;
  const expiresDays = st.row ? (new Date(st.row.expires_at) - Date.now()) / 86400000 : null;
  check("Premium activated: premium_annual, annual, USD 54, Stripe, this subscription",
    [st.row?.status, st.row?.plan, st.row?.billing_cycle, Number(st.row?.amount), st.row?.currency, st.row?.payment_provider, st.row?.stripe_subscription_id],
    ["premium", "premium_annual", "annual", 54, "USD", "stripe", subId]);
  check("access runs one year (expires 364-367 days out)", expiresDays !== null && expiresDays > 364 && expiresDays < 367, true);
  check("is_user_premium() true", st.premium, true);

  check("real invoice.payment_succeeded delivered -> 200", await deliver(invEvent), 200);
  const { data: payments } = await db.from("payment_history").select("transaction_reference, amount, currency, payment_status").eq("subscription_id", rowId);
  check("payment history: exactly one row, USD 54, success",
    payments.map((p) => [p.transaction_reference, Number(p.amount), p.currency, p.payment_status]), [[sub.latest_invoice, 54, "USD", "success"]]);

  // Duplicates: Stripe redelivers the same events.
  check("duplicate checkout.session.completed -> 200", await deliver(csEvent), 200);
  check("duplicate invoice.payment_succeeded -> 200", await deliver(invEvent), 200);
  const { data: payments2 } = await db.from("payment_history").select("id").eq("subscription_id", rowId);
  const { data: events } = await db.from("stripe_webhook_events").select("stripe_event_id, outcome").eq("stripe_subscription_id", subId);
  st = await rowState();
  check("after duplicates: still one payment, still Premium, invoice event recorded once",
    [payments2.length, st.row.status, events.filter((e) => e.stripe_event_id === invEvent.id).length], [1, "premium", 1]);

  // 4. Cancellation at Stripe -> real customer.subscription.deleted.
  const canceled = cli("delete", `/v1/subscriptions/${subId}`);
  check("Stripe: subscription cancelled", canceled.status, "canceled");
  const [delEvent] = await findEvent("customer.subscription.deleted", (o) => o.id === subId);
  check("real customer.subscription.deleted delivered -> 200", await deliver(delEvent), 200);
  st = await rowState();
  check("after cancellation: row cancelled, no Premium", [st.row.status, Boolean(st.row.cancelled_at), st.premium], ["cancelled", true, false]);

  // Late events after the cancellation must not restore access.
  check("LATE redelivery of the real checkout.session.completed -> 200", await deliver(csEvent), 200);
  check("LATE copy of the real invoice.payment_succeeded under a new event id (SIMULATED late renewal) -> 200",
    await deliver({ ...invEvent, id: `evt_step9_late_${subId.slice(-10)}` }), 200);
  st = await rowState();
  check("after late events: still cancelled, no Premium", [st.row.status, st.premium], ["cancelled", false]);
  const { data: lateEvent } = await db.from("stripe_webhook_events").select("outcome").eq("stripe_event_id", `evt_step9_late_${subId.slice(-10)}`).maybeSingle();
  check("late renewal recorded by the database as not restored", lateEvent?.outcome, "cancelled_not_restored");
} catch (e) {
  results.push({ label: "run error", pass: false, actual: e.message });
} finally {
  // Remove every TEST database row this run created (fixture account only).
  const counts = {};
  const del = async (table, col, val) => {
    if (val == null) return;
    const { data, error } = await db.from(table).delete().eq(col, val).select();
    counts[table] = error ? `error: ${error.message}` : data.length;
  };
  await del("stripe_webhook_events", "stripe_subscription_id", subId);
  await del("payment_history", "subscription_id", rowId);
  await del("subscriptions", "user_id", FIXTURE_USER);
  created.dbRowsDeleted = counts;
}

const failed = results.filter((r) => !r.pass);
process.stdout.write(JSON.stringify({
  passed: results.length - failed.length, failed: failed.length, failures: failed,
  checks: results.map((r) => `${r.pass ? "PASS" : "FAIL"} ${r.label}`),
  sandboxObjects: created.stripe, testDatabaseCleanup: created.dbRowsDeleted, screenshots: shots,
  routeLogs: routeLogs.filter((l) => !l.startsWith("[log]")).slice(0, 20),
}, null, 1) + "\n");
process.exitCode = failed.length ? 1 : 0;
