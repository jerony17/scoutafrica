import type { User } from "@supabase/supabase-js";

// The signed-in user's own home: where sign-in sends them and where the
// "My Profile" navigation action goes.
//
// Admins are checked FIRST, on app_metadata.is_admin (server-set only, the
// same flag proxy.ts and every /admin page trust). An admin account can
// also carry user_metadata.account_type (for example "player" from an old
// test registration); that must never send an admin to a player dashboard.
//
// user_metadata.account_type is client-editable, so it only picks a
// dashboard (UX). Each dashboard re-checks access, and RLS protects data.
const DASHBOARD_BY_ACCOUNT_TYPE: Record<string, string> = {
  player: "/player-dashboard",
  scout: "/scout-dashboard",
  club: "/club-dashboard",
  agent: "/agent-dashboard",
  academy: "/academy-dashboard",
};

export function getAccountHome(user: Pick<User, "app_metadata" | "user_metadata"> | null | undefined): string | null {
  if (!user) return null;
  if (user.app_metadata?.is_admin === true) return "/admin";
  return DASHBOARD_BY_ACCOUNT_TYPE[user.user_metadata?.account_type] ?? null;
}
