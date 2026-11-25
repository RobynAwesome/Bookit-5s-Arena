import { NextResponse } from "next/server";
import { getToken } from "next-auth/jwt";
import {
  canAssumeRole,
  hasMinRole,
  isCourtBookingRestricted,
  isSuperAdmin,
  normalizeRoles,
} from "@/lib/roles";

const PROTECTED_ROUTE_RULES = [
  { prefix: "/admin/bookings", allowedRoles: ["admin", "security_guard"] },
  { prefix: "/admin", requiredRole: "admin" },
  { prefix: "/manager", requiredRole: "manager" },
  { prefix: "/tournament/manager", requiredRole: "manager" },
  { prefix: "/profile", requiredRole: "user" },
  { prefix: "/bookings", requiredRole: "user" },
  { prefix: "/my-courts", requiredRole: "user" },
  { prefix: "/rewards", requiredRole: "user" },
];

function matchesProtectedPrefix(pathname, prefix) {
  return pathname === prefix || pathname.startsWith(`${prefix}/`);
}

export async function middleware(request) {
  const { pathname } = request.nextUrl;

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

  if (!token) {
    const loginUrl = new URL("/login", request.url);
    loginUrl.searchParams.set("callbackUrl", `${pathname}${request.nextUrl.search}`);
    return NextResponse.redirect(loginUrl);
  }

  const roles = normalizeRoles(token.email, token.roles || [token.role || "user"]);
  const activeRole = token.activeRole || token.role || "user";

  if (rule.prefix === "/bookings" && isCourtBookingRestricted({ email: token.email, activeRole })) {
    return NextResponse.redirect(new URL("/book", request.url));
  }

  if (isSuperAdmin(token.email)) {
    return NextResponse.next();
  }

  if (rule.allowedRoles) {
    if (
      rule.allowedRoles.includes(activeRole) ||
      rule.allowedRoles.some((role) => canAssumeRole(token.email, roles, role))
    ) {
      return NextResponse.next();
    }
    return NextResponse.redirect(new URL("/", request.url));
  }

  if (rule.requiredRole === "user") {
    return NextResponse.next();
  }

  if (hasMinRole(activeRole, rule.requiredRole)) {
    return NextResponse.next();
  }

  if (canAssumeRole(token.email, roles, rule.requiredRole)) {
    return NextResponse.next();
  }

  return NextResponse.redirect(new URL("/", request.url));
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
