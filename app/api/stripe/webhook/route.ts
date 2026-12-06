import { NextRequest, NextResponse } from "next/server";
import Stripe from "stripe";
import { stripe } from "../../../lib/stripe";
import { supabaseAdmin } from "../../../lib/supabaseAdmin";
import {
  PAST_DUE_FROM_STATUSES,
  accessAfterInvoicePaid,
  checkoutActivation,
  eventCreatedIso,
  invoicePaidAtIso,
  isCheckoutSessionPaid,
  isStripeSubscriptionEnded,
  mapStripeSubscriptionStatus,
  mustCancelAtStripe,
  shouldApplySubscriptionUpdate,
  stripeAmountToMajor,
  type StripeApplyResult,
} from "../../../lib/stripeBilling";
import { webhookModeDecision } from "../../../lib/stripeMode";

const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET!;

// The status/expiry updates below find the row by stripe_subscription_id. A
// former Stripe customer who later subscribed through PayPal keeps that id
// on their row, so a late Stripe event (e.g. the old subscription finally
// being deleted after failed retries) would otherwise overwrite their live
// PayPal membership. This filter skips ONLY rows whose provider is
// 'paypal'; every Stripe, Paystack and NULL-provider row matches exactly
// as before.
const NOT_A_PAYPAL_ROW = "payment_provider.is.null,payment_provider.neq.paypal";

// SECURITY: this route trusts NOTHING from the request body until the
// signature below is verified against the raw bytes. Everything after
// that point is guaranteed to have actually come from Stripe.
export async function POST(request: NextRequest) {
  const rawBody = await request.text();
  const signature = request.headers.get("stripe-signature");

  if (!signature) {
    return NextResponse.json({ error: "Missing stripe-signature header" }, { status: 400 });
  }

  let event: Stripe.Event;

  try {
    event = stripe.webhooks.constructEvent(rawBody, signature, webhookSecret);
  } catch (err) {
    console.error("Stripe webhook signature verification failed:", err);
    return NextResponse.json({ error: "Invalid signature" }, { status: 400 });
  }

  // Only after the signature is verified: the event's mode must match this
  // deployment's (lib/stripeMode.ts). A Sandbox/test event never changes
  // anything in Production (200, so Stripe stops redelivering it); an event
  // the configured key can't handle - e.g. a Live event while the key is
  // still a Sandbox key - answers 500 so Stripe redelivers it once fixed.
  const modeDecision = webhookModeDecision(event.livemode, {
    secretKey: process.env.STRIPE_SECRET_KEY,
    vercelEnv: process.env.VERCEL_ENV,
  });
  if (modeDecision.action !== "process") {
    const line = JSON.stringify({
      msg: modeDecision.action === "ignore" ? "stripe_webhook_ignored" : "stripe_webhook_not_processed",
      event_id: event.id,
      event_type: event.type,
      livemode: event.livemode,
      reason: modeDecision.reason,
    });
    if (modeDecision.action === "ignore") {
      console.warn(line);
      return NextResponse.json({ received: true, ignored: "mode_mismatch" });
    }
    console.error(`${line} NEEDS ATTENTION: Stripe will redeliver this event.`);
    return NextResponse.json({ error: "Webhook not processed: Stripe mode misconfigured" }, { status: 500 });
  }

  try {
    switch (event.type) {
      case "checkout.session.completed":
        await handleCheckoutCompleted(event.data.object as Stripe.Checkout.Session);
        break;

      case "customer.subscription.updated":
        await handleSubscriptionUpdated(event.data.object as Stripe.Subscription);
        break;

      case "customer.subscription.deleted":
        await handleSubscriptionDeleted(event.data.object as Stripe.Subscription);
        break;

      case "invoice.payment_succeeded":
        await handleInvoicePaymentSucceeded(event, event.data.object as Stripe.Invoice);
        break;

      case "invoice.payment_failed":
        await handleInvoicePaymentFailed(event.data.object as Stripe.Invoice);
        break;

      case "charge.refunded":
        await handleChargeRefunded(event, event.data.object as Stripe.Charge);
        break;

      case "charge.dispute.created":
      case "charge.dispute.updated":
      case "charge.dispute.closed":
        await handleDispute(event, event.data.object as Stripe.Dispute);
        break;

      default:
        // Every other event type is intentionally ignored, not an error.
        break;
    }

    return NextResponse.json({ received: true });
  } catch (err) {
    console.error(`Stripe webhook handler failed for ${event.type}:`, err);
    // 500 tells Stripe to retry - the event was genuinely authentic, this
    // is a transient failure on our side (e.g. a momentary DB issue).
    return NextResponse.json({ error: "Webhook handler failed" }, { status: 500 });
  }
}

