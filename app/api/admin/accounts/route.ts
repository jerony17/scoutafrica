import { NextRequest, NextResponse } from "next/server";
import { requireAdmin } from "../../../lib/adminAuth";
import { listAccounts } from "../../../lib/adminAccounts";
import { MANAGED_ACCOUNT_TYPES, type ManagedAccountType } from "../../../lib/adminAccountTypes";

// GET /api/admin/accounts?type=player|club|scout|agent
// Admin-only list of accounts of one type (see app/lib/adminAccounts.ts).
export async function GET(request: NextRequest) {
  const admin = await requireAdmin();
  if (!admin.ok) {
    return NextResponse.json({ error: admin.error }, { status: admin.status });
  }

  const type = request.nextUrl.searchParams.get("type") as ManagedAccountType | null;
  if (!type || !MANAGED_ACCOUNT_TYPES.includes(type)) {
    return NextResponse.json({ error: "Invalid account type" }, { status: 400 });
  }

  try {
    return NextResponse.json(await listAccounts(type), { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    console.error("admin accounts: list failed:", error);
    return NextResponse.json({ error: "Could not load accounts" }, { status: 500 });
  }
}
