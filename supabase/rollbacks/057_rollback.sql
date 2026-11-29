-- ROLLBACK for 057_admin_account_management.
-- Removes the 35 "Suspended accounts are blocked" rules, the four "Suspended accounts are hidden" rules, the server-only
-- functions, and the suspension and audit tables. One transaction.
-- WARNING: the audit history and the list of suspended accounts are lost.
-- Suspended users stay blocked from signing in (Supabase Auth ban) until an
-- admin lifts the ban; their profiles become publicly visible again.
-- Deleted accounts are NOT restored (deletion is permanent).
BEGIN;
DROP POLICY IF EXISTS "Suspended accounts are blocked" ON public.academy_profiles;
DROP POLICY IF EXISTS "Suspended accounts are blocked" ON public.account_verification_history;
DROP POLICY IF EXISTS "Suspended accounts are blocked" ON public.account_verifications;
DROP POLICY IF EXISTS "Suspended accounts are blocked" ON public.achievements;
DROP POLICY IF EXISTS "Suspended accounts are blocked" ON public.advertisements;
DROP POLICY IF EXISTS "Suspended accounts are blocked" ON public.agent_clients;
DROP POLICY IF EXISTS "Suspended accounts are blocked" ON public.agent_negotiations;
DROP POLICY IF EXISTS "Suspended accounts are blocked" ON public.agent_profiles;
DROP POLICY IF EXISTS "Suspended accounts are blocked" ON public.announcements;
DROP POLICY IF EXISTS "Suspended accounts are blocked" ON public.career_history;
DROP POLICY IF EXISTS "Suspended accounts are blocked" ON public.club_private_info;
DROP POLICY IF EXISTS "Suspended accounts are blocked" ON public.club_profiles;
DROP POLICY IF EXISTS "Suspended accounts are blocked" ON public.contact_requests;
DROP POLICY IF EXISTS "Suspended accounts are blocked" ON public.conversations;
DROP POLICY IF EXISTS "Suspended accounts are blocked" ON public.favorites;
DROP POLICY IF EXISTS "Suspended accounts are blocked" ON public.featured_player_slots;
DROP POLICY IF EXISTS "Suspended accounts are blocked" ON public.founder_profile;
DROP POLICY IF EXISTS "Suspended accounts are blocked" ON public.message_attachments;
DROP POLICY IF EXISTS "Suspended accounts are blocked" ON public.messages;
DROP POLICY IF EXISTS "Suspended accounts are blocked" ON public.notifications;
DROP POLICY IF EXISTS "Suspended accounts are blocked" ON public.payment_history;
DROP POLICY IF EXISTS "Suspended accounts are blocked" ON public.paypal_refund_events;
DROP POLICY IF EXISTS "Suspended accounts are blocked" ON public.player;
DROP POLICY IF EXISTS "Suspended accounts are blocked" ON public.player_photos;
DROP POLICY IF EXISTS "Suspended accounts are blocked" ON public.player_reports;
DROP POLICY IF EXISTS "Suspended accounts are blocked" ON public.player_verification_requests;
DROP POLICY IF EXISTS "Suspended accounts are blocked" ON public.player_views;
DROP POLICY IF EXISTS "Suspended accounts are blocked" ON public.rate_limits;
DROP POLICY IF EXISTS "Suspended accounts are blocked" ON public.scout_notes;
DROP POLICY IF EXISTS "Suspended accounts are blocked" ON public.subscriptions;
DROP POLICY IF EXISTS "Suspended accounts are blocked" ON public.support_tickets;
DROP POLICY IF EXISTS "Suspended accounts are blocked" ON public.verification_documents;
DROP POLICY IF EXISTS "Suspended accounts are blocked" ON public.videos;
DROP POLICY IF EXISTS "Suspended accounts are blocked" ON public.watchlist;
DROP POLICY IF EXISTS "Suspended accounts are blocked" ON storage.objects;
DROP POLICY IF EXISTS "Suspended accounts are hidden" ON public.player;
DROP POLICY IF EXISTS "Suspended accounts are hidden" ON public.club_profiles;
DROP POLICY IF EXISTS "Suspended accounts are hidden" ON public.agent_profiles;
DROP POLICY IF EXISTS "Suspended accounts are hidden" ON public.academy_profiles;
DROP FUNCTION IF EXISTS public.admin_delete_account(uuid, uuid, text, text, text);
DROP FUNCTION IF EXISTS public.admin_account_deletion_impact(uuid);
DROP FUNCTION IF EXISTS public.admin_set_account_suspension(uuid, uuid, boolean, text);
DROP FUNCTION IF EXISTS public.is_account_suspended(uuid);
DROP TABLE IF EXISTS public.admin_actions;
DROP FUNCTION IF EXISTS public.admin_actions_append_only();
DROP TABLE IF EXISTS public.account_suspensions;
COMMIT;
