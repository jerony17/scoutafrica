import { NextRequest, NextResponse } from "next/server";
import { createServerClient } from "@supabase/ssr";
import { cookies } from "next/headers";
import { randomUUID } from "crypto";
import { supabaseAdmin } from "../../../lib/supabaseAdmin";
import { checkRateLimit } from "../../../lib/rateLimit";
import { checkAccountSuspended } from "../../../lib/accountSuspension";
import { NEW_SALE_PRICE, getEffectiveSubscriptionStatus, getNewSaleAmount, type SubscriptionStatus } from "../../../lib/pricing";
import {
  PayPalApiError,
  PayPalUnavailableError,
  checkNewSalePlan,
  createSubscription,
  getPayPalConfig,
  isPayPalCheckoutEnabled,
  newSalePlan,
} from "../../../lib/paypal";
import { conflictingSubscription } from "../../../lib/paypalBilling";

const NEW_SALE_ONLY_MESSAGE = "ScoutAfrica Premium is now available as one plan: $54 USD per year, billed annually.";

// Starts a PayPal subscription and returns PayPal's approval URL for the
// browser to redirect to - same contract as the Stripe route
// ({ url }), so /upgrade handles it identically.
//
// This route grants NOTHING and writes nothing to the database. The
// user's ScoutAfrica id travels to PayPal as custom_id, and Premium is
// only granted later by app/api/paypal/webhook once a signed PayPal
// payment event has been verified against PayPal's own records.
export async function POST(request: NextRequest) {
  let config;
  try {
    config = getPayPalConfig();
  } catch (error) {
    if (error instanceof PayPalUnavailableError) {
      console.warn("PayPal checkout refused:", error.message);
      return NextResponse.json({ error: "PayPal is not available." }, { status: 503 });
    }
    throw error;
  }

  if (!isPayPalCheckoutEnabled()) {
    console.warn("PayPal checkout refused: PAYPAL_CHECKOUT_ENABLED is not 'true'.");
    return NextResponse.json({ error: "PayPal is not available." }, { status: 503 });
  }

  // New subscriptions are only ever created on the USD 54/year plan. Until
  // PAYPAL_PLAN_ID_ANNUAL_54 is configured there is nothing to sell through
  // PayPal - never fall back to the legacy $16/$170 plans.
  const plan = newSalePlan(config);
  if (!plan) {
    console.warn("PayPal checkout refused: PAYPAL_PLAN_ID_ANNUAL_54 (the new-sale plan) is not configured.");
    return NextResponse.json({ error: "PayPal is not available." }, { status: 503 });
  }

  try {
    const body = await request.json();
    const cycle: unknown = body?.cycle ?? NEW_SALE_PRICE.cycle;
    const currency: unknown = body?.currency ?? NEW_SALE_PRICE.currency;

    // Anything but the one new-sale plan (e.g. an old tab asking for monthly)
    // is refused before sign-in or any PayPal call.
    if (typeof cycle !== "string" || typeof currency !== "string" || getNewSaleAmount(currency, cycle) === null) {
      return NextResponse.json({ error: NEW_SALE_ONLY_MESSAGE }, { status: 400 });
    }

    const cookieStore = await cookies();
    const supabase = createServerClient(
      process.env.NEXT_PUBLIC_SUPABASE_URL!,
      process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
      {
        cookies: {
          getAll: () => cookieStore.getAll(),
          setAll: () => {
            // No-op: read-only session check.
          },
        },
      }
    );

    const {
      data: { user },
    } = await supabase.auth.getUser();

    if (!user) {
      return NextResponse.json({ error: "Not authenticated" }, { status: 401 });
    }

    // Suspended accounts cannot start a new paid subscription. Checked before
    // any service-role or PayPal call (the service role bypasses the database
    // rules that block suspended accounts). Cancellation is not checked.
    const suspension = await checkAccountSuspended(user.id);
    if ("error" in suspension) {
      return NextResponse.json({ error: "Could not start checkout. Please try again." }, { status: 503 });
    }
    if (suspension.suspended) {
      return NextResponse.json({ error: "This account is suspended. Please contact support." }, { status: 403 });
    }

    // Same placement as the Stripe route: after auth, before any call to
    // the payment provider.
    const rateLimit = await checkRateLimit("paypal_create_subscription", user.id, 60, 5);
    if (!rateLimit.allowed) {
      return NextResponse.json(
        { error: "Too many requests. Please try again later." },
        { status: 429, headers: { "Retry-After": String(rateLimit.retryAfterSeconds) } }
      );
    }

    // Don't start a second paid subscription for someone who already has
    // Premium (from any provider) - that would double-bill them.
    const { data: existing, error: existingError } = await supabaseAdmin
      .from("subscriptions")
      .select("status, expires_at, payment_provider")
      .eq("user_id", user.id)
      .maybeSingle();

    if (existingError) {
      console.error("PayPal checkout: failed to read existing subscription:", existingError);
      return NextResponse.json({ error: "Could not start checkout. Please try again." }, { status: 500 });
    }

    const effective = getEffectiveSubscriptionStatus(
      existing?.status as SubscriptionStatus | null | undefined,
      existing?.expires_at
    );
    if (effective === "premium" || effective === "renewing") {
      return NextResponse.json({ error: "You already have an active Premium membership." }, { status: 409 });
    }
    // A card/Paystack subscription whose renewal failed (past_due) is still
    // being retried by that provider - starting PayPal now could bill twice.
    if (conflictingSubscription(existing, null) === "other_provider") {
      return NextResponse.json(
        { error: "Your current subscription has an unpaid renewal. Please contact support before switching to PayPal." },
        { status: 409 }
      );
    }

    // The configured plan must really be the USD 54/year plan at PayPal
    // (exists, ACTIVE, exact price - cached briefly). Otherwise PayPal is
    // unavailable: no subscription is created, and no legacy plan is tried.
    const planCheck = await checkNewSalePlan(config);
    if (!planCheck.ok) {
      return NextResponse.json({ error: "PayPal is not available." }, { status: 503 });
    }

    const siteUrl = process.env.NEXT_PUBLIC_SITE_URL || request.nextUrl.origin;

    const subscription = await createSubscription(config, {
      planId: plan.planId,
      userId: user.id,
      returnUrl: `${siteUrl}/payment/success?provider=paypal`,
      cancelUrl: `${siteUrl}/payment/cancelled`,
      requestId: randomUUID(),
    });

    const approveUrl = subscription.links?.find((link) => link.rel === "approve")?.href;
    if (!approveUrl) {
      console.error(`PayPal subscription ${subscription.id} returned no approve link`);
      return NextResponse.json({ error: "Failed to start PayPal checkout" }, { status: 502 });
    }

    return NextResponse.json({ url: approveUrl });
  } catch (error) {
    if (error instanceof PayPalApiError) {
      console.error("PayPal create subscription failed:", error.message, error.status, error.issue);
      return NextResponse.json({ error: "Failed to start PayPal checkout" }, { status: 502 });
    }
    console.error("PayPal create subscription error:", error);
    return NextResponse.json({ error: "Failed to start PayPal checkout" }, { status: 500 });
  }
}