// Derives plan/billing_cycle from the Stripe Subscription's own Price
// object (price.recurring.interval) rather than from Checkout Session
// metadata - metadata is our own bookkeeping and could theoretically be
// missing or wrong; the Price's recurring interval is Stripe's own
// authoritative structure and is present on every subscription-related
// event, including renewals where no metadata is available at all. One
// implementation used by every write site below, instead of three
// separate, potentially-inconsistent derivations.
function derivePlanFields(subscription: Stripe.Subscription): {
  plan: "premium_monthly" | "premium_annual" | null;
  billing_cycle: "monthly" | "annual" | null;
} {
  const interval = subscription.items.data[0]?.price?.recurring?.interval;

  if (interval === "month") {
    return { plan: "premium_monthly", billing_cycle: "monthly" };
  }
  if (interval === "year") {
    return { plan: "premium_annual", billing_cycle: "annual" };
  }

  return { plan: null, billing_cycle: null };
}

// === checkout.session.completed ===
// Fires once, right after the customer completes payment. This is where
// we learn WHICH ScoutAfrica user just subscribed - via
// client_reference_id, set when the checkout session was created (see
// the accompanying change to create-checkout-session/route.ts). Without
// that, there is no way to link this Stripe event back to a Supabase
// user at all.
async function handleCheckoutCompleted(session: Stripe.Checkout.Session) {
  const userId = session.client_reference_id;

  if (!userId) {
    console.error(
      "checkout.session.completed has no client_reference_id - cannot identify the user. " +
        "Check that create-checkout-session/route.ts sets client_reference_id."
    );
    return;
  }

  const customerId = typeof session.customer === "string" ? session.customer : null;
  const subscriptionId = typeof session.subscription === "string" ? session.subscription : null;

  if (!subscriptionId) {
    console.error("checkout.session.completed has no subscription id - not a subscription checkout?");
    return;
  }

  // Premium only once Stripe reports the payment as taken. Acknowledged
  // with 200 (no retry): redelivering the same session would not change it.
  if (!isCheckoutSessionPaid(session.payment_status)) {
    console.error(
      `checkout.session.completed ${session.id} for user ${userId} has payment_status ` +
        `${session.payment_status} - Premium NOT activated.`
    );
    return;
  }

  // Retrieve the full subscription to get the price ID, plan/billing
  // cycle, and the real current_period_end - none of these are present
  // on the checkout session object itself.
  const subscription = await stripe.subscriptions.retrieve(subscriptionId);

  // Stripe redelivers this event, and can deliver it late. Judge it by the
  // subscription's current state and this user's current row (rules in
  // lib/stripeBilling.ts): an ended or already-cancelled subscription is
  // never brought back, and a row still live through another subscription
  // is never overwritten. Acknowledged with 200 - redelivery won't change it.
  const { data: existing, error: existingError } = await supabaseAdmin
    .from("subscriptions")
    .select("status, expires_at, payment_provider, stripe_subscription_id, started_at")
    .eq("user_id", userId)
    .maybeSingle();

  if (existingError) {
    console.error("Failed to load subscription on checkout completion:", existingError);
    throw existingError; // triggers the 500 -> Stripe retry path in the outer catch
  }

  const activation = checkoutActivation(existing, subscriptionId, subscription.status, subscription.cancel_at_period_end);
  if (!activation.activate) {
    const message =
      `checkout.session.completed ${session.id} for user ${userId} (subscription ${subscriptionId}) NOT applied: ` +
      `${activation.reason}.`;
    if (activation.needsReview) {
      console.error(`${message} NEEDS REVIEW: cancel and refund one of the subscriptions manually.`);
    } else {
      console.warn(message);
    }
    return;
  }

  const priceId = subscription.items.data[0]?.price.id || null;
  const currentPeriodEnd = new Date(subscription.items.data[0].current_period_end * 1000);
  const { plan, billing_cycle } = derivePlanFields(subscription);
  const sameSubscription = existing?.stripe_subscription_id === subscriptionId;

  // currency/amount are only available from our own Checkout Session
  // metadata (set in create-checkout-session/route.ts) - Stripe's
  // Subscription/Price object doesn't carry the same "amount the
  // customer was quoted in their chosen currency" concept in one field
  // the way our metadata does, so this one part still reads metadata.
  const currency = session.metadata?.currency || null;
  const amount = session.metadata?.amount ? Number(session.metadata.amount) : null;

  const { data: subscriptionRow, error } = await supabaseAdmin
    .from("subscriptions")
    .upsert(
      {
        user_id: userId,
        status: activation.activate, // "premium" (or "renewing" if already set to cancel at
                                     // period end) - the values is_user_premium() checks,
                                     // NOT Stripe's "active"
        plan,
        billing_cycle,
        currency,
        amount,
        payment_provider: "stripe",
        payment_method: "card",
        stripe_customer_id: customerId,
        stripe_subscription_id: subscriptionId,
        price_id: priceId,
        // A redelivery for the same subscription keeps its original start.
        started_at: sameSubscription && existing?.started_at ? existing.started_at : new Date().toISOString(),
        expires_at: currentPeriodEnd.toISOString(), // this column already IS "current_period_end"
        cancelled_at: null,
        updated_at: new Date().toISOString(),
      },
      { onConflict: "user_id" }
    )
    .select("id")
    .single();

  if (error) {
    console.error("Failed to upsert subscription on checkout completion:", error);
    throw error; // triggers the 500 -> Stripe retry path in the outer catch
  }

  // Canonical dedup key: the Stripe INVOICE id, not the Checkout Session
  // id - this is the same identifier invoice.payment_succeeded's handler
  // below uses for this exact same payment, so whichever event arrives
  // first records the row and the other safely no-ops on the shared
  // unique index (payment_history_provider_reference_unique, migration
  // 044) instead of creating a duplicate. Read directly from the session
  // object itself ("ID of the invoice created by the Checkout Session,
  // if it exists" - Stripe's own field for exactly this purpose), not
  // derived from the subscription, so there is no extra API call and no
  // dependency on subscription state.
  //
  // Deliberately NOT falling back to session.id if this is ever null -
  // a fallback would produce a DIFFERENT reference than
  // invoice.payment_succeeded's invoice.id for the same payment, which
  // would defeat the dedup entirely (both rows would insert, each
  // "unique" under its own different value). Subscription activation
  // above this point is unaffected either way; only the payment_history
  // record for this event is skipped, and invoice.payment_succeeded
  // (which carries its own invoice.id directly, no derivation needed)
  // remains a reliable independent path to record it.
  const invoiceId = typeof session.invoice === "string" ? session.invoice : session.invoice?.id ?? null;

  if (!invoiceId) {
    console.error(
      "checkout.session.completed has no invoice id - skipping payment_history insert " +
        "to avoid recording it under a different reference than invoice.payment_succeeded will use. " +
        `Subscription activation for user ${userId} still proceeded normally. ` +
        "This payment should still be recorded when invoice.payment_succeeded arrives for it."
    );
    return;
  }

  // What Stripe actually charged for this session; our own metadata only
  // as a fallback if Stripe did not include it.
  const charged =
    typeof session.amount_total === "number" && session.currency
      ? { amount: stripeAmountToMajor(session.amount_total, session.currency), currency: session.currency.toUpperCase() }
      : null;

  const { error: paymentHistoryError } = await supabaseAdmin.from("payment_history").upsert(
    {
      subscription_id: subscriptionRow.id,
      payment_provider: "stripe",
      payment_method: "card",
      amount: charged?.amount ?? amount ?? 0,
      currency: charged?.currency ?? currency ?? "JPY",
      transaction_reference: invoiceId,
      payment_status: "success",
      payment_date: new Date().toISOString(),
    },
    { onConflict: "payment_provider,transaction_reference", ignoreDuplicates: true }
  );

  if (paymentHistoryError) {
    console.error("Failed to record payment_history on checkout completion:", paymentHistoryError);
    throw paymentHistoryError; // triggers the 500 -> Stripe retry path in the outer catch
  }
}

