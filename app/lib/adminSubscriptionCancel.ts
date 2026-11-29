import "server-only";
import type { User } from "@supabase/supabase-js";
import { supabaseAdmin } from "./supabaseAdmin";
import { checkRateLimit } from "./rateLimit";
import { mapStripeSubscriptionStatus } from "./stripeBilling";
import { deriveAccessStatus } from "./paypalBilling";
import { PayPalApiError, PayPalUnavailableError, cancelSubscription, getPayPalConfig, getSubscription } from "./paypal";
import { RequestTimeoutError } from "./httpTimeout";
import { cancellationEligibility, planPayPalCancellation, planStripeCancellation } from "./subscriptionCancelPlan";
import type { ProviderSubscriptionStatus, SubscriptionCancelResult } from "./adminAccountTypes";

// Admin-initiated cancellation of a customer's Stripe or PayPal subscription
// (CEO account management). Runs only after requireAdmin(). Never called
// automatically - suspension and deletion do not cancel anything.
//
// The local row is moved to the status the provider's own webhook would set
// (mapStripeSubscriptionStatus / deriveAccessStatus), so the webhook arriving
// later confirms rather than contradicts it. Every attempt is written to
// admin_actions before the provider is called, and again with its real outcome.

type Outcome = { httpStatus: number; body: SubscriptionCancelResult | { error: string } };

type Row = {
  id: number;
  status: string | null;
  payment_provider: string | null;
  stripe_subscription_id: string | null;
  paypal_subscription_id: string | null;
  paystack_subscription_code: string | null;
  expires_at: string | null;
  cancelled_at: string | null;
};

const ROW_COLUMNS = "id, status, payment_provider, stripe_subscription_id, paypal_subscription_id, paystack_subscription_code, expires_at, cancelled_at";
const PAYPAL_REASON = "Cancelled by a ScoutAfrica administrator";

async function loadRow(userId: string): Promise<{ row: Row | null; error: boolean }> {
  const { data, error } = await supabaseAdmin.from("subscriptions").select(ROW_COLUMNS).eq("user_id", userId).maybeSingle();
  return { row: (data as Row | null) ?? null, error: Boolean(error) };
}

const isStripeMissing = (e: unknown) => Boolean(e && typeof e === "object" && "code" in e && (e as { code?: string }).code === "resource_missing");
const isStripeConnection = (e: unknown) =>
  Boolean(e && typeof e === "object" && "type" in e && /StripeConnectionError|StripeAPIError/.test(String((e as { type?: string }).type)));

// Live status from the provider, for the review panel. Never changes anything.
export async function getProviderSubscriptionStatus(userId: string): Promise<ProviderSubscriptionStatus> {
  const { row, error } = await loadRow(userId);
  if (error) return { provider: null, providerStatus: null, cancelAtPeriodEnd: null, error: "Could not read the subscription" };
  const eligibility = cancellationEligibility(row);
  const provider = eligibility.ok ? eligibility.provider : null;
  try {
    if (row?.payment_provider === "stripe" && row.stripe_subscription_id) {
      const { stripe } = await import("./stripe");
      const sub = await stripe.subscriptions.retrieve(row.stripe_subscription_id);
      return { provider: "stripe", providerStatus: sub.status, cancelAtPeriodEnd: sub.cancel_at_period_end, error: null };
    }
    if (row?.payment_provider === "paypal" && row.paypal_subscription_id) {
      const sub = await getSubscription(getPayPalConfig(), row.paypal_subscription_id);
      return { provider: "paypal", providerStatus: sub.status, cancelAtPeriodEnd: null, error: null };
    }
    return { provider, providerStatus: null, cancelAtPeriodEnd: null, error: null };
  } catch (e) {
    if (isStripeMissing(e)) return { provider: "stripe", providerStatus: "not_found", cancelAtPeriodEnd: null, error: null };
    console.error("admin subscription: provider status lookup failed:", e);
    return { provider: row?.payment_provider ?? null, providerStatus: null, cancelAtPeriodEnd: null, error: "The provider could not be reached" };
  }
}

