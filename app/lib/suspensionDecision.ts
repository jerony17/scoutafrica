// Pure decision for the server-side suspension check (no imports, so it can be
// unit-tested directly). See accountSuspension.ts.
//
// public.is_account_suspended comes from migration 057. Until 057 is applied the
// function does not exist and no account can be suspended, so "function not
// found" means "not suspended". Any other error is reported so the caller can
// refuse to start a payment rather than guess.

export type SuspensionCheck = { suspended: boolean } | { error: string };

// PostgREST "function not found in schema cache" / PostgreSQL undefined_function.
const MISSING_FUNCTION_CODES = ["PGRST202", "42883"];

export function interpretSuspensionResult(
  data: unknown,
  error: { code?: string; message?: string } | null
): SuspensionCheck {
  if (error) {
    if (error.code && MISSING_FUNCTION_CODES.includes(error.code)) return { suspended: false };
    return { error: error.message || "Suspension check failed" };
  }
  return { suspended: data === true };
}
