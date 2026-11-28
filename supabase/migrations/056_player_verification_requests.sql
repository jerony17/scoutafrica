-- Migration: 056_player_verification_requests
--
-- NOT YET APPLIED anywhere. Requires 054 (protect_player_verified) - it is
-- what stops a player setting player.verified themselves, and this
-- migration relies on it instead of adding a second guard.
--
-- Purpose: a player can ask to be verified, and an admin approves or
-- rejects the request. Until now the only player flow was the admin
-- Verifications page listing every unverified player, with no way for a
-- player to ask.
--
-- Why a new table and not account_verifications: account_verifications is
-- the organisation flow (club/scout/agent/academy). It allows ONE row per
-- user (UNIQUE user_id), its CHECK excludes 'player', its statuses are
-- verified/rejected/more_info_requested and its 7 notification and expiry
-- triggers build messages from organization_name (NULL for a player).
-- Reusing it would mean changing all of that for the organisations too.
-- What IS reused: player.verified stays the one verification flag (badges,
-- admin counts, search), the admin JWT claim app_metadata.is_admin, the
-- existing admin update rule on player (Admins can update any player row),
-- 054's guard, and the existing notify_player_verified trigger (the player
-- is notified on approval exactly as today).
--
-- What changes:
--   1. Table public.player_verification_requests (one row per request,
--      history kept): player_id, user_id, status pending/approved/rejected,
--      rejection_reason, reviewed_at, reviewed_by, created_at.
--   2. At most ONE pending request per player (partial unique index), plus
--      an index for the admin list (status, created_at).
--   3. RLS + column privileges:
--        - a player sees only their own requests and may only INSERT a
--          pending, unreviewed request for their own, not yet verified
--          player row. No UPDATE or DELETE for players.
--        - admins (JWT is_admin) see all requests and may UPDATE only
--          status and rejection_reason.
--        - anon has no access.
--   4. Trigger apply_player_verification_decision (BEFORE UPDATE OF
--      status): only pending -> approved or pending -> rejected, stamps
--      reviewed_at/reviewed_by, and on approval sets player.verified = true
--      in the same statement. SECURITY INVOKER on purpose: the player update
--      runs as the reviewing admin, so it goes through the existing admin
--      RLS rule and 054 exactly like the Approve button on the admin page.
--
-- What does NOT change: the player table, its rules and triggers, the
-- existing admin Approve/Reject buttons, account_verifications.
--
-- Rollback: supabase/rollbacks/056_rollback.sql (drops the table, its
-- trigger and function; player.verified values are left as they are).

CREATE TABLE public.player_verification_requests (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  player_id bigint NOT NULL REFERENCES public.player (id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES auth.users (id) ON DELETE CASCADE,
  status text NOT NULL DEFAULT 'pending'
    CONSTRAINT player_verification_requests_status_check CHECK (status IN ('pending', 'approved', 'rejected')),
  rejection_reason text
    CONSTRAINT player_verification_requests_reason_length CHECK (char_length(rejection_reason) <= 500),
  created_at timestamptz NOT NULL DEFAULT now(),
  reviewed_at timestamptz,
  reviewed_by uuid REFERENCES auth.users (id)
);

-- 2. One pending request per player; admin list order
CREATE UNIQUE INDEX player_verification_requests_one_pending
  ON public.player_verification_requests (player_id) WHERE status = 'pending';
CREATE INDEX idx_player_verification_requests_status_created
  ON public.player_verification_requests (status, created_at DESC);
CREATE INDEX idx_player_verification_requests_user_id
  ON public.player_verification_requests (user_id);

-- 3. Access
ALTER TABLE public.player_verification_requests ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON public.player_verification_requests FROM anon, authenticated;
GRANT SELECT, INSERT (player_id, user_id) ON public.player_verification_requests TO authenticated;
GRANT UPDATE (status, rejection_reason) ON public.player_verification_requests TO authenticated;

CREATE POLICY "Players can view their own verification requests"
  ON public.player_verification_requests FOR SELECT
  TO authenticated
  USING (user_id = (SELECT auth.uid()));

CREATE POLICY "Admins can view all player verification requests"
  ON public.player_verification_requests FOR SELECT
  TO authenticated
  USING ((((SELECT auth.jwt()) -> 'app_metadata' ->> 'is_admin')::boolean) = true);

CREATE POLICY "Players can request verification of their own profile"
  ON public.player_verification_requests FOR INSERT
  TO authenticated
  WITH CHECK (
    user_id = (SELECT auth.uid())
    AND status = 'pending'
    AND reviewed_at IS NULL
    AND reviewed_by IS NULL
    AND rejection_reason IS NULL
    AND EXISTS (
      SELECT 1 FROM public.player p
      WHERE p.id = player_verification_requests.player_id
        AND p.user_id = (SELECT auth.uid())
        AND NOT coalesce(p.verified, false)
    )
  );

CREATE POLICY "Admins can review player verification requests"
  ON public.player_verification_requests FOR UPDATE
  TO authenticated
  USING ((((SELECT auth.jwt()) -> 'app_metadata' ->> 'is_admin')::boolean) = true)
  WITH CHECK ((((SELECT auth.jwt()) -> 'app_metadata' ->> 'is_admin')::boolean) = true);

-- 4. Decision: pending -> approved/rejected only; approval verifies the player
CREATE FUNCTION public.apply_player_verification_decision()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $function$
BEGIN
  IF NEW.status IS NOT DISTINCT FROM OLD.status THEN
    RETURN NEW;
  END IF;

  IF OLD.status <> 'pending' OR NEW.status NOT IN ('approved', 'rejected') THEN
    RAISE EXCEPTION 'A verification request can only move from pending to approved or rejected'
      USING ERRCODE = 'check_violation';
  END IF;

  NEW.reviewed_at := now();
  NEW.reviewed_by := (SELECT auth.uid());
  IF NEW.status = 'approved' THEN
    NEW.rejection_reason := NULL;
    -- Runs as the reviewing admin: the admin rule on player and 054 apply.
    UPDATE public.player SET verified = true
    WHERE id = NEW.player_id AND verified IS DISTINCT FROM true;
  END IF;

  RETURN NEW;
END;
$function$;

REVOKE ALL ON FUNCTION public.apply_player_verification_decision() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.apply_player_verification_decision() FROM anon, authenticated;

CREATE TRIGGER apply_player_verification_decision
  BEFORE UPDATE OF status ON public.player_verification_requests
  FOR EACH ROW EXECUTE FUNCTION public.apply_player_verification_decision();
