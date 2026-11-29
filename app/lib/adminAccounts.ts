import "server-only";
import type { User } from "@supabase/supabase-js";
import { supabaseAdmin } from "./supabaseAdmin";
import { getEffectiveSubscriptionStatus, type SubscriptionStatus } from "./pricing";
import { cancellationEligibility, maskReference } from "./subscriptionCancelPlan";
import type {
  AdminAccountDetail,
  AdminSubscriptionInfo,
  AdminAccountList,
  AdminAccountRow,
  AdminActionEntry,
  ManagedAccountType,
  VerificationState,
} from "./adminAccountTypes";

// Server-only reads for the admin account pages. Runs with the service role
// (bypasses RLS), so it is only ever called after requireAdmin() succeeded.
// Admin accounts are never listed or returned.

const AUTH_PAGE_SIZE = 1000;
const AUTH_MAX_PAGES = 20;

export async function listAuthUsers(): Promise<User[]> {
  const users: User[] = [];
  for (let page = 1; page <= AUTH_MAX_PAGES; page++) {
    const { data, error } = await supabaseAdmin.auth.admin.listUsers({ page, perPage: AUTH_PAGE_SIZE });
    if (error) throw error;
    users.push(...data.users);
    if (data.users.length < AUTH_PAGE_SIZE) break;
  }
  return users;
}

const isAdminUser = (user: User) => user.app_metadata?.is_admin === true;
const accountTypeOf = (user: User): string | null =>
  typeof user.user_metadata?.account_type === "string" ? user.user_metadata.account_type : null;
const metaString = (user: User | undefined, key: string): string | null =>
  user && typeof user.user_metadata?.[key] === "string" && user.user_metadata[key] ? user.user_metadata[key] : null;

function orgVerification(status: string | null | undefined): VerificationState {
  if (status === "verified") return "verified";
  if (status === "rejected") return "rejected";
  if (status === "pending" || status === "more_info_requested") return "pending";
  return "not_verified";
}

// 057 tables are missing until the migration is applied; the pages then work
// read-only instead of failing.
async function loadSuspendedIds(): Promise<{ ids: Set<string>; available: boolean }> {
  const { data, error } = await supabaseAdmin.from("account_suspensions").select("user_id");
  if (error) {
    console.warn("admin accounts: account_suspensions unavailable:", error.message);
    return { ids: new Set(), available: false };
  }
  return { ids: new Set((data ?? []).map((r) => r.user_id as string)), available: true };
}

type OrgRow = { user_id: string; status: string | null; organization_name: string | null; country: string | null };

async function loadOrgVerifications(type: "club" | "scout" | "agent"): Promise<Map<string, OrgRow>> {
  const { data, error } = await supabaseAdmin
    .from("account_verifications")
    .select("user_id, status, organization_name, country")
    .eq("account_type", type);
  if (error) throw error;
  return new Map((data ?? []).filter((r) => r.user_id).map((r) => [r.user_id as string, r as OrgRow]));
}

