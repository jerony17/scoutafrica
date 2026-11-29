// Admin account management (migration 057, /api/admin/accounts, the
// /admin/players|clubs|scouts|agents pages and the admin sidebar).
// The behaviour of 057 itself was exercised on a throwaway local PostgreSQL;
// these checks keep the security-relevant structure from regressing.
// No network, no database.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";

const read = (p) => readFileSync(p, "utf8");
const migration = read("supabase/migrations/057_admin_account_management.sql");
const fn = (name) => {
  const start = migration.indexOf(`CREATE FUNCTION public.${name}(`);
  assert.ok(start >= 0, `missing function ${name}`);
  return migration.slice(start, migration.indexOf("$function$;", start));
};

test("server-only admin functions: EXECUTE revoked from PUBLIC/anon/authenticated, granted to service_role only", () => {
  for (const sig of [
    "admin_set_account_suspension(uuid, uuid, boolean, text)",
    "admin_account_deletion_impact(uuid)",
    "admin_delete_account(uuid, uuid, text, text, text)",
  ]) {
    const esc = sig.replace(/[()]/g, "\\$&");
    assert.match(migration, new RegExp(`REVOKE ALL ON FUNCTION public\\.${esc} FROM PUBLIC;`));
    assert.match(migration, new RegExp(`REVOKE ALL ON FUNCTION public\\.${esc} FROM anon, authenticated;`));
    assert.match(migration, new RegExp(`GRANT EXECUTE ON FUNCTION public\\.${esc} TO service_role;`));
    assert.doesNotMatch(migration, new RegExp(`GRANT EXECUTE ON FUNCTION public\\.${esc} TO (anon|authenticated)`));
  }
});

test("audit history is admin-readable only and append-only", () => {
  assert.match(migration, /REVOKE ALL ON public\.admin_actions FROM anon, authenticated;\s*GRANT SELECT ON public\.admin_actions TO authenticated;/);
  assert.match(migration, /CREATE TRIGGER admin_actions_append_only\s+BEFORE UPDATE OR DELETE ON public\.admin_actions/);
  assert.match(migration, /CREATE TRIGGER admin_actions_no_truncate\s+BEFORE TRUNCATE ON public\.admin_actions/);
  assert.doesNotMatch(migration, /target_user_id uuid[^,]*REFERENCES/, "audit rows must outlive deleted accounts");
});

test("suspended accounts are hidden by RESTRICTIVE rules on all four public profile tables", () => {
  for (const table of ["player", "club_profiles", "agent_profiles", "academy_profiles"]) {
    assert.match(
      migration,
      new RegExp(`CREATE POLICY "Suspended accounts are hidden"\\s+ON public\\.${table} AS RESTRICTIVE FOR SELECT\\s+TO anon, authenticated`)
    );
  }
  assert.match(fn("is_account_suspended"), /SECURITY DEFINER\s+SET search_path = ''/);
});

test("a suspended account's existing token is blocked on every public table and on storage", () => {
  const blocked = [...migration.matchAll(/CREATE POLICY "Suspended accounts are blocked"\n  ON (\S+) AS RESTRICTIVE FOR ALL\n  TO authenticated\n  USING \(\(SELECT NOT public\.is_account_suspended\(auth\.uid\(\)\)\)\)\n  WITH CHECK \(\(SELECT NOT public\.is_account_suspended\(auth\.uid\(\)\)\)\);/g)].map((m) => m[1]);
  assert.equal(blocked.length, 35, "34 public tables + storage.objects, each with the exact rule");
  assert.ok(blocked.includes("storage.objects"));
  // Every table that exists after 051-056 (Production inventory 2026-11-29) is covered.
  for (const t of ["player", "messages", "conversations", "notifications", "subscriptions", "payment_history", "contact_requests",
    "watchlist", "videos", "player_photos", "message_attachments", "verification_documents", "account_verifications",
    "player_verification_requests", "support_tickets", "club_profiles", "club_private_info", "agent_profiles", "academy_profiles"]) {
    assert.ok(blocked.includes(`public.${t}`), `public.${t} is not covered`);
  }
  assert.equal(new Set(blocked).size, 35, "no table listed twice");
  const rollback = read("supabase/rollbacks/057_rollback.sql");
  for (const t of blocked) {
    assert.ok(rollback.includes(`DROP POLICY IF EXISTS "Suspended accounts are blocked" ON ${t};`), `rollback does not drop the rule on ${t}`);
  }
});

test("suspension sets the Supabase Auth ban and undoes the database change if the ban fails", () => {
  const route = read("app/api/admin/accounts/[id]/route.ts");
  const rpc = route.indexOf('rpc("admin_set_account_suspension"');
  const ban = route.indexOf("auth.admin.updateUserById(id, {");
  const revert = route.indexOf("p_suspend: !suspend");
  assert.ok(rpc > 0 && rpc < ban && ban < revert, "order: database suspension, Auth ban, revert on failure");
  assert.match(route, /ban_duration: suspend \? BAN_DURATION : "none"/);
});

