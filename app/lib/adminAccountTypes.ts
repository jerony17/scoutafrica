// Shapes shared by the admin account API (/api/admin/accounts) and the
// /admin/players, /admin/clubs, /admin/scouts and /admin/agents pages.
// Types only - safe to import from client components.

export type ManagedAccountType = "player" | "club" | "scout" | "agent";

export const MANAGED_ACCOUNT_TYPES: ManagedAccountType[] = ["player", "club", "scout", "agent"];

export type VerificationState = "verified" | "pending" | "rejected" | "not_verified";

export interface AdminAccountRow {
  // userId when there is an account; "player:<id>" for a player profile with
  // no linked account (demo/unclaimed rows).
  key: string;
  userId: string | null;
  playerId: number | null;
  name: string;
  email: string | null;
  country: string | null;
  scoutafricaId: string | null;
  profileHref: string | null;
  hasAccount: boolean;
  hasProfile: boolean;
  verification: VerificationState;
  suspended: boolean;
  createdAt: string | null;
  lastSignInAt: string | null;
}

export interface AdminAccountList {
  rows: AdminAccountRow[];
  // false until migration 057 is applied: suspension and deletion are then
  // unavailable and the pages are read-only.
  managementAvailable: boolean;
}

export interface AdminActionEntry {
  id: number;
  action: "suspend" | "reactivate" | "delete" | "storage_cleanup" | "subscription_cancel";
  reason: string;
  actorEmail: string | null;
  createdAt: string;
  // subscription_cancel only: "requested" (written before the provider call) or "outcome".
  stage: string | null;
  result: string | null;
}

export interface AdminAccountDetail {
  userId: string;
  accountType: string | null;
  email: string | null;
  name: string;
  createdAt: string | null;
  lastSignInAt: string | null;
  bannedUntil: string | null;
  isAdmin: boolean;
  suspension: { reason: string; suspendedAt: string } | null;
  subscription: AdminSubscriptionInfo | null;
  verification: VerificationState;
  profileHref: string | null;
  profile: Record<string, string | number | boolean | null>;
  history: AdminActionEntry[];
  managementAvailable: boolean;
}

export interface AdminSubscriptionInfo {
  status: string;
  // premium/renewing past their expiry count as expired (getEffectiveSubscriptionStatus)
  effectiveStatus: string;
  provider: string | null;
  plan: string | null;
  billingCycle: string | null;
  amount: number | null;
  currency: string | null;
  startedAt: string | null;
  expiresAt: string | null;
  cancelledAt: string | null;
  // Provider subscription id, shortened for display (never a secret).
  providerReference: string | null;
  cancellable: { ok: boolean; reason: string | null };
}

export interface ProviderSubscriptionStatus {
  provider: string | null;
  providerStatus: string | null;
  cancelAtPeriodEnd: boolean | null;
  error: string | null;
}

export interface SubscriptionCancelResult {
  result:
    | "scheduled_at_period_end"
    | "cancelled_now"
    | "already_scheduled"
    | "already_cancelled"
    | "not_found_at_provider"
    | "provider_unavailable"
    | "provider_error"
    | "unknown_timeout";
  provider: "stripe" | "paypal";
  statusBefore: string | null;
  statusAfter: string | null;
  auditId: number | null;
  warning: string | null;
}

export interface DeletionImpact {
  found: boolean;
  email?: string;
  account_type?: string | null;
  counts?: Record<string, number>;
  storage_objects?: { bucket: string; name: string }[];
  blockers: string[];
  fingerprint?: string;
}

export interface DeletionResult {
  auditId: number;
  storage: { removed: number; failed: number };
}
