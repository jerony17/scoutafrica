# Known issue: Scout, Club and Academy sign-ups don't create a verification record

Status: open - documented only, not fixed (2026-12-07).

## What happens

`app/signup/page.tsx`, after `supabase.auth.signUp()`, tries to insert a row into
`public.account_verifications` for `scout`, `club` and `academy` accounts. This row
is what the Admin Control Center's verification queue reads.

Email confirmation is required, so `signUp()` returns **no session**. The insert is
made from the browser without a session, and the table's row-level security policy

```
"Users can create their own pending verification"  (INSERT)
WITH CHECK ((SELECT auth.uid()) = user_id AND status = 'pending')
```

rejects it (`auth.uid()` is null). The page only logs the error to the browser
console, so neither the user nor an admin sees it.

## Evidence (Production, read-only, 2026-12-07)

| Account type | Accounts | With a verification record |
|---|---|---|
| club | 2 | 0 |
| scout | 1 | 0 |
| agent | 1 | 1 (created elsewhere, not at sign-up) |
| academy | 0 | - |

## Impact

New Scouts, Clubs and Academies don't appear in the verification queue after
registering, unless a record is created some other way later.

## Possible fixes (for a separate decision)

1. Create the record server-side when the account is confirmed (e.g. a database
   trigger on `auth.users` when `email_confirmed_at` is set, reading
   `raw_user_meta_data.account_type`), or
2. create it on first sign-in / first dashboard visit (the user then has a session,
   so the existing RLS policy allows it), or
3. a server route using the service role, called after sign-up.

Any fix should be idempotent (one record per user) and should backfill the existing
club/scout accounts listed above after review.
