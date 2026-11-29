"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import type {
  AdminAccountDetail,
  AdminAccountRow,
  DeletionImpact,
  DeletionResult,
  ProviderSubscriptionStatus,
  SubscriptionCancelResult,
} from "../../lib/adminAccountTypes";

// Review panel for one account: details, admin history, suspend/reactivate
// and permanent deletion. Deletion is two-step: load the impact preview from
// the database, then type the account email and a reason. The server and
// the database re-check everything; the checks here only guide the admin.

const CANCEL_RESULT_LABEL: Record<string, string> = {
  scheduled_at_period_end: "Cancelled at the provider: billing stops at the end of the paid period",
  cancelled_now: "Cancelled at the provider immediately",
  already_scheduled: "The provider already had this subscription set to cancel at period end",
  already_cancelled: "The provider already shows this subscription as cancelled",
  not_found_at_provider: "The provider no longer has this subscription; the record was marked cancelled",
  provider_error: "The provider refused the cancellation; nothing was changed",
  unknown_timeout: "The provider did not answer in time; outcome unknown",
  provider_unavailable: "The provider is not configured; nothing was sent",
};

const ACTION_LABEL: Record<string, string> = {
  suspend: "Suspended",
  reactivate: "Reactivated",
  delete: "Deleted",
  storage_cleanup: "Storage cleanup",
  subscription_cancel: "Subscription cancellation",
};

function formatDateTime(value: string | null) {
  return value ? new Date(value).toLocaleString() : "—";
}

function label(key: string) {
  return key.replace(/^verification_/, "Verification ").replace(/_/g, " ").replace(/^\w/, (c) => c.toUpperCase());
}

