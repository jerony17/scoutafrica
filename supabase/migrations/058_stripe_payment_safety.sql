-- Migration: 058_stripe_payment_safety
--
-- NOT APPLIED to Production. TEST project (gdoadajmggmawiiyoaus) only until
-- separately approved. Depends on 044 (payment_history unique index on
-- (payment_provider, transaction_reference)) and 050 (payment_status values
-- 'partially_refunded' and 'reversed').
--
-- Purpose: make Stripe webhook processing safe against duplicate, late and
-- simultaneous events, in the database itself rather than in read-then-write
-- application code. Nothing calls these functions yet - the webhook is
-- switched over to them in a later, separately approved step.
--
-- What it adds (additive only - no existing row is updated or deleted, no
-- existing constraint, function or policy is changed):
--   1. subscriptions.access_revoked_at / access_revoked_reason /
--      access_revoked_provider_ref: a permanent revocation marker. Set when
--      a full refund of the latest invoice or a lost dispute revokes access.
--      All three NULL on every existing row.
--   2. Trigger subscriptions_revocation_guard: while the row is still linked
--      to the revoked Stripe subscription, no write of any kind can set it
--      back to premium/renewing or clear/alter the marker. A new purchase
--      (a different subscription linked to the row) is unaffected.
--   3. public.stripe_webhook_events: one row per Stripe event id (primary
--      key), with the outcome. A redelivered event finds its row and changes
--      nothing. Written in the SAME transaction as the change it records, so
--      a failed attempt leaves no row and Stripe's retry is processed.
--   4. public.stripe_disputes: one row per Stripe dispute, with its latest
--      status. Older events never overwrite newer ones; won/lost are final.
--   5. public.stripe_apply_renewal(...): records a paid invoice and, if
--      allowed, grants or extends Premium.
--   6. public.stripe_apply_payment_adjustment(...): records a refund or a
--      dispute update and revokes access when the policy says so:
--        - full refund of the latest paid invoice -> revoked;
--        - partial refund, or full refund of an older invoice -> kept;
--        - dispute open / won / closed -> kept; dispute lost -> revoked.
--   Both functions lock the subscription row (SELECT ... FOR UPDATE) before
--   deciding, so a renewal, refund and dispute for the same subscription are
--   applied one after another, never interleaved. Lock order is always:
--   event row -> subscription row -> payment_history / dispute row.
--
-- Security: new tables have RLS on with no policies and no anon/authenticated
-- privileges. Both functions are SECURITY INVOKER (they run with the
-- caller's rights - only the service role can write these tables), have
-- search_path = '' and EXECUTE for service_role only.
--
-- Not changed: subscriptions status/plan/billing_cycle/provider CHECKs,
-- is_user_premium(), payment_history rows, PayPal tables, existing triggers.
--
-- Applied as one migration (the migration runner wraps it in a single
-- transaction): it applies completely or not at all.
--
-- Rollback: supabase/rollbacks/058_rollback.sql.


-- 0. Pre-checks: abort instead of guessing on an unexpected schema.
DO $precheck$
DECLARE
  missing text;
BEGIN
  SELECT string_agg(c, ', ') INTO missing
  FROM unnest(ARRAY['id', 'user_id', 'status', 'plan', 'billing_cycle', 'payment_provider',
                    'stripe_subscription_id', 'expires_at', 'cancelled_at', 'updated_at']) AS c
  WHERE NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'subscriptions' AND column_name = c
  );
  IF missing IS NOT NULL THEN
    RAISE EXCEPTION '058: public.subscriptions is missing columns: % - aborting', missing;
  END IF;

  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'subscriptions'
      AND column_name IN ('access_revoked_at', 'access_revoked_reason', 'access_revoked_provider_ref')
  ) THEN
    RAISE EXCEPTION '058: public.subscriptions already has revocation columns - aborting';
  END IF;

  IF to_regclass('public.stripe_webhook_events') IS NOT NULL OR to_regclass('public.stripe_disputes') IS NOT NULL THEN
    RAISE EXCEPTION '058: stripe_webhook_events or stripe_disputes already exists - aborting';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_index i
    WHERE i.indrelid = 'public.payment_history'::regclass
      AND i.indisunique AND i.indisvalid AND i.indpred IS NULL
      AND (SELECT array_agg(a.attname::text ORDER BY k.ord)
           FROM unnest(i.indkey) WITH ORDINALITY AS k(attnum, ord)
           JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = k.attnum)
          = ARRAY['payment_provider', 'transaction_reference']
  ) THEN
    RAISE EXCEPTION '058: payment_history has no valid unique index on (payment_provider, transaction_reference) (migration 044) - aborting';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint c
    WHERE c.conrelid = 'public.payment_history'::regclass AND c.contype = 'c'
      AND pg_get_constraintdef(c.oid) ILIKE '%partially_refunded%'
      AND pg_get_constraintdef(c.oid) ILIKE '%reversed%'
  ) THEN
    RAISE EXCEPTION '058: payment_history.payment_status does not allow partially_refunded and reversed (migration 050) - aborting';
  END IF;
