-- TEST project gdoadajmggmawiiyoaus ONLY. Logic test for
-- supabase/migrations/059_paypal_disputes.sql: the PayPal revocation marker
-- and guard trigger, the new event types/outcomes/columns, and that Stripe
-- markers behave exactly as in 058. Each scenario ends with 'rollback_ok', so
-- its rows are undone; the block ends with RAISE EXCEPTION carrying the
-- results. Nothing persists.
-- Fixture account (test account with no subscription row):
--   d2fa8740-bc0f-472b-9aaf-f3dd0c7de49f
DO $t$
DECLARE
  u uuid := 'd2fa8740-bc0f-472b-9aaf-f3dd0c7de49f';
  r text[] := '{}';
  sid bigint;
  t0 timestamptz := date_trunc('second', now());
BEGIN
  IF to_regclass('public.founder_profile') IS NOT NULL OR to_regclass('public.club_profiles') IS NOT NULL
     OR to_regclass('public.academy_profiles') IS NOT NULL OR to_regclass('public.agent_profiles') IS NOT NULL THEN
    RAISE EXCEPTION 'I1 refused: Production-only tables found';
  END IF;
  IF EXISTS (SELECT 1 FROM supabase_migrations.schema_migrations WHERE name = '001_enable_rls_videos') THEN
    RAISE EXCEPTION 'I2 refused: Production migration history found';
  END IF;
  IF (SELECT count(*) FROM supabase_migrations.schema_migrations WHERE name LIKE 'test_env_%') <> 3 THEN
    RAISE EXCEPTION 'I2 refused: test-only migrations not all recorded';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM auth.users WHERE id = u) OR EXISTS (SELECT 1 FROM public.subscriptions WHERE user_id = u) THEN
    RAISE EXCEPTION 'fixture account missing or already has a subscription row - aborting';
  END IF;

  -- P1: a PayPal revocation marker blocks every way back to Premium for that subscription.
  BEGIN
    INSERT INTO public.subscriptions (user_id, status, plan, billing_cycle, payment_provider, paypal_subscription_id, expires_at,
                                      access_revoked_at, access_revoked_reason, access_revoked_provider_ref)
    VALUES (u, 'cancelled', 'premium_monthly', 'monthly', 'paypal', 'I-T059-A', t0, t0, 'paypal_dispute_lost', 'I-T059-A') RETURNING id INTO sid;
    BEGIN
      UPDATE public.subscriptions SET status = 'premium', expires_at = t0 + interval '30 days' WHERE id = sid;
      RAISE EXCEPTION 'FAIL P1: premium write allowed';
    EXCEPTION WHEN check_violation THEN NULL;
    END;
    BEGIN
      UPDATE public.subscriptions SET status = 'renewing' WHERE id = sid;
      RAISE EXCEPTION 'FAIL P1: renewing write allowed';
    EXCEPTION WHEN check_violation THEN NULL;
    END;
    BEGIN
      -- What the PayPal webhook's PAYMENT.SALE.COMPLETED upsert would do.
      INSERT INTO public.subscriptions (user_id, status, payment_provider, paypal_subscription_id) VALUES (u, 'premium', 'paypal', 'I-T059-A')
      ON CONFLICT (user_id) DO UPDATE SET status = 'premium', paypal_subscription_id = EXCLUDED.paypal_subscription_id, expires_at = t0 + interval '30 days';
      RAISE EXCEPTION 'FAIL P1: renewal upsert restored premium';
    EXCEPTION WHEN check_violation THEN NULL;
    END;
    BEGIN
      UPDATE public.subscriptions SET access_revoked_at = NULL, access_revoked_reason = NULL, access_revoked_provider_ref = NULL WHERE id = sid;
      RAISE EXCEPTION 'FAIL P1: marker cleared';
    EXCEPTION WHEN check_violation THEN NULL;
    END;
    BEGIN
      UPDATE public.subscriptions SET access_revoked_reason = 'paypal_full_refund', access_revoked_at = t0 + interval '1 minute' WHERE id = sid;
      RAISE EXCEPTION 'FAIL P1: marker rewritten';
    EXCEPTION WHEN check_violation THEN NULL;
    END;
    UPDATE public.subscriptions SET updated_at = now(), cancelled_at = t0 WHERE id = sid; -- non-access fields still writable
    r := r || 'P1 PayPal marker blocks premium/renewing/renewal upsert/clearing/rewriting: PASS'::text;
    RAISE EXCEPTION 'rollback_ok';
  EXCEPTION WHEN raise_exception THEN IF SQLERRM <> 'rollback_ok' THEN RAISE; END IF;
  END;

  -- P2: a new purchase (another PayPal subscription, or Stripe) is allowed; relinking the revoked one is not.
  BEGIN
    INSERT INTO public.subscriptions (user_id, status, payment_provider, paypal_subscription_id, expires_at,
                                      access_revoked_at, access_revoked_reason, access_revoked_provider_ref)
    VALUES (u, 'cancelled', 'paypal', 'I-T059-B', t0, t0, 'paypal_full_refund', 'I-T059-B') RETURNING id INTO sid;
    UPDATE public.subscriptions SET status = 'premium', paypal_subscription_id = 'I-T059-B2' WHERE id = sid;
    UPDATE public.subscriptions SET status = 'premium', payment_provider = 'stripe', stripe_subscription_id = 'sub_t059_B', paypal_subscription_id = NULL WHERE id = sid;
    UPDATE public.subscriptions SET payment_provider = 'paypal', stripe_subscription_id = NULL, paypal_subscription_id = 'I-T059-B2' WHERE id = sid;
    BEGIN
      UPDATE public.subscriptions SET paypal_subscription_id = 'I-T059-B' WHERE id = sid;
      RAISE EXCEPTION 'FAIL P2: relinked the revoked PayPal subscription with premium';
    EXCEPTION WHEN check_violation THEN NULL;
    END;
    r := r || 'P2 new PayPal or Stripe purchase allowed; revoked subscription cannot be relinked: PASS'::text;
    RAISE EXCEPTION 'rollback_ok';
  EXCEPTION WHEN raise_exception THEN IF SQLERRM <> 'rollback_ok' THEN RAISE; END IF;
  END;

  -- P3: Stripe markers behave exactly as in 058; a Stripe marker does not affect PayPal writes and vice versa.
  BEGIN
    INSERT INTO public.subscriptions (user_id, status, payment_provider, stripe_subscription_id, paypal_subscription_id, expires_at,
                                      access_revoked_at, access_revoked_reason, access_revoked_provider_ref)
    VALUES (u, 'cancelled', 'stripe', 'sub_t059_C', NULL, t0, t0, 'stripe_full_refund', 'sub_t059_C') RETURNING id INTO sid;
    BEGIN
      UPDATE public.subscriptions SET status = 'premium' WHERE id = sid;
      RAISE EXCEPTION 'FAIL P3: Stripe revoked row regained premium';
    EXCEPTION WHEN check_violation THEN NULL;
    END;
    -- A PayPal purchase on the same row (new provider) is allowed.
    UPDATE public.subscriptions SET status = 'premium', payment_provider = 'paypal', paypal_subscription_id = 'I-T059-C' WHERE id = sid;
    -- A PayPal subscription id equal to the Stripe ref string still isn't guarded by a Stripe marker.
    UPDATE public.subscriptions SET paypal_subscription_id = 'sub_t059_C' WHERE id = sid;
    r := r || 'P3 Stripe marker unchanged from 058 and independent of PayPal: PASS'::text;
    RAISE EXCEPTION 'rollback_ok';
  EXCEPTION WHEN raise_exception THEN IF SQLERRM <> 'rollback_ok' THEN RAISE; END IF;
  END;

  -- P4: new event types, outcomes and dispute columns are accepted; unknown values are not.
  BEGIN
    INSERT INTO public.paypal_refund_events (paypal_event_id, event_type, outcome, paypal_cancellation, dispute_id, dispute_status, dispute_outcome, event_time)
    VALUES ('WH-T059-1', 'CUSTOMER.DISPUTE.CREATED', 'dispute_open_access_retained', 'not_required', 'PP-T059', 'OPEN', NULL, t0),
           ('WH-T059-2', 'CUSTOMER.DISPUTE.UPDATED', 'stale_event_ignored', 'not_required', 'PP-T059', 'UNDER_REVIEW', NULL, t0 - interval '1 minute'),
           ('WH-T059-3', 'CUSTOMER.DISPUTE.RESOLVED', 'dispute_won_access_retained', 'not_required', 'PP-T059', 'RESOLVED', 'RESOLVED_SELLER_FAVOUR', t0 + interval '1 minute'),
           ('WH-T059-4', 'CUSTOMER.DISPUTE.RESOLVED', 'dispute_lost_access_revoked', 'confirmed', 'PP-T059B', 'RESOLVED', 'RESOLVED_BUYER_FAVOUR', t0),
           ('WH-T059-5', 'PAYMENT.SALE.REFUNDED', 'older_payment_refund_access_retained', 'not_required', NULL, NULL, NULL, NULL),
           ('WH-T059-6', 'PAYMENT.SALE.REVERSED', 'reversal_recorded', 'not_required', NULL, NULL, NULL, NULL);
    BEGIN
      INSERT INTO public.paypal_refund_events (paypal_event_id, event_type, outcome, paypal_cancellation) VALUES ('WH-T059-7', 'CUSTOMER.DISPUTE.OTHER', 'needs_review', 'not_required');
      RAISE EXCEPTION 'FAIL P4: unknown event type accepted';
    EXCEPTION WHEN check_violation THEN NULL;
    END;
    BEGIN
      INSERT INTO public.paypal_refund_events (paypal_event_id, event_type, outcome, paypal_cancellation) VALUES ('WH-T059-8', 'PAYMENT.SALE.REFUNDED', 'made_up', 'not_required');
      RAISE EXCEPTION 'FAIL P4: unknown outcome accepted';
    EXCEPTION WHEN check_violation THEN NULL;
    END;
    BEGIN
      INSERT INTO public.paypal_refund_events (paypal_event_id, event_type, outcome, paypal_cancellation) VALUES ('WH-T059-1', 'CUSTOMER.DISPUTE.UPDATED', 'needs_review', 'not_required');
      RAISE EXCEPTION 'FAIL P4: duplicate PayPal event id accepted';
    EXCEPTION WHEN unique_violation THEN NULL;
    END;
    BEGIN
      INSERT INTO public.subscriptions (user_id, status, access_revoked_at, access_revoked_reason, access_revoked_provider_ref)
      VALUES (u, 'cancelled', t0, 'paypal_made_up', 'I-X');
      RAISE EXCEPTION 'FAIL P4: unknown revocation reason accepted';
    EXCEPTION WHEN check_violation THEN NULL;
    END;
    IF (SELECT event_time FROM public.paypal_refund_events WHERE dispute_id = 'PP-T059' ORDER BY event_time DESC LIMIT 1) <> t0 + interval '1 minute' THEN
      RAISE EXCEPTION 'FAIL P4: latest dispute event lookup';
    END IF;
    r := r || 'P4 dispute event types/outcomes/columns accepted; unknown values and duplicate event ids refused: PASS'::text;
    RAISE EXCEPTION 'rollback_ok';
  EXCEPTION WHEN raise_exception THEN IF SQLERRM <> 'rollback_ok' THEN RAISE; END IF;
  END;

  -- P5: anon/authenticated still have no access to paypal_refund_events.
  BEGIN
    SET LOCAL ROLE authenticated;
    BEGIN
      PERFORM 1 FROM public.paypal_refund_events;
      RAISE EXCEPTION 'FAIL P5: authenticated could read paypal_refund_events';
    EXCEPTION WHEN insufficient_privilege THEN NULL;
    END;
    SET LOCAL ROLE anon;
    BEGIN
      PERFORM 1 FROM public.paypal_refund_events;
      RAISE EXCEPTION 'FAIL P5: anon could read paypal_refund_events';
    EXCEPTION WHEN insufficient_privilege THEN NULL;
    END;
    RESET ROLE;
    r := r || 'P5 anon/authenticated denied: PASS'::text;
    RAISE EXCEPTION 'rollback_ok';
  EXCEPTION WHEN raise_exception THEN IF SQLERRM <> 'rollback_ok' THEN RAISE; END IF;
  END;

  IF EXISTS (SELECT 1 FROM public.subscriptions WHERE user_id = u)
     OR EXISTS (SELECT 1 FROM public.paypal_refund_events WHERE paypal_event_id LIKE 'WH-T059-%') THEN
    RAISE EXCEPTION 'FAIL: scenario rows were not rolled back';
  END IF;

  RAISE EXCEPTION 'RESULTS (all rolled back): %', array_to_string(r, ' | ');
END
$t$;
