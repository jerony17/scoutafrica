-- ROLLBACK for 056_player_verification_requests.
-- Removes the request table (and with it its rules, indexes and trigger)
-- and the decision function. One transaction.
-- player.verified is NOT touched: players approved through a request stay
-- verified, exactly as if an admin had used the Approve button.
BEGIN;
DROP TABLE IF EXISTS public.player_verification_requests;
DROP FUNCTION IF EXISTS public.apply_player_verification_decision();
COMMIT;
