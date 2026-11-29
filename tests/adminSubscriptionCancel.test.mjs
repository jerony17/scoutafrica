// Admin-controlled subscription cancellation (CEO account management).
// Decisions are tested directly; the server module and route are checked for
// the security-relevant structure. No network, no database, no provider calls.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import {
  cancellationEligibility,
  planPayPalCancellation,
  planStripeCancellation,
  maskReference,
} from "../app/lib/subscriptionCancelPlan.ts";
import { mapStripeSubscriptionStatus } from "../app/lib/stripeBilling.ts";
import { deriveAccessStatus } from "../app/lib/paypalBilling.ts";

const read = (p) => readFileSync(p, "utf8");
const row = (over) => ({ status: "premium", payment_provider: "stripe", stripe_subscription_id: "sub_123", paypal_subscription_id: null, paystack_subscription_code: null, ...over });

test("eligible: active or past-due Stripe and PayPal subscriptions", () => {
  assert.deepEqual(cancellationEligibility(row({})), { ok: true, provider: "stripe", providerSubscriptionId: "sub_123" });
  assert.equal(cancellationEligibility(row({ status: "past_due" })).ok, true);
  assert.deepEqual(cancellationEligibility(row({ payment_provider: "paypal", stripe_subscription_id: null, paypal_subscription_id: "I-ABC" })),
    { ok: true, provider: "paypal", providerSubscriptionId: "I-ABC" });
});

test("duplicate prevention: a subscription already set not to renew cannot be cancelled again", () => {
  const r = cancellationEligibility(row({ status: "renewing" }));
  assert.equal(r.ok, false);
  assert.match(r.reason, /already in place/);
});

test("not eligible: no subscription, inactive statuses, missing provider reference", () => {
  assert.equal(cancellationEligibility(null).ok, false);
  for (const status of ["cancelled", "expired", "free", "pending", null]) {
    assert.equal(cancellationEligibility(row({ status })).ok, false, `status ${status}`);
  }
  assert.equal(cancellationEligibility(row({ stripe_subscription_id: null })).ok, false);
});

test("Paystack is not cancellable from the admin panel; a Paystack row with a Stripe id is flagged for review", () => {
  const plain = cancellationEligibility(row({ payment_provider: "paystack", stripe_subscription_id: null, paystack_subscription_code: "SUB_x" }));
  assert.equal(plain.ok, false);
  assert.match(plain.reason, /Paystack dashboard/);
  const mismatch = cancellationEligibility(row({ payment_provider: "paystack" }));
  assert.equal(mismatch.ok, false);
  assert.match(mismatch.reason, /Stripe dashboard/);
});

test("Stripe plan: keep paid time for active subscriptions, stop unpaid ones now, never repeat", () => {
  assert.equal(planStripeCancellation("active", false), "cancel_at_period_end");
  assert.equal(planStripeCancellation("trialing", false), "cancel_at_period_end");
  assert.equal(planStripeCancellation("active", true), "none_already_scheduled");
  for (const s of ["past_due", "unpaid", "incomplete"]) assert.equal(planStripeCancellation(s, false), "cancel_now");
  for (const s of ["canceled", "incomplete_expired"]) assert.equal(planStripeCancellation(s, false), "none_already_cancelled");
});

test("PayPal plan: cancel unless PayPal already shows it ended", () => {
  for (const s of ["ACTIVE", "SUSPENDED", "APPROVAL_PENDING"]) assert.equal(planPayPalCancellation(s), "cancel");
  for (const s of ["CANCELLED", "EXPIRED"]) assert.equal(planPayPalCancellation(s), "none_already_cancelled");
});

test("resulting local status matches what the provider webhooks would set", () => {
  assert.equal(mapStripeSubscriptionStatus("active", true), "renewing", "period-end cancellation keeps paid time");
  assert.equal(mapStripeSubscriptionStatus("canceled", false), "cancelled", "immediate cancellation ends access");
  const future = new Date(Date.now() + 86400000).toISOString();
  const past = new Date(Date.now() - 86400000).toISOString();
  assert.equal(deriveAccessStatus("CANCELLED", future), "renewing");
  assert.equal(deriveAccessStatus("CANCELLED", past), "cancelled");
});

test("provider references are shortened for display", () => {
  assert.equal(maskReference("sub_1234567890abcdef"), "…90abcdef");
  assert.equal(maskReference(null), null);
});

const moduleSrc = read("app/lib/adminSubscriptionCancel.ts");
const routeSrc = read("app/api/admin/accounts/[id]/route.ts");

test("server-only module, never automatic: no suspension or deletion path calls it", () => {
  assert.match(moduleSrc, /^import "server-only";/);
  assert.doesNotMatch(moduleSrc, /is_account_suspended|checkAccountSuspended|account_suspensions/, "suspension plays no part");
  const suspendBranch = routeSrc.slice(routeSrc.indexOf('body.action === "suspend"'), routeSrc.indexOf('body.action === "delete"'));
  const deleteBranch = routeSrc.slice(routeSrc.indexOf('body.action === "delete"'), routeSrc.indexOf('body.action === "cancel_subscription"'));
  assert.doesNotMatch(suspendBranch + deleteBranch, /adminCancelSubscription/);
  const migration = read("supabase/migrations/057_admin_account_management.sql");
  const suspendFn = migration.slice(migration.indexOf("CREATE FUNCTION public.admin_set_account_suspension"), migration.indexOf("$function$;", migration.indexOf("CREATE FUNCTION public.admin_set_account_suspension")));
  assert.doesNotMatch(suspendFn, /subscriptions/, "suspending never touches billing");
});

