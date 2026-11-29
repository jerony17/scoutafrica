// Pure decisions for the admin "Cancel subscription" action (no imports, so it
// can be unit-tested directly). The provider calls and the resulting local
// status live in adminSubscriptionCancel.ts, which reuses the webhooks' own
// mappings (mapStripeSubscriptionStatus / deriveAccessStatus) so the row ends
// up exactly where the provider's webhook would put it.
//
// Account suspension plays no part here: an admin may cancel billing for an
// active or a suspended account, and suspending never cancels anything.

export interface SubscriptionRowForCancel {
  status: string | null;
  payment_provider: string | null;
  stripe_subscription_id: string | null;
  paypal_subscription_id: string | null;
  paystack_subscription_code: string | null;
}

export type CancelEligibility =
  | { ok: true; provider: "stripe" | "paypal"; providerSubscriptionId: string }
  | { ok: false; reason: string };

export function cancellationEligibility(row: SubscriptionRowForCancel | null): CancelEligibility {
  if (!row) return { ok: false, reason: "This account has no subscription." };
  const status = row.status ?? "free";
  if (status === "renewing") {
    return { ok: false, reason: "Cancellation is already in place: the subscription will not renew." };
  }
  if (status !== "premium" && status !== "past_due") {
    return { ok: false, reason: `The subscription is not active (status: ${status}).` };
  }
  if (row.payment_provider === "stripe" && row.stripe_subscription_id) {
    return { ok: true, provider: "stripe", providerSubscriptionId: row.stripe_subscription_id };
  }
  if (row.payment_provider === "paypal" && row.paypal_subscription_id) {
    return { ok: true, provider: "paypal", providerSubscriptionId: row.paypal_subscription_id };
  }
  if (row.payment_provider === "paystack") {
    return {
      ok: false,
      reason: row.stripe_subscription_id
        ? "Recorded as Paystack but linked to a Stripe subscription id - review it in the Stripe dashboard before acting."
        : "Paystack subscriptions cannot be cancelled from the admin panel (Paystack checkout is disabled); use the Paystack dashboard.",
    };
  }
  return { ok: false, reason: "The subscription has no provider reference to cancel." };
}

export type StripeCancelAction = "none_already_cancelled" | "none_already_scheduled" | "cancel_now" | "cancel_at_period_end";

// Active subscriptions keep the time already paid for (cancel at period end, as
// the customer's own cancel flow does). Unpaid ones are cancelled immediately so
// Stripe stops retrying the card.
export function planStripeCancellation(stripeStatus: string, cancelAtPeriodEnd: boolean): StripeCancelAction {
  if (stripeStatus === "canceled" || stripeStatus === "incomplete_expired") return "none_already_cancelled";
  if (stripeStatus === "past_due" || stripeStatus === "unpaid" || stripeStatus === "incomplete") return "cancel_now";
  if (cancelAtPeriodEnd) return "none_already_scheduled";
  return "cancel_at_period_end";
}

export type PayPalCancelAction = "none_already_cancelled" | "cancel";

export function planPayPalCancellation(paypalStatus: string): PayPalCancelAction {
  return paypalStatus === "CANCELLED" || paypalStatus === "EXPIRED" ? "none_already_cancelled" : "cancel";
}

// Provider subscription ids are not secrets, but the panel only needs to
// recognise them.
export function maskReference(id: string | null | undefined): string | null {
  if (!id) return null;
  return id.length <= 8 ? id : `…${id.slice(-8)}`;
}
