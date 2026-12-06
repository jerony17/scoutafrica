// Pure Stripe billing decisions - no imports, no I/O, so the rules that
// decide whether someone gets Premium can be unit-tested in isolation
// (tests/stripeBilling.test.mjs). The webhook (app/api/stripe/webhook/
// route.ts) does all the fetching and writing; it asks this file what the
// fetched facts mean.

// ScoutAfrica statuses the Stripe webhook may write (all allowed by the
// Production subscriptions_status_check constraint).
export type StripeAccessStatus = "premium" | "renewing" | "past_due" | "cancelled";

// Maps a Stripe subscription status onto a ScoutAfrica status. Only an
// explicitly known status changes anything:
//   active / trialing                   -> premium (renewing if it is set to
//                                          cancel at period end)
//   past_due                            -> past_due (not Premium)
//   canceled / unpaid / incomplete_expired -> cancelled
// Anything else (incomplete, paused, or a status Stripe adds later)
// returns null: the existing record is left exactly as it is.
export function mapStripeSubscriptionStatus(
  stripeStatus: string | null | undefined,
  cancelAtPeriodEnd: boolean | null | undefined
): StripeAccessStatus | null {
  switch (stripeStatus) {
    case "active":
    case "trialing":
      return cancelAtPeriodEnd ? "renewing" : "premium";
    case "past_due":
      return "past_due";
    case "canceled":
    case "unpaid":
    case "incomplete_expired":
      return "cancelled";
    default:
      return null;
  }
}

// Stripe does not deliver events in order, so a customer.subscription.updated
// snapshot taken before a cancellation can arrive after the
// customer.subscription.deleted event. A cancelled Stripe subscription never
// becomes active again (a new purchase creates a new subscription id, linked
// by checkout.session.completed), so once the row for this subscription is
// cancelled, an update event may only keep it cancelled.
export function shouldApplySubscriptionUpdate(
  currentStatus: string | null | undefined,
  nextStatus: StripeAccessStatus
): boolean {
  if (currentStatus === "cancelled" && nextStatus !== "cancelled") {
    return false;
  }
  return true;
}

// checkout.session.completed only grants Premium once Stripe reports the
// session as paid. Card, Apple Pay and Google Pay are always paid by then;
// 'unpaid' (a delayed payment method) or 'no_payment_required' grants nothing.
export function isCheckoutSessionPaid(paymentStatus: string | null | undefined): boolean {
  return paymentStatus === "paid";
}

// The columns of a subscriptions row these rules look at.
export interface StripeRowState {
  status?: string | null;
  expires_at?: string | null;
  payment_provider?: string | null;
  stripe_subscription_id?: string | null;
}

// Same rule as is_user_premium(): premium/renewing with no expiry or an
// expiry still in the future.
function hasPaidTimeLeft(row: StripeRowState, now: Date): boolean {
  if (row.status !== "premium" && row.status !== "renewing") return false;
  if (!row.expires_at) return true;
  const expiresAt = new Date(row.expires_at);
  return Number.isNaN(expiresAt.getTime()) || expiresAt.getTime() > now.getTime();
}

// The Premium status Stripe's CURRENT subscription state supports, or null
// when it supports none (cancelled, past_due, unknown). Used by every event
// that grants access, so a late or redelivered event is judged by what the
// subscription is now, not by what it was when the event was created.
function grantableStatus(
  stripeStatus: string | null | undefined,
  cancelAtPeriodEnd: boolean | null | undefined
): "premium" | "renewing" | null {
  const mapped = mapStripeSubscriptionStatus(stripeStatus, cancelAtPeriodEnd);
  return mapped === "premium" || mapped === "renewing" ? mapped : null;
}

// invoice.payment_succeeded: the access status to write, or null to leave
// access unchanged (the payment itself is still recorded). A row already
// cancelled for this subscription is never brought back, and nothing is
// granted unless Stripe currently reports the subscription as live.
export function accessAfterInvoicePaid(
  currentRowStatus: string | null | undefined,
  stripeStatus: string | null | undefined,
  cancelAtPeriodEnd: boolean | null | undefined
): "premium" | "renewing" | null {
  if (currentRowStatus === "cancelled") return null;
  return grantableStatus(stripeStatus, cancelAtPeriodEnd);
}

export type CheckoutActivation =
  | { activate: "premium" | "renewing" }
  | { activate: null; reason: string; needsReview: boolean };

