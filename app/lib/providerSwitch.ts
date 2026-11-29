// Pure decision for a Paystack payment landing on a user's subscription row
// (one row per user, upserted on user_id). No imports, so it can be
// unit-tested directly.
//
// Before this, the Paystack webhook switched payment_provider to "paystack"
// but left the previous Stripe customer, subscription and price ids on the
// row. The Stripe webhook finds rows by stripe_subscription_id, so a later
// event for that old Stripe subscription would overwrite the Paystack
// membership, and the admin panel showed a Stripe reference on a Paystack row.
//
// The ids are cleared only when the old Stripe subscription can no longer
// bill. If it might still be billing (premium/renewing with paid time left,
// or past_due while Stripe retries the card), they are kept and the row is
// flagged for review, so a live Stripe subscription is never disconnected
// from its record. payment_history is never touched: earlier Stripe payments
// stay recorded under their own references.

export interface PriorSubscriptionRow {
  payment_provider: string | null;
  status: string | null;
  expires_at: string | null;
  stripe_customer_id: string | null;
  stripe_subscription_id: string | null;
  price_id: string | null;
}

export const CLEARED_STRIPE_FIELDS = {
  stripe_customer_id: null,
  stripe_subscription_id: null,
  price_id: null,
} as const;

export type StripeLinkDecision =
  | { action: "none" }
  | { action: "clear"; cleared: { stripe_customer_id: string | null; stripe_subscription_id: string | null; price_id: string | null } }
  | { action: "keep_for_review"; reason: string };

// Same rule as getEffectiveSubscriptionStatus in pricing.ts.
function effectiveStatus(status: string | null, expiresAt: string | null, now: number): string {
  if ((status === "premium" || status === "renewing") && expiresAt && new Date(expiresAt).getTime() <= now) {
    return "expired";
  }
  return status || "free";
}

export function stripeLinkOnPaystackPayment(prior: PriorSubscriptionRow | null, now: number = Date.now()): StripeLinkDecision {
  if (!prior || (!prior.stripe_customer_id && !prior.stripe_subscription_id && !prior.price_id)) {
    return { action: "none" };
  }
  const cleared = {
    stripe_customer_id: prior.stripe_customer_id,
    stripe_subscription_id: prior.stripe_subscription_id,
    price_id: prior.price_id,
  };
  // A row already switched away from Stripe earlier only carries leftovers.
  if (prior.payment_provider !== "stripe") return { action: "clear", cleared };

  const effective = effectiveStatus(prior.status, prior.expires_at, now);
  if (effective === "premium" || effective === "renewing" || effective === "past_due") {
    return {
      action: "keep_for_review",
      reason: `the previous Stripe subscription is ${effective} and may still be billing`,
    };
  }
  return { action: "clear", cleared };
}
