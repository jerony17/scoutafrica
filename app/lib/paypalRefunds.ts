// PayPal refund / reversal (chargeback) decisions - no runtime imports, so
// every rule that can revoke Premium is unit-tested with fake dependencies
// (tests/paypalRefunds.test.mjs). The webhook (app/api/paypal/webhook/route.ts)
// supplies the real Supabase and PayPal calls.
//
// Business policy:
//   - Confirmed FULL refund of the latest payment -> revoke Premium now + cancel
//     the PayPal subscription.
//   - Full refund of an OLDER payment (a later one is paid) -> keep Premium.
//   - PARTIAL refund             -> keep Premium, keep the subscription.
//   - Reversal (PAYMENT.SALE.REVERSED) -> recorded for review only: a reversal
//     alone does not prove a lost dispute.
//   - Dispute open or won        -> keep Premium (recorded).
//   - Dispute lost (RESOLVED_BUYER_FAVOUR) -> revoke Premium + cancel.
//   - Unclear dispute outcome, or anything not confirmed -> flagged for
//     review, access untouched.
//   - A renewal charged on a subscription whose access was revoked (the
//     cancel never went through) -> never re-grants Premium; cancel again
//     and flag the payment for a manual refund (guardRevokedRenewal). The
//     database backs this up: a revocation marker on the row, enforced by
//     the subscriptions_revocation_guard trigger (migrations 058/059).
//
// Open cases and how to resolve them: docs/paypal-refund-review.md.
//
// SECURITY: the event has already passed PayPal signature verification, but
// its ids are still only used as lookup keys:
//   - the sale must be a payment we recorded ourselves (payment_history),
//   - the PayPal subscription comes from OUR subscriptions row, never from
//     the payload,
//   - full vs partial comes from PayPal's own transaction list for that
//     subscription (REFUNDED vs PARTIALLY_REFUNDED), never from amounts in
//     the payload.
import type { PayPalTransaction } from "./paypalBilling";

export type RefundEventType = "PAYMENT.SALE.REFUNDED" | "PAYMENT.SALE.REVERSED";
export type DisputeEventType = "CUSTOMER.DISPUTE.CREATED" | "CUSTOMER.DISPUTE.UPDATED" | "CUSTOMER.DISPUTE.RESOLVED";

export interface RefundWebhookEvent {
  id?: string;
  event_type?: string;
  create_time?: unknown;
  resource?: {
    id?: unknown;
    sale_id?: unknown;
    // Dispute resources (CUSTOMER.DISPUTE.*).
    dispute_id?: unknown;
    status?: unknown;
    dispute_outcome?: { outcome_code?: unknown } | null;
    disputed_transactions?: { seller_transaction_id?: unknown }[] | null;
    create_time?: unknown;
    update_time?: unknown;
  };
}

export interface RecordedPayment {
  saleId: string;
  subscriptionRowId: number;
  paymentStatus: string;
  paymentDate: string | null;
}

export interface LinkedSubscriptionRow {
  id: number;
  status: string;
  payment_provider: string | null;
  paypal_subscription_id: string | null;
  expires_at: string | null;
  cancelled_at: string | null;
  // Revocation marker (migrations 058/059); absent on rows read before them.
  access_revoked_at?: string | null;
  access_revoked_provider_ref?: string | null;
}

export type RefundOutcome =
  | "access_revoked"
  | "partial_refund_access_retained"
  | "needs_review"
  | "older_payment_refund_access_retained"
  | "reversal_recorded"
  | "dispute_open_access_retained"
  | "dispute_won_access_retained"
  | "dispute_lost_access_revoked"
  | "stale_event_ignored";
export type PayPalCancellation = "not_required" | "confirmed" | "pending";
export type AdjustedPaymentStatus = "refunded" | "partially_refunded" | "reversed";

// Outcomes that mean the PayPal subscription's access was revoked: a later
// renewal of it must never re-grant Premium (guardRevokedRenewal).
export const REVOKED_OUTCOMES: readonly RefundOutcome[] = ["access_revoked", "dispute_lost_access_revoked"];