export async function listAccounts(type: ManagedAccountType): Promise<AdminAccountList> {
  const [users, suspended] = await Promise.all([listAuthUsers(), loadSuspendedIds()]);
  const byId = new Map(users.map((u) => [u.id, u]));
  const ofType = users.filter((u) => !isAdminUser(u) && accountTypeOf(u) === type);
  const rows: AdminAccountRow[] = [];

  const base = (user: User | undefined) => ({
    hasAccount: Boolean(user),
    email: user?.email ?? null,
    createdAt: user?.created_at ?? null,
    lastSignInAt: user?.last_sign_in_at ?? null,
    suspended: user ? suspended.ids.has(user.id) : false,
  });

  if (type === "player") {
    const [players, requests] = await Promise.all([
      supabaseAdmin
        .from("player")
        .select("id, user_id, full_name, slug, scoutafrica_id, nationality, verified, created_at")
        .order("created_at", { ascending: false }),
      supabaseAdmin.from("player_verification_requests").select("player_id").eq("status", "pending"),
    ]);
    if (players.error) throw players.error;
    const pending = new Set((requests.data ?? []).map((r) => Number(r.player_id)));
    const withProfile = new Set<string>();

    for (const p of players.data ?? []) {
      const user = p.user_id ? byId.get(p.user_id) : undefined;
      if (user && isAdminUser(user)) continue;
      if (p.user_id) withProfile.add(p.user_id);
      rows.push({
        ...base(user),
        key: user ? user.id : `player:${p.id}`,
        userId: user?.id ?? null,
        playerId: Number(p.id),
        name: p.full_name || "Unnamed player",
        // Account email from Supabase Auth; player.email is a private column
        // and is never selected directly (see tests/privacy.test.mjs).
        email: user?.email ?? null,
        country: p.nationality ?? null,
        scoutafricaId: p.scoutafrica_id ?? null,
        profileHref: p.slug ? `/player-profile/${p.slug}` : null,
        hasProfile: true,
        verification: p.verified ? "verified" : pending.has(Number(p.id)) ? "pending" : "not_verified",
        createdAt: user?.created_at ?? p.created_at ?? null,
      });
    }
    for (const user of ofType) {
      if (withProfile.has(user.id)) continue;
      rows.push({
        ...base(user),
        key: user.id,
        userId: user.id,
        playerId: null,
        name: metaString(user, "full_name") ?? user.email ?? "Unnamed player",
        country: metaString(user, "country"),
        scoutafricaId: null,
        profileHref: null,
        hasProfile: false,
        verification: "not_verified",
      });
    }
    return { rows, managementAvailable: suspended.available };
  }

  const orgs = await loadOrgVerifications(type);
  let profiles = new Map<string, { name: string | null; country: string | null }>();
  if (type === "club" || type === "agent") {
    const table = type === "club" ? "club_profiles" : "agent_profiles";
    const nameColumn = type === "club" ? "club_name" : "agency_name";
    const { data, error } = await supabaseAdmin.from(table).select(`user_id, ${nameColumn}, country`);
    if (error) throw error;
    profiles = new Map(
      ((data ?? []) as unknown as Record<string, string | null>[]).map((r) => [
        r.user_id as string,
        { name: r[nameColumn] ?? null, country: r.country ?? null },
      ])
    );
  }

  for (const user of ofType) {
    const profile = profiles.get(user.id);
    const org = orgs.get(user.id);
    rows.push({
      ...base(user),
      key: user.id,
      userId: user.id,
      playerId: null,
      name: profile?.name || org?.organization_name || metaString(user, "full_name") || user.email || "Unnamed account",
      country: profile?.country ?? org?.country ?? metaString(user, "country"),
      scoutafricaId: null,
      profileHref: type === "club" && profile ? `/club-profile/${user.id}` : null,
      hasProfile: type === "scout" ? Boolean(org) : Boolean(profile),
      verification: orgVerification(org?.status),
    });
  }
  rows.sort((a, b) => (b.createdAt ?? "").localeCompare(a.createdAt ?? ""));
  return { rows, managementAvailable: suspended.available };
}

const PROFILE_FIELDS: Record<string, string[]> = {
  player: ["full_name", "scoutafrica_id", "position", "nationality", "current_club", "age", "verified", "availability_status", "created_at"],
  club: ["club_name", "country", "city", "founded_year", "stadium", "website", "created_at"],
  agent: ["agency_name", "country", "city", "website", "created_at"],
  academy: ["academy_name", "country", "city", "website", "created_at"],
  organisation: ["organization_name", "status", "country", "city", "representative_name", "registration_number", "website", "rejection_reason"],
};

function pick(row: Record<string, unknown> | null | undefined, fields: string[], prefix = "") {
  const out: Record<string, string | number | boolean | null> = {};
  if (!row) return out;
  for (const f of fields) {
    const v = row[f];
    if (v === undefined) continue;
    out[prefix + f] = v === null || typeof v === "string" || typeof v === "number" || typeof v === "boolean" ? v : String(v);
  }
  return out;
}

type SubscriptionRow = {
  status: string;
  payment_provider: string | null;
  plan: string | null;
  billing_cycle: string | null;
  amount: number | null;
  currency: string | null;
  started_at: string | null;
  expires_at: string | null;
  cancelled_at: string | null;
  stripe_subscription_id: string | null;
  paypal_subscription_id: string | null;
  paystack_subscription_code: string | null;
};

