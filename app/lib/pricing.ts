// Single source of truth for plan pricing - the checkout API routes, the
// /upgrade page and the PayPal plan registry all import this rather than
// hardcoding amounts.
//
// New customers are offered exactly ONE plan (NEW_SALE_PRICE). The old
// multi-currency monthly/annual price list is gone: no new sale can be made
// at a legacy price. Existing subscribers keep the price they signed up at:
//   - Stripe renewals never read this file (plan, cycle and amount come from
//     the subscription and invoice at Stripe);
//   - PayPal renewals are validated against LEGACY_PAYPAL_PRICES below.

export type BillingCycle = "monthly" | "annual";

// === New sales ===
// USD 54 per year, tax included in that price (no tax is added on top).
// No monthly plan and no other currency for new sales.
export const NEW_SALE_PRICE = {
  currency: "USD",
  cycle: "annual",
  amount: 54,
  taxInclusive: true,
} as const satisfies { currency: string; cycle: BillingCycle; amount: number; taxInclusive: boolean };

// The new-sale amount for this currency and cycle, or null when that
// combination is not sold to new customers.
export function getNewSaleAmount(currency: string, cycle: string): number | null {
  return currency === NEW_SALE_PRICE.currency && cycle === NEW_SALE_PRICE.cycle ? NEW_SALE_PRICE.amount : null;
}

// === Legacy ===
// What the original PayPal plans (PAYPAL_PLAN_ID_MONTHLY / _ANNUAL) charge.
// Their renewals are validated against these, so they must never change
// while any subscriber is still on those plans. Never offered to new customers.
export const LEGACY_PAYPAL_PRICES: Readonly<Record<BillingCycle, number>> = Object.freeze({
  monthly: 16,
  annual: 170,
});

// Stripe requires amounts in the currency's smallest unit (cents) - JPY has
// no minor unit, the others do (x100).
const ZERO_DECIMAL_CURRENCIES = new Set(["JPY"]);

export function toStripeAmount(amount: number, currency: string): number {
  return ZERO_DECIMAL_CURRENCIES.has(currency.toUpperCase()) ? amount : Math.round(amount * 100);
}

export const PLAN_LABELS: Record<BillingCycle, string> = {
  monthly: "Premium Monthly",
  annual: "Premium Annual",
};

// No scheduled sweep marks a lapsed subscription 'expired' (same decision
// made for the verification system - see migration 027's history: pg_cron
// was deliberately not used for the MVP). Automatic renewals themselves
// don't need a sweep - Stripe/PayPal push renewal webhooks proactively.
// This only covers the edge case of a subscription lapsing with no
// renewal and no cancellation ever recorded - computed at display time
// instead of relying on a background job to have already flipped the
// stored status.
export type SubscriptionStatus = "free" | "premium" | "pending" | "cancelled" | "expired" | "renewing" | "past_due";

export function getEffectiveSubscriptionStatus(
  status: SubscriptionStatus | null | undefined,
  expiresAt: string | null | undefined
): SubscriptionStatus {
  if (
    (status === "premium" || status === "renewing") &&
    expiresAt &&
    new Date(expiresAt).getTime() <= Date.now()
  ) {
    return "expired";
  }
  return status || "free";
}