export interface RefundOutcomeRecord {
  eventId: string;
  eventType: RefundEventType | DisputeEventType;
  saleId: string | null;
  paypalSubscriptionId: string | null;
  subscriptionRowId: number | null;
  outcome: RefundOutcome;
  paypalCancellation: PayPalCancellation;
  reviewReason: string | null;
  // Disputes only.
  disputeId?: string | null;
  disputeStatus?: string | null;
  disputeOutcome?: string | null;
  eventTime?: string | null;
}

export interface RevocationUpdate {
  status: "cancelled";
  expires_at: string;
  cancelled_at: string;
}

export type RevocationReason = "paypal_full_refund" | "paypal_dispute_lost";

// One conditional write: the access change (if access is still live) and the
// permanent revocation marker (if this subscription isn't marked yet).
// onlyIfMarkerRef is the marker the row must still carry for the write to
// apply (null = none), so two deliveries racing can't both set it - the
// second matches nothing (and the guard trigger would refuse it anyway).
export interface RevocationWrite {
  fields: Partial<RevocationUpdate> & {
    access_revoked_at?: string;
    access_revoked_reason?: RevocationReason;
    access_revoked_provider_ref?: string;
  };
  onlyIfMarkerRef?: string | null;
}

export interface RefundDeps {
  findRecordedPayment(saleIds: string[]): Promise<RecordedPayment | null>;
  loadSubscriptionRow(rowId: number): Promise<LinkedSubscriptionRow | null>;
  listTransactions(subscriptionId: string, start: Date, end: Date): Promise<PayPalTransaction[]>;
  getSubscriptionStatus(subscriptionId: string): Promise<string>;
  cancelSubscription(subscriptionId: string, reason: string): Promise<void>;
  // Must only write while the stored status is one of onlyFrom (a
  // conditional update), so a concurrent delivery can never move it back.
  setPaymentStatus(saleId: string, status: AdjustedPaymentStatus, onlyFrom: string[]): Promise<void>;
  revokeAccess(rowId: number, write: RevocationWrite): Promise<void>;
  recordOutcome(record: RefundOutcomeRecord): Promise<void>;
  // The outcome already recorded for this PayPal event id, if any.
  findRecordedEvent(eventId: string): Promise<{ outcome: string; paypalCancellation: string } | null>;
  // Whether another PayPal payment on this row was paid after the given one
  // (success or partially refunded) - i.e. the refunded payment is older.
  hasLaterPayment(rowId: number, saleId: string, paidAt: Date): Promise<boolean>;
  now(): Date;
}

export interface DisputeDeps extends RefundDeps {
  // The most recent event already recorded for this dispute (other than this
  // event id): its PayPal time and outcome.
  latestDisputeEvent(disputeId: string, exceptEventId: string): Promise<{ eventTime: string | null; outcome: string } | null>;
}

// retry: true -> the webhook answers 500 so PayPal redelivers the event
// (verification could not finish, or PayPal has not confirmed the
// cancellation yet). Every step is idempotent, so a redelivery is safe.
export type RefundResult =
  | { kind: "ignored"; reason: string }
  | { kind: "done"; record: RefundOutcomeRecord; retry: boolean };

const TRANSACTION_WINDOW_MS = 2 * 24 * 60 * 60 * 1000;
const CANCELLATION_REASON = "Payment refunded or reversed - ScoutAfrica Premium ended";

export function isRefundEventType(eventType: string | undefined): eventType is RefundEventType {
  return eventType === "PAYMENT.SALE.REFUNDED" || eventType === "PAYMENT.SALE.REVERSED";
}

export function isDisputeEventType(eventType: string | undefined): eventType is DisputeEventType {
  return eventType === "CUSTOMER.DISPUTE.CREATED" || eventType === "CUSTOMER.DISPUTE.UPDATED" || eventType === "CUSTOMER.DISPUTE.RESOLVED";
}

// Already fully processed: a redelivery is acknowledged without being
// processed again. Cases still open (needs_review, or a cancellation PayPal
// hasn't confirmed) are processed again - that is how they finish.
function isSettled(recorded: { outcome: string; paypalCancellation: string } | null): boolean {
  return !!recorded && recorded.outcome !== "needs_review" && recorded.paypalCancellation !== "pending";
}