test("route: admin session first, explicit confirmation required, works for active and suspended accounts alike", () => {
  const branch = routeSrc.slice(routeSrc.indexOf('body.action === "cancel_subscription"'));
  assert.match(branch, /if \(body\.confirm !== true\) \{\s+return NextResponse\.json\(\{ error: "Confirmation required" \}, \{ status: 400 \}\);/);
  assert.match(branch, /adminCancelSubscription\(admin\.user, id, body\.reason\)/);
  assert.doesNotMatch(branch.slice(0, branch.indexOf("Unknown action")), /checkAccountSuspended|is_account_suspended|account_suspensions|\.suspension\b/,
    "no suspension condition on cancellation");
});

test("audit: administrator, account, provider, subscription id, reason, result and time are recorded for every provider attempt", () => {
  assert.match(moduleSrc, /action: "subscription_cancel"/);
  for (const key of ["actor_id: actor.id", "target_user_id: targetUserId", "reason,", "provider: eligibility.provider", "subscription_row_id: row.id",
    "provider_subscription_id: eligibility.providerSubscriptionId", "details.result = result", "details.status_after = statusAfter"]) {
    assert.ok(moduleSrc.includes(key), `audit field missing: ${key}`);
  }
  const outcomeInsert = moduleSrc.lastIndexOf('.from("admin_actions")');
  assert.ok(outcomeInsert > moduleSrc.lastIndexOf("} catch (e) {"), "the outcome row is written after success AND failure paths");
  assert.match(moduleSrc, /details\.stage = "outcome";/);
  assert.match(moduleSrc, /The outcome could not be written to the audit log; the request is recorded as audit #/);
  assert.match(read("supabase/migrations/057_admin_account_management.sql"),
    /CHECK \(action IN \('suspend', 'reactivate', 'delete', 'storage_cleanup', 'subscription_cancel'\)\)/);
});

test("D1: no unlogged cancellation - the request is audited before any provider call, or nothing is sent", () => {
  const requestInsert = moduleSrc.indexOf('.from("admin_actions")');
  assert.ok(requestInsert > 0, "request audit insert present");
  const firstProviderCall = Math.min(
    ...['await import("./stripe")', "stripe.subscriptions", "getPayPalConfig()", "getSubscription(config", "cancelSubscription(config"]
      .map((s) => moduleSrc.indexOf(s, moduleSrc.indexOf("export async function adminCancelSubscription")))
      .filter((i) => i > 0)
  );
  assert.ok(requestInsert < firstProviderCall, "request audit written before the first provider call");
  const guard = moduleSrc.slice(requestInsert, firstProviderCall);
  assert.match(guard, /details: \{ \.\.\.details, stage: "requested" \}/);
  assert.match(guard, /if \(requestAuditError \|\| !requestAudit\) \{[\s\S]*?httpStatus: 503,[\s\S]*?not sent to the provider/);
  assert.ok(moduleSrc.indexOf("checkRateLimit(") < requestInsert, "a refused duplicate does not add audit rows");
  assert.match(moduleSrc, /auditId: audit\?\.id \?\? requestAudit\.id/);
});

test("failures are reported honestly: provider error, timeout (unknown outcome), PayPal not configured, local update lag", () => {
  for (const r of ['result = "provider_error"', 'result = "unknown_timeout"', 'result = "provider_unavailable"']) assert.ok(moduleSrc.includes(r), r);
  assert.match(moduleSrc, /httpStatus = 502;/);
  assert.match(moduleSrc, /httpStatus = 504;/);
  assert.match(moduleSrc, /httpStatus = 503;/);
  assert.match(moduleSrc, /the provider webhook will correct it/);
  assert.match(moduleSrc, /checkRateLimit\("admin_subscription_cancel", targetUserId, 120, 1\)/, "second concurrent request is refused");
});

test("deletion stays blocked while a subscription is active (renewing included) or past due; cancellation never deletes", () => {
  const migration = read("supabase/migrations/057_admin_account_management.sql");
  assert.match(migration, /s\.status = 'past_due' OR \(s\.status IN \('premium', 'renewing'\) AND \(s\.expires_at IS NULL OR s\.expires_at > now\(\)\)\)/);
  assert.doesNotMatch(moduleSrc, /admin_delete_account|auth\.admin\.deleteUser|from\("player"\)/);
});

test("no provider secret or provider SDK reaches the browser", () => {
  for (const file of readdirSync("app/admin/components")) {
    const src = read(path.join("app/admin/components", file));
    assert.doesNotMatch(src, /lib\/(stripe|paypal|supabaseAdmin|adminSubscriptionCancel)"|SECRET|process\.env/, `${file}`);
  }
});

test("existing customer cancellation route and webhooks are not routed through the admin module", () => {
  for (const file of ["app/api/subscription/cancel/route.ts", "app/api/stripe/webhook/route.ts", "app/api/paypal/webhook/route.ts", "app/api/paystack/webhook/route.ts"]) {
    assert.doesNotMatch(read(file), /adminSubscriptionCancel|subscriptionCancelPlan/, file);
  }
});
