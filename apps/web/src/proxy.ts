import { getSessionCookie } from "better-auth/cookies";
import { NextResponse, type NextRequest } from "next/server";

/**
 * Optimistic redirect for signed-out visitors (cookie presence only). Real authorization happens
 * in the API on every request; this just avoids flashing a dashboard shell at signed-out users.
 */
export function proxy(request: NextRequest) {
  if (!getSessionCookie(request)) {
    return NextResponse.redirect(new URL("/sign-in", request.url));
  }
  return NextResponse.next();
}

export const config = {
  matcher: [
    "/dashboard/:path*",
    "/inbox/:path*",
    "/leads/:path*",
    "/settings/:path*",
    "/admin/:path*",
    "/onboarding/:path*",
    "/select-org",
  ],
};
