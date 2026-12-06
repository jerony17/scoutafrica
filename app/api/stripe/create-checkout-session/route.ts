import { NextRequest, NextResponse } from "next/server";
import { createServerClient } from "@supabase/ssr"; 
import { cookies } from "next/headers";
import { stripe } from "../../../lib/stripe";
import { NEW_SALE_PRICE, getNewSaleAmount, toStripeAmount } from "../../../lib/pricing";
import { checkRateLimit } from "../../../lib/rateLimit";
import { checkNewSaleSessionTotals, stripeCheckoutConflict } from "../../../lib/stripeBilling";
import { checkNewSalePrice } from "../../../lib/stripeNewSalePrice";
import { supabaseAdmin } from "../../../lib/supabaseAdmin";
import { checkAccountSuspended } from "../../../lib/accountSuspension";
import { checkoutBlockReason } from "../../../lib/stripeMode";

// New customers can buy exactly one plan: USD 54 per year, billed annually
// (lib/pricing.ts NEW_SALE_PRICE). A request for anything else - e.g. from a
// browser tab still showing the old monthly or multi-currency page - is
// refused before sign-in or any Stripe call, never charged at an old price.
const NEW_SALE_ONLY_MESSAGE = "ScoutAfrica Premium is now available as one plan: $54 USD per year, billed annually.";

// Credit/debit card checkout. Stripe Checkout may also offer Apple Pay /
// Google Pay inside the same page (they pay with the customer's card), but
// only cards are accepted: Visa and Mastercard. American Express and the
// Discover network (Discover, Diners Club) are blocked until Stripe confirms
// they are enabled on the Live account; JCB is disabled at the account.
const BLOCKED_CARD_BRANDS: ("american_express" | "discover_global_network")[] = ["american_express", "discover_global_network"];

