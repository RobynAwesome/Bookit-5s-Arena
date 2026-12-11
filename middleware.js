import { NextResponse } from "next/server";
import { getToken } from "next-auth/jwt";
import {
  evaluateProtectedRouteAccess,
  matchesProtectedPrefix,
  PROTECTED_ROUTE_RULES,
} from "@/lib/middlewareAuth";

export async function middleware(request) {
  const { pathname, search } = request.nextUrl;

  // ── Security: Block x-middleware-subrequest header from external requests ──
  // Prevents CVE-2025-29927-style middleware bypass attacks
  if (request.headers.get("x-middleware-subrequest")) {
    return new NextResponse("Forbidden", { status: 403 });
  }

  const rule = PROTECTED_ROUTE_RULES.find(({ prefix }) =>
    matchesProtectedPrefix(pathname, prefix),
  );

  if (!rule) {
    return NextResponse.next();
  }

  const token = await getToken({
    req: request,
    secret: process.env.NEXTAUTH_SECRET,
  });

  const decision = evaluateProtectedRouteAccess({
    pathname,
    search,
    token,
  });

  if (decision.action === "next") {
    return NextResponse.next();
  }

  return NextResponse.redirect(new URL(decision.destination, request.url));
}

export const config = {
  matcher: [
    "/admin/:path*",
    "/manager/:path*",
    "/tournament/manager/:path*",
    "/profile/:path*",
    "/bookings/:path*",
    "/my-courts/:path*",
    "/rewards/:path*",
  ],
};