// === customer.subscription.updated ===
// Fires on renewals, plan changes, and Stripe's own retry-scheduling
// changes. Looks the row up by this event's subscription id (set by
// checkout.session.completed), so an event for an older subscription of
// the same customer never touches the current one. Also re-derives plan/
// billing_cycle (not just price_id) so a genuine plan CHANGE (monthly ->
// annual, for example) is reflected correctly, not just the very first
// checkout.
//
// Status rules live in lib/stripeBilling.ts (unit-tested): only a known
// Stripe status changes the row, and a late event can never bring a
// cancelled subscription back to Premium.
async function handleSubscriptionUpdated(subscription: Stripe.Subscription) {
  const status = mapStripeSubscriptionStatus(subscription.status, subscription.cancel_at_period_end);
  if (!status) {
    console.warn(
      `customer.subscription.updated ${subscription.id} has unsupported status ${subscription.status} - record left unchanged.`
    );
    return;
  }

  const { data: row, error: rowError } = await supabaseAdmin
    .from("subscriptions")
    .select("id, status, cancelled_at")
    .eq("stripe_subscription_id", subscription.id)
    .or(NOT_A_PAYPAL_ROW)
    .maybeSingle();

  if (rowError) {
    console.error("Failed to load subscription on customer.subscription.updated:", rowError);
    throw rowError;
  }
  if (!row) return; // not linked yet - checkout.session.completed links it

  if (!shouldApplySubscriptionUpdate(row.status, status)) {
    console.warn(
      `customer.subscription.updated ${subscription.id} (${subscription.status}) arrived after cancellation - ignored.`
    );
    return;
  }

  const priceId = subscription.items.data[0]?.price.id || null;
  const currentPeriodEnd = new Date(subscription.items.data[0].current_period_end * 1000);
  const { plan, billing_cycle } = derivePlanFields(subscription);

  let update = supabaseAdmin
    .from("subscriptions")
    .update({
      status,
      plan,
      billing_cycle,
      price_id: priceId,
      expires_at: currentPeriodEnd.toISOString(),
      ...(status === "cancelled" ? { cancelled_at: row.cancelled_at ?? new Date().toISOString() } : {}),
      updated_at: new Date().toISOString(),
    })
    .eq("id", row.id);
  // Same guard, applied in the write itself: if a deletion cancelled the
  // row after it was read above, this update matches nothing.
  if (status !== "cancelled") update = update.neq("status", "cancelled");

  const { error } = await update;

  if (error) {
    console.error("Failed to update subscription on customer.subscription.updated:", error);
    throw error;
  }
}

