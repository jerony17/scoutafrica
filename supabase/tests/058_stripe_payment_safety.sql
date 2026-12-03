-- TEST project gdoadajmggmawiiyoaus ONLY. Logic test for
-- supabase/migrations/058_stripe_payment_safety.sql: duplicates, refunds,
-- disputes, the permanent revocation marker, the guard trigger and
-- permissions. Each scenario runs in its own sub-block that always ends by
-- raising 'rollback_ok', so its rows are undone; the whole DO block then
-- ends with RAISE EXCEPTION carrying the results. Nothing persists.
-- Fixture account (test account with no subscription row):
--   d2fa8740-bc0f-472b-9aaf-f3dd0c7de49f
DO $t$
DECLARE
  u uuid := 'd2fa8740-bc0f-472b-9aaf-f3dd0c7de49f';
  r text[] := '{}';
  sid bigint;
  res jsonb;
  st text;
  n bigint;
  ok boolean;
  t0 timestamptz := date_trunc('second', now());
BEGIN
  -- TEST identity (same fingerprints as supabase/tests/053_*.sql)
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
  IF (SELECT string_agg(id, ',' ORDER BY id) FROM storage.buckets) IS DISTINCT FROM 'cover-photos,highlight-videos,player-photos,profile-photos' THEN
    RAISE EXCEPTION 'I3 refused: storage buckets are not the test set';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM auth.users WHERE id = u) OR EXISTS (SELECT 1 FROM public.subscriptions WHERE user_id = u) THEN
    RAISE EXCEPTION 'fixture account missing or already has a subscription row - aborting';
  END IF;

  -- S1: renewal grants; the same event id twice changes nothing; payment recorded once.
  BEGIN
    INSERT INTO public.subscriptions (user_id, status, plan, billing_cycle, amount, currency, payment_provider, payment_method, stripe_subscription_id, started_at, expires_at)
    VALUES (u, 'past_due', 'premium_monthly', 'monthly', 16, 'USD', 'stripe', 'card', 'sub_t058_A', t0 - interval '40 days', t0 - interval '1 day') RETURNING id INTO sid;
    res := public.stripe_apply_renewal('evt_t058_r1', 'invoice.payment_succeeded', t0, 'sub_t058_A', 'in_t058_A1', 'premium', 'premium_monthly', 'monthly', t0 + interval '30 days', 16, 'usd', t0);
    IF res->>'outcome' <> 'access_granted' THEN RAISE EXCEPTION 'FAIL S1 first: %', res; END IF;
    res := public.stripe_apply_renewal('evt_t058_r1', 'invoice.payment_succeeded', t0, 'sub_t058_A', 'in_t058_A1', 'premium', 'premium_monthly', 'monthly', t0 + interval '30 days', 16, 'usd', t0);
    IF res->>'outcome' <> 'duplicate_event' OR res->>'previous_outcome' <> 'access_granted' THEN RAISE EXCEPTION 'FAIL S1 dup: %', res; END IF;
    -- A different event for the SAME invoice: recorded once, not twice.
    res := public.stripe_apply_renewal('evt_t058_r1b', 'invoice.paid', t0, 'sub_t058_A', 'in_t058_A1', 'premium', 'premium_monthly', 'monthly', t0 + interval '30 days', 16, 'usd', t0);
    SELECT count(*) INTO n FROM public.payment_history WHERE payment_provider = 'stripe' AND transaction_reference = 'in_t058_A1';
    IF n <> 1 THEN RAISE EXCEPTION 'FAIL S1 payment rows: %', n; END IF;
    SELECT count(*) INTO n FROM public.stripe_webhook_events WHERE stripe_event_id LIKE 'evt_t058_r1%';
    IF n <> 2 THEN RAISE EXCEPTION 'FAIL S1 event rows: %', n; END IF;
    SELECT status INTO st FROM public.subscriptions WHERE id = sid;
    IF st <> 'premium' THEN RAISE EXCEPTION 'FAIL S1 status %', st; END IF;
    -- An older event can't shorten the expiry.
    res := public.stripe_apply_renewal('evt_t058_r0', 'invoice.payment_succeeded', t0 - interval '30 days', 'sub_t058_A', 'in_t058_A0', 'premium', NULL, NULL, t0 + interval '1 day', 16, 'usd', t0 - interval '30 days');
    IF (SELECT expires_at FROM public.subscriptions WHERE id = sid) <> t0 + interval '30 days' THEN RAISE EXCEPTION 'FAIL S1 expiry shortened'; END IF;
    r := r || 'S1 renewal + duplicate event + same-invoice + no-shortening: PASS'::text;
    RAISE EXCEPTION 'rollback_ok';
  EXCEPTION WHEN raise_exception THEN IF SQLERRM <> 'rollback_ok' THEN RAISE; END IF;
  END;

  -- S2: partial refund keeps access; full refund of latest revokes; late renewal can't restore.
  BEGIN
    INSERT INTO public.subscriptions (user_id, status, plan, billing_cycle, amount, currency, payment_provider, payment_method, stripe_subscription_id, started_at, expires_at)
    VALUES (u, 'premium', 'premium_annual', 'annual', 54, 'USD', 'stripe', 'card', 'sub_t058_B', t0 - interval '5 days', t0 + interval '360 days') RETURNING id INTO sid;
    INSERT INTO public.payment_history (subscription_id, payment_provider, payment_method, amount, currency, transaction_reference, payment_status, payment_date)
    VALUES (sid, 'stripe', 'card', 54, 'USD', 'in_t058_B1', 'success', t0 - interval '5 days');
    res := public.stripe_apply_payment_adjustment('evt_t058_f1', 'charge.refunded', t0, 'refund', 'sub_t058_B', 'in_t058_B1', 'ch_t058_B1', 'usd', 54, t0 - interval '5 days', 5400, 1000);
    IF res->>'outcome' <> 'refund_partial_access_retained' OR (SELECT status FROM public.subscriptions WHERE id = sid) <> 'premium'
       OR (SELECT payment_status FROM public.payment_history WHERE transaction_reference = 'in_t058_B1') <> 'partially_refunded' THEN
      RAISE EXCEPTION 'FAIL S2 partial: %', res;
    END IF;
    res := public.stripe_apply_payment_adjustment('evt_t058_f2', 'charge.refunded', t0 + interval '1 second', 'refund', 'sub_t058_B', 'in_t058_B1', 'ch_t058_B1', 'usd', 54, t0 - interval '5 days', 5400, 5400);
    IF res->>'outcome' <> 'refund_full_access_revoked' OR NOT (res->>'revoked')::boolean THEN RAISE EXCEPTION 'FAIL S2 full: %', res; END IF;
    SELECT status, access_revoked_reason = 'stripe_full_refund' AND access_revoked_provider_ref = 'sub_t058_B' AND expires_at <= now()
      INTO st, ok FROM public.subscriptions WHERE id = sid;
    IF st <> 'cancelled' OR NOT ok OR (SELECT payment_status FROM public.payment_history WHERE transaction_reference = 'in_t058_B1') <> 'refunded' THEN
      RAISE EXCEPTION 'FAIL S2 revoked state: % %', st, ok;
    END IF;
    -- Late renewal (new invoice, Stripe still says active): recorded, flagged, NOT restored.
    res := public.stripe_apply_renewal('evt_t058_f3', 'invoice.payment_succeeded', t0 + interval '2 seconds', 'sub_t058_B', 'in_t058_B2', 'premium', 'premium_annual', 'annual', t0 + interval '400 days', 54, 'usd', t0);
    IF res->>'outcome' <> 'revoked_not_restored' OR NOT (res->>'needs_review')::boolean OR (SELECT status FROM public.subscriptions WHERE id = sid) <> 'cancelled' THEN
      RAISE EXCEPTION 'FAIL S2 late renewal: %', res;
    END IF;
    -- Redelivery of the refunded invoice itself: not restored, no review (no new money).
    res := public.stripe_apply_renewal('evt_t058_f4', 'invoice.payment_succeeded', t0, 'sub_t058_B', 'in_t058_B1', 'premium', NULL, NULL, t0 + interval '400 days', 54, 'usd', t0);
    IF res->>'outcome' <> 'invoice_refunded_not_restored' THEN RAISE EXCEPTION 'FAIL S2 refunded invoice: %', res; END IF;
    -- A second full refund event: already revoked.
    res := public.stripe_apply_payment_adjustment('evt_t058_f5', 'charge.refunded', t0 + interval '3 seconds', 'refund', 'sub_t058_B', 'in_t058_B1', 'ch_t058_B1', 'usd', 54, t0 - interval '5 days', 5400, 5400);
    IF res->>'outcome' <> 'already_revoked' THEN RAISE EXCEPTION 'FAIL S2 already: %', res; END IF;
    r := r || 'S2 partial keeps / full revokes / late renewal not restored / redelivery safe / repeat full refund = already_revoked: PASS'::text;
    RAISE EXCEPTION 'rollback_ok';
  EXCEPTION WHEN raise_exception THEN IF SQLERRM <> 'rollback_ok' THEN RAISE; END IF;
  END;

  -- S3: the guard trigger blocks every other writer; a new purchase is allowed.
  BEGIN
    INSERT INTO public.subscriptions (user_id, status, plan, billing_cycle, payment_provider, stripe_subscription_id, expires_at,
                                      access_revoked_at, access_revoked_reason, access_revoked_provider_ref)
    VALUES (u, 'cancelled', 'premium_annual', 'annual', 'stripe', 'sub_t058_C', t0, t0, 'stripe_full_refund', 'sub_t058_C') RETURNING id INTO sid;
    BEGIN
      UPDATE public.subscriptions SET status = 'premium', expires_at = t0 + interval '1 year' WHERE id = sid;
      RAISE EXCEPTION 'FAIL S3: direct premium write was allowed';
    EXCEPTION WHEN check_violation THEN NULL;
    END;
    BEGIN
      UPDATE public.subscriptions SET status = 'renewing' WHERE id = sid;
      RAISE EXCEPTION 'FAIL S3: direct renewing write was allowed';
    EXCEPTION WHEN check_violation THEN NULL;
    END;
    BEGIN
      UPDATE public.subscriptions SET access_revoked_at = NULL, access_revoked_reason = NULL, access_revoked_provider_ref = NULL WHERE id = sid;
      RAISE EXCEPTION 'FAIL S3: marker was cleared';
    EXCEPTION WHEN check_violation THEN NULL;
    END;
    BEGIN
      INSERT INTO public.subscriptions (user_id, status, payment_provider, stripe_subscription_id) VALUES (u, 'premium', 'stripe', 'sub_t058_C')
      ON CONFLICT (user_id) DO UPDATE SET status = 'premium';
      RAISE EXCEPTION 'FAIL S3: upsert restored premium';
    EXCEPTION WHEN check_violation THEN NULL;
    END;
    -- Non-access fields can still change (e.g. updated_at).
    UPDATE public.subscriptions SET updated_at = now() WHERE id = sid;
    -- Switching to PayPal, or a new Stripe subscription, is a new purchase.
    UPDATE public.subscriptions SET status = 'premium', payment_provider = 'paypal', paypal_subscription_id = 'I-T058' WHERE id = sid;
    UPDATE public.subscriptions SET status = 'premium', payment_provider = 'stripe', stripe_subscription_id = 'sub_t058_C2', paypal_subscription_id = NULL WHERE id = sid;
    -- ...but relinking the revoked id is refused again.
    BEGIN
      UPDATE public.subscriptions SET stripe_subscription_id = 'sub_t058_C' WHERE id = sid;
      RAISE EXCEPTION 'FAIL S3: relinked revoked subscription with premium';
    EXCEPTION WHEN check_violation THEN NULL;
    END;
    r := r || 'S3 guard blocks premium/renewing/upsert/clearing; new purchase allowed: PASS'::text;
    RAISE EXCEPTION 'rollback_ok';
  EXCEPTION WHEN raise_exception THEN IF SQLERRM <> 'rollback_ok' THEN RAISE; END IF;
  END;

  -- S4: disputes - open keeps, stale ignored, lost revokes, final status sticky.
  BEGIN
    INSERT INTO public.subscriptions (user_id, status, plan, billing_cycle, payment_provider, stripe_subscription_id, expires_at)
    VALUES (u, 'premium', 'premium_annual', 'annual', 'stripe', 'sub_t058_D', t0 + interval '300 days') RETURNING id INTO sid;
    INSERT INTO public.payment_history (subscription_id, payment_provider, payment_method, amount, currency, transaction_reference, payment_status, payment_date)
    VALUES (sid, 'stripe', 'card', 54, 'USD', 'in_t058_D1', 'success', t0 - interval '60 days');
    res := public.stripe_apply_payment_adjustment('evt_t058_d1', 'charge.dispute.created', t0, 'dispute', 'sub_t058_D', 'in_t058_D1', 'ch_t058_D1', 'usd', NULL, NULL,
             p_dispute_id => 'dp_t058_D', p_dispute_status => 'needs_response', p_dispute_amount => 54, p_dispute_reason => 'fraudulent');
    IF res->>'outcome' <> 'dispute_open_access_retained' OR (SELECT status FROM public.subscriptions WHERE id = sid) <> 'premium' THEN RAISE EXCEPTION 'FAIL S4 open: %', res; END IF;
    res := public.stripe_apply_payment_adjustment('evt_t058_d2', 'charge.dispute.updated', t0 + interval '10 seconds', 'dispute', 'sub_t058_D', 'in_t058_D1', 'ch_t058_D1', 'usd', NULL, NULL,
             p_dispute_id => 'dp_t058_D', p_dispute_status => 'under_review', p_dispute_amount => 54);
    -- Delayed older event: ignored.
    res := public.stripe_apply_payment_adjustment('evt_t058_d0', 'charge.dispute.updated', t0 + interval '5 seconds', 'dispute', 'sub_t058_D', 'in_t058_D1', 'ch_t058_D1', 'usd', NULL, NULL,
             p_dispute_id => 'dp_t058_D', p_dispute_status => 'needs_response', p_dispute_amount => 54);
    IF res->>'outcome' <> 'stale_event_ignored' OR (SELECT status FROM public.stripe_disputes WHERE stripe_dispute_id = 'dp_t058_D') <> 'under_review' THEN RAISE EXCEPTION 'FAIL S4 stale: %', res; END IF;
    -- Renewal while the dispute is open: granted.
    res := public.stripe_apply_renewal('evt_t058_d3', 'invoice.payment_succeeded', t0 + interval '11 seconds', 'sub_t058_D', 'in_t058_D2', 'premium', NULL, NULL, t0 + interval '330 days', 54, 'usd', t0);
    IF res->>'outcome' <> 'access_granted' THEN RAISE EXCEPTION 'FAIL S4 renewal during open dispute: %', res; END IF;
    res := public.stripe_apply_payment_adjustment('evt_t058_d4', 'charge.dispute.closed', t0 + interval '20 seconds', 'dispute', 'sub_t058_D', 'in_t058_D1', 'ch_t058_D1', 'usd', NULL, NULL,
             p_dispute_id => 'dp_t058_D', p_dispute_status => 'lost', p_dispute_amount => 54);
    IF res->>'outcome' <> 'dispute_lost_access_revoked' OR (SELECT status FROM public.subscriptions WHERE id = sid) <> 'cancelled'
       OR (SELECT payment_status FROM public.payment_history WHERE transaction_reference = 'in_t058_D1') <> 'reversed'
       OR NOT (SELECT access_revoked FROM public.stripe_disputes WHERE stripe_dispute_id = 'dp_t058_D') THEN
      RAISE EXCEPTION 'FAIL S4 lost: %', res;
    END IF;
    res := public.stripe_apply_payment_adjustment('evt_t058_d5', 'charge.dispute.updated', t0 + interval '30 seconds', 'dispute', 'sub_t058_D', 'in_t058_D1', 'ch_t058_D1', 'usd', NULL, NULL,
             p_dispute_id => 'dp_t058_D', p_dispute_status => 'won', p_dispute_amount => 54);
    IF res->>'outcome' <> 'needs_review' OR (SELECT status FROM public.stripe_disputes WHERE stripe_dispute_id = 'dp_t058_D') <> 'lost' THEN RAISE EXCEPTION 'FAIL S4 sticky: %', res; END IF;
    res := public.stripe_apply_renewal('evt_t058_d6', 'invoice.payment_succeeded', t0 + interval '40 seconds', 'sub_t058_D', 'in_t058_D3', 'premium', NULL, NULL, t0 + interval '700 days', 54, 'usd', t0);
    IF res->>'outcome' <> 'revoked_not_restored' OR (SELECT status FROM public.subscriptions WHERE id = sid) <> 'cancelled' THEN RAISE EXCEPTION 'FAIL S4 after lost: %', res; END IF;
    r := r || 'S4 dispute open keeps / stale ignored / lost revokes + reversed / final sticky / no restore: PASS'::text;
    RAISE EXCEPTION 'rollback_ok';
  EXCEPTION WHEN raise_exception THEN IF SQLERRM <> 'rollback_ok' THEN RAISE; END IF;
  END;

  -- S5: dispute won keeps access; older-invoice refund keeps; refund before invoice event.
  BEGIN
    INSERT INTO public.subscriptions (user_id, status, plan, billing_cycle, payment_provider, stripe_subscription_id, expires_at)
    VALUES (u, 'premium', 'premium_monthly', 'monthly', 'stripe', 'sub_t058_E', t0 + interval '20 days') RETURNING id INTO sid;
    INSERT INTO public.payment_history (subscription_id, payment_provider, payment_method, amount, currency, transaction_reference, payment_status, payment_date)
    VALUES (sid, 'stripe', 'card', 16, 'USD', 'in_t058_E1', 'success', t0 - interval '40 days'),
           (sid, 'stripe', 'card', 16, 'USD', 'in_t058_E2', 'success', t0 - interval '10 days');
    res := public.stripe_apply_payment_adjustment('evt_t058_e1', 'charge.dispute.closed', t0, 'dispute', 'sub_t058_E', 'in_t058_E2', 'ch_t058_E2', 'usd', NULL, NULL,
             p_dispute_id => 'dp_t058_E', p_dispute_status => 'won', p_dispute_amount => 16);
    IF res->>'outcome' <> 'dispute_won_access_retained' THEN RAISE EXCEPTION 'FAIL S5 won: %', res; END IF;
    res := public.stripe_apply_payment_adjustment('evt_t058_e2', 'charge.refunded', t0, 'refund', 'sub_t058_E', 'in_t058_E1', 'ch_t058_E1', 'usd', 16, t0 - interval '40 days', 1600, 1600);
    IF res->>'outcome' <> 'refund_older_invoice_access_retained' OR (SELECT status FROM public.subscriptions WHERE id = sid) <> 'premium' THEN RAISE EXCEPTION 'FAIL S5 older: %', res; END IF;
    -- Refund of a newer invoice arrives BEFORE its invoice.paid event.
    res := public.stripe_apply_payment_adjustment('evt_t058_e3', 'charge.refunded', t0 + interval '1 second', 'refund', 'sub_t058_E', 'in_t058_E3', 'ch_t058_E3', 'usd', 16, t0, 1600, 1600);
    IF res->>'outcome' <> 'refund_full_access_revoked' THEN RAISE EXCEPTION 'FAIL S5 early refund: %', res; END IF;
    res := public.stripe_apply_renewal('evt_t058_e4', 'invoice.payment_succeeded', t0, 'sub_t058_E', 'in_t058_E3', 'premium', NULL, NULL, t0 + interval '50 days', 16, 'usd', t0);
    IF res->>'outcome' <> 'invoice_refunded_not_restored' OR (SELECT status FROM public.subscriptions WHERE id = sid) <> 'cancelled' THEN RAISE EXCEPTION 'FAIL S5 late invoice: %', res; END IF;
    r := r || 'S5 dispute won keeps / older-invoice refund keeps / refund-before-invoice safe: PASS'::text;
    RAISE EXCEPTION 'rollback_ok';
  EXCEPTION WHEN raise_exception THEN IF SQLERRM <> 'rollback_ok' THEN RAISE; END IF;
  END;

  -- S6: cancelled row, PayPal row, unlinked subscription, bad input.
  BEGIN
    INSERT INTO public.subscriptions (user_id, status, payment_provider, stripe_subscription_id, expires_at)
    VALUES (u, 'cancelled', 'stripe', 'sub_t058_F', t0 + interval '10 days') RETURNING id INTO sid;
    res := public.stripe_apply_renewal('evt_t058_g1', 'invoice.payment_succeeded', t0, 'sub_t058_F', 'in_t058_F1', 'premium', NULL, NULL, t0 + interval '40 days', 16, 'usd', t0);
    IF res->>'outcome' <> 'cancelled_not_restored' THEN RAISE EXCEPTION 'FAIL S6 cancelled: %', res; END IF;
    UPDATE public.subscriptions SET payment_provider = 'paypal', status = 'premium' WHERE id = sid;
    res := public.stripe_apply_renewal('evt_t058_g2', 'invoice.payment_succeeded', t0, 'sub_t058_F', 'in_t058_F2', 'premium', NULL, NULL, t0 + interval '40 days', 16, 'usd', t0);
    IF res->>'outcome' <> 'provider_mismatch' OR NOT (res->>'needs_review')::boolean
       OR EXISTS (SELECT 1 FROM public.payment_history WHERE transaction_reference = 'in_t058_F2') THEN RAISE EXCEPTION 'FAIL S6 paypal: %', res; END IF;
    res := public.stripe_apply_renewal('evt_t058_g3', 'invoice.payment_succeeded', t0, 'sub_t058_NONE', 'in_t058_N1', 'premium', NULL, NULL, t0 + interval '40 days', 16, 'usd', t0);
    IF res->>'outcome' <> 'not_linked' THEN RAISE EXCEPTION 'FAIL S6 unlinked: %', res; END IF;
    BEGIN
      res := public.stripe_apply_renewal('evt_t058_g4', 'x', t0, 'sub_t058_F', 'in_t058_F3', 'cancelled', NULL, NULL, t0, 16, 'usd', t0);
      RAISE EXCEPTION 'FAIL S6: invalid grant status accepted';
    EXCEPTION WHEN invalid_parameter_value THEN NULL;
    END;
    BEGIN
      res := public.stripe_apply_renewal('not-an-event', 'x', t0, 'sub_t058_F', 'in_t058_F3', NULL, NULL, NULL, NULL, 16, 'usd', t0);
      RAISE EXCEPTION 'FAIL S6: malformed event id accepted';
    EXCEPTION WHEN check_violation THEN NULL;
    END;
    r := r || 'S6 cancelled / PayPal / unlinked / invalid input: PASS'::text;
    RAISE EXCEPTION 'rollback_ok';
  EXCEPTION WHEN raise_exception THEN IF SQLERRM <> 'rollback_ok' THEN RAISE; END IF;
  END;

  -- S7: anon and authenticated can't call the functions or touch the tables.
  BEGIN
    SET LOCAL ROLE authenticated;
    BEGIN
      res := public.stripe_apply_renewal('evt_t058_p1', 'x', t0, 'sub_t058_P', 'in_t058_P1', NULL, NULL, NULL, NULL, 1, 'usd', t0);
      RAISE EXCEPTION 'FAIL S7: authenticated could call stripe_apply_renewal';
    EXCEPTION WHEN insufficient_privilege THEN NULL;
    END;
    BEGIN
      PERFORM 1 FROM public.stripe_webhook_events;
      RAISE EXCEPTION 'FAIL S7: authenticated could read stripe_webhook_events';
    EXCEPTION WHEN insufficient_privilege THEN NULL;
    END;
    SET LOCAL ROLE anon;
    BEGIN
      res := public.stripe_apply_payment_adjustment('evt_t058_p2', 'x', t0, 'refund', 'sub_t058_P', 'in_t058_P1', 'ch_x', 'usd', 1, t0, 100, 100);
      RAISE EXCEPTION 'FAIL S7: anon could call stripe_apply_payment_adjustment';
    EXCEPTION WHEN insufficient_privilege THEN NULL;
    END;
    BEGIN
      PERFORM 1 FROM public.stripe_disputes;
      RAISE EXCEPTION 'FAIL S7: anon could read stripe_disputes';
    EXCEPTION WHEN insufficient_privilege THEN NULL;
    END;
    RESET ROLE;
    r := r || 'S7 anon/authenticated denied: PASS'::text;
    RAISE EXCEPTION 'rollback_ok';
  EXCEPTION WHEN raise_exception THEN IF SQLERRM <> 'rollback_ok' THEN RAISE; END IF;
  END;

  -- Nothing left behind by the scenarios.
  IF EXISTS (SELECT 1 FROM public.subscriptions WHERE user_id = u)
     OR EXISTS (SELECT 1 FROM public.stripe_webhook_events WHERE stripe_event_id LIKE 'evt_t058_%')
     OR EXISTS (SELECT 1 FROM public.payment_history WHERE transaction_reference LIKE 'in_t058_%') THEN
    RAISE EXCEPTION 'FAIL: scenario rows were not rolled back';
  END IF;

  RAISE EXCEPTION 'RESULTS (all rolled back): %', array_to_string(r, ' | ');
END
$t$;
