-- Migration: 059_paypal_disputes
--
-- NOT APPLIED to Production. TEST project (gdoadajmggmawiiyoaus) only until
-- separately approved. Depends on 050 (paypal_refund_events) and 058 (the
-- subscriptions revocation marker and its guard trigger).
--
-- Purpose: PayPal dispute and reversal policy (Step 5).
--   - Disputes opened / won keep Premium; a lost dispute revokes it.
--   - PAYMENT.SALE.REVERSED alone no longer revokes: it is recorded for review.
--   - A full refund of an OLDER payment keeps current access.
--   - A revoked PayPal subscription can never regain Premium, even if a
--     renewal is processed at the same moment as the revocation.
--
-- What it changes (additive - no existing row is updated or deleted):
--   1. paypal_refund_events.event_type also accepts CUSTOMER.DISPUTE.CREATED,
--      CUSTOMER.DISPUTE.UPDATED and CUSTOMER.DISPUTE.RESOLVED. Each PayPal
--      event id is still one row (paypal_event_id UNIQUE): a redelivery
--      finds its row.
--   2. paypal_refund_events.outcome also accepts dispute_open_access_retained,
--      dispute_won_access_retained, dispute_lost_access_revoked,
--      older_payment_refund_access_retained, reversal_recorded and
--      stale_event_ignored.
--   3. New nullable columns dispute_id, dispute_status, dispute_outcome and
--      event_time (PayPal's time for the dispute state, used to apply dispute
--      events in order), plus an index on (dispute_id, event_time).
--   4. subscriptions.access_revoked_reason (from 058) also accepts
--      paypal_full_refund and paypal_dispute_lost.
--   5. subscriptions_revocation_guard (058) also guards PayPal: while a row is
--      still linked to the revoked PayPal subscription, no write can set it
--      to premium/renewing or clear the marker. Stripe behaviour unchanged.
--
-- Not changed: existing refund-event rows, payment_history, the PayPal plan
-- registry (application code), Stripe functions from 058, RLS (the table
-- keeps RLS on with no policies: service role only).
--
-- Applied as one migration (the runner wraps it in a single transaction).
-- Rollback: supabase/rollbacks/059_rollback.sql.

DO $migration$
DECLARE
  con_name text;
  con_def text;
  allowed text[];