END
$precheck$;

-- 1. Revocation marker (nullable, no default: no table rewrite, existing rows untouched).
ALTER TABLE public.subscriptions
  ADD COLUMN access_revoked_at timestamptz,
  ADD COLUMN access_revoked_reason text
    CONSTRAINT subscriptions_access_revoked_reason_check
    CHECK (access_revoked_reason IN ('stripe_full_refund', 'stripe_dispute_lost')),
  ADD COLUMN access_revoked_provider_ref text,
  ADD CONSTRAINT subscriptions_access_revoked_complete CHECK (
    (access_revoked_at IS NULL AND access_revoked_reason IS NULL AND access_revoked_provider_ref IS NULL)
    OR (access_revoked_at IS NOT NULL AND access_revoked_reason IS NOT NULL AND access_revoked_provider_ref IS NOT NULL)
  );

-- 2. Revocation guard. Applies to EVERY writer (webhook, admin SQL, future
-- code), not just the functions below.
CREATE FUNCTION public.subscriptions_revocation_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  IF OLD.access_revoked_at IS NOT NULL
     AND NEW.payment_provider IS NOT DISTINCT FROM 'stripe'
     AND NEW.stripe_subscription_id IS NOT DISTINCT FROM OLD.access_revoked_provider_ref THEN
    IF NEW.access_revoked_at IS DISTINCT FROM OLD.access_revoked_at
       OR NEW.access_revoked_reason IS DISTINCT FROM OLD.access_revoked_reason
       OR NEW.access_revoked_provider_ref IS DISTINCT FROM OLD.access_revoked_provider_ref THEN
      RAISE EXCEPTION 'subscription % : the revocation of Stripe subscription % is permanent', OLD.id, OLD.access_revoked_provider_ref
        USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.status IN ('premium', 'renewing') THEN
      RAISE EXCEPTION 'subscription % : Stripe subscription % was revoked (%) and cannot regain Premium', OLD.id,
        OLD.access_revoked_provider_ref, OLD.access_revoked_reason
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.subscriptions_revocation_guard() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.subscriptions_revocation_guard() FROM anon, authenticated;

CREATE TRIGGER subscriptions_revocation_guard
  BEFORE UPDATE ON public.subscriptions
  FOR EACH ROW EXECUTE FUNCTION public.subscriptions_revocation_guard();