export async function POST(request: NextRequest) {
  // First, before reading the request, sign-in or any database or Stripe
  // call: card checkout must be switched on (the same build-time flag that
  // shows the card button on /upgrade) and, on the Production deployment,
  // run on a Live key (lib/stripeMode.ts). Calling this route directly
  // can't get around a hidden button.
  const blocked = checkoutBlockReason({
    stripeEnabledFlag: process.env.NEXT_PUBLIC_STRIPE_ENABLED,
    secretKey: process.env.STRIPE_SECRET_KEY,
    vercelEnv: process.env.VERCEL_ENV,
  });
  if (blocked) {
    console.warn(`Stripe checkout refused: ${blocked}`);
    return NextResponse.json({ error: "Card payment is not available." }, { status: 503 });
  }

  try {
    const body = await request.json();
    const cycle: unknown = body?.cycle ?? NEW_SALE_PRICE.cycle;
    const currency: unknown = body?.currency ?? NEW_SALE_PRICE.currency;

    if (typeof cycle !== "string" || typeof currency !== "string" || getNewSaleAmount(currency, cycle) === null) {
      return NextResponse.json({ error: NEW_SALE_ONLY_MESSAGE }, { status: 400 });
    }

    const cookieStore = await cookies();

const supabase = createServerClient(
  process.env.NEXT_PUBLIC_SUPABASE_URL!,
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
  {
    cookies: {
      getAll() {
        return cookieStore.getAll();
      },
      setAll(cookiesToSet) {
        try {
          cookiesToSet.forEach(({ name, value, options }) => {
            cookieStore.set(name, value, options);
          });
        } catch {
          // Ignore cookie-setting errors in this route.
        }
      },
    },
  }
);

const {
  data: { user },
} = await supabase.auth.getUser();

if (!user) {
  return NextResponse.json(
    { error: "Not authenticated" },
    { status: 401 }
  );
}

    // Suspended accounts cannot start a new paid subscription. Checked before
    // any service-role or Stripe call (the service role bypasses the database
    // rules that block suspended accounts). Cancellation is not checked.
    const suspension = await checkAccountSuspended(user.id);
    if ("error" in suspension) {
      return NextResponse.json({ error: "Could not start checkout. Please try again." }, { status: 503 });
    }
    if (suspension.suspended) {
      return NextResponse.json({ error: "This account is suspended. Please contact support." }, { status: 403 });
    }

    // Rate limit AFTER auth (needs the real authenticated user id as the
    // identifier) and BEFORE calling the Stripe API - a rejected request
    // must never reach Stripe.
    const rateLimit = await checkRateLimit("stripe_checkout_session", user.id, 60, 5);
    if (!rateLimit.allowed) {
      return NextResponse.json(
        { error: "Too many requests. Please try again later." },
        { status: 429, headers: { "Retry-After": String(rateLimit.retryAfterSeconds) } }
      );
    }

    // Don't open a second paid subscription on top of a live one (rules in
    // lib/stripeBilling.ts stripeCheckoutConflict):
    //   - a live PayPal one: PayPal keeps billing on its own, so the customer
    //     would pay twice, and this checkout's webhook would overwrite the
    //     PayPal record;
    //   - a live Stripe one, or one whose failed renewal Stripe is still
    //     retrying: the customer would pay twice, and the new subscription's
    //     id would replace the old one on the row, so the old one's invoices
    //     would no longer be recorded.
    // Users with no row, or a lapsed/cancelled one, reach Stripe as before.
    // If the lookup fails, no NEW checkout is started (temporary 503, the
    // customer can retry) - this route only creates checkouts, so renewals
    // and webhook processing of existing subscriptions are not affected.
    const { data: existing, error: existingError } = await supabaseAdmin
      .from("subscriptions")
      .select("status, expires_at, payment_provider, stripe_subscription_id")
      .eq("user_id", user.id)
      .maybeSingle();

    if (existingError) {
      console.error("Stripe checkout: could not check for an existing subscription:", existingError);
      return NextResponse.json(
        { error: "Checkout is temporarily unavailable. Please try again in a moment." },
        { status: 503 }
      );
    }

    const conflict = stripeCheckoutConflict(existing);
    if (conflict === "active_paypal") {
      return NextResponse.json(
        { error: "You already have an active Premium membership through PayPal." },
        { status: 409 }
      );
    }
    if (conflict === "active_stripe") {
      return NextResponse.json(
        { error: "You already have an active Premium membership. You can subscribe again after it ends." },
        { status: 409 }
      );
    }
    if (conflict === "unpaid_stripe_renewal") {
      return NextResponse.json(
        { error: "Your current subscription has an unpaid renewal. Please contact support before subscribing again." },
        { status: 409 }
      );
    }

    // Always the one new-sale plan, from lib/pricing.ts - never the request.
    // The customer is charged the configured Stripe Price, and only once
    // Stripe confirms it is exactly that plan (USD 54, every year, tax
    // inclusive, active). A missing or different price - e.g. a legacy one -
    // closes card checkout (503) instead of charging another amount.
    const { amount, currency: saleCurrency, cycle: saleCycle } = NEW_SALE_PRICE;
    const priceId = process.env.STRIPE_PRICE_ID_ANNUAL_54?.trim() || undefined;
    const priceCheck = await checkNewSalePrice(stripe, priceId, {
      amountMinor: toStripeAmount(amount, saleCurrency),
      currency: saleCurrency,
    });
    if (!priceCheck.ok || !priceId) {
      console.error(`Stripe checkout unavailable: ${priceCheck.ok ? "no price id" : priceCheck.reason}`);
      return NextResponse.json(
        { error: "Card checkout is temporarily unavailable. Please try again later." },
        { status: 503 }
      );
    }

    const siteUrl = process.env.NEXT_PUBLIC_SITE_URL || request.nextUrl.origin;

    const session = await stripe.checkout.sessions.create({
      mode: "subscription",
      customer_email: user.email,
      client_reference_id: user.id,
      managed_payments: {
  enabled: false,
},
      // The price already includes tax: Stripe must not calculate or add any.
      automatic_tax: { enabled: false },
      // Cards only - not whatever else the Dashboard's payment-method
      // settings switch on (e.g. Link or local methods).
      payment_method_types: ["card"],
      payment_method_options: { card: { restrictions: { brands_blocked: BLOCKED_CARD_BRANDS } } },
      line_items: [{ price: priceId, quantity: 1 }],
      metadata: {
        user_id: user.id,
        billing_cycle: saleCycle,
        currency: saleCurrency,
        amount: String(amount),
      },
      subscription_data: {
        metadata: {
          user_id: user.id,
          billing_cycle: saleCycle,
          currency: saleCurrency,
          amount: String(amount),
        },
      },
      success_url: `${siteUrl}/payment/success?session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${siteUrl}/payment/cancelled`,
    });

    // Before the customer is sent to it: the session must charge exactly the
    // one plan - USD 54.00, no tax added. Anything else (e.g. a Dashboard or
    // Stripe Tax setting that adds tax) expires the session and closes card
    // checkout, so nobody can pay a different amount. The URL is never
    // returned; if expiring fails, Stripe expires the session within 24 hours.
    const totals = checkNewSaleSessionTotals(session, {
      amountMinor: toStripeAmount(amount, saleCurrency),
      currency: saleCurrency,
    });
    if (!totals.ok) {
      console.error(`Stripe checkout session ${session.id} refused: ${totals.reason}`);
      await stripe.checkout.sessions
        .expire(session.id)
        .catch((err) => console.error(`Could not expire refused Stripe checkout session ${session.id}:`, err));
      return NextResponse.json(
        { error: "Card checkout is temporarily unavailable. Please try again later." },
        { status: 503 }
      );
    }

    if (!session.url) {
      return NextResponse.json({ error: "Failed to create checkout session" }, { status: 500 });
    }

    return NextResponse.json({ url: session.url });
  } catch (error) {
    console.error("Stripe checkout session error:");
console.dir(error, { depth: null });
    const message = error instanceof Error ? error.message : "Unknown error";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