// The access change plus the permanent marker, or null when there is
// nothing left to write (already revoked and marked for this subscription).
export function revocationWrite(row: LinkedSubscriptionRow, reason: RevocationReason, now: Date): RevocationWrite | null {
  const update = revocationUpdate(row, now);
  const marked = !!row.access_revoked_at && row.access_revoked_provider_ref === row.paypal_subscription_id;
  if (!update && marked) return null;
  if (marked) return { fields: { ...update! } };
  return {
    fields: {
      ...(update ?? {}),
      access_revoked_at: now.toISOString(),
      access_revoked_reason: reason,
      access_revoked_provider_ref: row.paypal_subscription_id!,
    },
    onlyIfMarkerRef: row.access_revoked_at ? (row.access_revoked_provider_ref ?? null) : null,
  };
}

// A refund resource names its sale in sale_id; a reversal's resource shape
// has not been observed in Sandbox, so both fields are offered. Only an id
// matching a payment we recorded is ever acted on.
export function saleIdCandidates(event: RefundWebhookEvent): string[] {
  const ids = [event.resource?.sale_id, event.resource?.id].filter(
    (v): v is string => typeof v === "string" && v.length > 0
  );
  return [...new Set(ids)];
}

// PayPalApiError carries the HTTP status; duck-typed so this file has no
// runtime imports.
function hasStatus(error: unknown, status: number): boolean {
  return typeof error === "object" && error !== null && "status" in error && error.status === status;
}

function describeError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  const status = typeof error === "object" && error !== null && "status" in error ? ` (HTTP ${String(error.status)})` : "";
  return `${message}${status}`;
}

// Premium ends now. Never extends an expiry that has already passed, and
// returns null when the row is already revoked (redelivery -> no write).
export function revocationUpdate(row: LinkedSubscriptionRow, now: Date): RevocationUpdate | null {
  const expiresAt = row.expires_at ? new Date(row.expires_at) : null;
  const expiryValid = expiresAt !== null && !Number.isNaN(expiresAt.getTime());
  const hasAccess = row.status === "premium" || row.status === "renewing";
  const timeLeft = !expiryValid || expiresAt.getTime() > now.getTime();

  if (!hasAccess && !timeLeft) return null;

  return {
    status: "cancelled",
    expires_at: expiryValid && !timeLeft ? expiresAt.toISOString() : now.toISOString(),
    cancelled_at: row.cancelled_at ?? now.toISOString(),
  };
}

// A reversal outranks a refund, and a full refund outranks a partial one:
// a later or redelivered event never downgrades the recorded status.
const STATUS_RANK: Record<string, number> = { success: 0, partially_refunded: 1, refunded: 2, reversed: 3 };

export function nextPaymentStatus(current: string, incoming: AdjustedPaymentStatus): AdjustedPaymentStatus | null {
  const currentRank = STATUS_RANK[current] ?? -1;
  return STATUS_RANK[incoming] > currentRank ? incoming : null;
}

// The stored statuses an update to `incoming` may replace: only lower-ranked
// ones. Used as the WHERE condition of the write, so two deliveries racing
// (e.g. REVERSED and REFUNDED) can't leave 'refunded' over 'reversed'.
export function statusesBelow(incoming: AdjustedPaymentStatus): string[] {
  return Object.keys(STATUS_RANK).filter((status) => STATUS_RANK[status] < STATUS_RANK[incoming]);
}

type CancelDeps = Pick<RefundDeps, "getSubscriptionStatus" | "cancelSubscription">;

// Cancels at PayPal and reports "confirmed" ONLY when PayPal itself then
// reports the subscription CANCELLED/EXPIRED. Checked first, so a
// redelivered event never sends a second cancel request.
async function ensureCancelled(deps: CancelDeps, subscriptionId: string): Promise<{ cancellation: PayPalCancellation; reason: string | null }> {
  const ended = (status: string) => status === "CANCELLED" || status === "EXPIRED";

  try {
    if (ended(await deps.getSubscriptionStatus(subscriptionId))) {
      return { cancellation: "confirmed", reason: null };
    }

    // Any failure here (422 = not cancellable in its current state, or a
    // timeout after PayPal may already have cancelled) leaves the outcome
    // unknown - the re-read below decides.
    let cancelError: unknown = null;
    try {
      await deps.cancelSubscription(subscriptionId, CANCELLATION_REASON);
    } catch (error) {
      cancelError = error;
    }

    const after = await deps.getSubscriptionStatus(subscriptionId);
    if (ended(after)) return { cancellation: "confirmed", reason: null };
    const why = cancelError && !hasStatus(cancelError, 422) ? `cancel failed: ${describeError(cancelError)}; ` : "";
    return { cancellation: "pending", reason: `${why}PayPal still reports subscription ${subscriptionId} as ${after} after cancel` };
  } catch (error) {
    return { cancellation: "pending", reason: `PayPal cancellation of ${subscriptionId} not confirmed: ${describeError(error)}` };
  }
}

