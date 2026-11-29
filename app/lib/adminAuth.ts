import "server-only";
import { createServerClient } from "@supabase/ssr";
import { cookies } from "next/headers";
import type { User } from "@supabase/supabase-js";

// Server-side admin check for /api/admin/* route handlers. proxy.ts guards
// the /admin pages, but API routes are not covered by its matcher, so every
// admin route handler must call this before touching supabaseAdmin.
//
// getUser() revalidates the session with Supabase Auth (not just the cookie),
// so app_metadata.is_admin - writable only by the server - is current.

export type AdminCheck =
  | { ok: true; user: User }
  | { ok: false; status: 401 | 403; error: string };

export async function requireAdmin(): Promise<AdminCheck> {
  const cookieStore = await cookies();
  const supabase = createServerClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
    {
      cookies: {
        getAll: () => cookieStore.getAll(),
        setAll: () => {
          // No-op: read-only session check.
        },
      },
    }
  );

  const {
    data: { user },
  } = await supabase.auth.getUser();

  if (!user) {
    return { ok: false, status: 401, error: "Not authenticated" };
  }
  if (user.app_metadata?.is_admin !== true) {
    return { ok: false, status: 403, error: "Administrator access required" };
  }
  return { ok: true, user };
}
