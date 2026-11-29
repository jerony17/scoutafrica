import { NextRequest, NextResponse } from "next/server";
import { createServerClient } from "@supabase/ssr"; 
import { cookies } from "next/headers";
import { stripe } from "../../../lib/stripe";
import {
  BASE_CURRENCY,
  PLAN_LABELS,
  getAmountForCycle,
  getEffectiveSubscriptionStatus,
  toStripeAmount,
  type BillingCycle,
  type SubscriptionStatus,
  type SupportedCurrency,
} from "../../../lib/pricing";
import { checkRateLimit } from "../../../lib/rateLimit";
import { supabaseAdmin } from "../../../lib/supabaseAdmin";
import { checkAccountSuspended } from "../../../lib/accountSuspension";

const VALID_CYCLES: BillingCycle[] = ["monthly", "annual"];
const VALID_CURRENCIES: SupportedCurrency[] = ["JPY", "NGN", "USD", "GBP", "EUR"];

// Card, Apple Pay, and Google Pay all go through this SAME endpoint -
// Stripe Checkout itself automatically shows Apple Pay / Google Pay as
// options within the same payment element when the customer's browser/
// device supports them; there's no separate "Apple Pay checkout" to
// build. This keeps the unified-payment-page requirement genuinely true
// rather than faking three code paths that all do the same thing.
export async function POST(request: NextRequest) {
  try {
    const body = await request.json();
    const cycle = body.cycle as BillingCycle;
    const currency = (body.currency as SupportedCurrency) || BASE_CURRENCY;

    if (!VALID_CYCLES.includes(cycle)) {
      return NextResponse.json({ error: "Invalid billing cycle" }, { status: 400 });
    }
    if (!VALID_CURRENCIES.includes(currency)) {
      return NextResponse.json({ error: "Unsupported currency" }, { status: 400 });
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

    // Don't open a card subscription on top of a live PayPal one: PayPal
    // keeps billing on its own, so the customer would pay twice, and this
    // checkout's webhook would overwrite the PayPal record. Applies ONLY
    // when the user's row is PayPal - Stripe/Paystack customers and users
    // with no row reach Stripe exactly as before. If the lookup fails, no
    // NEW checkout is started (temporary 503, the customer can retry) -
    // this route only creates checkouts, so renewals and webhook
    // processing of existing Stripe subscriptions are not affected.
    const { data: existing, error: existingError } = await supabaseAdmin
      .from("subscriptions")
      .select("status, expires_at, payment_provider")
      .eq("user_id", user.id)
      .maybeSingle();

    if (existingError) {
      console.error("Stripe checkout: could not check for an existing PayPal subscription:", existingError);
      return NextResponse.json(
        { error: "Checkout is temporarily unavailable. Please try again in a moment." },
        { status: 503 }
      );
    }
    if (existing?.payment_provider === "paypal") {
      const effective = getEffectiveSubscriptionStatus(existing.status as SubscriptionStatus, existing.expires_at);
      if (effective === "premium" || effective === "renewing") {
        return NextResponse.json(
          { error: "You already have an active Premium membership through PayPal." },
          { status: 409 }
        );
      }
    }

    const amount = getAmountForCycle(currency, cycle);
    const stripeAmount = toStripeAmount(amount, currency);

    const siteUrl = process.env.NEXT_PUBLIC_SITE_URL || request.nextUrl.origin;

    const session = await stripe.checkout.sessions.create({
      mode: "subscription",
      customer_email: user.email,
      client_reference_id: user.id, 
      managed_payments: {
  enabled: false,
},
      line_items: [
        {
          price_data: {
            currency: currency.toLowerCase(),
            product_data: {
              name: `ScoutAfrica ${PLAN_LABELS[cycle]}`,
            },
            unit_amount: stripeAmount,
            recurring: {
              interval: cycle === "monthly" ? "month" : "year",
            },
          },
          quantity: 1,
        },
      ],
      metadata: {
        user_id: user.id,
        billing_cycle: cycle,
        currency,
        amount: String(amount),
      },
      subscription_data: {
        metadata: {
          user_id: user.id,
          billing_cycle: cycle,
          currency,
          amount: String(amount),
        },
      },
      success_url: `${siteUrl}/payment/success?session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${siteUrl}/payment/cancelled`,
    });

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
