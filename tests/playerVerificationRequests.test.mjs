// Migration 056 (player verification requests) and the admin-first routing.
// Players may only create a pending, unreviewed request for their own,
// not yet verified profile; only admins decide; approval sets
// player.verified through the reviewing admin's own rights (054 applies).
// No network, no database.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const migration = readFileSync("supabase/migrations/056_player_verification_requests.sql", "utf8");
const policy = (name) => {
  const start = migration.indexOf(`CREATE POLICY "${name}"`);
  assert.ok(start >= 0, `missing policy: ${name}`);
  return migration.slice(start, migration.indexOf(";", start));
};

test("at most one pending request per player", () => {
  assert.match(
    migration,
    /CREATE UNIQUE INDEX player_verification_requests_one_pending\s+ON public\.player_verification_requests \(player_id\) WHERE status = 'pending';/
  );
});

test("status is limited to pending, approved and rejected", () => {
  assert.match(migration, /CHECK \(status IN \('pending', 'approved', 'rejected'\)\)/);
});

test("players can insert only a pending, unreviewed request for their own unverified profile", () => {
  const insert = policy("Players can request verification of their own profile");
  for (const check of [
    "FOR INSERT",
    "user_id = (SELECT auth.uid())",
    "status = 'pending'",
    "reviewed_at IS NULL",
    "reviewed_by IS NULL",
    "rejection_reason IS NULL",
    "p.user_id = (SELECT auth.uid())",
    "NOT coalesce(p.verified, false)",
  ]) {
    assert.ok(insert.includes(check), `insert policy missing: ${check}`);
  }
});

test("only admins have an UPDATE policy, and there is no DELETE policy", () => {
  const updates = migration.match(/FOR UPDATE/g) ?? [];
  assert.equal(updates.length, 1);
  assert.match(policy("Admins can review player verification requests"), /'is_admin'\)::boolean\) = true\)\s+WITH CHECK/);
  assert.doesNotMatch(migration, /FOR DELETE/);
});

test("anon has no access and authenticated gets only the needed columns", () => {
  assert.match(migration, /REVOKE ALL ON public\.player_verification_requests FROM anon, authenticated;/);
  assert.match(migration, /GRANT SELECT, INSERT \(player_id, user_id\) ON public\.player_verification_requests TO authenticated;/);
  assert.match(migration, /GRANT UPDATE \(status, rejection_reason\) ON public\.player_verification_requests TO authenticated;/);
  assert.doesNotMatch(migration, /TO anon/);
});

test("the decision trigger allows only pending -> approved/rejected and verifies as the invoking admin", () => {
  const fn = migration.slice(migration.indexOf("CREATE FUNCTION public.apply_player_verification_decision()"));
  assert.doesNotMatch(fn.slice(0, fn.indexOf("$function$;")), /SECURITY DEFINER/);
  assert.match(fn, /IF OLD\.status <> 'pending' OR NEW\.status NOT IN \('approved', 'rejected'\) THEN/);
  assert.match(fn, /NEW\.reviewed_by := \(SELECT auth\.uid\(\)\);/);
  assert.match(fn, /UPDATE public\.player SET verified = true\s+WHERE id = NEW\.player_id/);
  assert.match(migration, /BEFORE UPDATE OF status ON public\.player_verification_requests/);
});

test("sign-in and the player dashboard send admins to /admin before account_type", () => {
  const home = readFileSync("app/lib/accountHome.ts", "utf8");
  assert.ok(
    home.indexOf('if (user.app_metadata?.is_admin === true) return "/admin";') <
      home.indexOf("DASHBOARD_BY_ACCOUNT_TYPE[user.user_metadata?.account_type]"),
    "admin check must come first"
  );
  assert.match(readFileSync("app/signin/page.tsx", "utf8"), /const home = getAccountHome\(data\.user\);/);
  const proxy = readFileSync("proxy.ts", "utf8");
  assert.ok(
    proxy.indexOf('matches(path, PLAYER_ROUTES) && user.app_metadata?.is_admin === true') <
      proxy.indexOf('matches(path, PLAYER_ROUTES) && accountType !== "player"')
  );
});