test("suspension and deletion guards live in the database", () => {
  const suspend = fn("admin_set_account_suspension");
  for (const guard of ["Only an administrator", "your own account", "Administrator accounts are protected", "A reason"]) {
    assert.ok(suspend.includes(guard), `suspension guard missing: ${guard}`);
  }
  const del = fn("admin_delete_account");
  for (const guard of ["Only an administrator", "your own account", "FOR UPDATE", "typed email does not match", "at least 10 characters", "Deletion refused", "changed since the impact preview"]) {
    assert.ok(del.includes(guard), `deletion guard missing: ${guard}`);
  }
  const impact = fn("admin_account_deletion_impact");
  for (const blocker of ["Administrator accounts are protected", "paid subscription", "reviewer of verification records"]) {
    assert.ok(impact.includes(blocker), `deletion blocker missing: ${blocker}`);
  }
});

test("deletion writes the audit record first and removes auth.users last, in one function", () => {
  const del = fn("admin_delete_account");
  const audit = del.indexOf("INSERT INTO public.admin_actions");
  const firstDelete = del.indexOf("DELETE FROM public.messages");
  const authDelete = del.indexOf("DELETE FROM auth.users");
  assert.ok(audit > 0 && audit < firstDelete && firstDelete < authDelete, "order: audit, dependent rows, auth.users");
  assert.match(del, /billing_snapshot/);
  assert.doesNotMatch(del, /DELETE FROM storage\./, "storage files are removed through the Storage API, not SQL");
});

const adminRoutes = ["app/api/admin/accounts/route.ts", "app/api/admin/accounts/[id]/route.ts"];

test("every admin API handler checks the admin session before doing anything else", () => {
  for (const file of adminRoutes) {
    const src = read(file);
    const handlers = [...src.matchAll(/export async function (GET|POST)\([^)]*\)[^{]*\{/g)];
    assert.ok(handlers.length > 0, `${file} has no handlers`);
    for (const h of handlers) {
      const body = src.slice(h.index + h[0].length);
      const firstStatement = body.trim().split("\n")[0];
      assert.match(firstStatement, /const admin = await requireAdmin\(\);/, `${file} ${h[1]} must start with requireAdmin()`);
    }
  }
  assert.match(read("app/lib/adminAuth.ts"), /user\.app_metadata\?\.is_admin !== true/);
});

test("client components never import server-only admin code", () => {
  const dir = "app/admin/components";
  for (const file of readdirSync(dir)) {
    const src = read(path.join(dir, file));
    assert.doesNotMatch(src, /supabaseAdmin|adminAccounts"|adminAuth/, `${file} imports server-only code`);
  }
});

test("sidebar: management pages are live and exist; unbuilt modules stay Coming Soon", () => {
  const admin = read("app/admin/page.tsx");
  const items = [...admin.matchAll(/\{ label: "([^"]+)",(?: icon: \w+,)? href: "([^"]+)"([^}]*)\}/g)].map(([, label, href, rest]) => ({
    label,
    href,
    soon: /comingSoon: true/.test(rest),
  }));
  for (const { label, href, soon } of items) {
    const page = path.join("app", href, "page.tsx");
    if (soon) assert.ok(!existsSync(page), `${label} is Coming Soon but ${page} exists`);
    else assert.ok(existsSync(page), `${label} links to ${href} but ${page} does not exist`);
  }
  for (const label of ["Players", "Clubs", "Scouts", "Agents", "Manage Players", "Manage Clubs"]) {
    assert.equal(items.find((i) => i.label === label)?.soon, false, `${label} should be live`);
  }
  for (const label of ["Revenue", "Analytics", "Platform Announcements", "Settings", "Create Announcement"]) {
    assert.equal(items.find((i) => i.label === label)?.soon, true, `${label} should stay Coming Soon`);
  }
});

// D3: the plain 056 rollback must refuse while migration 057 is applied.
test("D3: plain 056 rollback refuses while 057 is applied, before dropping anything", () => {
  const sql = read("supabase/rollbacks/056_rollback.sql");
  const guard = sql.indexOf("DO $guard$");
  assert.ok(guard > sql.indexOf("BEGIN;") && guard < sql.indexOf("DROP TABLE"), "guard runs inside the transaction, before the drops");
  for (const obj of ["to_regclass('public.account_suspensions')", "to_regclass('public.admin_actions')", "to_regprocedure('public.is_account_suspended(uuid)')",
    "to_regprocedure('public.admin_delete_account(uuid,uuid,text,text,text)')", "to_regprocedure('public.admin_account_deletion_impact(uuid)')"]) {
    assert.ok(sql.includes(obj), obj);
  }
  assert.match(sql, /RAISE EXCEPTION '056 rollback refused: migration 057 is still applied - roll back 057 first';/);
  // the signatures in the guard must match what 057 creates
  const m = read("supabase/migrations/057_admin_account_management.sql");
  assert.match(m, /CREATE FUNCTION public\.admin_delete_account\(p_actor_id uuid, p_target_id uuid, p_confirm_email text, p_reason text, p_expected_fingerprint text\)/);
  assert.match(m, /CREATE FUNCTION public\.admin_account_deletion_impact\(p_target_id uuid\)/);
  assert.match(m, /CREATE FUNCTION public\.is_account_suspended\(p_user_id uuid\)/);
});
