"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { supabase } from "../lib/supabase";
import { NEW_SALE_PRICE } from "../lib/pricing";

// New customers are offered exactly one plan: USD 54 per year, tax included
// (lib/pricing.ts NEW_SALE_PRICE). No billing-cycle toggle, no currency
// choice - the checkout routes accept nothing else.

// Every payment method below routes through ONE provider endpoint -
// card/Apple Pay/Google Pay all go through Stripe Checkout (which
// surfaces wallets automatically when the browser/device supports them),
// PayPal has its own. This is the genuine unified
// experience the spec asks for: the user picks a method they recognize,
// the routing behind it is an implementation detail they never see.
type PaymentProvider = "stripe" | "paypal";

// PayPal is behind a build-time flag and off unless
// NEXT_PUBLIC_PAYPAL_ENABLED is exactly "true". Even then the button only
// appears once the server confirms PayPal can sell the new plan
// (/api/paypal/checkout-status: PayPal configured, PAYPAL_CHECKOUT_ENABLED,
// and the USD 54 plan id set). The server decides Sandbox vs Live.
const PAYPAL_ENABLED = process.env.NEXT_PUBLIC_PAYPAL_ENABLED === "true";

// Card / Apple Pay / Google Pay (Stripe) are behind the same kind of
// build-time flag: hidden unless NEXT_PUBLIC_STRIPE_ENABLED is exactly
// "true", so they stay off until the Stripe Live account and its USD 54
// price are set up. The server refuses card checkout on its own anyway
// (STRIPE_PRICE_ID_ANNUAL_54 missing or wrong -> 503); this only keeps
// customers from being offered buttons that can't work.
const STRIPE_ENABLED = process.env.NEXT_PUBLIC_STRIPE_ENABLED === "true";

const STRIPE_METHODS: { id: string; label: string; provider: PaymentProvider }[] = [
  { id: "card", label: "💳 Visa / Mastercard / American Express", provider: "stripe" },
  { id: "apple_pay", label: "🍎 Apple Pay", provider: "stripe" },
  { id: "google_pay", label: "🤖 Google Pay", provider: "stripe" },
];
const PAYPAL_METHOD = { id: "paypal", label: "🅿️ PayPal", provider: "paypal" as const };

const CHECKOUT_ENDPOINTS: Record<PaymentProvider, string> = {
  stripe: "/api/stripe/create-checkout-session",
  paypal: "/api/paypal/create-subscription",
};

const PRICE_LABEL = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: NEW_SALE_PRICE.currency,
  maximumFractionDigits: 0,
}).format(NEW_SALE_PRICE.amount);

export default function UpgradePage() {
  const router = useRouter();
  const [checkingAccess, setCheckingAccess] = useState(true);
  const [paypalAvailable, setPaypalAvailable] = useState(false);
  const [paypalChecking, setPaypalChecking] = useState(PAYPAL_ENABLED);
  const [processing, setProcessing] = useState<string | null>(null);

  useEffect(() => {
    async function init() {
      const {
        data: { user },
      } = await supabase.auth.getUser();

      if (!user) {
        router.replace("/signin");
        return;
      }

      setCheckingAccess(false);

      if (PAYPAL_ENABLED) {
        try {
          const response = await fetch("/api/paypal/checkout-status", { cache: "no-store" });
          const data = await response.json();
          setPaypalAvailable(response.ok && data.available === true);
        } catch {
          setPaypalAvailable(false);
        } finally {
          setPaypalChecking(false);
        }
      }
    }

    init();
  }, [router]);

  async function handlePaymentMethodSelect(methodId: string, provider: PaymentProvider) {
    setProcessing(methodId);

    try {
      const endpoint = CHECKOUT_ENDPOINTS[provider];

      const response = await fetch(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ cycle: NEW_SALE_PRICE.cycle, currency: NEW_SALE_PRICE.currency }),
      });

      const data = await response.json();

      if (!response.ok || !data.url) {
        throw new Error(data.error || "Failed to start checkout");
      }

      window.location.assign(data.url);
    } catch (error) {
      setProcessing(null);
      alert(error instanceof Error ? error.message : "Something went wrong. Please try again.");
    }
  }

  if (checkingAccess) {
    return (
      <main className="min-h-screen flex items-center justify-center">
        Checking access...
      </main>
    );
  }

  const paymentMethods = [...(STRIPE_ENABLED ? STRIPE_METHODS : []), ...(paypalAvailable ? [PAYPAL_METHOD] : [])];

  return (
    // pt-16 on mobile keeps the heading below the global NotificationBell
    // (fixed top-4 right-4); from sm up the content column clears it anyway.
    <main className="min-h-screen bg-gray-50 px-4 pb-4 pt-16 sm:p-8">
      <div className="max-w-2xl mx-auto animate-fade-in">
        <div className="text-center mb-8">
          <p className="text-green-700 text-xs font-semibold tracking-[0.2em] uppercase mb-2">
            ScoutAfrica Premium
          </p>
          <h1 className="text-3xl sm:text-4xl font-bold text-gray-900">Upgrade to Premium</h1>
          <p className="text-gray-500 mt-2">
            Unlimited watchlist, priority search ranking, and a Premium badge on your profile.
          </p>
        </div>

        {/* The one plan */}
        <div className="bg-white rounded-2xl shadow-sm border border-gray-100 p-6 mb-6 text-center">
          <p className="text-sm font-semibold text-gray-500 uppercase tracking-wide">Premium Annual</p>
          <p className="mt-2">
            <span className="text-4xl font-bold text-gray-900">{PRICE_LABEL}</span>
            <span className="text-gray-500"> / year</span>
          </p>
          <p className="text-sm text-gray-600 mt-2">Tax included. Billed once a year in USD.</p>
          <p className="text-xs text-gray-400 mt-1">Renews every year until you cancel. Cancel anytime from your membership page.</p>
        </div>

        {/* Payment methods */}
        <div className="bg-white rounded-2xl shadow-sm border border-gray-100 p-6">
          <h2 className="font-bold text-lg mb-1">Choose Payment Method</h2>
          <p className="text-gray-500 text-sm mb-4">{PRICE_LABEL} / year, tax included</p>

          {paymentMethods.length === 0 && (
            <p className="text-sm text-gray-600">
              {paypalChecking ? "Loading payment options..." : "Online payment is temporarily unavailable. Please check back soon."}
            </p>
          )}

          <div className="space-y-2">
            {paymentMethods.map((method) => (
              <button
                key={method.id}
                onClick={() => handlePaymentMethodSelect(method.id, method.provider)}
                disabled={processing !== null}
                className="w-full flex items-center justify-between bg-gray-50 hover:bg-gray-100 border border-gray-200 rounded-xl px-4 py-3.5 text-left font-medium text-gray-800 transition-all duration-200 hover:-translate-y-0.5 hover:shadow-sm disabled:opacity-50 disabled:hover:translate-y-0"
              >
                <span>{method.label}</span>
                <span className="text-gray-400">
                  {processing === method.id ? "Redirecting..." : "→"}
                </span>
              </button>
            ))}
          </div>
        </div>

        <p className="text-center text-xs text-gray-400 mt-6">
          You&apos;ll be redirected to a secure payment page. ScoutAfrica never stores your card details.
        </p>
      </div>
    </main>
  );
}
