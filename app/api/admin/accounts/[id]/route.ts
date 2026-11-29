import { NextRequest, NextResponse } from "next/server";
import { requireAdmin } from "../../../../lib/adminAuth";
import { getAccountDetail } from "../../../../lib/adminAccounts";
import { supabaseAdmin } from "../../../../lib/supabaseAdmin";
import { checkRateLimit } from "../../../../lib/rateLimit";
import { adminCancelSubscription, getProviderSubscriptionStatus } from "../../../../lib/adminSubscriptionCancel";
import type { DeletionImpact, DeletionResult } from "../../../../lib/adminAccountTypes";

// Admin-only account detail and actions. Every decision that matters
// (admin-only, not yourself, admins protected, typed email, active paid
// subscription, impact unchanged since the preview) is enforced again inside
// the database functions from migration 057; this route only adds the
// session check, input validation, the Supabase Auth ban and storage cleanup.

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// Supabase Auth ban that lasts until an admin reactivates the account.
const BAN_DURATION = "876000h";

type RouteParams = { params: Promise<{ id: string }> };

// Database errors from the 057 functions carry user-safe messages.
function dbError(error: { code?: string; message?: string }) {
  const status =
    error.code === "42501" ? 403 :
    error.code === "P0002" ? 404 :
    error.code === "23514" ? 400 :
    error.code === "23505" || error.code === "40001" ? 409 :
    500;
  if (status === 500) {
    console.error("admin accounts: database error:", error);
    return NextResponse.json({ error: "The action could not be completed" }, { status });
  }
  return NextResponse.json({ error: error.message }, { status });
}

export async function GET(request: NextRequest, { params }: RouteParams) {
  const admin = await requireAdmin();
  if (!admin.ok) return NextResponse.json({ error: admin.error }, { status: admin.status });

  const { id } = await params;
  if (!UUID.test(id)) return NextResponse.json({ error: "Invalid account id" }, { status: 400 });

  if (request.nextUrl.searchParams.get("subscription") === "1") {
    return NextResponse.json(await getProviderSubscriptionStatus(id), { headers: { "Cache-Control": "no-store" } });
  }

  if (request.nextUrl.searchParams.get("impact") === "1") {
    const { data, error } = await supabaseAdmin.rpc("admin_account_deletion_impact", { p_target_id: id });
    if (error) return dbError(error);
    return NextResponse.json(data as DeletionImpact, { headers: { "Cache-Control": "no-store" } });
  }

  const detail = await getAccountDetail(id);
  if (!detail || detail.isAdmin) return NextResponse.json({ error: "Account not found" }, { status: 404 });
  return NextResponse.json(detail, { headers: { "Cache-Control": "no-store" } });
}

export async function POST(request: NextRequest, { params }: RouteParams) {
  const admin = await requireAdmin();
  if (!admin.ok) return NextResponse.json({ error: admin.error }, { status: admin.status });

  const { id } = await params;
  if (!UUID.test(id)) return NextResponse.json({ error: "Invalid account id" }, { status: 400 });

  const rateLimit = await checkRateLimit("admin_account_action", admin.user.id, 60, 20);
  if (!rateLimit.allowed) {
    return NextResponse.json(
      { error: "Too many requests. Please try again later." },
      { status: 429, headers: { "Retry-After": String(rateLimit.retryAfterSeconds) } }
    );
  }

  let body: { action?: string; reason?: string; confirmEmail?: string; fingerprint?: string; confirm?: boolean };
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Invalid request" }, { status: 400 });
  }
  const reason = typeof body.reason === "string" ? body.reason.trim() : "";

  if (body.action === "suspend" || body.action === "reactivate") {
    const suspend = body.action === "suspend";
    const { error } = await supabaseAdmin.rpc("admin_set_account_suspension", {
      p_actor_id: admin.user.id,
      p_target_id: id,
      p_suspend: suspend,
      p_reason: reason,
    });
    if (error) return dbError(error);

    // Sign-in block. If Supabase Auth refuses, undo the database change so
    // "suspended" never means "hidden but can still sign in" (or the reverse).
    const { error: banError } = await supabaseAdmin.auth.admin.updateUserById(id, {
      ban_duration: suspend ? BAN_DURATION : "none",
    });
    if (banError) {
      console.error("admin accounts: auth ban update failed:", banError);
      const { error: revertError } = await supabaseAdmin.rpc("admin_set_account_suspension", {
        p_actor_id: admin.user.id,
        p_target_id: id,
        p_suspend: !suspend,
        p_reason: "Automatic revert: the sign-in block could not be updated",
      });
      if (revertError) console.error("admin accounts: revert failed:", revertError);
      return NextResponse.json({ error: "Supabase Auth could not update the sign-in block; nothing was changed" }, { status: 502 });
    }
    return NextResponse.json({ ok: true });
  }

  if (body.action === "delete") {
    const { data, error } = await supabaseAdmin.rpc("admin_delete_account", {
      p_actor_id: admin.user.id,
      p_target_id: id,
      p_confirm_email: typeof body.confirmEmail === "string" ? body.confirmEmail : "",
      p_reason: reason,
      p_expected_fingerprint: typeof body.fingerprint === "string" ? body.fingerprint : "",
    });
    if (error) return dbError(error);

    const result = data as { audit_id: number; target_email: string | null; storage_objects: { bucket: string; name: string }[] };

    // The database part is committed. Storage files can only be removed through
    // the Storage API; failures leave orphaned files, never inconsistent rows.
    const byBucket = new Map<string, string[]>();
    for (const o of result.storage_objects ?? []) {
      byBucket.set(o.bucket, [...(byBucket.get(o.bucket) ?? []), o.name]);
    }
    let removed = 0;
    const failed: { bucket: string; names: string[]; error: string }[] = [];
    for (const [bucket, names] of byBucket) {
      for (let i = 0; i < names.length; i += 100) {
        const chunk = names.slice(i, i + 100);
        const { data: gone, error: removeError } = await supabaseAdmin.storage.from(bucket).remove(chunk);
        if (removeError) failed.push({ bucket, names: chunk, error: removeError.message });
        else removed += gone?.length ?? 0;
      }
    }
    const failedCount = failed.reduce((n, f) => n + f.names.length, 0);
    const { error: auditError } = await supabaseAdmin.from("admin_actions").insert({
      actor_id: admin.user.id,
      actor_email: admin.user.email ?? null,
      target_user_id: id,
      target_email: result.target_email,
      action: "storage_cleanup",
      reason: `Storage cleanup after account deletion (audit #${result.audit_id})`,
      details: { removed, failed },
    });
    if (auditError) console.error("admin accounts: storage audit insert failed:", auditError);

    const response: DeletionResult = { auditId: result.audit_id, storage: { removed, failed: failedCount } };
    return NextResponse.json(response);
  }

  if (body.action === "cancel_subscription") {
    // Explicit confirmation from the panel; never triggered by suspension or deletion.
    if (body.confirm !== true) {
      return NextResponse.json({ error: "Confirmation required" }, { status: 400 });
    }
    const outcome = await adminCancelSubscription(admin.user, id, body.reason);
    return NextResponse.json(outcome.body, { status: outcome.httpStatus });
  }

  return NextResponse.json({ error: "Unknown action" }, { status: 400 });
}