// The Stripe subscription an invoice belongs to (null for a one-off
// invoice). The invoice handlers below use it to find the exact row, so an
// invoice of a customer's older subscription never changes a newer one.
function invoiceSubscriptionId(invoice: Stripe.Invoice): string | null {
  return typeof invoice.parent?.subscription_details?.subscription === "string"
    ? invoice.parent.subscription_details.subscription
    : null;
}

// === customer.subscription.deleted ===
// Fires when a subscription is actually cancelled (immediately, or at
// the end of the period the customer already paid for). Plan/billing
// cycle are deliberately left as-is here - a cancelled subscription
// still had a real plan, no need to null it out on cancellation.
// Matched by subscription id: deleting a customer's older subscription
// never cancels the newer one.
async function handleSubscriptionDeleted(subscription: Stripe.Subscription) {
  const { error } = await supabaseAdmin
    .from("subscriptions")
    .update({
      status: "cancelled",
      cancelled_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    })
    .eq("stripe_subscription_id", subscription.id)
    .or(NOT_A_PAYPAL_ROW);

  if (error) {
    console.error("Failed to update subscription on customer.subscription.deleted:", error);
    throw error;
  }
}

// === Database functions (migration 058) ===
// Renewals, refunds and disputes are applied by locked database functions:
// each records the Stripe event id (a redelivery returns 'duplicate_event'
// and changes nothing), locks the subscription row so simultaneous events
// for the same subscription run one after another, and refuses to restore
// Premium to a revoked subscription. This route only gathers the Stripe
// facts, calls the function, then acts on the outcome.
async function applyInDatabase(fn: "stripe_apply_renewal" | "stripe_apply_payment_adjustment", args: Record<string, unknown>) {
  const { data, error } = await supabaseAdmin.rpc(fn, args);
  if (error) {
    console.error(`${fn} failed:`, error);
    throw error; // 500 -> Stripe retries; nothing was committed
  }
  return data as StripeApplyResult;
}