export async function processRefundEvent(deps: RefundDeps, event: RefundWebhookEvent): Promise<RefundResult> {
  const eventType = event.event_type;
  if (!isRefundEventType(eventType)) return { kind: "ignored", reason: `not a refund/reversal event: ${eventType ?? "?"}` };
  if (!event.id) return { kind: "ignored", reason: "event has no id" };

  const base = {
    eventId: event.id,
    eventType,
    saleId: null as string | null,
    paypalSubscriptionId: null as string | null,
    subscriptionRowId: null as number | null,
  };

  const finish = async (
    fields: Partial<RefundOutcomeRecord> & Pick<RefundOutcomeRecord, "outcome" | "paypalCancellation" | "reviewReason">,
    retry = false
  ): Promise<RefundResult> => {
    const record: RefundOutcomeRecord = { ...base, ...fields };
    await deps.recordOutcome(record);
    return { kind: "done", record, retry };
  };

  const review = (reason: string, retry = false) =>
    finish({ outcome: "needs_review", paypalCancellation: "not_required", reviewReason: reason }, retry);

  // Duplicate delivery of an event already fully processed: nothing to redo.
  const recorded = await deps.findRecordedEvent(event.id);
  if (isSettled(recorded)) return { kind: "ignored", reason: `event ${event.id} already processed (${recorded!.outcome})` };

  const candidates = saleIdCandidates(event);
  if (candidates.length === 0) return review("event names no sale id");

  try {
    const payment = await deps.findRecordedPayment(candidates);
    if (!payment) {
      // E.g. a conflicting payment that was never applied and was refunded
      // manually - there is no ScoutAfrica access attached to revoke.
      return review(`sale ${candidates.join(" / ")} is not a recorded ScoutAfrica PayPal payment`);
    }
    base.saleId = payment.saleId;
    base.subscriptionRowId = payment.subscriptionRowId;

    const row = await deps.loadSubscriptionRow(payment.subscriptionRowId);
    if (!row || row.payment_provider !== "paypal" || !row.paypal_subscription_id) {
      return review(`subscription row ${payment.subscriptionRowId} is no longer linked to PayPal`);
    }
    base.paypalSubscriptionId = row.paypal_subscription_id;

    if (eventType === "PAYMENT.SALE.REVERSED") {
      // A reversal (funds held or taken back) does not by itself mean the
      // dispute was lost - access is revoked only by a confirmed full refund
      // or a lost dispute (CUSTOMER.DISPUTE.RESOLVED). Recorded for review.
      return finish({
        outcome: "reversal_recorded",
        paypalCancellation: "not_required",
        reviewReason:
          `PayPal reversed sale ${payment.saleId} - access NOT changed. Check the dispute in PayPal; ` +
          "access is revoked automatically only if the dispute is lost or the payment fully refunded.",
      });
    }

    const paidAt = payment.paymentDate ? new Date(payment.paymentDate) : null;
    if (!paidAt || Number.isNaN(paidAt.getTime())) {
      return review(`recorded payment ${payment.saleId} has no valid payment date`);
    }

    const transactions = await deps.listTransactions(
      row.paypal_subscription_id,
      new Date(paidAt.getTime() - TRANSACTION_WINDOW_MS),
      new Date(paidAt.getTime() + TRANSACTION_WINDOW_MS)
    );
    const transaction = transactions.find((t) => t.id === payment.saleId);
    if (!transaction) {
      // The sale belongs to an earlier subscription (not the linked one), so
      // revoking the current membership is not confirmed safe.
      return review(`sale ${payment.saleId} not found on linked PayPal subscription ${row.paypal_subscription_id}`);
    }

    let adjusted: AdjustedPaymentStatus;
    if (transaction.status === "REFUNDED") {
      adjusted = "refunded";
    } else if (transaction.status === "PARTIALLY_REFUNDED") {
      adjusted = "partially_refunded";
    } else {
      // PayPal hasn't (yet) reflected the refund - never guess full vs partial.
      return review(`PayPal reports sale ${payment.saleId} as ${transaction.status ?? "missing"}, not refunded`, true);
    }

    const newStatus = nextPaymentStatus(payment.paymentStatus, adjusted);
    if (newStatus) await deps.setPaymentStatus(payment.saleId, newStatus, statusesBelow(newStatus));

    if (adjusted === "partially_refunded") {
      return finish({ outcome: "partial_refund_access_retained", paypalCancellation: "not_required", reviewReason: null });
    }

    // Full refund of an older payment while a later one is paid: the
    // current period was paid for separately, so access stays.
    if (await deps.hasLaterPayment(row.id, payment.saleId, paidAt)) {
      return finish({ outcome: "older_payment_refund_access_retained", paypalCancellation: "not_required", reviewReason: null });
    }

    // Revoke first: access ends even if PayPal can't be reached right now.
    const write = revocationWrite(row, "paypal_full_refund", deps.now());
    if (write) await deps.revokeAccess(row.id, write);

    const { cancellation, reason } = await ensureCancelled(deps, row.paypal_subscription_id);
    return finish({ outcome: "access_revoked", paypalCancellation: cancellation, reviewReason: reason }, cancellation === "pending");
  } catch (error) {
    // Verification/storage failed part-way: flag it and let PayPal redeliver.
    // Nothing above revokes access before the refund is confirmed.
    try {
      return await review(`processing failed: ${describeError(error)}`, true);
    } catch {
      throw error;
    }
  }
}

