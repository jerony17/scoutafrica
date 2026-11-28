import { createServerClient } from "@supabase/ssr";
import { NextResponse, type NextRequest } from "next/server";

// Sprint 1A - Security Foundation
//
// NOTE: Next.js 16 renamed the "middleware" file/function convention to "proxy".
// A file named middleware.ts with an exported `middleware` function is silently
// NOT picked up in Next 16 - no build error, it just never runs. This file was
// previously middleware.ts/middleware() and that naming is why the route guards
// below were not actually executing (see Sprint 1A follow-up investigation).
// Must remain named proxy.ts at the project root, exporting a function named `proxy`.
//
// VERSION NOTE: this project is on @supabase/ssr@0.12.3 (upgraded from 0.5.2,
// which had documented broken generic type resolution when paired with newer
// @supabase/supabase-js versions - that's what caused the earlier implicit-any
// build errors, not a problem with the getAll/setAll approach itself).
//
// setAll(cookiesToSet, headers) matches Supabase's official current cookie API
// exactly, including the second `headers` argument (cache-control headers
// generated during token refreshes, copied onto the response below so CDNs
// don't cache auth responses incorrectly). cookiesToSet and headers are left
// untyped here deliberately, matching Supabase's own official reference
// implementation for Next.js 16 - 0.12.3's generics resolve correctly, so
// TypeScript infers both parameters' types directly from createServerClient's
// real signature with no manual annotation needed and no `any` involved.
//
// IMPORTANT: user_metadata.account_type is set/editable by the signed-in user via the
// client SDK. It is used below ONLY to redirect a signed-in player/scout/club away from
// a dashboard that clearly isn't theirs (a UX nicety), never as the actual security
// boundary. The real authorization for all data access lives in Supabase RLS policies
// (see migrations 001-006), which check auth.uid() against real ownership columns.
//
// app_metadata, by contrast, can only be written by a service-role/server context, never
// by the client - so it IS safe to use as a real security boundary. is_admin is stored
// there for that reason.

const PLAYER_ROUTES = ["/player-dashboard"];
const SCOUT_ROUTES = ["/scout-dashboard"];
const CLUB_ROUTES = ["/club-dashboard"];
const AGENT_ROUTES = ["/agent-dashboard"]; 
const ACADEMY_ROUTES = ["/academy-dashboard"];
const ADMIN_ROUTES = ["/admin"];

function matches(path: string, routes: string[]) {
  return routes.some((route) => path === route || path.startsWith(`${route}/`));
}

export async function proxy(request: NextRequest) {
  let response = NextResponse.next({ request });

  const supabase = createServerClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
    {
      cookies: {
        getAll() {
          return request.cookies.getAll();
        },
        setAll(cookiesToSet, headers) {
          cookiesToSet.forEach(({ name, value }) => {
            request.cookies.set(name, value);
          });
          response = NextResponse.next({ request });
          cookiesToSet.forEach(({ name, value, options }) => {
            response.cookies.set(name, value, options);
          });
          Object.entries(headers).forEach(([key, value]) => {
            response.headers.set(key, value);
          });
        },
      },
    }
  );

  const path = request.nextUrl.pathname;

  const isProtected =
    matches(path, PLAYER_ROUTES) ||
    matches(path, SCOUT_ROUTES) ||
    matches(path, CLUB_ROUTES) ||
    matches(path, AGENT_ROUTES) || 
    matches(path, ACADEMY_ROUTES) ||
    matches(path, ADMIN_ROUTES);

  if (!isProtected) {
    return response;
  }

  // getUser() (not getSession()) revalidates the token against Supabase Auth rather
  // than trusting a locally-stored/cookie value as-is.
  const {
    data: { user },
  } = await supabase.auth.getUser();

  if (!user) {
    const signInUrl = new URL("/signin", request.url);
    signInUrl.searchParams.set("redirectTo", path);
    return NextResponse.redirect(signInUrl);
  }

  if (matches(path, ADMIN_ROUTES)) {
    const isAdmin = user.app_metadata?.is_admin === true;
    if (!isAdmin) {
      return NextResponse.redirect(new URL("/", request.url));
    }
    return response;
  }

  const accountType = user.user_metadata?.account_type;

  // An admin account may still carry account_type "player" (old test
  // profile); admins belong on /admin, never on the player dashboard.
  if (matches(path, PLAYER_ROUTES) && user.app_metadata?.is_admin === true) {
    return NextResponse.redirect(new URL("/admin", request.url));
  }

  if (matches(path, PLAYER_ROUTES) && accountType !== "player") {
    return NextResponse.redirect(new URL("/", request.url));
  }
  if (matches(path, SCOUT_ROUTES) && accountType !== "scout") {
    return NextResponse.redirect(new URL("/", request.url));
  }
  if (matches(path, CLUB_ROUTES) && accountType !== "club") {
    return NextResponse.redirect(new URL("/", request.url));
  }
  if (matches(path, AGENT_ROUTES) && accountType !== "agent") {
    return NextResponse.redirect(new URL("/", request.url));
  }

  if (matches(path, ACADEMY_ROUTES) && accountType !== "academy") {
  return NextResponse.redirect(new URL("/", request.url));
}

  return response;
}

export const config = {
  matcher: [
    "/admin/:path*",
    "/player-dashboard/:path*",
    "/scout-dashboard/:path*",
    "/club-dashboard/:path*",
    "/agent-dashboard/:path*", 
    "/academy-dashboard/:path*",
  ],
};