// checkout.session.completed (already known to be paid): whether linking
// this subscription to the user's row may grant Premium.
//   - Stripe must currently report the subscription as live, so a session
//     redelivered after the subscription ended grants nothing.
//   - A row already cancelled for this same subscription stays cancelled.
//   - A row that still gives Premium (or is retrying a payment) through a
//     DIFFERENT subscription - another Stripe one or PayPal - is not
//     overwritten: that would orphan a subscription that keeps billing.
//     The new payment needs a manual decision (needsReview).
export function checkoutActivation(
  existing: StripeRowState | null | undefined,
  subscriptionId: string,
  stripeStatus: string | null | undefined,
  cancelAtPeriodEnd: boolean | null | undefined,
  now: Date = new Date()
): CheckoutActivation {
  const status = grantableStatus(stripeStatus, cancelAtPeriodEnd);
  if (!status) {
    return { activate: null, reason: `Stripe reports the subscription as ${stripeStatus ?? "unknown"}`, needsReview: false };
  }
  if (!existing) return { activate: status };

  if (existing.stripe_subscription_id === subscriptionId) {
    return existing.status === "cancelled"
      ? { activate: null, reason: "this subscription is already cancelled on ScoutAfrica", needsReview: false }
      : { activate: status };
  }

  const otherLive =
    hasPaidTimeLeft(existing, now) || (existing.status === "past_due" && existing.payment_provider !== "paypal");
  if (otherLive) {
    return {
      activate: null,
      reason: `the account already has a live ${existing.payment_provider ?? "unknown-provider"} subscription`,
      needsReview: true,
    };
  }
  return { activate: status };
}

// invoice.payment_failed moves only a live row to past_due. A cancelled
// (or expired, free, pending) row is left alone: past_due is not
// 'cancelled', so it would otherwise reopen the door for a late
// customer.subscription.updated to restore Premium.
export const PAST_DUE_FROM_STATUSES = ["premium", "renewing"] as const;

export type StripeCheckoutConflict = "active_paypal" | "active_stripe" | "unpaid_stripe_renewal";

// Why a NEW Stripe checkout must not start for this user:
//   - active_paypal: PayPal Premium with paid time left (PayPal keeps billing).
//   - active_stripe: a Stripe subscription with paid time left - a second
//     one would bill twice, and its webhooks would replace the first
//     subscription's id on the row, so the first one's later invoices
//     would no longer be recorded.
//   - unpaid_stripe_renewal: Stripe is still retrying a failed renewal.
// Rows without a Stripe subscription id (manually granted, Paystack-only)
// are not blocked, as before.
export function stripeCheckoutConflict(
  row: StripeRowState | null | undefined,
  now: Date = new Date()
): StripeCheckoutConflict | null {
  if (!row) return null;
  if (row.payment_provider === "paypal") {
    return hasPaidTimeLeft(row, now) ? "active_paypal" : null;
  }
  if (!row.stripe_subscription_id) return null;
  if (hasPaidTimeLeft(row, now)) return "active_stripe";
  return row.status === "past_due" ? "unpaid_stripe_renewal" : null;
}

// The fields of a Stripe Price the new-sale check reads.
export interface StripePriceDetails {
  id?: string;
  active?: boolean;
  type?: string;
  currency?: string;
  unit_amount?: number | null;
  billing_scheme?: string;
  tax_behavior?: string | null;
  recurring?: {
    interval?: string;
    interval_count?: number;
    usage_type?: string;
    trial_period_days?: number | null;
  } | null;
  product?: string | { active?: boolean; deleted?: boolean } | null;
}

export type PriceCheck = { ok: true } | { ok: false; reason: string };

// Whether the configured Stripe Price (STRIPE_PRICE_ID_ANNUAL_54) is exactly
// the one plan new customers may buy: active, recurring once a year, a fixed
// USD 54.00 per unit, no tax added on top, no trial. Anything else - including a
// legacy monthly/USD 170 price put into the variable by mistake - fails, and
// card checkout stays closed rather than charging a different amount.
export function checkNewSalePriceDetails(
  price: StripePriceDetails | null | undefined,
  expected: { priceId: string; amountMinor: number; currency: string }
): PriceCheck {
  if (!price || price.id !== expected.priceId) return { ok: false, reason: "price not returned by Stripe" };
  if (price.active !== true) return { ok: false, reason: "price is not active" };
  if (typeof price.product === "object" && price.product && (price.product.deleted || price.product.active === false)) {
    return { ok: false, reason: "price's product is not active" };
  }
  if (price.type !== "recurring" || !price.recurring) return { ok: false, reason: `price type is ${price.type ?? "missing"}, expected recurring` };
  const { interval, interval_count: count, usage_type: usage, trial_period_days: trialDays } = price.recurring;
  if (interval !== "year" || count !== 1) return { ok: false, reason: `price bills every ${count ?? "?"} ${interval ?? "?"}, expected 1 year` };
  if (usage !== undefined && usage !== "licensed") return { ok: false, reason: `price usage type is ${usage}, expected licensed` };
  if (trialDays) return { ok: false, reason: "price has a trial period" };
  if (price.billing_scheme !== undefined && price.billing_scheme !== "per_unit") return { ok: false, reason: `price billing scheme is ${price.billing_scheme}, expected per_unit` };
  if (price.currency?.toLowerCase() !== expected.currency.toLowerCase()) return { ok: false, reason: `price currency is ${price.currency ?? "missing"}, expected ${expected.currency}` };
  if (price.unit_amount !== expected.amountMinor) return { ok: false, reason: `price amount is ${price.unit_amount ?? "missing"}, expected ${expected.amountMinor}` };
  // Exclusive tax behaviour adds tax on top of the amount - refused, as is a
  // missing value. "unspecified" is accepted because checkout never
  // calculates tax (automatic_tax disabled, no tax rates), so Stripe charges
  // exactly unit_amount at checkout and on every renewal; the checkout route
  // also checks each new session's total and tax before the customer sees it.
  // Revisit this if Stripe Tax is ever enabled for checkout.
  if (price.tax_behavior !== "inclusive" && price.tax_behavior !== "unspecified") {
    return { ok: false, reason: `price tax behavior is ${price.tax_behavior ?? "missing"}, expected inclusive or unspecified` };
  }
  return { ok: true };
}