async function afterApplied(event: Stripe.Event, subscriptionId: string, result: StripeApplyResult) {
  const line = JSON.stringify({
    msg: "stripe_webhook",
    event_id: event.id,
    event_type: event.type,
    stripe_subscription_id: subscriptionId,
    outcome: result.outcome,
    previous_outcome: result.previous_outcome ?? undefined,
    needs_review: result.needs_review ?? false,
  });
  if (result.needs_review) {
    console.error(`${line} NEEDS REVIEW (see stripe_webhook_events.detail)`);
  } else {
    console.log(line);
  }

  if (mustCancelAtStripe(result)) {
    await ensureStripeSubscriptionCancelled(subscriptionId, event.id);
  }
}

// Stops future charges on a revoked subscription. Safe to repeat: it checks
// Stripe's current state first and treats "already cancelled" as done. No
// fixed idempotency key on purpose: Stripe replays a stored error for the
// same key for 24 hours, which would block the retry below.
// If the cancellation fails, this throws: the webhook answers 500, Stripe
// redelivers the event, the database returns the first delivery's revoked
// outcome (access stays revoked), and the cancellation is tried again.
async function ensureStripeSubscriptionCancelled(subscriptionId: string, eventId: string) {
  let subscription: Stripe.Subscription;
  try {
    subscription = await stripe.subscriptions.retrieve(subscriptionId);
  } catch (err) {
    if ((err as { code?: string }).code === "resource_missing") {
      console.error(
        `Revoked Stripe subscription ${subscriptionId} (event ${eventId}) was not found at Stripe - NEEDS REVIEW: ` +
          "confirm it is not billing on another Stripe account."
      );
      return;
    }
    throw err;
  }
  if (isStripeSubscriptionEnded(subscription.status)) return;

  try {
    await stripe.subscriptions.cancel(subscriptionId);
    console.log(JSON.stringify({ msg: "stripe_subscription_cancelled_after_revocation", stripe_subscription_id: subscriptionId, event_id: eventId }));
  } catch (err) {
    // A simultaneous delivery may have cancelled it first.
    const latest = await stripe.subscriptions.retrieve(subscriptionId).catch(() => null);
    if (latest && isStripeSubscriptionEnded(latest.status)) return;
    console.error(
      `Stripe subscription ${subscriptionId} is revoked on ScoutAfrica but could NOT be cancelled at Stripe ` +
        `(event ${eventId}); answering 500 so Stripe redelivers and the cancellation is retried.`,
      err
    );
    throw err;
  }
}