async function post(userId: string, body: Record<string, string | boolean>) {
  const response = await fetch(`/api/admin/accounts/${userId}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || "The action could not be completed");
  return data;
}

export default function AccountDetail({
  row,
  onClose,
  onChanged,
}: {
  row: AdminAccountRow;
  onClose: () => void;
  onChanged: () => void;
}) {
  const [detail, setDetail] = useState<AdminAccountDetail | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [mode, setMode] = useState<"view" | "suspend" | "reactivate" | "delete" | "cancel_subscription">("view");
  const [reason, setReason] = useState("");
  const [confirmEmail, setConfirmEmail] = useState("");
  const [impact, setImpact] = useState<DeletionImpact | null>(null);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [deleted, setDeleted] = useState<DeletionResult | null>(null);
  const [confirmCancel, setConfirmCancel] = useState(false);
  const [providerStatus, setProviderStatus] = useState<ProviderSubscriptionStatus | null>(null);
  const [cancelResult, setCancelResult] = useState<SubscriptionCancelResult | null>(null);

  useEffect(() => {
    if (!row.userId) return;
    fetch(`/api/admin/accounts/${row.userId}`, { cache: "no-store" })
      .then(async (response) => {
        const data = await response.json();
        if (!response.ok) throw new Error(data.error || "Could not load the account");
        setDetail(data as AdminAccountDetail);
      })
      .catch((error) => setLoadError(error instanceof Error ? error.message : "Could not load the account"));
  }, [row.userId]);

  function startMode(next: typeof mode) {
    setMode(next);
    setReason("");
    setConfirmEmail("");
    setActionError(null);
    setImpact(null);
    setConfirmCancel(false);
  }

  async function loadImpact() {
    if (!row.userId) return;
    startMode("delete");
    setBusy(true);
    try {
      const response = await fetch(`/api/admin/accounts/${row.userId}?impact=1`, { cache: "no-store" });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || "Could not load the deletion impact");
      setImpact(data as DeletionImpact);
    } catch (error) {
      setActionError(error instanceof Error ? error.message : "Could not load the deletion impact");
    } finally {
      setBusy(false);
    }
  }

  async function checkProvider() {
    if (!row.userId) return;
    setBusy(true);
    try {
      const response = await fetch(`/api/admin/accounts/${row.userId}?subscription=1`, { cache: "no-store" });
      const data = await response.json();
      setProviderStatus(response.ok ? (data as ProviderSubscriptionStatus) : { provider: null, providerStatus: null, cancelAtPeriodEnd: null, error: data.error || "Could not check" });
    } finally {
      setBusy(false);
    }
  }

  async function submit() {
    if (!row.userId) return;
    setBusy(true);
    setActionError(null);
    try {
      if (mode === "delete") {
        const result = (await post(row.userId, {
          action: "delete",
          reason,
          confirmEmail,
          fingerprint: impact?.fingerprint ?? "",
        })) as DeletionResult;
        setDeleted(result);
      } else if (mode === "suspend" || mode === "reactivate") {
        await post(row.userId, { action: mode, reason });
        onChanged();
      } else if (mode === "cancel_subscription") {
        const result = (await post(row.userId, { action: "cancel_subscription", reason, confirm: true })) as SubscriptionCancelResult;
        setCancelResult(result);
        setMode("view");
        // Refresh the billing details in place; the panel stays open to show the outcome.
        const response = await fetch(`/api/admin/accounts/${row.userId}`, { cache: "no-store" });
        if (response.ok) setDetail((await response.json()) as AdminAccountDetail);
      }
    } catch (error) {
      setActionError(error instanceof Error ? error.message : "The action could not be completed");
    } finally {
      setBusy(false);
    }
  }

  const email = detail?.email ?? "";
  const emailMatches = email !== "" && confirmEmail.trim().toLowerCase() === email.toLowerCase();
  const blockers = impact?.blockers ?? [];
  const nonZeroCounts = Object.entries(impact?.counts ?? {}).filter(([, n]) => n > 0);
  const canManage = Boolean(detail?.managementAvailable && row.userId);

  return (
    <div className="fixed inset-0 bg-black/50 z-50 flex justify-end" onClick={onClose}>
      <aside
        className="bg-white w-full max-w-xl h-full overflow-y-auto shadow-2xl p-5 sm:p-6"
        onClick={(e) => e.stopPropagation()}
        aria-label={`Review ${row.name}`}
      >
        <div className="flex items-start justify-between gap-3 mb-5">
          <div className="min-w-0">
            <h2 className="text-xl font-bold text-gray-900 truncate">{detail?.name ?? row.name}</h2>
            <p className="text-sm text-gray-500 truncate">{detail?.email ?? row.email ?? "No account linked"}</p>
          </div>
          <button onClick={onClose} className="text-gray-400 hover:text-gray-700 text-2xl leading-none" aria-label="Close">
            ×
          </button>
        </div>

        {deleted ? (
          <div className="space-y-4">
            <div className="bg-green-50 border border-green-200 text-green-800 rounded-xl p-4 text-sm">
              The account was permanently deleted (audit #{deleted.auditId}). Storage files removed: {deleted.storage.removed}
              {deleted.storage.failed > 0 && `; ${deleted.storage.failed} could not be removed and are recorded in the audit history`}.
            </div>
            <button onClick={onChanged} className="w-full bg-green-600 hover:bg-green-700 text-white py-2.5 rounded-xl font-semibold">
              Done
            </button>
          </div>
        ) : !row.userId ? (
          <div className="space-y-3 text-sm text-gray-600">
            <p>This player profile has no linked account (for example a demo or unclaimed profile), so there is nothing to suspend or delete.</p>
            {row.profileHref && (
              <Link href={row.profileHref} target="_blank" className="text-green-700 font-medium underline">
                Open public profile
              </Link>
            )}
          </div>
        ) : loadError ? (
          <p className="text-red-600 text-sm">{loadError}</p>
        ) : !detail ? (
          <div className="h-40 bg-gray-50 rounded-xl animate-pulse" />
        ) : (
          <div className="space-y-5 text-sm">
            <section className="grid grid-cols-2 gap-x-4 gap-y-1.5 text-gray-600">
              <p><span className="text-gray-400">Account type:</span> {detail.accountType ?? "—"}</p>
              <p><span className="text-gray-400">Verification:</span> {detail.verification.replace("_", " ")}</p>
              <p><span className="text-gray-400">Joined:</span> {formatDateTime(detail.createdAt)}</p>
              <p><span className="text-gray-400">Last sign-in:</span> {formatDateTime(detail.lastSignInAt)}</p>
            </section>

            <section>
              <h3 className="font-bold text-gray-900 mb-2">Billing</h3>
              {!detail.subscription ? (
                <p className="text-gray-400">No subscription.</p>
              ) : (
                <>
                  <div className="grid grid-cols-2 gap-x-4 gap-y-1.5 text-gray-600">
                    <p><span className="text-gray-400">Provider:</span> {detail.subscription.provider ?? "—"}</p>
                    <p><span className="text-gray-400">Reference:</span> {detail.subscription.providerReference ?? "—"}</p>
                    <p><span className="text-gray-400">Plan:</span> {[detail.subscription.plan, detail.subscription.billingCycle].filter(Boolean).join(", ") || "—"}</p>
                    <p>
                      <span className="text-gray-400">Amount:</span>{" "}
                      {detail.subscription.amount !== null ? `${detail.subscription.amount} ${detail.subscription.currency ?? ""}` : "—"}
                    </p>
                    <p><span className="text-gray-400">Status:</span> {detail.subscription.status}{detail.subscription.effectiveStatus !== detail.subscription.status ? ` (effectively ${detail.subscription.effectiveStatus})` : ""}</p>
                    <p><span className="text-gray-400">Started:</span> {formatDateTime(detail.subscription.startedAt)}</p>
                    <p><span className="text-gray-400">Paid until:</span> {formatDateTime(detail.subscription.expiresAt)}</p>
                    <p><span className="text-gray-400">Cancelled:</span> {formatDateTime(detail.subscription.cancelledAt)}</p>
                  </div>
                  <div className="mt-2 flex flex-wrap items-center gap-2">
                    <button onClick={checkProvider} disabled={busy} className="text-xs text-green-700 font-medium underline disabled:opacity-50">
                      Check status with provider
                    </button>
                    {providerStatus && (
                      <span className="text-xs text-gray-500">
                        {providerStatus.error
                          ? providerStatus.error
                          : providerStatus.providerStatus
                            ? `${providerStatus.provider}: ${providerStatus.providerStatus}${providerStatus.cancelAtPeriodEnd ? " (cancels at period end)" : ""}`
                            : "No provider subscription to check."}
                      </span>
                    )}
                  </div>
                  {!detail.subscription.cancellable.ok && (
                    <p className="text-xs text-gray-500 mt-1">{detail.subscription.cancellable.reason}</p>
                  )}
                </>
              )}
            </section>

            {cancelResult && (
              <div className={`rounded-xl p-3 border ${cancelResult.warning ? "bg-amber-50 border-amber-200 text-amber-800" : "bg-green-50 border-green-200 text-green-800"}`}>
                {CANCEL_RESULT_LABEL[cancelResult.result] ?? cancelResult.result}. Local status: {cancelResult.statusBefore ?? "—"} → {cancelResult.statusAfter ?? "—"}
                {cancelResult.auditId ? ` (audit #${cancelResult.auditId})` : ""}.
                {cancelResult.warning && <span className="block mt-1">{cancelResult.warning}</span>}
              </div>
            )}

            {detail.suspension && (
              <div className="bg-red-50 border border-red-100 text-red-700 rounded-xl p-3">
                Suspended {formatDateTime(detail.suspension.suspendedAt)}: {detail.suspension.reason}
              </div>
            )}

            {Object.keys(detail.profile).length > 0 && (
              <section>
                <h3 className="font-bold text-gray-900 mb-2">Profile</h3>
                <div className="grid grid-cols-2 gap-x-4 gap-y-1.5 text-gray-600">
                  {Object.entries(detail.profile).map(([key, value]) => (
                    <p key={key} className="truncate">
                      <span className="text-gray-400">{label(key)}:</span> {value === null || value === "" ? "—" : String(value)}
                    </p>
                  ))}
                </div>
                {detail.profileHref && (
                  <Link href={detail.profileHref} target="_blank" className="inline-block mt-2 text-green-700 font-medium underline">
                    Open public profile
                  </Link>
                )}
              </section>
            )}

            <section>
              <h3 className="font-bold text-gray-900 mb-2">Admin history</h3>
              {detail.history.length === 0 ? (
                <p className="text-gray-400">No administrative actions recorded.</p>
              ) : (
                <ul className="space-y-1.5">
                  {detail.history.map((h) => (
                    <li key={h.id} className="text-gray-600">
                      <span className="font-medium">
                        {ACTION_LABEL[h.action] ?? h.action}
                        {h.action === "subscription_cancel" && h.stage === "requested" && " requested"}
                        {h.action === "subscription_cancel" && h.stage === "outcome" && h.result && `: ${CANCEL_RESULT_LABEL[h.result] ?? h.result}`}
                      </span>{" "}
                      · {formatDateTime(h.createdAt)} · {h.actorEmail ?? "admin"}
                      <span className="block text-gray-500">{h.reason}</span>
                    </li>
                  ))}
                </ul>
              )}
            </section>

            {!canManage ? (
              <p className="text-amber-700 bg-amber-50 border border-amber-200 rounded-xl p-3">
                Suspension and deletion become available once migration 057 is applied.
              </p>
            ) : mode === "view" ? (
              <div className="flex flex-wrap gap-2 pt-2 border-t border-gray-100">
                {detail.suspension ? (
                  <button onClick={() => startMode("reactivate")} className="bg-green-600 hover:bg-green-700 text-white px-4 py-2 rounded-lg font-semibold">
                    Reactivate account
                  </button>
                ) : (
                  <button onClick={() => startMode("suspend")} className="bg-amber-500 hover:bg-amber-600 text-white px-4 py-2 rounded-lg font-semibold">
                    Suspend account
                  </button>
                )}
                {detail.subscription?.cancellable.ok && (
                  <button onClick={() => startMode("cancel_subscription")} className="bg-white border border-gray-300 hover:border-gray-400 text-gray-700 px-4 py-2 rounded-lg font-semibold">
                    Cancel subscription...
                  </button>
                )}
                <button onClick={loadImpact} className="bg-red-50 hover:bg-red-100 text-red-700 px-4 py-2 rounded-lg font-semibold">
                  Permanently delete...
                </button>
              </div>
            ) : mode === "cancel_subscription" ? (
              <div className="space-y-3 pt-2 border-t border-gray-100">
                <h3 className="font-bold text-gray-900">Cancel subscription</h3>
                <p className="text-gray-600">
                  Stops future billing with {detail.subscription?.provider === "paypal" ? "PayPal" : "Stripe"}. An active subscription keeps the time
                  already paid for; an unpaid (past-due) one is cancelled immediately. The account itself is not suspended or deleted, and
                  account deletion stays blocked until the subscription is no longer active.
                </p>
                <textarea
                  value={reason}
                  onChange={(e) => setReason(e.target.value)}
                  rows={3}
                  maxLength={1000}
                  placeholder="Reason (at least 10 characters, recorded in the audit history)"
                  className="w-full border rounded-lg p-3"
                />
                <label className="flex items-start gap-2 text-gray-600">
                  <input type="checkbox" checked={confirmCancel} onChange={(e) => setConfirmCancel(e.target.checked)} className="mt-1" />
                  I confirm cancelling this customer&apos;s subscription with the payment provider.
                </label>
                {actionError && <p className="text-red-600">{actionError}</p>}
                <div className="flex gap-2">
                  <button onClick={() => startMode("view")} className="flex-1 border border-gray-200 text-gray-600 py-2.5 rounded-xl font-semibold">
                    Back
                  </button>
                  <button
                    onClick={submit}
                    disabled={busy || !confirmCancel || reason.trim().length < 10}
                    className="flex-1 bg-gray-800 hover:bg-gray-900 text-white py-2.5 rounded-xl font-semibold disabled:opacity-50"
                  >
                    {busy ? "Cancelling..." : "Cancel subscription"}
                  </button>
                </div>
              </div>
            ) : mode === "suspend" || mode === "reactivate" ? (
              <div className="space-y-3 pt-2 border-t border-gray-100">
                <p className="text-gray-600">
                  {mode === "suspend"
                    ? "Suspension blocks sign-in and hides this account from public search, directories and profiles. It does not cancel billing with Stripe or PayPal."
                    : "Reactivation allows sign-in again and makes the public profile visible again."}
                </p>
                <textarea
                  value={reason}
                  onChange={(e) => setReason(e.target.value)}
                  rows={3}
                  maxLength={1000}
                  placeholder="Reason (recorded in the audit history)"
                  className="w-full border rounded-lg p-3"
                />
                {actionError && <p className="text-red-600">{actionError}</p>}
                <div className="flex gap-2">
                  <button onClick={() => startMode("view")} className="flex-1 border border-gray-200 text-gray-600 py-2.5 rounded-xl font-semibold">
                    Cancel
                  </button>
                  <button
                    onClick={submit}
                    disabled={busy || reason.trim().length < 3}
                    className="flex-1 bg-green-600 hover:bg-green-700 text-white py-2.5 rounded-xl font-semibold disabled:opacity-50"
                  >
                    {busy ? "Saving..." : mode === "suspend" ? "Confirm suspension" : "Confirm reactivation"}
                  </button>
                </div>
              </div>
            ) : (
              <div className="space-y-3 pt-2 border-t border-gray-100">
                <h3 className="font-bold text-red-700">Permanent deletion</h3>
                {busy && !impact ? (
                  <div className="h-24 bg-gray-50 rounded-xl animate-pulse" />
                ) : impact ? (
                  <>
                    {blockers.length > 0 ? (
                      <div className="bg-red-50 border border-red-100 text-red-700 rounded-xl p-3 space-y-1">
                        <p className="font-semibold">This account cannot be deleted:</p>
                        {blockers.map((b) => (
                          <p key={b}>• {b}</p>
                        ))}
                      </div>
                    ) : (
                      <p className="text-gray-600">
                        This cannot be undone. The following will be removed (support tickets are kept without the account link; the billing
                        records are copied into the audit history first):
                      </p>
                    )}
                    <ul className="grid grid-cols-2 gap-x-4 gap-y-1 text-gray-600">
                      {nonZeroCounts.length === 0 && <li>No related records.</li>}
                      {nonZeroCounts.map(([key, n]) => (
                        <li key={key}>
                          {label(key)}: <strong>{n}</strong>
                        </li>
                      ))}
                      <li>
                        Storage files: <strong>{impact.storage_objects?.length ?? 0}</strong>
                      </li>
                    </ul>
                    {blockers.length === 0 && (
                      <>
                        <textarea
                          value={reason}
                          onChange={(e) => setReason(e.target.value)}
                          rows={3}
                          maxLength={1000}
                          placeholder="Reason for deletion (at least 10 characters, recorded in the audit history)"
                          className="w-full border rounded-lg p-3"
                        />
                        <label className="block text-gray-600">
                          Type <strong>{email}</strong> to confirm:
                          <input
                            value={confirmEmail}
                            onChange={(e) => setConfirmEmail(e.target.value)}
                            autoComplete="off"
                            className="mt-1 w-full border rounded-lg p-2.5"
                          />
                        </label>
                      </>
                    )}
                  </>
                ) : null}
                {actionError && <p className="text-red-600">{actionError}</p>}
                <div className="flex gap-2">
                  <button onClick={() => startMode("view")} className="flex-1 border border-gray-200 text-gray-600 py-2.5 rounded-xl font-semibold">
                    Cancel
                  </button>
                  {impact && blockers.length === 0 && (
                    <button
                      onClick={submit}
                      disabled={busy || !emailMatches || reason.trim().length < 10}
                      className="flex-1 bg-red-600 hover:bg-red-700 text-white py-2.5 rounded-xl font-semibold disabled:opacity-50"
                    >
                      {busy ? "Deleting..." : "Delete permanently"}
                    </button>
                  )}
                </div>
              </div>
            )}
          </div>
        )}
      </aside>
    </div>
  );
}
