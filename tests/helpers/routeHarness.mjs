// Runs real route handlers under node:test with no network and no database.
// Next.js, @supabase/ssr, server-only and the service-role client are replaced
// by in-memory stand-ins driven by globalThis.__routeTest; app modules such as
// accountSuspension.ts and suspensionDecision.ts run unchanged. Extensionless
// relative imports between .ts files are resolved to their .ts file, and .ts
// files are compiled with Node's own TypeScript transform (type stripping
// alone rejects constructor parameter properties, used in app/lib/paypal.ts).
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { registerHooks, stripTypeScriptTypes } from "node:module";

const stubModule = (src) => `data:text/javascript,${encodeURIComponent(src)}`;

const STATE = "globalThis.__routeTest";

const STUBS = {
  "next/server": stubModule(`
    export class NextRequest {}
    export class NextResponse {
      static json(body, init = {}) { return { body, status: init.status ?? 200, headers: init.headers ?? {} }; }
    }`),
  "next/headers": stubModule(`export async function cookies() { return { getAll: () => [] }; }`),
  "@supabase/ssr": stubModule(`
    export function createServerClient() {
      return { auth: { getUser: async () => ({ data: { user: ${STATE}.user }, error: null }) } };
    }`),
  "server-only": stubModule(`export {};`),
  // Every query chain is recorded in calls; awaiting it returns state.result(op).
  supabaseAdmin: stubModule(`
    function chain(table) {
      const op = { table, steps: [] };
      ${STATE}.calls.push(op);
      const p = new Proxy({}, {
        get(_, key) {
          if (key === "then") return (ok, fail) => Promise.resolve().then(() => ${STATE}.result(op)).then(ok, fail);
          return (...args) => { op.steps.push([key, ...args]); return p; };
        },
      });
      return p;
    }
    export const supabaseAdmin = {
      from: (table) => chain(table),
      rpc: async (fn, args) => { ${STATE}.calls.push({ rpc: fn, args }); return ${STATE}.rpc(fn, args); },
    };`),
  rateLimit: stubModule(`
    export async function checkRateLimit(name) {
      ${STATE}.calls.push({ rateLimit: name });
      return { allowed: true, retryAfterSeconds: 0 };
    }`),
};

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (STUBS[specifier]) return { url: STUBS[specifier], shortCircuit: true };
    const base = specifier.split("/").pop();
    if (specifier.startsWith(".") && (base === "supabaseAdmin" || base === "rateLimit")) {
      return { url: STUBS[base], shortCircuit: true };
    }
    if (specifier.startsWith(".") && !/\.[a-z]+$/i.test(base) && context.parentURL?.endsWith(".ts")) {
      return nextResolve(`${specifier}.ts`, context);
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url.startsWith("file:") && url.endsWith(".ts")) {
      const source = stripTypeScriptTypes(readFileSync(fileURLToPath(url), "utf8"), { mode: "transform", sourceUrl: url });
      return { format: "module", source, shortCircuit: true };
    }
    return nextLoad(url, context);
  },
});

// Fresh state for one test. Unset handlers fail loudly so an unexpected call
// is a test failure, never a silent pass.
export function resetState(overrides = {}) {
  const unexpected = (what) => () => { throw new Error(`unexpected ${what}`); };
  globalThis.__routeTest = {
    user: null,
    calls: [],
    rpc: unexpected("rpc call"),
    result: unexpected("database query"),
    ...overrides,
  };
  return globalThis.__routeTest;
}

// Captures console.log / console.error while fn runs.
export async function captureLogs(fn) {
  const logs = [];
  const { log, error } = console;
  console.log = (...a) => logs.push(["log", a.map(String).join(" ")]);
  console.error = (...a) => logs.push(["error", a.map(String).join(" ")]);
  try {
    return { value: await fn(), logs };
  } finally {
    console.log = log;
    console.error = error;
  }
}
