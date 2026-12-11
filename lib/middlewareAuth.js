import {
  canAssumeRole,
  defaultActiveRole,
  hasMinRole,
  isCourtBookingRestricted,
  isSuperAdmin,
  normalizeRoles,
} from './roles.js';

export const PROTECTED_ROUTE_RULES = [
  { prefix: '/admin/bookings', allowedRoles: ['admin', 'security_guard'] },
  { prefix: '/admin', requiredRole: 'admin' },
  { prefix: '/manager', requiredRole: 'manager' },
  { prefix: '/tournament/manager', requiredRole: 'manager' },
  { prefix: '/profile', requiredRole: 'user' },
  { prefix: '/bookings', requiredRole: 'user' },
  { prefix: '/my-courts', requiredRole: 'user' },
  { prefix: '/rewards', requiredRole: 'user' },
];

export function matchesProtectedPrefix(pathname, prefix) {
  return pathname === prefix || pathname.startsWith(`${prefix}/`);
}

/**
 * Pure Edge-safe route authorization evaluator for `middleware.js`.
 *
 * Note: Next.js Edge middleware cannot query MongoDB directly; it enforces the
 * fail-closed cookie boundary (`sessionInvalidated`, missing `id`, empty `roles`,
 * and role-to-activeRole consistency) while every protected API route enforces
 * live DB user/role reconciliation via `getAuthSession()` before serving data
 * or accepting writes.
 *
 * @param {{ pathname: string, search?: string, token: Record<string, any> | null }} input
 * @returns {{ action: 'next' | 'redirect', destination?: string, reason?: string }}
 */
export function evaluateProtectedRouteAccess({ pathname, search = '', token }) {
  const rule = PROTECTED_ROUTE_RULES.find(({ prefix }) =>
    matchesProtectedPrefix(pathname, prefix),
  );

  if (!rule) {
    return { action: 'next', reason: 'PUBLIC_ROUTE' };
  }

  const loginDestination = `/login?callbackUrl=${encodeURIComponent(`${pathname}${search}`)}`;

  // Fail closed FIRST on missing, invalidated, or ID-less tokens (before isSuperAdmin).
  if (!token || token.sessionInvalidated || !token.id) {
    return {
      action: 'redirect',
      destination: loginDestination,
      reason: token?.invalidationReason || 'UNAUTHENTICATED_OR_INVALIDATED',
    };
  }

  const rawRoles = Array.isArray(token.roles)
    ? token.roles
    : [token.role].filter(Boolean);
  const roles = normalizeRoles(token.email, rawRoles, '');

  if (roles.length === 0) {
    return {
      action: 'redirect',
      destination: loginDestination,
      reason: 'NO_AUTHORIZED_ROLES',
    };
  }

  // Never trust a cached activeRole that is not authorized by `roles`.
  const activeRole = canAssumeRole(token.email, roles, token.activeRole)
    ? token.activeRole
    : defaultActiveRole(token.email, roles);

  if (
    rule.prefix === '/bookings' &&
    isCourtBookingRestricted({ email: token.email, activeRole })
  ) {
    return { action: 'redirect', destination: '/book', reason: 'MANAGER_BOOKING_RESTRICTED' };
  }

  if (isSuperAdmin(token.email)) {
    return { action: 'next', reason: 'SUPER_ADMIN_ALLOWED' };
  }

  if (rule.allowedRoles) {
    if (
      rule.allowedRoles.includes(activeRole) ||
      rule.allowedRoles.some((role) => canAssumeRole(token.email, roles, role))
    ) {
      return { action: 'next', reason: 'ALLOWED_ROLE_MATCH' };
    }
    return { action: 'redirect', destination: '/', reason: 'MISSING_OPERATOR_ROLE' };
  }

  if (rule.requiredRole === 'user') {
    return { action: 'next', reason: 'AUTHENTICATED_USER_ALLOWED' };
  }

  if (hasMinRole(activeRole, rule.requiredRole) || canAssumeRole(token.email, roles, rule.requiredRole)) {
    return { action: 'next', reason: 'REQUIRED_ROLE_MATCH' };
  }

  return { action: 'redirect', destination: '/', reason: 'INSUFFICIENT_ROLE' };
}