export async function adminCancelSubscription(actor: User, targetUserId: string, rawReason: unknown): Promise<Outcome> {
  const reason = typeof rawReason === "string" ? rawReason.trim() : "";
  if (reason.length < 10 || reason.length > 1000) {
    return { httpStatus: 400, body: { error: "A cancellation reason of 10 to 1000 characters is required" } };
  }

  const { data: target, error: targetError } = await supabaseAdmin.auth.admin.getUserById(targetUserId);
  if (targetError || !target?.user) return { httpStatus: 404, body: { error: "Account not found" } };
  if (target.user.app_metadata?.is_admin === true) return { httpStatus: 403, body: { error: "Administrator accounts are protected" } };

  const { row, error: rowError } = await loadRow(targetUserId);
  if (rowError) return { httpStatus: 500, body: { error: "Could not read the subscription" } };
  const eligibility = cancellationEligibility(row);
  if (!eligibility.ok || !row) {
    return { httpStatus: 409, body: { error: eligibility.ok ? "No subscription" : eligibility.reason } };
  }

  // One attempt per account per two minutes: a double click or a second
  // admin cannot send two provider calls (the state check above stops later
  // repeats once the first one has been recorded).
  const gate = await checkRateLimit("admin_subscription_cancel", targetUserId, 120, 1);
  if (!gate.allowed) {
    return { httpStatus: 409, body: { error: "A cancellation for this account was just requested. Refresh the account to see its status." } };
  }

  const now = new Date().toISOString();
  const details: Record<string, unknown> = {
    provider: eligibility.provider,
    subscription_row_id: row.id,
    provider_subscription_id: eligibility.providerSubscriptionId,
    status_before: row.status,
  };
  const auditBase = {
    actor_id: actor.id,
    actor_email: actor.email ?? null,
    target_user_id: targetUserId,
    target_email: target.user.email ?? null,
    target_account_type: typeof target.user.user_metadata?.account_type === "string" ? target.user.user_metadata.account_type : null,
    action: "subscription_cancel",
    reason,
  };

  // The request is recorded BEFORE the provider is contacted. If the audit
  // log cannot take it (057 not applied, database unavailable), nothing is
  // sent to the provider, so a cancellation can never go unrecorded.
  // admin_actions is append-only, so the outcome is a second entry below.
  const { data: requestAudit, error: requestAuditError } = await supabaseAdmin
    .from("admin_actions")
    .insert({ ...auditBase, details: { ...details, stage: "requested" } })
    .select("id")
    .single();
  if (requestAuditError || !requestAudit) {
    console.error("admin subscription: audit log unavailable, cancellation not sent:", requestAuditError);
    return {
      httpStatus: 503,
      body: { error: "The audit log is not available, so the cancellation was not sent to the provider. Nothing was changed." },
    };
  }
  details.request_audit_id = requestAudit.id;

  let result: SubscriptionCancelResult["result"] | undefined;
  let statusAfter: string | null = row.status;
  let httpStatus = 200;
  let errorMessage: string | null = null;

  try {
    if (eligibility.provider === "stripe") {
      const { stripe } = await import("./stripe");
      let sub;
      try {
        sub = await stripe.subscriptions.retrieve(eligibility.providerSubscriptionId);
      } catch (e) {
        if (!isStripeMissing(e)) throw e;
      }
      if (!sub) {
        // Gone at Stripe (same handling as the customer's own cancel flow).
        details.provider_status_before = "not_found";
        result = "not_found_at_provider";
        statusAfter = "cancelled";
      } else {
        details.provider_status_before = sub.status;
        details.cancel_at_period_end_before = sub.cancel_at_period_end;
        const action = planStripeCancellation(sub.status, sub.cancel_at_period_end);
        details.provider_action = action;
        const after =
          action === "cancel_at_period_end"
            ? await stripe.subscriptions.update(eligibility.providerSubscriptionId, { cancel_at_period_end: true })
            : action === "cancel_now"
              ? await stripe.subscriptions.cancel(eligibility.providerSubscriptionId)
              : sub;
        details.provider_status_after = after.status;
        details.cancel_at_period_end_after = after.cancel_at_period_end;
        statusAfter = mapStripeSubscriptionStatus(after.status, after.cancel_at_period_end) ?? row.status;
        result =
          action === "cancel_at_period_end" ? "scheduled_at_period_end"
          : action === "cancel_now" ? "cancelled_now"
          : action === "none_already_scheduled" ? "already_scheduled"
          : "already_cancelled";
      }
    } else {
      let config;
      try {
        config = getPayPalConfig();
      } catch (e) {
        if (e instanceof PayPalUnavailableError) {
          errorMessage = "PayPal is not configured on this deployment";
          httpStatus = 503;
          result = "provider_unavailable";
          throw e;
        }
        throw e;
      }
      const sub = await getSubscription(config, eligibility.providerSubscriptionId);
      details.provider_status_before = sub.status;
      const action = planPayPalCancellation(sub.status);
      details.provider_action = action;
      if (action === "cancel") {
        try {
          await cancelSubscription(config, eligibility.providerSubscriptionId, PAYPAL_REASON);
          result = "cancelled_now";
        } catch (e) {
          // 422: PayPal says it is no longer cancellable (already ended).
          if (!(e instanceof PayPalApiError && e.status === 422)) throw e;
          result = "already_cancelled";
        }
      } else {
        result = "already_cancelled";
      }
      // Time already paid for is honoured ('renewing'), as the PayPal webhook does.
      statusAfter = deriveAccessStatus(sub.status === "EXPIRED" ? "EXPIRED" : "CANCELLED", row.expires_at) ?? row.status;
    }

    const update: Record<string, string | null> = { status: statusAfter, updated_at: now };
    if (statusAfter === "cancelled" || eligibility.provider === "paypal") update.cancelled_at = row.cancelled_at ?? now;
    const { error: updateError } = await supabaseAdmin.from("subscriptions").update(update).eq("id", row.id);
    if (updateError) {
      // The provider has acted; the webhook will bring the row in line.
      console.error("admin subscription: local update failed:", updateError);
      errorMessage = "Cancelled at the provider, but the local record could not be updated yet (the provider webhook will correct it)";
      httpStatus = 500;
    }
  } catch (e) {
    if (!result) {
      if (e instanceof RequestTimeoutError || isStripeConnection(e)) {
        result = "unknown_timeout";
        httpStatus = 504;
        errorMessage = "The provider did not answer in time; the outcome is unknown. Check the provider status before trying again.";
      } else {
        result = "provider_error";
        httpStatus = 502;
        errorMessage = "The provider refused the cancellation; nothing was changed.";
      }
    }
    statusAfter = row.status;
    details.provider_error = e instanceof Error ? e.message.slice(0, 300) : String(e).slice(0, 300);
    console.error("admin subscription: cancellation failed:", e);
  }

  details.result = result;
  details.status_after = statusAfter;
  details.stage = "outcome";
  const { data: audit, error: auditError } = await supabaseAdmin
    .from("admin_actions")
    .insert({ ...auditBase, details })
    .select("id")
    .single();
  if (auditError) {
    // The request entry already exists; say plainly that the outcome is missing.
    console.error("admin subscription: outcome audit insert failed:", auditError);
    const note = `The outcome could not be written to the audit log; the request is recorded as audit #${requestAudit.id}.`;
    errorMessage = errorMessage ? `${errorMessage} ${note}` : note;
  }

  if (errorMessage && httpStatus !== 500 && httpStatus !== 200) return { httpStatus, body: { error: errorMessage } };
  return {
    httpStatus,
    body: {
      result: result ?? "provider_error",
      provider: eligibility.provider,
      statusBefore: row.status,
      statusAfter,
      auditId: audit?.id ?? requestAudit.id,
      warning: errorMessage,
    },
  };
}