-- 3. Stripe event log (idempotency).
CREATE TABLE public.stripe_webhook_events (
  stripe_event_id text PRIMARY KEY
    CONSTRAINT stripe_webhook_events_id_format CHECK (stripe_event_id ~ '^evt_[A-Za-z0-9_]+$'),
  event_type text NOT NULL,
  event_created timestamptz,
  stripe_subscription_id text,
  stripe_object_id text,
  subscription_id bigint REFERENCES public.subscriptions (id) ON DELETE SET NULL,
  outcome text NOT NULL CONSTRAINT stripe_webhook_events_outcome_check CHECK (outcome IN (
    'received',
    'access_granted',
    'payment_recorded_access_unchanged',
    'revoked_not_restored',
    'cancelled_not_restored',
    'invoice_refunded_not_restored',
    'not_linked',
    'provider_mismatch',
    'refund_partial_access_retained',
    'refund_older_invoice_access_retained',
    'refund_full_access_revoked',
    'dispute_open_access_retained',
    'dispute_won_access_retained',
    'dispute_closed_access_retained',
    'dispute_lost_access_revoked',
    'already_revoked',
    'stale_event_ignored',
    'needs_review'
  )),
  needs_review boolean NOT NULL DEFAULT false,
  detail text,
  processed_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX stripe_webhook_events_subscription_idx ON public.stripe_webhook_events (stripe_subscription_id);
CREATE INDEX stripe_webhook_events_review_idx ON public.stripe_webhook_events (processed_at) WHERE needs_review;

ALTER TABLE public.stripe_webhook_events ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.stripe_webhook_events FROM anon, authenticated;

-- 4. Stripe disputes.
CREATE TABLE public.stripe_disputes (
  stripe_dispute_id text PRIMARY KEY CONSTRAINT stripe_disputes_id_format CHECK (stripe_dispute_id ~ '^(dp|du)_[A-Za-z0-9_]+$'),
  stripe_charge_id text NOT NULL,
  stripe_invoice_id text,
  stripe_subscription_id text,
  subscription_id bigint REFERENCES public.subscriptions (id) ON DELETE SET NULL,
  amount numeric(12, 2) NOT NULL CHECK (amount >= 0),
  currency text NOT NULL,
  reason text,
  status text NOT NULL CONSTRAINT stripe_disputes_status_check CHECK (status IN (
    'warning_needs_response', 'warning_under_review', 'warning_closed',
    'needs_response', 'under_review', 'won', 'lost', 'prevented'
  )),
  access_revoked boolean NOT NULL DEFAULT false,
  last_event_id text NOT NULL,
  last_event_created timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX stripe_disputes_subscription_idx ON public.stripe_disputes (stripe_subscription_id);

ALTER TABLE public.stripe_disputes ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.stripe_disputes FROM anon, authenticated;

-- 5. Renewal: invoice.payment_succeeded.
--   p_grant_status: what Stripe's CURRENT subscription state supports
--   ('premium' / 'renewing'), or NULL when it supports none - then the
--   payment is only recorded. The database refuses to grant even when it is
--   given, if: the subscription was revoked, the row is cancelled, the
--   invoice was already refunded/reversed, or the row is PayPal's.
CREATE FUNCTION public.stripe_apply_renewal(
  p_event_id text,
  p_event_type text,
  p_event_created timestamptz,
  p_stripe_subscription_id text,
  p_invoice_id text,
  p_grant_status text,
  p_plan text,
  p_billing_cycle text,
  p_period_end timestamptz,
  p_amount numeric,
  p_currency text,
  p_paid_at timestamptz
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  v_inserted int;
  v_rows int;
  v_prior record;
  v_sub public.subscriptions%ROWTYPE;
  v_payment_status text;
  v_new_payment boolean := false;
  v_outcome text;
  v_review boolean := false;
  v_detail text;
BEGIN
  IF coalesce(btrim(p_stripe_subscription_id), '') = '' OR coalesce(btrim(p_invoice_id), '') = '' THEN
    RAISE EXCEPTION 'stripe_apply_renewal: subscription id and invoice id are required' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF p_grant_status IS NOT NULL AND p_grant_status NOT IN ('premium', 'renewing') THEN
    RAISE EXCEPTION 'stripe_apply_renewal: grant status must be premium, renewing or NULL' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF p_grant_status IS NOT NULL AND p_period_end IS NULL THEN
    RAISE EXCEPTION 'stripe_apply_renewal: a period end is required to grant access' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF p_plan IS NOT NULL AND p_plan NOT IN ('premium_monthly', 'premium_annual') THEN
    RAISE EXCEPTION 'stripe_apply_renewal: unknown plan' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF p_billing_cycle IS NOT NULL AND p_billing_cycle NOT IN ('monthly', 'annual') THEN
    RAISE EXCEPTION 'stripe_apply_renewal: unknown billing cycle' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF p_amount IS NULL OR p_amount < 0 OR coalesce(btrim(p_currency), '') = '' OR p_paid_at IS NULL THEN
    RAISE EXCEPTION 'stripe_apply_renewal: amount, currency and paid time are required' USING ERRCODE = 'invalid_parameter_value';
  END IF;

  -- Idempotency: the first delivery inserts the event row; a duplicate
  -- (even one running at the same moment) waits on the primary key, then
  -- finds it and changes nothing.
  INSERT INTO public.stripe_webhook_events (stripe_event_id, event_type, event_created, stripe_subscription_id, stripe_object_id, outcome)
  VALUES (p_event_id, p_event_type, p_event_created, p_stripe_subscription_id, p_invoice_id, 'received')
  ON CONFLICT (stripe_event_id) DO NOTHING;
  GET DIAGNOSTICS v_inserted = ROW_COUNT;
  IF v_inserted = 0 THEN
    SELECT outcome, subscription_id INTO v_prior FROM public.stripe_webhook_events WHERE stripe_event_id = p_event_id;
    RETURN jsonb_build_object('outcome', 'duplicate_event', 'previous_outcome', v_prior.outcome,
                              'subscription_id', v_prior.subscription_id, 'needs_review', false);
  END IF;

  -- Serialise with every other renewal/refund/dispute for this subscription.
  PERFORM 1 FROM public.subscriptions WHERE stripe_subscription_id = p_stripe_subscription_id FOR UPDATE;
  GET DIAGNOSTICS v_rows = ROW_COUNT;

  IF v_rows = 0 THEN
    v_outcome := 'not_linked';
    v_detail := 'no subscriptions row is linked to this Stripe subscription';
  ELSIF v_rows > 1 THEN
    v_outcome := 'needs_review';
    v_review := true;
    v_detail := format('%s subscriptions rows are linked to this Stripe subscription', v_rows);
  ELSE
    SELECT * INTO v_sub FROM public.subscriptions WHERE stripe_subscription_id = p_stripe_subscription_id;

    IF v_sub.payment_provider = 'paypal' THEN
      v_outcome := 'provider_mismatch';
      v_review := true;
      v_detail := 'Stripe invoice paid on a row that is now PayPal - cancel the Stripe subscription and refund manually';
    ELSE
      -- Record the payment once; an existing record is never overwritten.
      SELECT payment_status INTO v_payment_status
      FROM public.payment_history
      WHERE payment_provider = 'stripe' AND transaction_reference = p_invoice_id
      FOR UPDATE;

      IF NOT FOUND THEN
        INSERT INTO public.payment_history (subscription_id, payment_provider, payment_method, amount, currency,
                                            transaction_reference, payment_status, payment_date)
        VALUES (v_sub.id, 'stripe', 'card', p_amount, upper(p_currency), p_invoice_id, 'success', p_paid_at);
        v_payment_status := 'success';
        v_new_payment := true;
      END IF;

      IF v_payment_status IN ('refunded', 'reversed') THEN
        v_outcome := 'invoice_refunded_not_restored';
        v_detail := format('invoice is already %s', v_payment_status);
      ELSIF v_sub.access_revoked_at IS NOT NULL AND v_sub.access_revoked_provider_ref = p_stripe_subscription_id THEN
        v_outcome := 'revoked_not_restored';
        -- Money taken after the revocation needs a manual refund.
        v_review := v_new_payment;
        v_detail := format('subscription revoked (%s) at %s', v_sub.access_revoked_reason, v_sub.access_revoked_at);
      ELSIF v_sub.status = 'cancelled' THEN
        v_outcome := 'cancelled_not_restored';
      ELSIF p_grant_status IS NULL THEN
        v_outcome := 'payment_recorded_access_unchanged';
      ELSE
        UPDATE public.subscriptions
        SET status = p_grant_status,
            plan = coalesce(p_plan, plan),
            billing_cycle = coalesce(p_billing_cycle, billing_cycle),
            -- Never shortens: an older event can't pull the expiry back.
            expires_at = greatest(expires_at, p_period_end),
            updated_at = now()
        WHERE id = v_sub.id;
        v_outcome := 'access_granted';
      END IF;
    END IF;
  END IF;

  UPDATE public.stripe_webhook_events
  SET outcome = v_outcome, subscription_id = v_sub.id, needs_review = v_review, detail = v_detail
  WHERE stripe_event_id = p_event_id;

  RETURN jsonb_build_object('outcome', v_outcome, 'subscription_id', v_sub.id, 'needs_review', v_review);
END;
$$;

REVOKE ALL ON FUNCTION public.stripe_apply_renewal(text, text, timestamptz, text, text, text, text, text, timestamptz, numeric, text, timestamptz) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.stripe_apply_renewal(text, text, timestamptz, text, text, text, text, text, timestamptz, numeric, text, timestamptz) FROM anon, authenticated;
GRANT EXECUTE ON FUNCTION public.stripe_apply_renewal(text, text, timestamptz, text, text, text, text, text, timestamptz, numeric, text, timestamptz) TO service_role;

-- 6. Refunds and disputes.
--   p_adjustment 'refund': p_invoice_amount_paid_minor / p_amount_refunded_minor
--     are Stripe's integer amounts (cumulative refunded), used to decide full
--     vs partial; p_invoice_amount (major units) is only for the record.
--   p_adjustment 'dispute': p_dispute_* describe the dispute as of this event.
--   Returns revoked = true when this call revoked access: the caller must then
--   cancel the subscription at Stripe (this function cannot).
CREATE FUNCTION public.stripe_apply_payment_adjustment(
  p_event_id text,
  p_event_type text,
  p_event_created timestamptz,
  p_adjustment text,
  p_stripe_subscription_id text,
  p_invoice_id text,
  p_charge_id text,
  p_currency text,
  p_invoice_amount numeric,
  p_invoice_paid_at timestamptz,
  p_invoice_amount_paid_minor bigint DEFAULT NULL,
  p_amount_refunded_minor bigint DEFAULT NULL,
  p_dispute_id text DEFAULT NULL,
  p_dispute_status text DEFAULT NULL,
  p_dispute_amount numeric DEFAULT NULL,
  p_dispute_reason text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  v_inserted int;
  v_rows int;
  v_prior record;
  v_sub public.subscriptions%ROWTYPE;
  v_dispute public.stripe_disputes%ROWTYPE;
  v_payment_status text;
  v_new_status text;
  v_full boolean;
  v_latest boolean;
  v_revoke_reason text;
  v_revoked boolean := false;
  v_outcome text;
  v_review boolean := false;
  v_detail text;
BEGIN
  IF p_adjustment NOT IN ('refund', 'dispute') OR p_adjustment IS NULL THEN
    RAISE EXCEPTION 'stripe_apply_payment_adjustment: adjustment must be refund or dispute' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF coalesce(btrim(p_charge_id), '') = '' OR coalesce(btrim(p_currency), '') = '' OR p_event_created IS NULL THEN
    RAISE EXCEPTION 'stripe_apply_payment_adjustment: charge id, currency and event time are required' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF p_adjustment = 'refund' AND (p_invoice_amount_paid_minor IS NULL OR p_amount_refunded_minor IS NULL
                                  OR p_amount_refunded_minor < 0 OR p_invoice_amount_paid_minor < 0) THEN
    RAISE EXCEPTION 'stripe_apply_payment_adjustment: a refund needs the invoice amount paid and the amount refunded' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF p_adjustment = 'dispute' AND (coalesce(btrim(p_dispute_id), '') = '' OR p_dispute_status IS NULL OR p_dispute_amount IS NULL) THEN
    RAISE EXCEPTION 'stripe_apply_payment_adjustment: a dispute needs its id, status and amount' USING ERRCODE = 'invalid_parameter_value';
  END IF;

  INSERT INTO public.stripe_webhook_events (stripe_event_id, event_type, event_created, stripe_subscription_id, stripe_object_id, outcome)
  VALUES (p_event_id, p_event_type, p_event_created, p_stripe_subscription_id,
          CASE WHEN p_adjustment = 'dispute' THEN p_dispute_id ELSE p_charge_id END, 'received')
  ON CONFLICT (stripe_event_id) DO NOTHING;
  GET DIAGNOSTICS v_inserted = ROW_COUNT;
  IF v_inserted = 0 THEN
    SELECT outcome, subscription_id INTO v_prior FROM public.stripe_webhook_events WHERE stripe_event_id = p_event_id;
    RETURN jsonb_build_object('outcome', 'duplicate_event', 'previous_outcome', v_prior.outcome,
                              'subscription_id', v_prior.subscription_id, 'needs_review', false, 'revoked', false);
  END IF;

  -- Same lock as stripe_apply_renewal.
  v_rows := 0;
  IF coalesce(btrim(p_stripe_subscription_id), '') <> '' THEN
    PERFORM 1 FROM public.subscriptions WHERE stripe_subscription_id = p_stripe_subscription_id FOR UPDATE;
    GET DIAGNOSTICS v_rows = ROW_COUNT;
    IF v_rows = 1 THEN
      SELECT * INTO v_sub FROM public.subscriptions WHERE stripe_subscription_id = p_stripe_subscription_id;
    END IF;
  END IF;

  -- Disputes: record first (also when not linked), oldest-event-loses.
  IF p_adjustment = 'dispute' THEN
    SELECT * INTO v_dispute FROM public.stripe_disputes WHERE stripe_dispute_id = p_dispute_id FOR UPDATE;
    IF FOUND THEN
      IF v_dispute.last_event_created > p_event_created THEN
        v_outcome := 'stale_event_ignored';
        v_detail := format('dispute already at %s from a newer event', v_dispute.status);
      ELSIF v_dispute.status IN ('won', 'lost') AND p_dispute_status <> v_dispute.status THEN
        v_outcome := 'needs_review';
        v_review := true;
        v_detail := format('dispute is final (%s) but an event reports %s', v_dispute.status, p_dispute_status);
      ELSE
        UPDATE public.stripe_disputes
        SET status = p_dispute_status, amount = p_dispute_amount, reason = coalesce(p_dispute_reason, reason),
            stripe_invoice_id = coalesce(p_invoice_id, stripe_invoice_id),
            stripe_subscription_id = coalesce(p_stripe_subscription_id, stripe_subscription_id),
            subscription_id = coalesce(v_sub.id, subscription_id),
            last_event_id = p_event_id, last_event_created = p_event_created, updated_at = now()
        WHERE stripe_dispute_id = p_dispute_id;
      END IF;
    ELSE
      INSERT INTO public.stripe_disputes (stripe_dispute_id, stripe_charge_id, stripe_invoice_id, stripe_subscription_id,
                                          subscription_id, amount, currency, reason, status, last_event_id, last_event_created)
      VALUES (p_dispute_id, p_charge_id, p_invoice_id, p_stripe_subscription_id, v_sub.id, p_dispute_amount,
              upper(p_currency), p_dispute_reason, p_dispute_status, p_event_id, p_event_created);
    END IF;
  END IF;

  IF v_outcome IS NULL THEN
    IF v_rows = 0 THEN
      v_outcome := 'not_linked';
      v_review := true;
      v_detail := 'no subscriptions row is linked to this Stripe subscription';
    ELSIF v_rows > 1 THEN
      v_outcome := 'needs_review';
      v_review := true;
      v_detail := format('%s subscriptions rows are linked to this Stripe subscription', v_rows);
    ELSIF v_sub.payment_provider = 'paypal' THEN
      v_outcome := 'provider_mismatch';
      v_review := true;
      v_detail := 'adjustment for a Stripe subscription on a row that is now PayPal';
    END IF;
  END IF;

  IF v_outcome IS NULL THEN
    -- Decide.
    IF p_adjustment = 'refund' THEN
      IF p_amount_refunded_minor = 0 OR p_invoice_amount_paid_minor = 0 THEN
        v_outcome := 'needs_review';
        v_review := true;
        v_detail := 'refund event with a zero invoice amount or zero refunded amount';
      ELSE
        v_full := p_amount_refunded_minor >= p_invoice_amount_paid_minor;
        v_new_status := CASE WHEN v_full THEN 'refunded' ELSE 'partially_refunded' END;
      END IF;
    ELSIF p_dispute_status = 'lost' THEN
      v_new_status := 'reversed';
    END IF;

    -- Record on the invoice's payment (inserted if the invoice event has not
    -- arrived yet, so a late renewal for it can't grant access). Never
    -- downgrades: reversed > refunded > partially_refunded > success.
    IF v_new_status IS NOT NULL THEN
      IF coalesce(btrim(p_invoice_id), '') = '' THEN
        v_outcome := 'needs_review';
        v_review := true;
        v_detail := 'adjustment has no invoice id - payment record not updated';
      ELSE
        SELECT payment_status INTO v_payment_status
        FROM public.payment_history
        WHERE payment_provider = 'stripe' AND transaction_reference = p_invoice_id
        FOR UPDATE;

        IF NOT FOUND THEN
          IF p_invoice_amount IS NULL OR p_invoice_paid_at IS NULL THEN
            RAISE EXCEPTION 'stripe_apply_payment_adjustment: invoice % is not recorded and no amount/paid time was given', p_invoice_id
              USING ERRCODE = 'invalid_parameter_value';
          END IF;
          INSERT INTO public.payment_history (subscription_id, payment_provider, payment_method, amount, currency,
                                              transaction_reference, payment_status, payment_date)
          VALUES (v_sub.id, 'stripe', 'card', p_invoice_amount, upper(p_currency), p_invoice_id, v_new_status, p_invoice_paid_at);
        ELSIF array_position(ARRAY['success', 'partially_refunded', 'refunded', 'reversed'], v_new_status)
              > coalesce(array_position(ARRAY['success', 'partially_refunded', 'refunded', 'reversed'], v_payment_status), 0) THEN
          UPDATE public.payment_history
          SET payment_status = v_new_status
          WHERE payment_provider = 'stripe' AND transaction_reference = p_invoice_id;
        END IF;
      END IF;
    END IF;
  END IF;

  IF v_outcome IS NULL THEN
    -- Already revoked for this subscription: the payment record above is
    -- still updated, access stays revoked whatever this event says.
    IF v_sub.access_revoked_at IS NOT NULL AND v_sub.access_revoked_provider_ref = p_stripe_subscription_id THEN
      v_outcome := 'already_revoked';
    ELSIF p_adjustment = 'refund' THEN
      IF NOT v_full THEN
        v_outcome := 'refund_partial_access_retained';
      ELSE
        -- Latest = no other Stripe payment on this row was paid after it.
        v_latest := NOT EXISTS (
          SELECT 1 FROM public.payment_history ph
          WHERE ph.subscription_id = v_sub.id
            AND ph.payment_provider = 'stripe'
            AND ph.transaction_reference <> p_invoice_id
            AND ph.payment_status IN ('success', 'partially_refunded')
            AND ph.payment_date > coalesce(p_invoice_paid_at,
                  (SELECT payment_date FROM public.payment_history
                   WHERE payment_provider = 'stripe' AND transaction_reference = p_invoice_id))
        );
        IF v_latest THEN
          v_revoke_reason := 'stripe_full_refund';
        ELSE
          v_outcome := 'refund_older_invoice_access_retained';
        END IF;
      END IF;
    ELSIF p_dispute_status = 'lost' THEN
      v_revoke_reason := 'stripe_dispute_lost';
    ELSIF p_dispute_status = 'won' THEN
      v_outcome := 'dispute_won_access_retained';
    ELSIF p_dispute_status IN ('warning_closed', 'prevented') THEN
      v_outcome := 'dispute_closed_access_retained';
    ELSE
      v_outcome := 'dispute_open_access_retained';
    END IF;
  END IF;

  IF v_revoke_reason IS NOT NULL THEN
    IF v_sub.access_revoked_at IS NOT NULL AND v_sub.access_revoked_provider_ref = p_stripe_subscription_id THEN
      v_outcome := 'already_revoked';
    ELSE
      UPDATE public.subscriptions
      SET status = 'cancelled',
          cancelled_at = coalesce(cancelled_at, now()),
          expires_at = least(coalesce(expires_at, now()), now()),
          access_revoked_at = now(),
          access_revoked_reason = v_revoke_reason,
          access_revoked_provider_ref = p_stripe_subscription_id,
          updated_at = now()
      WHERE id = v_sub.id;
      v_revoked := true;
      v_outcome := CASE v_revoke_reason WHEN 'stripe_full_refund' THEN 'refund_full_access_revoked' ELSE 'dispute_lost_access_revoked' END;
      IF p_adjustment = 'dispute' THEN
        UPDATE public.stripe_disputes SET access_revoked = true WHERE stripe_dispute_id = p_dispute_id;
      END IF;
    END IF;
  END IF;

  UPDATE public.stripe_webhook_events
  SET outcome = v_outcome, subscription_id = v_sub.id, needs_review = v_review, detail = v_detail
  WHERE stripe_event_id = p_event_id;

  RETURN jsonb_build_object('outcome', v_outcome, 'subscription_id', v_sub.id, 'needs_review', v_review, 'revoked', v_revoked);
END;
$$;

REVOKE ALL ON FUNCTION public.stripe_apply_payment_adjustment(text, text, timestamptz, text, text, text, text, text, numeric, timestamptz, bigint, bigint, text, text, numeric, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.stripe_apply_payment_adjustment(text, text, timestamptz, text, text, text, text, text, numeric, timestamptz, bigint, bigint, text, text, numeric, text) FROM anon, authenticated;
GRANT EXECUTE ON FUNCTION public.stripe_apply_payment_adjustment(text, text, timestamptz, text, text, text, text, text, numeric, timestamptz, bigint, bigint, text, text, numeric, text) TO service_role;

