import { checkNewSalePriceDetails, type PriceCheck, type StripePriceDetails } from "./stripeBilling";

// The Stripe client surface this needs - passed in, so the check runs the
// same in the checkout route and in tests (tests/stripeRoutes.test.mjs).
interface PriceClient {
  prices: { retrieve(id: string, params?: { expand?: string[] }): Promise<unknown> };
}

// Whether new card checkouts can be sold right now: the configured price
// exists at Stripe and is exactly USD 54 per year, no tax added on top
// (lib/stripeBilling.ts checkNewSalePriceDetails). Cached briefly per price
// id, like the PayPal plan check (lib/paypal.ts checkNewSalePlan): a valid
// price for at most PRICE_OK_TTL_MS, so a price archived at Stripe stops
// being sold within minutes; a failed check for PRICE_FAILED_TTL_MS, so a
// fix (or the end of a Stripe outage) is picked up quickly. The reason is
// for server logs only - never sent to customers.
const PRICE_OK_TTL_MS = 5 * 60 * 1000;
const PRICE_FAILED_TTL_MS = 30 * 1000;
const priceChecks = new Map<string, { check: PriceCheck; expiresAt: number }>();

export async function checkNewSalePrice(
  client: PriceClient,
  priceId: string | undefined,
  expected: { amountMinor: number; currency: string }
): Promise<PriceCheck> {
  if (!priceId) return { ok: false, reason: "STRIPE_PRICE_ID_ANNUAL_54 is not configured" };

  const cached = priceChecks.get(priceId);
  if (cached && cached.expiresAt > Date.now()) return cached.check;

  let check: PriceCheck;
  try {
    const price = (await client.prices.retrieve(priceId, { expand: ["product"] })) as StripePriceDetails;
    check = checkNewSalePriceDetails(price, { priceId, ...expected });
  } catch (error) {
    const code = (error as { code?: string; statusCode?: number } | null)?.code;
    check = {
      ok: false,
      reason: code === "resource_missing" ? "price does not exist at Stripe" : `price check failed: ${code ?? "request error"}`,
    };
  }
  priceChecks.set(priceId, { check, expiresAt: Date.now() + (check.ok ? PRICE_OK_TTL_MS : PRICE_FAILED_TTL_MS) });
  if (!check.ok) console.warn(`Stripe new-sale price unavailable: ${check.reason}`);
  return check;
}

// Tests only: forget cached answers.
export function clearNewSalePriceCache(): void {
  priceChecks.clear();
}