export interface StripeSessionTotals {
  amount_total?: number | null;
  currency?: string | null;
  total_details?: { amount_tax?: number | null } | null;
}

// Whether a just-created Checkout Session charges exactly the one plan: the
// expected total, in the expected currency, with no tax added (amount_tax
// must be reported and be 0). Checked before the customer is sent to it.
export function checkNewSaleSessionTotals(
  session: StripeSessionTotals | null | undefined,
  expected: { amountMinor: number; currency: string }
): PriceCheck {
  if (!session) return { ok: false, reason: "no session returned by Stripe" };
  if (session.amount_total !== expected.amountMinor) {
    return { ok: false, reason: `session total is ${session.amount_total ?? "missing"}, expected ${expected.amountMinor}` };
  }
  if (session.currency?.toLowerCase() !== expected.currency.toLowerCase()) {
    return { ok: false, reason: `session currency is ${session.currency ?? "missing"}, expected ${expected.currency}` };
  }
  if (session.total_details?.amount_tax !== 0) {
    return { ok: false, reason: `session tax is ${session.total_details?.amount_tax ?? "missing"}, expected 0` };
  }
  return { ok: true };
}

// Stripe amounts are in the currency's smallest unit. These currencies have
// none (Stripe's zero-decimal list); every other one is divided by 100.
const ZERO_DECIMAL_CURRENCIES = new Set([
  "bif", "clp", "djf", "gnf", "jpy", "kmf", "krw", "mga", "pyg", "rwf", "ugx", "vnd", "vuv", "xaf", "xof", "xpf",
]);

export function stripeAmountToMajor(minorAmount: number, currency: string): number {
  return ZERO_DECIMAL_CURRENCIES.has(currency.toLowerCase()) ? minorAmount : minorAmount / 100;
}

// What the database functions of migration 058 (stripe_apply_renewal,
// stripe_apply_payment_adjustment) return. They make the access decision
// under a row lock and record the event id, so a duplicate delivery comes
// back as 'duplicate_event' with the first delivery's outcome.
export interface StripeApplyResult {
  outcome: string;
  previous_outcome?: string | null;
  subscription_id?: number | null;
  needs_review?: boolean;
  revoked?: boolean;
}

// Outcomes meaning the Stripe subscription is revoked on ScoutAfrica.
const REVOKED_OUTCOMES = new Set([
  "refund_full_access_revoked",
  "dispute_lost_access_revoked",
  "already_revoked",
  "revoked_not_restored",
]);

// Whether the Stripe subscription must now be cancelled at Stripe (or stay
// cancelled). Also true for a redelivered event whose FIRST delivery
// revoked access: if the cancellation failed after the revocation was
// committed, the webhook answers 500, Stripe redelivers, and this retries it.
export function mustCancelAtStripe(result: StripeApplyResult | null | undefined): boolean {
  if (!result) return false;
  const outcome = result.outcome === "duplicate_event" ? result.previous_outcome : result.outcome;
  return typeof outcome === "string" && REVOKED_OUTCOMES.has(outcome);
}

// Stripe subscription statuses that bill nothing further: no cancellation needed.
export function isStripeSubscriptionEnded(status: string | null | undefined): boolean {
  return status === "canceled" || status === "incomplete_expired";
}

// Stripe event time (unix seconds) - the order disputes are applied in.
export function eventCreatedIso(createdUnix: number): string {
  return new Date(createdUnix * 1000).toISOString();
}

// When the invoice was actually paid (Stripe's status_transitions.paid_at,
// unix seconds), not when the webhook happened to arrive.
export function invoicePaidAtIso(paidAtUnix: number | null | undefined, fallback: Date): string {
  return typeof paidAtUnix === "number" && paidAtUnix > 0
    ? new Date(paidAtUnix * 1000).toISOString()
    : fallback.toISOString();
}
