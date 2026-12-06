// Which Stripe mode (Live or Sandbox/test) this deployment runs in, and what
// that allows. Pure rules - no network, no database - used by the checkout
// route and the webhook route, and unit-tested (tests/stripeMode.test.mjs).
//
// Two guarantees:
//   - checkout: no Checkout Session is created unless card checkout is
//     switched on (NEXT_PUBLIC_STRIPE_ENABLED === "true") and, on the Vercel
//     Production deployment, the configured key is a Live key. A Sandbox
//     session in Production could be "paid" with a public test card.
//   - webhook: a Sandbox/test event never changes anything in Production, and
//     a Live event is never silently dropped - if the key can't handle it,
//     the route answers 500 so Stripe keeps redelivering it until fixed.

export type StripeKeyMode = "live" | "test";

// Secret (sk_) and restricted (rk_) keys carry their mode in the prefix.
export function stripeKeyMode(key: string | null | undefined): StripeKeyMode | null {
  const value = key?.trim() ?? "";
  if (/^(sk|rk)_live_/.test(value)) return "live";
  if (/^(sk|rk)_test_/.test(value)) return "test";
  return null;
}

export interface StripeModeEnv {
  secretKey: string | undefined; // STRIPE_SECRET_KEY
  vercelEnv: string | undefined; // VERCEL_ENV: "production" only on the Production deployment
}

export type CheckoutBlockReason = "card_checkout_disabled" | "stripe_key_not_configured" | "production_requires_live_key";

// Why a new card checkout must be refused, or null when it may proceed.
export function checkoutBlockReason(env: StripeModeEnv & { stripeEnabledFlag: string | undefined }): CheckoutBlockReason | null {
  if (env.stripeEnabledFlag !== "true") return "card_checkout_disabled";
  const mode = stripeKeyMode(env.secretKey);
  if (!mode) return "stripe_key_not_configured";
  if (env.vercelEnv === "production" && mode !== "live") return "production_requires_live_key";
  return null;
}

// What the webhook does with a signature-verified event, by its livemode:
//   process - the event's mode matches the configured key (and, in
//             Production, both are Live);
//   ignore  - a Sandbox/test event that must change nothing (always in
//             Production; elsewhere when the key is Live). Answered 200 so
//             Stripe stops redelivering it;
//   retry   - the event may be legitimate but the configured key can't
//             handle it (e.g. a Live event with a Sandbox, missing or invalid
//             key). Answered 500 so Stripe redelivers it once fixed.
export type WebhookModeDecision =
  | { action: "process" }
  | { action: "ignore"; reason: string }
  | { action: "retry"; reason: string };

export function webhookModeDecision(eventLivemode: unknown, env: StripeModeEnv): WebhookModeDecision {
  const mode = stripeKeyMode(env.secretKey);

  if (eventLivemode === true) {
    return mode === "live"
      ? { action: "process" }
      : { action: "retry", reason: "Live event, but STRIPE_SECRET_KEY is not a Live key" };
  }

  if (eventLivemode === false) {
    if (env.vercelEnv === "production") return { action: "ignore", reason: "Sandbox/test event received by Production" };
    if (mode === "test") return { action: "process" };
    if (mode === "live") return { action: "ignore", reason: "Sandbox/test event received by a Live-key deployment" };
    return { action: "retry", reason: "Sandbox/test event, but STRIPE_SECRET_KEY is missing or invalid" };
  }

  // Stripe always sets livemode; without it the mode can't be judged.
  return { action: "retry", reason: "event has no livemode" };
}
