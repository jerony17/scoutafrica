-- ROLLBACK for 056_player_verification_requests.
-- Removes the request table (and with it its rules, indexes and trigger)
-- and the decision function. One transaction.
-- player.verified is NOT touched: players approved through a request stay
-- verified, exactly as if an admin had used the Approve button.
--
-- Refuses while migration 057 is applied: 057 adds a rule to this table and
-- reads it in admin_account_deletion_impact / admin_delete_account, so
-- dropping it first would break account deletion. Roll back 057 first
-- (supabase/rollbacks/057_rollback.sql), then this file.
BEGIN;
DO $guard$
BEGIN
  IF to_regclass('public.account_suspensions') IS NOT NULL
     OR to_regclass('public.admin_actions') IS NOT NULL
     OR to_regprocedure('public.is_account_suspended(uuid)') IS NOT NULL
     OR to_regprocedure('public.admin_delete_account(uuid,uuid,text,text,text)') IS NOT NULL
     OR to_regprocedure('public.admin_account_deletion_impact(uuid)') IS NOT NULL THEN
    RAISE EXCEPTION '056 rollback refused: migration 057 is still applied - roll back 057 first';
  END IF;
END
$guard$;
DROP TABLE IF EXISTS public.player_verification_requests;
DROP FUNCTION IF EXISTS public.apply_player_verification_decision();
COMMIT;