// === Disputes (CUSTOMER.DISPUTE.CREATED / UPDATED / RESOLVED) ===
// The event has passed PayPal signature verification; its dispute status is
// used as reported, but the disputed sale must still be a payment we
// recorded, and the PayPal subscription comes from OUR row. Events are
// applied in PayPal's own time order (update_time): an older event arriving
// late is recorded as stale and changes nothing, and a final outcome (won or
// lost) is never flipped by a later contradicting event - that goes to review.

const OPEN_DISPUTE_STATUSES = new Set(["OPEN", "WAITING_FOR_BUYER_RESPONSE", "WAITING_FOR_SELLER_RESPONSE", "UNDER_REVIEW"]);

export type DisputeClass = "open" | "won" | "lost" | "unclear";

// PayPal dispute status + outcome code -> what it means for access.
//   won:  RESOLVED with RESOLVED_SELLER_FAVOUR, CANCELED_BY_BUYER or DENIED
//   lost: RESOLVED with RESOLVED_BUYER_FAVOUR
//   open: OPEN, WAITING_FOR_BUYER_RESPONSE, WAITING_FOR_SELLER_RESPONSE, UNDER_REVIEW
//   unclear (review, access kept): RESOLVED_WITH_PAYOUT, ACCEPTED, NONE, a
//   missing code, OTHER or any status PayPal adds later.
export function classifyDispute(status: unknown, outcomeCode: unknown): DisputeClass {
  if (status === "RESOLVED") {
    switch (outcomeCode) {
      case "RESOLVED_SELLER_FAVOUR":
      case "CANCELED_BY_BUYER":
      case "DENIED":
        return "won";
      case "RESOLVED_BUYER_FAVOUR":
        return "lost";
      default:
        return "unclear";
    }
  }
  return typeof status === "string" && OPEN_DISPUTE_STATUSES.has(status) ? "open" : "unclear";
}

const text = (v: unknown): string | null => (typeof v === "string" && v.length > 0 ? v : null);

