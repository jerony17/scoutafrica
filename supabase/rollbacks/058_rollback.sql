-- ROLLBACK for 058_stripe_payment_safety. One transaction.
--
-- Refuses (and changes nothing) while any subscription carries a revocation
-- marker: dropping it would let a refunded or charged-back Stripe
-- subscription regain Premium. Clear those cases deliberately first.
--
-- WARNING: the Stripe event log and dispute records are lost. Rows in
-- payment_history and subscriptions written by the 058 functions stay as
-- they are (status, amounts, refunded/reversed payment statuses).
-- No pre-existing object is touched: only what 058 created is dropped.
BEGIN;

DO $guard$
DECLARE
  n_revoked bigint;
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.columns
             WHERE table_schema = 'public' AND table_name = 'subscriptions' AND column_name = 'access_revoked_at') THEN
    EXECUTE 'SELECT count(*) FROM public.subscriptions WHERE access_revoked_at IS NOT NULL' INTO n_revoked;
    IF n_revoked > 0 THEN
      RAISE EXCEPTION '058 rollback refused: % subscription(s) carry a revocation marker', n_revoked;
    END IF;
  END IF;
END
$guard$;

DROP FUNCTION IF EXISTS public.stripe_apply_payment_adjustment(text, text, timestamptz, text, text, text, text, text, numeric, timestamptz, bigint, bigint, text, text, numeric, text);
DROP FUNCTION IF EXISTS public.stripe_apply_renewal(text, text, timestamptz, text, text, text, text, text, timestamptz, numeric, text, timestamptz);
DROP TABLE IF EXISTS public.stripe_disputes;
DROP TABLE IF EXISTS public.stripe_webhook_events;
DROP TRIGGER IF EXISTS subscriptions_revocation_guard ON public.subscriptions;
DROP FUNCTION IF EXISTS public.subscriptions_revocation_guard();
ALTER TABLE public.subscriptions
  DROP CONSTRAINT IF EXISTS subscriptions_access_revoked_complete,
  DROP COLUMN IF EXISTS access_revoked_provider_ref,
  DROP COLUMN IF EXISTS access_revoked_reason,
  DROP COLUMN IF EXISTS access_revoked_at;

COMMIT;