function subscriptionInfo(s: SubscriptionRow): AdminSubscriptionInfo {
  const eligibility = cancellationEligibility(s);
  return {
    status: s.status,
    effectiveStatus: getEffectiveSubscriptionStatus(s.status as SubscriptionStatus, s.expires_at),
    provider: s.payment_provider,
    plan: s.plan,
    billingCycle: s.billing_cycle,
    amount: s.amount === null ? null : Number(s.amount),
    currency: s.currency,
    startedAt: s.started_at,
    expiresAt: s.expires_at,
    cancelledAt: s.cancelled_at,
    providerReference: maskReference(s.stripe_subscription_id ?? s.paypal_subscription_id ?? s.paystack_subscription_code),
    cancellable: eligibility.ok ? { ok: true, reason: null } : { ok: false, reason: eligibility.reason },
  };
}

export async function getAccountDetail(userId: string): Promise<AdminAccountDetail | null> {
  const { data: userData, error: userError } = await supabaseAdmin.auth.admin.getUserById(userId);
  if (userError || !userData?.user) return null;
  const user = userData.user;
  const type = accountTypeOf(user);

  const [player, club, agent, academy, org, sub, suspension, history] = await Promise.all([
    supabaseAdmin.from("player").select("id, slug, verified, full_name, scoutafrica_id, position, nationality, current_club, age, availability_status, created_at").eq("user_id", userId).maybeSingle(),
    supabaseAdmin.from("club_profiles").select("*").eq("user_id", userId).maybeSingle(),
    supabaseAdmin.from("agent_profiles").select("*").eq("user_id", userId).maybeSingle(),
    supabaseAdmin.from("academy_profiles").select("*").eq("user_id", userId).maybeSingle(),
    supabaseAdmin.from("account_verifications").select("*").eq("user_id", userId).maybeSingle(),
    supabaseAdmin
      .from("subscriptions")
      .select("status, payment_provider, plan, billing_cycle, amount, currency, started_at, expires_at, cancelled_at, stripe_subscription_id, paypal_subscription_id, paystack_subscription_code")
      .eq("user_id", userId)
      .maybeSingle(),
    supabaseAdmin.from("account_suspensions").select("reason, suspended_at").eq("user_id", userId).maybeSingle(),
    supabaseAdmin
      .from("admin_actions")
      .select("id, action, reason, actor_email, created_at, stage:details->>stage, result:details->>result")
      .eq("target_user_id", userId)
      .order("created_at", { ascending: false })
      .limit(50),
  ]);

  const managementAvailable = !suspension.error && !history.error;
  let verification: VerificationState = orgVerification(org.data?.status);
  if (type === "player") {
    verification = player.data?.verified ? "verified" : "not_verified";
    if (!player.data?.verified && player.data?.id) {
      const { count } = await supabaseAdmin
        .from("player_verification_requests")
        .select("id", { count: "exact", head: true })
        .eq("player_id", player.data.id)
        .eq("status", "pending");
      if (count) verification = "pending";
    }
  }

  const profile = {
    ...pick(player.data, PROFILE_FIELDS.player),
    ...pick(club.data, PROFILE_FIELDS.club),
    ...pick(agent.data, PROFILE_FIELDS.agent),
    ...pick(academy.data, PROFILE_FIELDS.academy),
    ...pick(org.data, PROFILE_FIELDS.organisation, "verification_"),
  };

  const name =
    player.data?.full_name || club.data?.club_name || agent.data?.agency_name || academy.data?.academy_name ||
    org.data?.organization_name || metaString(user, "full_name") || user.email || "Unnamed account";

  return {
    userId,
    accountType: type,
    email: user.email ?? null,
    name,
    createdAt: user.created_at ?? null,
    lastSignInAt: user.last_sign_in_at ?? null,
    bannedUntil: (user as User & { banned_until?: string | null }).banned_until ?? null,
    isAdmin: isAdminUser(user),
    suspension: suspension.data ? { reason: suspension.data.reason, suspendedAt: suspension.data.suspended_at } : null,
    subscription: sub.data ? subscriptionInfo(sub.data) : null,
    verification,
    profileHref: player.data?.slug ? `/player-profile/${player.data.slug}` : club.data ? `/club-profile/${userId}` : null,
    profile,
    history: (history.data ?? []).map(
      (h): AdminActionEntry => ({
        id: Number(h.id),
        action: h.action,
        reason: h.reason,
        actorEmail: h.actor_email,
        createdAt: h.created_at,
        stage: h.stage ?? null,
        result: h.result ?? null,
      })
    ),
    managementAvailable,
  };
}