// The paid subscription invoice behind a payment (PaymentIntent). Charges no
// longer carry their invoice (Stripe API 2025-03-31 and later); the
// InvoicePayment list links them. null for a payment that is not an invoice's.
async function invoiceForPaymentIntent(paymentIntentId: string): Promise<Stripe.Invoice | null> {
  const payments = await stripe.invoicePayments.list({
    payment: { type: "payment_intent", payment_intent: paymentIntentId },
    limit: 1,
  });
  const invoiceRef = payments.data[0]?.invoice;
  if (!invoiceRef) return null;
  return stripe.invoices.retrieve(typeof invoiceRef === "string" ? invoiceRef : invoiceRef.id!);
}

const idOf = (ref: string | { id: string } | null | undefined) => (typeof ref === "string" ? ref : (ref?.id ?? null));

// === invoice.payment_succeeded ===
// Fires on the initial invoice AND every successful renewal. Records the
// payment and - if allowed - grants or extends Premium, refreshing the expiry
// and plan/billing_cycle. Two layers decide:
//   - Stripe's CURRENT subscription state (lib/stripeBilling.ts
//     accessAfterInvoicePaid): an invoice arriving after the subscription
//     ended grants nothing.
//   - the database (stripe_apply_renewal), under the row lock: nothing is
//     granted to a revoked subscription, a cancelled row, a refunded or
//     reversed invoice, or a PayPal row; the event id is recorded once.
async function handleInvoicePaymentSucceeded(event: Stripe.Event, invoice: Stripe.Invoice) {
  const customerId = typeof invoice.customer === "string" ? invoice.customer : null;
  if (!customerId) return;

  const subscriptionId = invoiceSubscriptionId(invoice);
  if (!subscriptionId) {
    console.warn(`invoice.payment_succeeded ${invoice.id} has no subscription - nothing to update.`);
    return;
  }

  const subscription = await stripe.subscriptions.retrieve(subscriptionId);
  const grant = accessAfterInvoicePaid(null, subscription.status, subscription.cancel_at_period_end);
  const planFields = derivePlanFields(subscription);
  const periodEnd = subscription.items.data[0]?.current_period_end;

  const result = await applyInDatabase("stripe_apply_renewal", {
    p_event_id: event.id,
    p_event_type: event.type,
    p_event_created: eventCreatedIso(event.created),
    p_stripe_subscription_id: subscriptionId,
    p_invoice_id: invoice.id,
    p_grant_status: grant && periodEnd ? grant : null,
    p_plan: planFields.plan,
    p_billing_cycle: planFields.billing_cycle,
    p_period_end: periodEnd ? new Date(periodEnd * 1000).toISOString() : null,
    p_amount: stripeAmountToMajor(invoice.amount_paid || 0, invoice.currency),
    p_currency: invoice.currency,
    p_paid_at: invoicePaidAtIso(invoice.status_transitions?.paid_at, new Date()),
  });

  if (result.outcome === "not_linked") {
    // Not linked yet: for a first invoice, checkout.session.completed links
    // the row and records this same invoice.
    console.warn(`invoice.payment_succeeded ${invoice.id}: subscription ${subscriptionId} is not linked to a user - nothing to update.`);
  } else if (result.outcome === "payment_recorded_access_unchanged") {
    console.warn(
      `invoice.payment_succeeded ${invoice.id}: subscription ${subscriptionId} is ${subscription.status} at Stripe - ` +
        "payment recorded, access NOT changed."
    );
  }
  await afterApplied(event, subscriptionId, result);
}

