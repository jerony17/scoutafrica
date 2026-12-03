import { NextResponse } from "next/server";
import { PayPalUnavailableError, checkNewSalePlan, getPayPalConfig, isPayPalCheckoutEnabled } from "../../../lib/paypal";

// Whether /upgrade should offer PayPal: PayPal is configured for this
// deployment, new PayPal sales are switched on (PAYPAL_CHECKOUT_ENABLED), and
// the configured USD 54/year plan really exists at PayPal as an ACTIVE plan
// billing exactly USD 54 per year (lib/paypal.ts checkNewSalePlan, cached
// briefly). Only a yes/no - no ids, no reasons, no provider errors - and the
// same answer for every visitor. /api/paypal/create-subscription enforces
// the same checks on its own.
export async function GET() {
  let available = false;
  try {
    available = isPayPalCheckoutEnabled() && (await checkNewSalePlan(getPayPalConfig())).ok;
  } catch (error) {
    if (!(error instanceof PayPalUnavailableError)) {
      console.error("PayPal checkout-status check failed:", error instanceof Error ? error.message : "unknown error");
    }
  }
  return NextResponse.json({ available }, { headers: { "Cache-Control": "no-store" } });
}
