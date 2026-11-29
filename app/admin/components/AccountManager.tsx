"use client";

import { useEffect, useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import Link from "next/link";
import { supabase } from "../../lib/supabase";
import type { AdminAccountList, AdminAccountRow, ManagedAccountType } from "../../lib/adminAccountTypes";
import AccountDetail from "./AccountDetail";

// Shared list for /admin/players, /admin/clubs, /admin/scouts and
// /admin/agents. Data comes only from the admin API (server-side admin check
// + service role); this component never reads accounts directly.

type Filter = "all" | "active" | "suspended" | "verified" | "pending" | "not_verified" | "no_account" | "no_profile";

const TITLES: Record<ManagedAccountType, string> = {
  player: "Players",
  club: "Clubs",
  scout: "Scouts",
  agent: "Agents",
};

const VERIFICATION_BADGE: Record<AdminAccountRow["verification"], { label: string; className: string }> = {
  verified: { label: "Verified", className: "bg-green-100 text-green-800" },
  pending: { label: "Pending", className: "bg-amber-100 text-amber-800" },
  rejected: { label: "Rejected", className: "bg-gray-200 text-gray-700" },
  not_verified: { label: "Not verified", className: "bg-gray-100 text-gray-600" },
};

function formatDate(value: string | null) {
  return value ? new Date(value).toLocaleDateString() : "—";
}

export default function AccountManager({ type }: { type: ManagedAccountType }) {
  const router = useRouter();
  const [checkingAccess, setCheckingAccess] = useState(true);
  const [list, setList] = useState<AdminAccountList | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [search, setSearch] = useState("");
  const [filter, setFilter] = useState<Filter>("all");
  const [selected, setSelected] = useState<AdminAccountRow | null>(null);
  const [reloadIndex, setReloadIndex] = useState(0);

  useEffect(() => {
    async function checkAccess() {
      const {
        data: { user },
      } = await supabase.auth.getUser();
      if (!user) {
        router.replace("/signin");
        return;
      }
      if (user.app_metadata?.is_admin !== true) {
        router.replace("/");
        return;
      }
      setCheckingAccess(false);
    }
    checkAccess();
  }, [router]);

  useEffect(() => {
    if (checkingAccess) return;

    async function loadAccounts() {
      try {
        const response = await fetch(`/api/admin/accounts?type=${type}`, { cache: "no-store" });
        const data = await response.json();
        if (!response.ok) throw new Error(data.error || "Could not load accounts");
        setLoadError(null);
        setList(data as AdminAccountList);
      } catch (error) {
        setLoadError(error instanceof Error ? error.message : "Could not load accounts");
      }
    }

    loadAccounts();
  }, [checkingAccess, type, reloadIndex]);

  const rows = useMemo(() => {
    const q = search.trim().toLowerCase();
    return (list?.rows ?? []).filter((row) => {
      if (filter === "active" && (row.suspended || !row.hasAccount)) return false;
      if (filter === "suspended" && !row.suspended) return false;
      if ((filter === "verified" || filter === "pending" || filter === "not_verified") && row.verification !== filter) return false;
      if (filter === "no_account" && row.hasAccount) return false;
      if (filter === "no_profile" && row.hasProfile) return false;
      if (!q) return true;
      return [row.name, row.email, row.scoutafricaId, row.country].some((v) => v?.toLowerCase().includes(q));
    });
  }, [list, search, filter]);

  if (checkingAccess) {
    return <main className="min-h-screen flex items-center justify-center">Checking access...</main>;
  }

  const title = TITLES[type];
  const filterOptions: { value: Filter; label: string }[] = [
    { value: "all", label: "All" },
    { value: "active", label: "Active" },
    { value: "suspended", label: "Suspended" },
    { value: "verified", label: "Verified" },
    { value: "pending", label: "Pending verification" },
    { value: "not_verified", label: "Not verified" },
    ...(type === "player" ? [{ value: "no_account" as const, label: "No account linked" }] : []),
    { value: "no_profile" as const, label: type === "scout" ? "No verification application" : "Profile not created" },
  ];

  return (
    <main className="min-h-screen bg-gray-50 p-4 sm:p-8">
      <div className="max-w-6xl mx-auto">
        <Link href="/admin" className="text-green-700 text-sm font-medium">
          ← Back to Admin Dashboard
        </Link>

        <div className="flex flex-wrap items-end justify-between gap-3 mt-2 mb-6">
          <h1 className="text-3xl sm:text-4xl font-bold text-green-700">{title}</h1>
          {list && (
            <p className="text-sm text-gray-500">
              {rows.length} of {list.rows.length} shown
            </p>
          )}
        </div>

        {list && !list.managementAvailable && (
          <div className="bg-amber-50 border border-amber-200 text-amber-800 text-sm rounded-xl p-4 mb-5">
            Read-only: suspension, reactivation and deletion become available once migration 057 is applied.
          </div>
        )}

        <div className="flex flex-col sm:flex-row gap-3 mb-5">
          <input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search by name, email, ScoutAfrica ID or country..."
            className="flex-1 border rounded-lg p-2.5 text-sm bg-white"
          />
          <select value={filter} onChange={(e) => setFilter(e.target.value as Filter)} className="border rounded-lg p-2.5 text-sm bg-white">
            {filterOptions.map((o) => (
              <option key={o.value} value={o.value}>
                {o.label}
              </option>
            ))}
          </select>
        </div>

        {loadError ? (
          <div className="bg-red-50 border border-red-100 text-red-700 text-sm rounded-xl p-4">
            {loadError}{" "}
            <button onClick={() => setReloadIndex((i) => i + 1)} className="underline font-medium">
              Try again
            </button>
          </div>
        ) : !list ? (
          <div className="space-y-3">
            {[1, 2, 3].map((i) => (
              <div key={i} className="h-16 bg-white rounded-xl shadow-sm animate-pulse" />
            ))}
          </div>
        ) : rows.length === 0 ? (
          <p className="text-gray-500">No {title.toLowerCase()} match your search and filter.</p>
        ) : (
          <div className="space-y-3">
            {rows.map((row) => (
              <button
                key={row.key}
                onClick={() => setSelected(row)}
                className="w-full text-left bg-white rounded-xl shadow-sm hover:shadow-md border border-transparent hover:border-green-200 p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3 transition-all"
              >
                <div className="min-w-0">
                  <p className="font-semibold truncate">{row.name}</p>
                  <p className="text-sm text-gray-500 truncate">
                    {[row.email, row.scoutafricaId, row.country].filter(Boolean).join(" · ") || "—"}
                  </p>
                  <p className="text-xs text-gray-400 mt-0.5">
                    Joined {formatDate(row.createdAt)}
                    {row.hasAccount ? ` · Last sign-in ${formatDate(row.lastSignInAt)}` : ""}
                  </p>
                </div>
                <div className="flex items-center gap-2 flex-wrap shrink-0">
                  {row.suspended && (
                    <span className="text-xs font-semibold px-3 py-1 rounded-full bg-red-100 text-red-700">Suspended</span>
                  )}
                  {!row.hasAccount && (
                    <span className="text-xs font-semibold px-3 py-1 rounded-full bg-gray-100 text-gray-600">No account</span>
                  )}
                  {row.hasAccount && !row.hasProfile && (
                    <span className="text-xs font-semibold px-3 py-1 rounded-full bg-gray-100 text-gray-600">
                      {type === "scout" ? "No application" : "No profile"}
                    </span>
                  )}
                  <span className={`text-xs font-semibold px-3 py-1 rounded-full ${VERIFICATION_BADGE[row.verification].className}`}>
                    {VERIFICATION_BADGE[row.verification].label}
                  </span>
                  <span className="text-green-700 text-sm font-medium">Review →</span>
                </div>
              </button>
            ))}
          </div>
        )}
      </div>

      {selected && (
        <AccountDetail
          row={selected}
          onClose={() => setSelected(null)}
          onChanged={() => {
            setSelected(null);
            setReloadIndex((i) => i + 1);
          }}
        />
      )}
    </main>
  );
}
