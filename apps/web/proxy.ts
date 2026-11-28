import { NextResponse, type NextRequest } from "next/server";

import { SESSION_COOKIE } from "./lib/api/config";
import { sessionLooksLive } from "./lib/auth/session-cookie";

/**
 * An early, optimistic gate for private screens: no unexpired session
 * cookie means a redirect to sign in before any page renders. It does not
 * authorize anything; the API verifies the signed session on every call and
 * each page re-checks the viewer and role.
 */
export function proxy(request: NextRequest) {
  if (sessionLooksLive(request.cookies.get(SESSION_COOKIE)?.value)) return NextResponse.next();
  const { pathname, search } = request.nextUrl;
  const login = new URL("/login", request.url);
  login.searchParams.set("next", pathname + search);
  return NextResponse.redirect(login);
}

export const config = {
  matcher: ["/admin/:path*", "/portal/:path*", "/traces/:path*", "/partners/dashboard/:path*"],
};