// === charge.refunded ===
// Full refund of the latest paid invoice -> Premium revoked and the Stripe
// subscription cancelled. Partial refund, or a refund of an older invoice
// while a newer one is paid -> Premium kept. The charge is re-read from
// Stripe so the cumulative refunded amount is current even when refund
// events arrive out of order. A refund arriving before its invoice was
// recorded is recorded by the database function, so the late invoice event
// can no longer grant access.
async function handleChargeRefunded(event: Stripe.Event, eventCharge: Stripe.Charge) {
  const charge = await stripe.charges.retrieve(eventCharge.id);
  const paymentIntentId = idOf(charge.payment_intent);
  const invoice = paymentIntentId ? await invoiceForPaymentIntent(paymentIntentId) : null;
  const subscriptionId = invoice ? invoiceSubscriptionId(invoice) : null;
  if (!invoice || !subscriptionId) {
    console.warn(`charge.refunded ${charge.id}: not a subscription invoice payment - nothing to update.`);
    return;
  }

  const result = await applyInDatabase("stripe_apply_payment_adjustment", {
    p_event_id: event.id,
    p_event_type: event.type,
    p_event_created: eventCreatedIso(event.created),
    p_adjustment: "refund",
    p_stripe_subscription_id: subscriptionId,
    p_invoice_id: invoice.id,
    p_charge_id: charge.id,
    p_currency: charge.currency,
    p_invoice_amount: stripeAmountToMajor(invoice.amount_paid || 0, invoice.currency),
    p_invoice_paid_at: invoicePaidAtIso(invoice.status_transitions?.paid_at, new Date(charge.created * 1000)),
    p_invoice_amount_paid_minor: charge.amount_captured || charge.amount,
    p_amount_refunded_minor: charge.amount_refunded,
  });
  await afterApplied(event, subscriptionId, result);
}

// === charge.dispute.created / updated / closed ===
// Open (needs_response, under_review, warning_*) -> Premium kept. Won or
// closed without loss -> kept. Lost -> Premium revoked and the Stripe
// subscription cancelled. The database applies dispute events in Stripe's
// event order (an older event never overwrites a newer status) and treats
// won/lost as final.
async function handleDispute(event: Stripe.Event, dispute: Stripe.Dispute) {
  const chargeId = idOf(dispute.charge);
  let paymentIntentId = idOf(dispute.payment_intent);
  if (!paymentIntentId && chargeId) {
    const charge = await stripe.charges.retrieve(chargeId);
    paymentIntentId = idOf(charge.payment_intent);
  }
  const invoice = paymentIntentId ? await invoiceForPaymentIntent(paymentIntentId) : null;
  const subscriptionId = invoice ? invoiceSubscriptionId(invoice) : null;
  if (!invoice || !subscriptionId || !chargeId) {
    console.warn(`${event.type} ${dispute.id}: not a subscription invoice payment - nothing to update.`);
    return;
  }

  const result = await applyInDatabase("stripe_apply_payment_adjustment", {
    p_event_id: event.id,
    p_event_type: event.type,
    p_event_created: eventCreatedIso(event.created),
    p_adjustment: "dispute",
    p_stripe_subscription_id: subscriptionId,
    p_invoice_id: invoice.id,
    p_charge_id: chargeId,
    p_currency: dispute.currency,
    p_invoice_amount: stripeAmountToMajor(invoice.amount_paid || 0, invoice.currency),
    p_invoice_paid_at: invoicePaidAtIso(invoice.status_transitions?.paid_at, new Date()),
    p_dispute_id: dispute.id,
    p_dispute_status: dispute.status,
    p_dispute_amount: stripeAmountToMajor(dispute.amount, dispute.currency),
    p_dispute_reason: dispute.reason ?? null,
  });
  await afterApplied(event, subscriptionId, result);
}

// === invoice.payment_failed ===
// Fails closed by design: access is revoked (status = past_due, not
// counted as premium by is_user_premium()) rather than silently kept
// active during a billing problem. Adjust if you want a grace period.
// Only a live row moves to past_due: a cancelled row stays cancelled, so a
// late failure can't reopen it for a later 'active' update.
async function handleInvoicePaymentFailed(invoice: Stripe.Invoice) {
  const subscriptionId = invoiceSubscriptionId(invoice);
  if (!subscriptionId) return; // one-off invoice - no subscription to mark

  const { error } = await supabaseAdmin
    .from("subscriptions")
    .update({
      status: "past_due",
      updated_at: new Date().toISOString(),
    })
    .eq("stripe_subscription_id", subscriptionId)
    .or(NOT_A_PAYPAL_ROW)
    .in("status", [...PAST_DUE_FROM_STATUSES]);

  if (error) {
    console.error("Failed to update subscription on invoice.payment_failed:", error);
    throw error;
  }
}
