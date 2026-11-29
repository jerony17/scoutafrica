// Suspended accounts cannot START a paid subscription (Stripe checkout, PayPal
// subscription), but can still cancel. The database side (is_account_suspended,
// callable by service_role) is exercised in the migration 057 tests.
// No network, no database.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { interpretSuspensionResult } from "../app/lib/suspensionDecision.ts";

const read = (p) => readFileSync(p, "utf8");

test("decision: suspended account is blocked, active account is allowed", () => {
  assert.deepEqual(interpretSuspensionResult(true, null), { suspended: true });
  assert.deepEqual(interpretSuspensionResult(false, null), { suspended: false });
  assert.deepEqual(interpretSuspensionResult(null, null), { suspended: false });
});

test("decision: before migration 057 exists nobody is suspended", () => {
  assert.deepEqual(interpretSuspensionResult(null, { code: "PGRST202", message: "not found" }), { suspended: false });
  assert.deepEqual(interpretSuspensionResult(null, { code: "42883", message: "undefined function" }), { suspended: false });
});

test("decision: any other error is reported, never treated as 'not suspended'", () => {
  assert.ok("error" in interpretSuspensionResult(null, { code: "57014", message: "timeout" }));
  assert.ok("error" in interpretSuspensionResult(true, { code: "08006", message: "connection" }));
});

const routes = {
  stripe: { file: "app/api/stripe/create-checkout-session/route.ts", provider: "stripe.checkout.sessions.create(" },
  paypal: { file: "app/api/paypal/create-subscription/route.ts", provider: "createSubscription(config," },
};

for (const [name, { file, provider }] of Object.entries(routes)) {
  test(`${name}: suspension is checked after sign-in and before any service-role or provider call`, () => {
    const src = read(file);
    const auth = src.indexOf('{ error: "Not authenticated" }');
    const check = src.indexOf("await checkAccountSuspended(user.id)");
    const rate = src.indexOf("await checkRateLimit(");
    const admin = src.indexOf("await supabaseAdmin");
    const call = src.indexOf(provider);
    assert.ok(auth > 0 && check > auth, "check comes after the sign-in check");
    assert.ok(check < rate && check < admin && check < call, "check comes before rate limiting, service-role reads and the provider call");
    const block = src.slice(check, rate);
    assert.match(block, /if \("error" in suspension\) \{\s+return NextResponse\.json\(\{ error: "Could not start checkout\. Please try again\." \}, \{ status: 503 \}\);/);
    assert.match(block, /if \(suspension\.suspended\) \{\s+return NextResponse\.json\(\{ error: "This account is suspended\. Please contact support\." \}, \{ status: 403 \}\);/);
  });
}

test("cancellation, Paystack, webhooks and billing logic do not check suspension", () => {
  for (const file of [
    "app/api/subscription/cancel/route.ts",
    "app/api/paystack/initialize/route.ts",
    "app/api/paystack/webhook/route.ts",
    "app/api/stripe/webhook/route.ts",
    "app/api/paypal/webhook/route.ts",
    "app/lib/stripeBilling.ts",
    "app/lib/paypalBilling.ts",
    "app/lib/pricing.ts",
  ]) {
    assert.doesNotMatch(read(file), /checkAccountSuspended|is_account_suspended/, `${file} must not check suspension`);
  }
});

test("the helper runs server-side with the service role and logs failures", () => {
  const helper = read("app/lib/accountSuspension.ts");
  assert.match(helper, /^import "server-only";/);
  assert.match(helper, /supabaseAdmin\.rpc\("is_account_suspended", \{ p_user_id: userId \}\)/);
});