function validIso(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

export function disputeFacts(event: RefundWebhookEvent) {
  const r = event.resource ?? {};
  const saleIds = (Array.isArray(r.disputed_transactions) ? r.disputed_transactions : [])
    .map((t) => text(t?.seller_transaction_id))
    .filter((v): v is string => v !== null);
  return {
    disputeId: text(r.dispute_id),
    status: text(r.status),
    outcomeCode: text(r.dispute_outcome?.outcome_code),
    saleIds: [...new Set(saleIds)],
    eventTime: validIso(r.update_time) ?? validIso(r.create_time) ?? validIso(event.create_time),
  };
}

const FINAL_DISPUTE_OUTCOMES: Record<string, DisputeClass> = {
  dispute_won_access_retained: "won",
  dispute_lost_access_revoked: "lost",
};

export async function processDisputeEvent(deps: DisputeDeps, event: RefundWebhookEvent): Promise<RefundResult> {
  const eventType = event.event_type;
  if (!isDisputeEventType(eventType)) return { kind: "ignored", reason: `not a dispute event: ${eventType ?? "?"}` };
  if (!event.id) return { kind: "ignored", reason: "event has no id" };
  const eventId = event.id;

  const facts = disputeFacts(event);
  const base = {
    eventId,
    eventType,
    saleId: null as string | null,
    paypalSubscriptionId: null as string | null,
    subscriptionRowId: null as number | null,
    disputeId: facts.disputeId,
    disputeStatus: facts.status,
    disputeOutcome: facts.outcomeCode,
    eventTime: facts.eventTime,
  };
  const finish = async (
    fields: Pick<RefundOutcomeRecord, "outcome" | "paypalCancellation" | "reviewReason">,
    retry = false
  ): Promise<RefundResult> => {
    const record: RefundOutcomeRecord = { ...base, ...fields };
    await deps.recordOutcome(record);
    return { kind: "done", record, retry };
  };
  const review = (reason: string, retry = false) =>
    finish({ outcome: "needs_review", paypalCancellation: "not_required", reviewReason: reason }, retry);

  const recorded = await deps.findRecordedEvent(eventId);
  if (isSettled(recorded)) return { kind: "ignored", reason: `event ${eventId} already processed (${recorded!.outcome})` };

  if (!facts.disputeId) return review("dispute event has no dispute_id");
  if (!facts.eventTime) return review(`dispute ${facts.disputeId} event has no valid time - cannot be ordered`);
  const disputeClass = classifyDispute(facts.status, facts.outcomeCode);
  const describe = `${facts.status ?? "no status"}${facts.outcomeCode ? ` / ${facts.outcomeCode}` : ""}`;

  try {
    if (facts.saleIds.length === 0) return review(`dispute ${facts.disputeId} names no seller transaction`);
    const payment = await deps.findRecordedPayment(facts.saleIds);
    if (!payment) return review(`dispute ${facts.disputeId}: sale ${facts.saleIds.join(" / ")} is not a recorded ScoutAfrica PayPal payment`);
    base.saleId = payment.saleId;
    base.subscriptionRowId = payment.subscriptionRowId;

    const row = await deps.loadSubscriptionRow(payment.subscriptionRowId);
    if (!row || row.payment_provider !== "paypal" || !row.paypal_subscription_id) {
      return review(`dispute ${facts.disputeId}: subscription row ${payment.subscriptionRowId} is no longer linked to PayPal`);
    }
    base.paypalSubscriptionId = row.paypal_subscription_id;

    // Order: an older event arriving late changes nothing; a final outcome
    // is never flipped by a later contradicting one. (After the lookups, so
    // these records still name the sale and subscription.)
    const prior = await deps.latestDisputeEvent(facts.disputeId, eventId);
    if (prior?.eventTime && new Date(prior.eventTime).getTime() > new Date(facts.eventTime).getTime()) {
      return finish({ outcome: "stale_event_ignored", paypalCancellation: "not_required", reviewReason: null });
    }
    const priorFinal = prior ? FINAL_DISPUTE_OUTCOMES[prior.outcome] : undefined;
    if (priorFinal && priorFinal !== disputeClass) {
      return review(`dispute ${facts.disputeId} was already ${priorFinal}; a later event reports ${describe} - access NOT changed`);
    }

    if (disputeClass === "open") {
      return finish({ outcome: "dispute_open_access_retained", paypalCancellation: "not_required", reviewReason: null });
    }
    if (disputeClass === "won") {
      return finish({ outcome: "dispute_won_access_retained", paypalCancellation: "not_required", reviewReason: null });
    }
    if (disputeClass === "unclear") {
      return review(`dispute ${facts.disputeId} is ${describe} - outcome unclear, access NOT changed`);
    }

    // Lost: same confirmation as a refund - the sale must be on the linked
    // PayPal subscription, or revoking the current membership isn't safe.
    const paidAt = payment.paymentDate ? new Date(payment.paymentDate) : null;
    if (!paidAt || Number.isNaN(paidAt.getTime())) {
      return review(`recorded payment ${payment.saleId} has no valid payment date`);
    }
    const transactions = await deps.listTransactions(
      row.paypal_subscription_id,
      new Date(paidAt.getTime() - TRANSACTION_WINDOW_MS),
      new Date(paidAt.getTime() + TRANSACTION_WINDOW_MS)
    );
    if (!transactions.some((t) => t.id === payment.saleId)) {
      return review(`dispute ${facts.disputeId} lost, but sale ${payment.saleId} is not on linked PayPal subscription ${row.paypal_subscription_id}`);
    }

    const newStatus = nextPaymentStatus(payment.paymentStatus, "reversed");
    if (newStatus) await deps.setPaymentStatus(payment.saleId, newStatus, statusesBelow(newStatus));

    const write = revocationWrite(row, "paypal_dispute_lost", deps.now());
    if (write) await deps.revokeAccess(row.id, write);

    const { cancellation, reason } = await ensureCancelled(deps, row.paypal_subscription_id);
    return finish({ outcome: "dispute_lost_access_revoked", paypalCancellation: cancellation, reviewReason: reason }, cancellation === "pending");
  } catch (error) {
    try {
      return await review(`processing failed: ${describeError(error)}`, true);
    } catch {
      throw error;
    }
  }
}

// === Renewal after a revocation ===
// A full refund/reversal revokes access and cancels the subscription. If
// that cancel never went through (PayPal unreachable for the whole 3-day
// redelivery window), PayPal goes on to charge the next renewal - and a
// confirmed renewal would normally extend Premium. This blocks that: a
// subscription with an access_revoked refund event never gets Premium
// again. It is cancelled (again) and the payment is flagged on that
// refund-event row for a manual refund.

export interface RevokedRefundEvent {
  id: number;
  eventId: string;
  reviewReason: string | null;
}

export interface RevokedRenewalDeps extends CancelDeps {
  // Latest refund/dispute event for this PayPal subscription with an outcome
  // in REVOKED_OUTCOMES (full refund or lost dispute), if any.
  findRevokedRefundEvent(paypalSubscriptionId: string): Promise<RevokedRefundEvent | null>;
  // Updates review_reason + paypal_cancellation on that row (so it shows up
  // in the review query in docs/paypal-refund-review.md).
  flagForReview(eventRowId: number, reviewReason: string, cancellation: PayPalCancellation): Promise<void>;
}

export type RevokedRenewalResult =
  | { blocked: false }
  | { blocked: true; refundEventId: string; cancellation: PayPalCancellation; reason: string; retry: boolean };

// An admin marks a case handled by starting review_reason with this.
export const RESOLVED_PREFIX = "RESOLVED:";

// Adds this sale to the row's review note without repeating it on a
// redelivery, and re-opens a previously resolved row.
export function renewalReviewReason(existing: string | null, saleId: string, cancellationNote: string | null): string {
  const note =
    `Renewal payment ${saleId} was taken after access was revoked - Premium NOT re-granted; refund this payment manually` +
    (cancellationNote ? ` (${cancellationNote})` : "");
  if (!existing) return note;
  if (existing.startsWith(RESOLVED_PREFIX)) return `${note} | previously ${existing}`;
  if (existing.includes(`Renewal payment ${saleId} `)) return existing;
  return `${note} | ${existing}`;
}

// Throws (-> webhook 500, PayPal redelivers) only if the lookup or the
// flag write fails; it never returns "not blocked" on an error.
export async function guardRevokedRenewal(
  deps: RevokedRenewalDeps,
  paypalSubscriptionId: string,
  saleId: string
): Promise<RevokedRenewalResult> {
  const revoked = await deps.findRevokedRefundEvent(paypalSubscriptionId);
  if (!revoked) return { blocked: false };

  const { cancellation, reason } = await ensureCancelled(deps, paypalSubscriptionId);
  const reviewReason = renewalReviewReason(revoked.reviewReason, saleId, reason);
  await deps.flagForReview(revoked.id, reviewReason, cancellation);

  return {
    blocked: true,
    refundEventId: revoked.eventId,
    cancellation,
    reason: reviewReason,
    retry: cancellation === "pending",
  };
}