BEGIN
  -- Pre-checks.
  IF to_regclass('public.paypal_refund_events') IS NULL THEN
    RAISE EXCEPTION '059: public.paypal_refund_events is missing (migration 050) - aborting';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                 WHERE table_schema = 'public' AND table_name = 'subscriptions' AND column_name = 'access_revoked_provider_ref')
     OR to_regprocedure('public.subscriptions_revocation_guard()') IS NULL THEN
    RAISE EXCEPTION '059: the 058 revocation marker / guard trigger is missing - apply 058 first - aborting';
  END IF;
  IF EXISTS (SELECT 1 FROM information_schema.columns
             WHERE table_schema = 'public' AND table_name = 'paypal_refund_events'
               AND column_name IN ('dispute_id', 'dispute_status', 'dispute_outcome', 'event_time')) THEN
    RAISE EXCEPTION '059: paypal_refund_events already has dispute columns - aborting';
  END IF;

  -- 1. event_type CHECK: exact set {REFUNDED, REVERSED} -> plus the dispute types.
  SELECT c.conname, pg_get_constraintdef(c.oid) INTO con_name, con_def
  FROM pg_constraint c
  WHERE c.conrelid = 'public.paypal_refund_events'::regclass AND c.contype = 'c'
    AND pg_get_constraintdef(c.oid) ILIKE '%event_type%';
  SELECT array_agg(m[1] ORDER BY m[1]) INTO allowed FROM regexp_matches(con_def, '''([^'']*)''', 'g') AS m;
  IF allowed IS DISTINCT FROM ARRAY['PAYMENT.SALE.REFUNDED', 'PAYMENT.SALE.REVERSED'] THEN
    RAISE EXCEPTION '059: paypal_refund_events event_type CHECK % allows %, expected exactly {REFUNDED, REVERSED} - aborting', con_name, allowed;
  END IF;
  EXECUTE format('ALTER TABLE public.paypal_refund_events DROP CONSTRAINT %I', con_name);
  EXECUTE format(
    'ALTER TABLE public.paypal_refund_events ADD CONSTRAINT %I CHECK (event_type IN (''PAYMENT.SALE.REFUNDED'', ''PAYMENT.SALE.REVERSED'', '
    '''CUSTOMER.DISPUTE.CREATED'', ''CUSTOMER.DISPUTE.UPDATED'', ''CUSTOMER.DISPUTE.RESOLVED''))', con_name);

  -- 2. outcome CHECK: exact set of 050's three -> plus the new outcomes.
  SELECT c.conname, pg_get_constraintdef(c.oid) INTO con_name, con_def
  FROM pg_constraint c
  WHERE c.conrelid = 'public.paypal_refund_events'::regclass AND c.contype = 'c'
    AND pg_get_constraintdef(c.oid) ILIKE '%outcome%';
  SELECT array_agg(m[1] ORDER BY m[1]) INTO allowed FROM regexp_matches(con_def, '''([^'']*)''', 'g') AS m;
  IF allowed IS DISTINCT FROM ARRAY['access_revoked', 'needs_review', 'partial_refund_access_retained'] THEN
    RAISE EXCEPTION '059: paypal_refund_events outcome CHECK % allows %, expected exactly 050''s three - aborting', con_name, allowed;
  END IF;
  EXECUTE format('ALTER TABLE public.paypal_refund_events DROP CONSTRAINT %I', con_name);
  EXECUTE format(
    'ALTER TABLE public.paypal_refund_events ADD CONSTRAINT %I CHECK (outcome IN (''access_revoked'', ''partial_refund_access_retained'', ''needs_review'', '
    '''dispute_open_access_retained'', ''dispute_won_access_retained'', ''dispute_lost_access_revoked'', '
    '''older_payment_refund_access_retained'', ''reversal_recorded'', ''stale_event_ignored''))', con_name);

  -- 4. revocation reasons: exact set of 058's two -> plus PayPal's.
  SELECT pg_get_constraintdef(c.oid) INTO con_def
  FROM pg_constraint c
  WHERE c.conrelid = 'public.subscriptions'::regclass AND c.conname = 'subscriptions_access_revoked_reason_check';
  SELECT array_agg(m[1] ORDER BY m[1]) INTO allowed FROM regexp_matches(coalesce(con_def, ''), '''([^'']*)''', 'g') AS m;
  IF allowed IS DISTINCT FROM ARRAY['stripe_dispute_lost', 'stripe_full_refund'] THEN
    RAISE EXCEPTION '059: subscriptions_access_revoked_reason_check allows %, expected exactly 058''s two - aborting', allowed;
  END IF;
  ALTER TABLE public.subscriptions DROP CONSTRAINT subscriptions_access_revoked_reason_check;
  ALTER TABLE public.subscriptions ADD CONSTRAINT subscriptions_access_revoked_reason_check
    CHECK (access_revoked_reason IN ('stripe_full_refund', 'stripe_dispute_lost', 'paypal_full_refund', 'paypal_dispute_lost'));
END
$migration$;

-- 3. Dispute columns (nullable, no default: existing rows untouched).
ALTER TABLE public.paypal_refund_events
  ADD COLUMN dispute_id text,
  ADD COLUMN dispute_status text,
  ADD COLUMN dispute_outcome text,
  ADD COLUMN event_time timestamptz;

CREATE INDEX paypal_refund_events_dispute_idx
  ON public.paypal_refund_events (dispute_id, event_time)
  WHERE dispute_id IS NOT NULL;

-- 5. Guard trigger: the 058 rule, now per provider. A Stripe marker guards the
-- Stripe subscription id exactly as before; a PayPal marker guards the PayPal
-- subscription id. Switching provider or subscription is a new purchase.
CREATE OR REPLACE FUNCTION public.subscriptions_revocation_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  IF OLD.access_revoked_at IS NOT NULL AND (
       (left(OLD.access_revoked_reason, 7) = 'stripe_'
        AND NEW.payment_provider IS NOT DISTINCT FROM 'stripe'
        AND NEW.stripe_subscription_id IS NOT DISTINCT FROM OLD.access_revoked_provider_ref)
    OR (left(OLD.access_revoked_reason, 7) = 'paypal_'
        AND NEW.payment_provider IS NOT DISTINCT FROM 'paypal'
        AND NEW.paypal_subscription_id IS NOT DISTINCT FROM OLD.access_revoked_provider_ref)
  ) THEN
    IF NEW.access_revoked_at IS DISTINCT FROM OLD.access_revoked_at
       OR NEW.access_revoked_reason IS DISTINCT FROM OLD.access_revoked_reason
       OR NEW.access_revoked_provider_ref IS DISTINCT FROM OLD.access_revoked_provider_ref THEN
      RAISE EXCEPTION 'subscription % : the revocation of subscription % is permanent', OLD.id, OLD.access_revoked_provider_ref
        USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.status IN ('premium', 'renewing') THEN
      RAISE EXCEPTION 'subscription % : subscription % was revoked (%) and cannot regain Premium', OLD.id,
        OLD.access_revoked_provider_ref, OLD.access_revoked_reason
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.subscriptions_revocation_guard() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.subscriptions_revocation_guard() FROM anon, authenticated;
