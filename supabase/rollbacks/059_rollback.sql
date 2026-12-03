-- ROLLBACK for 059_paypal_disputes. One transaction. NOT executed - run only
-- with separate approval.
--
-- Refuses (and changes nothing) while any row uses what 059 added: a PayPal
-- revocation marker, a dispute event, or one of the new outcomes - dropping
-- them would lose dispute records and let a revoked PayPal subscription
-- regain Premium. Resolve those rows deliberately first.
--
-- Restores 050's event_type/outcome CHECKs, 058's two revocation reasons and
-- 058's Stripe-only guard trigger body, and drops the dispute columns/index.
BEGIN;

DO $guard$
DECLARE
  n bigint;
BEGIN
  SELECT count(*) INTO n FROM public.subscriptions WHERE left(access_revoked_reason, 7) = 'paypal_';
  IF n > 0 THEN
    RAISE EXCEPTION '059 rollback refused: % subscription(s) carry a PayPal revocation marker', n;
  END IF;
  SELECT count(*) INTO n FROM public.paypal_refund_events
  WHERE event_type LIKE 'CUSTOMER.DISPUTE.%'
     OR outcome NOT IN ('access_revoked', 'partial_refund_access_retained', 'needs_review');
  IF n > 0 THEN
    RAISE EXCEPTION '059 rollback refused: % paypal_refund_events row(s) use dispute types or new outcomes', n;
  END IF;
END
$guard$;

DO $restore$
DECLARE
  con_name text;
BEGIN
  SELECT c.conname INTO con_name FROM pg_constraint c
  WHERE c.conrelid = 'public.paypal_refund_events'::regclass AND c.contype = 'c' AND pg_get_constraintdef(c.oid) ILIKE '%event_type%';
  EXECUTE format('ALTER TABLE public.paypal_refund_events DROP CONSTRAINT %I', con_name);
  EXECUTE format('ALTER TABLE public.paypal_refund_events ADD CONSTRAINT %I CHECK (event_type IN (''PAYMENT.SALE.REFUNDED'', ''PAYMENT.SALE.REVERSED''))', con_name);

  SELECT c.conname INTO con_name FROM pg_constraint c
  WHERE c.conrelid = 'public.paypal_refund_events'::regclass AND c.contype = 'c' AND pg_get_constraintdef(c.oid) ILIKE '%outcome%';
  EXECUTE format('ALTER TABLE public.paypal_refund_events DROP CONSTRAINT %I', con_name);
  EXECUTE format('ALTER TABLE public.paypal_refund_events ADD CONSTRAINT %I CHECK (outcome IN (''access_revoked'', ''partial_refund_access_retained'', ''needs_review''))', con_name);
END
$restore$;

ALTER TABLE public.subscriptions DROP CONSTRAINT subscriptions_access_revoked_reason_check;
ALTER TABLE public.subscriptions ADD CONSTRAINT subscriptions_access_revoked_reason_check
  CHECK (access_revoked_reason IN ('stripe_full_refund', 'stripe_dispute_lost'));

DROP INDEX IF EXISTS public.paypal_refund_events_dispute_idx;
ALTER TABLE public.paypal_refund_events
  DROP COLUMN IF EXISTS event_time,
  DROP COLUMN IF EXISTS dispute_outcome,
  DROP COLUMN IF EXISTS dispute_status,
  DROP COLUMN IF EXISTS dispute_id;

-- 058's original (Stripe-only) guard.
CREATE OR REPLACE FUNCTION public.subscriptions_revocation_guard()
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

COMMIT;
