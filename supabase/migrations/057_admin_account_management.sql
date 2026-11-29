-- Migration: 057_admin_account_management
--
-- NOT YET APPLIED anywhere. Independent of 053-056 (any order after them).
--
-- Purpose: let the CEO/admin suspend, reactivate and permanently delete
-- player, club, scout and agent accounts from /admin/players, /admin/clubs,
-- /admin/scouts and /admin/agents, with an audit trail, and hide suspended
-- accounts from public discovery.
--
-- What changes:
--   1. public.account_suspensions - one row per suspended account (reason,
--      who, when). Source of truth for "suspended"; the app also sets the
--      Supabase Auth ban so a suspended user cannot sign in.
--   2. public.admin_actions - append-only audit history: administrator,
--      target account (id + email/type snapshot, no foreign key so the
--      record outlives a deleted account), action, reason, details, time.
--      Rows can be inserted by the server only and never updated or deleted
--      (trigger), so the history cannot be rewritten through the API.
--   3. public.is_account_suspended(uuid) and a RESTRICTIVE SELECT rule
--      "Suspended accounts are hidden" on player, club_profiles,
--      agent_profiles and academy_profiles: anon and authenticated callers
--      no longer see a suspended account's profile (search, directories,
--      public profiles, featured slots, similar players). The account owner
--      and admins still see it. Existing permissive rules are unchanged.
--   3b. RESTRICTIVE rule "Suspended accounts are blocked" on all 34 public tables and
--      on storage.objects: a suspended user's still-valid login token can no longer read
--      or change anything (sign-in itself is blocked by the Supabase Auth ban).
--   4. Server-only functions (EXECUTE for service_role only; the Next.js
--      admin API calls them after verifying the admin session):
--        admin_set_account_suspension - suspend / reactivate + audit.
--        admin_account_deletion_impact - read-only preview: every row that
--          would be removed or changed, blockers, storage files, and a
--          fingerprint of the counts.
--        admin_delete_account - permanent deletion in ONE transaction:
--          re-checks every guard, refuses if the impact changed since the
--          preview, writes the audit record (with a snapshot of the
--          account's subscription and payment rows), removes the account's
--          rows in dependency order and finally the auth.users row. Any
--          error rolls everything back - no partial deletion.
--      Guards (suspend and delete): the caller must be an admin, may not act
--      on their own account, and admin accounts are protected. Delete also
--      requires the typed email to match, a reason of 10+ characters, no
--      active or past-due paid subscription, and that the account is not
--      the reviewer of any verification record.
--   Storage files cannot be removed in SQL (Supabase's protect_objects_delete
--   trigger); the delete function returns the list and the server removes
--   them through the Storage API after the database commit, then records
--   the outcome as a separate 'storage_cleanup' audit entry.
--
-- What does NOT change: payment integrations, existing tables, columns,
-- rules or triggers (only the four RESTRICTIVE rules are added).
--
-- Rollback: supabase/rollbacks/057_rollback.sql.

-- 1. Suspensions
CREATE TABLE public.account_suspensions (
  user_id uuid PRIMARY KEY REFERENCES auth.users (id) ON DELETE CASCADE,
  reason text NOT NULL
    CONSTRAINT account_suspensions_reason_length CHECK (char_length(btrim(reason)) BETWEEN 3 AND 1000),
  suspended_by uuid,
  suspended_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.account_suspensions ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.account_suspensions FROM anon, authenticated;
GRANT SELECT ON public.account_suspensions TO authenticated;

CREATE POLICY "Admins can view account suspensions"
  ON public.account_suspensions FOR SELECT
  TO authenticated
  USING ((((SELECT auth.jwt()) -> 'app_metadata' ->> 'is_admin')::boolean) = true);

-- 2. Audit history (append-only)
CREATE TABLE public.admin_actions (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  actor_id uuid NOT NULL,
  actor_email text,
  target_user_id uuid NOT NULL,
  target_email text,
  target_account_type text,
  action text NOT NULL
    CONSTRAINT admin_actions_action_check CHECK (action IN ('suspend', 'reactivate', 'delete', 'storage_cleanup', 'subscription_cancel')),
  reason text NOT NULL
    CONSTRAINT admin_actions_reason_length CHECK (char_length(btrim(reason)) BETWEEN 3 AND 1000),
  details jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX idx_admin_actions_target ON public.admin_actions (target_user_id, created_at DESC);
CREATE INDEX idx_admin_actions_created ON public.admin_actions (created_at DESC);

ALTER TABLE public.admin_actions ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.admin_actions FROM anon, authenticated;
GRANT SELECT ON public.admin_actions TO authenticated;

CREATE POLICY "Admins can view admin actions"
  ON public.admin_actions FOR SELECT
  TO authenticated
  USING ((((SELECT auth.jwt()) -> 'app_metadata' ->> 'is_admin')::boolean) = true);

CREATE FUNCTION public.admin_actions_append_only()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $function$
BEGIN
  RAISE EXCEPTION 'admin_actions is append-only'
    USING ERRCODE = 'insufficient_privilege';
END;
$function$;

REVOKE ALL ON FUNCTION public.admin_actions_append_only() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.admin_actions_append_only() FROM anon, authenticated;

CREATE TRIGGER admin_actions_append_only
  BEFORE UPDATE OR DELETE ON public.admin_actions
  FOR EACH ROW EXECUTE FUNCTION public.admin_actions_append_only();
CREATE TRIGGER admin_actions_no_truncate
  BEFORE TRUNCATE ON public.admin_actions
  FOR EACH STATEMENT EXECUTE FUNCTION public.admin_actions_append_only();

-- 3. Suspended accounts are hidden from public discovery
CREATE FUNCTION public.is_account_suspended(p_user_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $function$
  SELECT p_user_id IS NOT NULL
     AND EXISTS (SELECT 1 FROM public.account_suspensions s WHERE s.user_id = p_user_id);
$function$;

REVOKE ALL ON FUNCTION public.is_account_suspended(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.is_account_suspended(uuid) TO anon, authenticated, service_role;

CREATE POLICY "Suspended accounts are hidden"
  ON public.player AS RESTRICTIVE FOR SELECT
  TO anon, authenticated
  USING (
    user_id IS NULL
    OR NOT public.is_account_suspended(user_id)
    OR user_id = (SELECT auth.uid())
    OR coalesce((((SELECT auth.jwt()) -> 'app_metadata' ->> 'is_admin')::boolean), false)
  );

CREATE POLICY "Suspended accounts are hidden"
  ON public.club_profiles AS RESTRICTIVE FOR SELECT
  TO anon, authenticated
  USING (
    NOT public.is_account_suspended(user_id)
    OR user_id = (SELECT auth.uid())
    OR coalesce((((SELECT auth.jwt()) -> 'app_metadata' ->> 'is_admin')::boolean), false)
  );

CREATE POLICY "Suspended accounts are hidden"
  ON public.agent_profiles AS RESTRICTIVE FOR SELECT
  TO anon, authenticated
  USING (
    NOT public.is_account_suspended(user_id)
    OR user_id = (SELECT auth.uid())
    OR coalesce((((SELECT auth.jwt()) -> 'app_metadata' ->> 'is_admin')::boolean), false)
  );

CREATE POLICY "Suspended accounts are hidden"
  ON public.academy_profiles AS RESTRICTIVE FOR SELECT
  TO anon, authenticated
  USING (
    NOT public.is_account_suspended(user_id)
    OR user_id = (SELECT auth.uid())
    OR coalesce((((SELECT auth.jwt()) -> 'app_metadata' ->> 'is_admin')::boolean), false)
  );

-- 3b. A suspended account's existing login token can no longer read or change data.
-- Suspension bans sign-in and token refresh immediately, but an access token issued
-- before the suspension stays valid until it expires. This RESTRICTIVE rule on every
-- public table and on storage.objects (uploads, replacements, deletions, private files)
-- makes such a token useless at once: reads return nothing, inserts are refused and
-- updates/deletes match no rows. It applies to the authenticated role only, is true for
-- every account that is not suspended (no change for anyone else), and the condition is
-- evaluated once per statement. service_role and postgres bypass RLS, so webhooks,
-- triggers and the admin functions below are unaffected. Lifting the suspension
-- restores access immediately.
CREATE POLICY "Suspended accounts are blocked"
  ON public.academy_profiles AS RESTRICTIVE FOR ALL
  TO authenticated
  USING ((SELECT NOT public.is_account_suspended(auth.uid())))
  WITH CHECK ((SELECT NOT public.is_account_suspended(auth.uid())));

CREATE POLICY "Suspended accounts are blocked"
  ON public.account_verification_history AS RESTRICTIVE FOR ALL
  TO authenticated
  USING ((SELECT NOT public.is_account_suspended(auth.uid())))
  WITH CHECK ((SELECT NOT public.is_account_suspended(auth.uid())));

CREATE POLICY "Suspended accounts are blocked"
  ON public.account_verifications AS RESTRICTIVE FOR ALL
  TO authenticated
  USING ((SELECT NOT public.is_account_suspended(auth.uid())))
  WITH CHECK ((SELECT NOT public.is_account_suspended(auth.uid())));

CREATE POLICY "Suspended accounts are blocked"
  ON public.achievements AS RESTRICTIVE FOR ALL
  TO authenticated
  USING ((SELECT NOT public.is_account_suspended(auth.uid())))
  WITH CHECK ((SELECT NOT public.is_account_suspended(auth.uid())));

CREATE POLICY "Suspended accounts are blocked"
  ON public.advertisements AS RESTRICTIVE FOR ALL
  TO authenticated
  USING ((SELECT NOT public.is_account_suspended(auth.uid())))
  WITH CHECK ((SELECT NOT public.is_account_suspended(auth.uid())));

CREATE POLICY "Suspended accounts are blocked"
  ON public.agent_clients AS RESTRICTIVE FOR ALL
  TO authenticated
  USING ((SELECT NOT public.is_account_suspended(auth.uid())))
  WITH CHECK ((SELECT NOT public.is_account_suspended(auth.uid())));

CREATE POLICY "Suspended accounts are blocked"
  ON public.agent_negotiations AS RESTRICTIVE FOR ALL
  TO authenticated
  USING ((SELECT NOT public.is_account_suspended(auth.uid())))
  WITH CHECK ((SELECT NOT public.is_account_suspended(auth.uid())));

CREATE POLICY "Suspended accounts are blocked"
  ON public.agent_profiles AS RESTRICTIVE FOR ALL
  TO authenticated
  USING ((SELECT NOT public.is_account_suspended(auth.uid())))
  WITH CHECK ((SELECT NOT public.is_account_suspended(auth.uid())));

CREATE POLICY "Suspended accounts are blocked"
  ON public.announcements AS RESTRICTIVE FOR ALL
  TO authenticated
  USING ((SELECT NOT public.is_account_suspended(auth.uid())))
  WITH CHECK ((SELECT NOT public.is_account_suspended(auth.uid())));

CREATE POLICY "Suspended accounts are blocked"
  ON public.career_history AS RESTRICTIVE FOR ALL
  TO authenticated
  USING ((SELECT NOT public.is_account_suspended(auth.uid())))
  WITH CHECK ((SELECT NOT public.is_account_suspended(auth.uid())));

CREATE POLICY "Suspended accounts are blocked"
  ON public.club_private_info AS RESTRICTIVE FOR ALL
  TO authenticated
  USING ((SELECT NOT public.is_account_suspended(auth.uid())))
  WITH CHECK ((SELECT NOT public.is_account_suspended(auth.uid())));

CREATE POLICY "Suspended accounts are blocked"
  ON public.club_profiles AS RESTRICTIVE FOR ALL
  TO authenticated
  USING ((SELECT NOT public.is_account_suspended(auth.uid())))
  WITH CHECK ((SELECT NOT public.is_account_suspended(auth.uid())));

CREATE POLICY "Suspended accounts are blocked"
  ON public.contact_requests AS RESTRICTIVE FOR ALL
  TO authenticated
  USING ((SELECT NOT public.is_account_suspended(auth.uid())))
  WITH CHECK ((SELECT NOT public.is_account_suspended(auth.uid())));

CREATE POLICY "Suspended accounts are blocked"
  ON public.conversations AS RESTRICTIVE FOR ALL
  TO authenticated
  USING ((SELECT NOT public.is_account_suspended(auth.uid())))
  WITH CHECK ((SELECT NOT public.is_account_suspended(auth.uid())));

CREATE POLICY "Suspended accounts are blocked"
  ON public.favorites AS RESTRICTIVE FOR ALL
  TO authenticated
  USING ((SELECT NOT public.is_account_suspended(auth.uid())))
  WITH CHECK ((SELECT NOT public.is_account_suspended(auth.uid())));

CREATE POLICY "Suspended accounts are blocked"
  ON public.featured_player_slots AS RESTRICTIVE FOR ALL
  TO authenticated
  USING ((SELECT NOT public.is_account_suspended(auth.uid())))
  WITH CHECK ((SELECT NOT public.is_account_suspended(auth.uid())));

CREATE POLICY "Suspended accounts are blocked"
  ON public.founder_profile AS RESTRICTIVE FOR ALL
  TO authenticated
  USING ((SELECT NOT public.is_account_suspended(auth.uid())))
  WITH CHECK ((SELECT NOT public.is_account_suspended(auth.uid())));

CREATE POLICY "Suspended accounts are blocked"
  ON public.message_attachments AS RESTRICTIVE FOR ALL
  TO authenticated
  USING ((SELECT NOT public.is_account_suspended(auth.uid())))
  WITH CHECK ((SELECT NOT public.is_account_suspended(auth.uid())));

CREATE POLICY "Suspended accounts are blocked"
  ON public.messages AS RESTRICTIVE FOR ALL
  TO authenticated
  USING ((SELECT NOT public.is_account_suspended(auth.uid())))
  WITH CHECK ((SELECT NOT public.is_account_suspended(auth.uid())));

CREATE POLICY "Suspended accounts are blocked"
  ON public.notifications AS RESTRICTIVE FOR ALL
  TO authenticated
  USING ((SELECT NOT public.is_account_suspended(auth.uid())))
  WITH CHECK ((SELECT NOT public.is_account_suspended(auth.uid())));

CREATE POLICY "Suspended accounts are blocked"
  ON public.payment_history AS RESTRICTIVE FOR ALL
  TO authenticated
  USING ((SELECT NOT public.is_account_suspended(auth.uid())))
  WITH CHECK ((SELECT NOT public.is_account_suspended(auth.uid())));

CREATE POLICY "Suspended accounts are blocked"
  ON public.paypal_refund_events AS RESTRICTIVE FOR ALL
  TO authenticated
  USING ((SELECT NOT public.is_account_suspended(auth.uid())))
  WITH CHECK ((SELECT NOT public.is_account_suspended(auth.uid())));

CREATE POLICY "Suspended accounts are blocked"
  ON public.player AS RESTRICTIVE FOR ALL
  TO authenticated
  USING ((SELECT NOT public.is_account_suspended(auth.uid())))
  WITH CHECK ((SELECT NOT public.is_account_suspended(auth.uid())));

CREATE POLICY "Suspended accounts are blocked"
  ON public.player_photos AS RESTRICTIVE FOR ALL
  TO authenticated
  USING ((SELECT NOT public.is_account_suspended(auth.uid())))
  WITH CHECK ((SELECT NOT public.is_account_suspended(auth.uid())));

CREATE POLICY "Suspended accounts are blocked"
  ON public.player_reports AS RESTRICTIVE FOR ALL
  TO authenticated
  USING ((SELECT NOT public.is_account_suspended(auth.uid())))
  WITH CHECK ((SELECT NOT public.is_account_suspended(auth.uid())));

CREATE POLICY "Suspended accounts are blocked"
  ON public.player_verification_requests AS RESTRICTIVE FOR ALL
  TO authenticated
  USING ((SELECT NOT public.is_account_suspended(auth.uid())))
  WITH CHECK ((SELECT NOT public.is_account_suspended(auth.uid())));

CREATE POLICY "Suspended accounts are blocked"
  ON public.player_views AS RESTRICTIVE FOR ALL
  TO authenticated
  USING ((SELECT NOT public.is_account_suspended(auth.uid())))
  WITH CHECK ((SELECT NOT public.is_account_suspended(auth.uid())));

CREATE POLICY "Suspended accounts are blocked"
  ON public.rate_limits AS RESTRICTIVE FOR ALL
  TO authenticated
  USING ((SELECT NOT public.is_account_suspended(auth.uid())))
  WITH CHECK ((SELECT NOT public.is_account_suspended(auth.uid())));

CREATE POLICY "Suspended accounts are blocked"
  ON public.scout_notes AS RESTRICTIVE FOR ALL
  TO authenticated
  USING ((SELECT NOT public.is_account_suspended(auth.uid())))
  WITH CHECK ((SELECT NOT public.is_account_suspended(auth.uid())));

CREATE POLICY "Suspended accounts are blocked"
  ON public.subscriptions AS RESTRICTIVE FOR ALL
  TO authenticated
  USING ((SELECT NOT public.is_account_suspended(auth.uid())))
  WITH CHECK ((SELECT NOT public.is_account_suspended(auth.uid())));

CREATE POLICY "Suspended accounts are blocked"
  ON public.support_tickets AS RESTRICTIVE FOR ALL
  TO authenticated
  USING ((SELECT NOT public.is_account_suspended(auth.uid())))
  WITH CHECK ((SELECT NOT public.is_account_suspended(auth.uid())));

CREATE POLICY "Suspended accounts are blocked"
  ON public.verification_documents AS RESTRICTIVE FOR ALL
  TO authenticated
  USING ((SELECT NOT public.is_account_suspended(auth.uid())))
  WITH CHECK ((SELECT NOT public.is_account_suspended(auth.uid())));

CREATE POLICY "Suspended accounts are blocked"
  ON public.videos AS RESTRICTIVE FOR ALL
  TO authenticated
  USING ((SELECT NOT public.is_account_suspended(auth.uid())))
  WITH CHECK ((SELECT NOT public.is_account_suspended(auth.uid())));

CREATE POLICY "Suspended accounts are blocked"
  ON public.watchlist AS RESTRICTIVE FOR ALL
  TO authenticated
  USING ((SELECT NOT public.is_account_suspended(auth.uid())))
  WITH CHECK ((SELECT NOT public.is_account_suspended(auth.uid())));

CREATE POLICY "Suspended accounts are blocked"
  ON storage.objects AS RESTRICTIVE FOR ALL
  TO authenticated
  USING ((SELECT NOT public.is_account_suspended(auth.uid())))
  WITH CHECK ((SELECT NOT public.is_account_suspended(auth.uid())));


-- 4a. Suspend / reactivate (server only)
CREATE FUNCTION public.admin_set_account_suspension(p_actor_id uuid, p_target_id uuid, p_suspend boolean, p_reason text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_actor_email text;
  v_target_email text;
  v_target_type text;
  v_target_admin boolean;
BEGIN
  SELECT u.email INTO v_actor_email FROM auth.users u
  WHERE u.id = p_actor_id AND coalesce((u.raw_app_meta_data ->> 'is_admin')::boolean, false);
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Only an administrator can suspend or reactivate accounts' USING ERRCODE = 'insufficient_privilege';
  END IF;

  SELECT u.email, u.raw_user_meta_data ->> 'account_type', coalesce((u.raw_app_meta_data ->> 'is_admin')::boolean, false)
    INTO v_target_email, v_target_type, v_target_admin
  FROM auth.users u WHERE u.id = p_target_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Account not found' USING ERRCODE = 'no_data_found';
  END IF;
  IF p_target_id = p_actor_id THEN
    RAISE EXCEPTION 'You cannot suspend or reactivate your own account' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF v_target_admin THEN
    RAISE EXCEPTION 'Administrator accounts are protected' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF char_length(btrim(coalesce(p_reason, ''))) < 3 THEN
    RAISE EXCEPTION 'A reason (at least 3 characters) is required' USING ERRCODE = 'check_violation';
  END IF;

  IF p_suspend THEN
    INSERT INTO public.account_suspensions (user_id, reason, suspended_by)
    VALUES (p_target_id, btrim(p_reason), p_actor_id)
    ON CONFLICT (user_id) DO NOTHING;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'This account is already suspended' USING ERRCODE = 'unique_violation';
    END IF;
  ELSE
    DELETE FROM public.account_suspensions WHERE user_id = p_target_id;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'This account is not suspended' USING ERRCODE = 'no_data_found';
    END IF;
  END IF;

  INSERT INTO public.admin_actions (actor_id, actor_email, target_user_id, target_email, target_account_type, action, reason)
  VALUES (p_actor_id, v_actor_email, p_target_id, v_target_email, v_target_type,
          CASE WHEN p_suspend THEN 'suspend' ELSE 'reactivate' END, btrim(p_reason));

  RETURN jsonb_build_object('target_email', v_target_email, 'account_type', v_target_type, 'suspended', p_suspend);
END;
$function$;

REVOKE ALL ON FUNCTION public.admin_set_account_suspension(uuid, uuid, boolean, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.admin_set_account_suspension(uuid, uuid, boolean, text) FROM anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_set_account_suspension(uuid, uuid, boolean, text) TO service_role;

-- 4b. Deletion impact preview (server only, read-only)
CREATE FUNCTION public.admin_account_deletion_impact(p_target_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_user record;
  v_player_ids bigint[];
  v_conversation_ids bigint[];
  v_counts jsonb;
  v_blockers text[] := '{}';
  v_storage jsonb;
BEGIN
  SELECT u.id, u.email, u.raw_user_meta_data ->> 'account_type' AS account_type,
         coalesce((u.raw_app_meta_data ->> 'is_admin')::boolean, false) AS is_admin
    INTO v_user
  FROM auth.users u WHERE u.id = p_target_id;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('found', false, 'blockers', jsonb_build_array('Account not found'));
  END IF;

  SELECT coalesce(array_agg(p.id ORDER BY p.id), '{}') INTO v_player_ids FROM public.player p WHERE p.user_id = p_target_id;
  SELECT coalesce(array_agg(c.id ORDER BY c.id), '{}') INTO v_conversation_ids
  FROM public.conversations c WHERE c.player_id = ANY (v_player_ids) OR c.scout_id = p_target_id;

  v_counts := jsonb_build_object(
    'player_profiles', cardinality(v_player_ids),
    'conversations', cardinality(v_conversation_ids),
    'messages_in_those_conversations', (SELECT count(*) FROM public.messages m WHERE m.conversation_id = ANY (v_conversation_ids)),
    'other_messages_sent_or_received', (SELECT count(*) FROM public.messages m WHERE (m.sender_id = p_target_id OR m.receiver_id = p_target_id)
                                          AND (m.conversation_id IS NULL OR NOT (m.conversation_id = ANY (v_conversation_ids)))),
    'contact_requests', (SELECT count(*) FROM public.contact_requests r WHERE r.sender_id = p_target_id OR r.player_id = ANY (v_player_ids)),
    'career_history', (SELECT count(*) FROM public.career_history h WHERE h.player_id = ANY (v_player_ids)),
    'achievements', (SELECT count(*) FROM public.achievements a WHERE a.player_id = ANY (v_player_ids)),
    'watchlist_entries', (SELECT count(*) FROM public.watchlist w WHERE w.scout_id = p_target_id OR w.player_id = ANY (v_player_ids)),
    'favorites', (SELECT count(*) FROM public.favorites f WHERE f.scout_id = p_target_id OR f.player_id = ANY (v_player_ids)),
    'scout_notes', (SELECT count(*) FROM public.scout_notes n WHERE n.scout_id = p_target_id OR n.player_id = ANY (v_player_ids)),
    'player_reports', (SELECT count(*) FROM public.player_reports pr WHERE pr.reporter_id = p_target_id OR pr.player_id = ANY (v_player_ids)),
    'player_views', (SELECT count(*) FROM public.player_views v WHERE v.viewer_id = p_target_id OR v.player_id = ANY (v_player_ids)),
    'agent_clients', (SELECT count(*) FROM public.agent_clients ac WHERE ac.agent_id = p_target_id OR ac.player_id = ANY (v_player_ids)),
    'agent_negotiations', (SELECT count(*) FROM public.agent_negotiations an WHERE an.agent_id = p_target_id OR an.player_id = ANY (v_player_ids)),
    'verification_requests', (SELECT count(*) FROM public.player_verification_requests vr WHERE vr.user_id = p_target_id OR vr.player_id = ANY (v_player_ids)),
    'featured_slots_emptied', (SELECT count(*) FROM public.featured_player_slots fs WHERE fs.player_id = ANY (v_player_ids)),
    'videos', (SELECT count(*) FROM public.videos vd WHERE vd.player_id = p_target_id),
    'gallery_photos', (SELECT count(*) FROM public.player_photos ph WHERE ph.player_id = p_target_id),
    'club_profiles', (SELECT count(*) FROM public.club_profiles cp WHERE cp.user_id = p_target_id),
    'club_private_info', (SELECT count(*) FROM public.club_private_info ci WHERE ci.user_id = p_target_id),
    'agent_profiles', (SELECT count(*) FROM public.agent_profiles ap WHERE ap.user_id = p_target_id),
    'academy_profiles', (SELECT count(*) FROM public.academy_profiles yp WHERE yp.user_id = p_target_id),
    'organisation_verifications', (SELECT count(*) FROM public.account_verifications av WHERE av.user_id = p_target_id),
    'notifications', (SELECT count(*) FROM public.notifications nt WHERE nt.user_id = p_target_id),
    'subscriptions', (SELECT count(*) FROM public.subscriptions s WHERE s.user_id = p_target_id),
    'payment_history', (SELECT count(*) FROM public.payment_history ph JOIN public.subscriptions s ON s.id = ph.subscription_id WHERE s.user_id = p_target_id),
    'support_tickets_kept_unlinked', (SELECT count(*) FROM public.support_tickets t WHERE t.user_id = p_target_id),
    'suspension_records', (SELECT count(*) FROM public.account_suspensions sp WHERE sp.user_id = p_target_id)
  );

  -- Files to remove through the Storage API after the database commit:
  --   * anything the account owns or that sits in its user-id folder;
  --   * message attachments of the conversations being deleted (stored as
  --     <conversation id>/..., possibly uploaded by the other participant);
  --   * player profile/cover photos (stored as profile-<player id>-... and
  --     cover-<player id>-..., no user folder).
  -- Support-ticket attachments are never removed: the tickets are kept.
  SELECT coalesce(jsonb_agg(jsonb_build_object('bucket', o.bucket_id, 'name', o.name) ORDER BY o.bucket_id, o.name), '[]'::jsonb)
    INTO v_storage
  FROM storage.objects o
  WHERE o.bucket_id IS DISTINCT FROM 'support-attachments'
    AND (
      o.owner = p_target_id
      OR o.owner_id = p_target_id::text
      OR (storage.foldername(o.name))[1] = p_target_id::text
      OR (o.bucket_id = 'message-files'
          AND (storage.foldername(o.name))[1] = ANY (SELECT c::text FROM unnest(v_conversation_ids) c))
      OR (o.bucket_id IN ('profile-photos', 'cover-photos')
          AND EXISTS (SELECT 1 FROM unnest(v_player_ids) pid
                      WHERE o.name LIKE 'profile-' || pid || '-%' OR o.name LIKE 'cover-' || pid || '-%'))
    );

  IF v_user.is_admin THEN
    v_blockers := array_append(v_blockers, 'Administrator accounts are protected');
  END IF;
  IF EXISTS (SELECT 1 FROM public.subscriptions s WHERE s.user_id = p_target_id
             AND (s.status = 'past_due' OR (s.status IN ('premium', 'renewing') AND (s.expires_at IS NULL OR s.expires_at > now())))) THEN
    v_blockers := array_append(v_blockers, 'Active or past-due paid subscription - cancel it with the payment provider first');
  END IF;
  IF EXISTS (SELECT 1 FROM public.account_verifications av WHERE av.reviewed_by = p_target_id OR av.verified_by = p_target_id)
     OR EXISTS (SELECT 1 FROM public.player_verification_requests vr WHERE vr.reviewed_by = p_target_id) THEN
    v_blockers := array_append(v_blockers, 'Account is recorded as the reviewer of verification records');
  END IF;

  RETURN jsonb_build_object(
    'found', true,
    'user_id', v_user.id,
    'email', v_user.email,
    'account_type', v_user.account_type,
    'counts', v_counts,
    'storage_objects', v_storage,
    'blockers', to_jsonb(v_blockers),
    'fingerprint', md5(v_counts::text || jsonb_array_length(v_storage)::text)
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.admin_account_deletion_impact(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.admin_account_deletion_impact(uuid) FROM anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_account_deletion_impact(uuid) TO service_role;

-- 4c. Permanent deletion (server only, one transaction)
CREATE FUNCTION public.admin_delete_account(p_actor_id uuid, p_target_id uuid, p_confirm_email text, p_reason text, p_expected_fingerprint text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_actor_email text;
  v_target_email text;
  v_impact jsonb;
  v_player_ids bigint[];
  v_conversation_ids bigint[];
  v_audit_id bigint;
  v_payments jsonb;
BEGIN
  SELECT u.email INTO v_actor_email FROM auth.users u
  WHERE u.id = p_actor_id AND coalesce((u.raw_app_meta_data ->> 'is_admin')::boolean, false);
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Only an administrator can delete accounts' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF p_target_id = p_actor_id THEN
    RAISE EXCEPTION 'You cannot delete your own account' USING ERRCODE = 'insufficient_privilege';
  END IF;

  -- Lock the account for the rest of the transaction.
  SELECT u.email INTO v_target_email FROM auth.users u WHERE u.id = p_target_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Account not found' USING ERRCODE = 'no_data_found';
  END IF;
  IF v_target_email IS NULL OR lower(btrim(coalesce(p_confirm_email, ''))) <> lower(v_target_email) THEN
    RAISE EXCEPTION 'The typed email does not match the account' USING ERRCODE = 'check_violation';
  END IF;
  IF char_length(btrim(coalesce(p_reason, ''))) < 10 THEN
    RAISE EXCEPTION 'A deletion reason of at least 10 characters is required' USING ERRCODE = 'check_violation';
  END IF;

  v_impact := public.admin_account_deletion_impact(p_target_id);
  IF jsonb_array_length(v_impact -> 'blockers') > 0 THEN
    RAISE EXCEPTION 'Deletion refused: %', v_impact ->> 'blockers' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF p_expected_fingerprint IS DISTINCT FROM v_impact ->> 'fingerprint' THEN
    RAISE EXCEPTION 'The account changed since the impact preview - review it again' USING ERRCODE = 'serialization_failure';
  END IF;

  -- Complete billing record, kept in the audit entry: every column of each
  -- subscription (provider customer/subscription ids included), all its
  -- payment_history rows (deleted with it) and its PayPal refund events
  -- (kept, but their subscription link is cleared by ON DELETE SET NULL).
  SELECT coalesce(jsonb_agg(jsonb_build_object(
           'subscription', to_jsonb(s),
           'payments', (SELECT coalesce(jsonb_agg(to_jsonb(ph) ORDER BY ph.id), '[]'::jsonb) FROM public.payment_history ph WHERE ph.subscription_id = s.id),
           'paypal_refund_events', (SELECT coalesce(jsonb_agg(to_jsonb(re) ORDER BY re.id), '[]'::jsonb) FROM public.paypal_refund_events re WHERE re.subscription_id = s.id)
         ) ORDER BY s.id), '[]'::jsonb)
    INTO v_payments
  FROM public.subscriptions s WHERE s.user_id = p_target_id;

  -- Audit first: it commits with the deletion or not at all.
  INSERT INTO public.admin_actions (actor_id, actor_email, target_user_id, target_email, target_account_type, action, reason, details)
  VALUES (p_actor_id, v_actor_email, p_target_id, v_target_email, v_impact ->> 'account_type', 'delete', btrim(p_reason),
          jsonb_build_object('counts', v_impact -> 'counts', 'storage_objects', v_impact -> 'storage_objects', 'billing_snapshot', v_payments))
  RETURNING id INTO v_audit_id;

  SELECT coalesce(array_agg(p.id), '{}') INTO v_player_ids FROM public.player p WHERE p.user_id = p_target_id;
  SELECT coalesce(array_agg(c.id), '{}') INTO v_conversation_ids
  FROM public.conversations c WHERE c.player_id = ANY (v_player_ids) OR c.scout_id = p_target_id;

  -- Rows without a foreign key to the account, and rows that would block it.
  DELETE FROM public.messages WHERE conversation_id = ANY (v_conversation_ids);
  DELETE FROM public.conversations WHERE id = ANY (v_conversation_ids);
  DELETE FROM public.contact_requests WHERE sender_id = p_target_id OR player_id = ANY (v_player_ids);
  DELETE FROM public.career_history WHERE player_id = ANY (v_player_ids);
  DELETE FROM public.watchlist WHERE scout_id = p_target_id OR player_id = ANY (v_player_ids);
  DELETE FROM public.videos WHERE player_id = p_target_id;
  -- player: cascades achievements, favorites, scout_notes, player_reports,
  -- player_views, agent_clients, agent_negotiations, verification requests;
  -- featured slots are emptied (SET NULL).
  DELETE FROM public.player WHERE id = ANY (v_player_ids);
  -- auth.users: cascades sessions/identities, messages, notifications,
  -- subscriptions (+ payment_history), club/agent/academy profiles,
  -- club_private_info, organisation verifications (+ documents/history),
  -- favorites, scout_notes, reports, views, agent rows, gallery photos,
  -- verification requests, suspension; support tickets are kept unlinked.
  DELETE FROM auth.users WHERE id = p_target_id;

  IF EXISTS (SELECT 1 FROM auth.users WHERE id = p_target_id)
     OR EXISTS (SELECT 1 FROM public.player WHERE user_id = p_target_id)
     OR EXISTS (SELECT 1 FROM public.conversations WHERE scout_id = p_target_id)
     OR EXISTS (SELECT 1 FROM public.contact_requests WHERE sender_id = p_target_id) THEN
    RAISE EXCEPTION 'Deletion post-check failed - nothing was kept' USING ERRCODE = 'internal_error';
  END IF;

  RETURN jsonb_build_object('audit_id', v_audit_id, 'target_email', v_target_email,
                            'counts', v_impact -> 'counts', 'storage_objects', v_impact -> 'storage_objects');
END;
$function$;

REVOKE ALL ON FUNCTION public.admin_delete_account(uuid, uuid, text, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.admin_delete_account(uuid, uuid, text, text, text) FROM anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_delete_account(uuid, uuid, text, text, text) TO service_role;
