import "server-only";
import { supabaseAdmin } from "./supabaseAdmin";
import { interpretSuspensionResult, type SuspensionCheck } from "./suspensionDecision";

// Server-side suspension check for routes that act with the service role, which
// bypasses the database rules that block suspended accounts (migration 057).
// Used by the routes that START a paid subscription; deliberately not used by
// cancellation, so a suspended user can still stop their billing.
export async function checkAccountSuspended(userId: string): Promise<SuspensionCheck> {
  const { data, error } = await supabaseAdmin.rpc("is_account_suspended", { p_user_id: userId });
  const result = interpretSuspensionResult(data, error);
  if ("error" in result) console.error("account suspension check failed:", error);
  return result;
}
