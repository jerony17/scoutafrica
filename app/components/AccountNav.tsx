"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { FiArrowLeft, FiHome, FiUser } from "react-icons/fi";
import { supabase } from "../lib/supabase";
import { getAccountHome } from "../lib/accountHome";

// Back / Home / My Profile, shared by the dashboards and public profile
// pages. Plain client-side navigation only - nothing here touches the
// session, so going Home never signs anyone out.
//
// "My Profile" always means the SIGNED-IN user's own dashboard (admins:
// /admin), never the profile being viewed - so on another user's public
// profile it takes you back to your own account. It is hidden when signed
// out or when the account type is unknown.
//
// Back uses browser history when this tab has any; a page opened directly
// (new tab, bookmark) falls back to My Profile, or Home when signed out.
//
// pr-14 keeps the row clear of the global NotificationBell, which is fixed
// to the top-right corner (layout.tsx).
export default function AccountNav({ className = "" }: { className?: string }) {
  const router = useRouter();
  const [accountHome, setAccountHome] = useState<string | null>(null);

  useEffect(() => {
    supabase.auth.getUser().then(({ data: { user } }) => setAccountHome(getAccountHome(user)));
  }, []);

  function goBack() {
    if (window.history.length > 1) {
      router.back();
    } else {
      router.push(accountHome ?? "/");
    }
  }

  const buttonClass =
    "inline-flex items-center gap-1.5 bg-white border border-gray-200 hover:border-green-600 hover:text-green-700 text-gray-700 px-3 py-2 rounded-xl text-sm font-semibold transition-colors";

  return (
    <nav aria-label="Page navigation" className={`flex flex-wrap items-center gap-2 pr-14 ${className}`}>
      <button type="button" onClick={goBack} className={buttonClass}>
        <FiArrowLeft className="w-4 h-4" />
        Back
      </button>
      <Link href="/" className={buttonClass}>
        <FiHome className="w-4 h-4" />
        Home
      </Link>
      {accountHome && (
        <Link href={accountHome} className={buttonClass}>
          <FiUser className="w-4 h-4" />
          My Profile
        </Link>
      )}
    </nav>
  );
}
