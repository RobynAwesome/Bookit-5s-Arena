import { defaultActiveRole } from "./roles.js";
import { resolveSafeLocalRedirect } from "./security/sanitize.js";

export const ROLE_REDIRECTS = {
  admin: "/admin/dashboard",
  manager: "/manager/dashboard",
  security_guard: "/admin/bookings",
  user: "/",
};

/**
 * Resolve the validated local destination for role-select navigation, falling back
 * to the role-specific dashboard if `nextCandidate` is missing or fails origin validation.
 * @param {{ nextCandidate: any, appOrigin: string, fallbackRole?: string }} params
 * @returns {string}
 */
export function getRoleDestination({ nextCandidate, appOrigin, fallbackRole = "user" }) {
  const fallback = ROLE_REDIRECTS[fallbackRole] || "/";
  return resolveSafeLocalRedirect(nextCandidate, appOrigin, fallback);
}

/**
 * Perform automatic post-login redirect when a user holds zero or one role.
 * Calls `router.replace` with the validated local destination.
 * @param {{ session: any, nextCandidate: any, appOrigin: string, router: { replace: Function } }} params
 * @returns {string | null}
 */
export function navigateForAutoRole({ session, nextCandidate, appOrigin, router }) {
  const roles = session?.user?.roles;
  if (!roles || roles.length <= 1) {
    const fallbackRole = defaultActiveRole(
      session?.user?.email,
      roles || [session?.user?.role || "user"],
    );
    const destination = getRoleDestination({
      nextCandidate,
      appOrigin,
      fallbackRole,
    });
    router.replace(destination);
    return destination;
  }
  return null;
}

/**
 * Update the active role and navigate using the same validated local destination resolver.
 * Calls `router.replace` with the validated local destination.
 * @param {{ role: string, update: Function, nextCandidate: any, appOrigin: string, router: { replace: Function } }} params
 * @returns {Promise<string>}
 */
export async function navigateForManualRole({ role, update, nextCandidate, appOrigin, router }) {
  await update({ activeRole: role });
  const destination = getRoleDestination({
    nextCandidate,
    appOrigin,
    fallbackRole: role,
  });
  router.replace(destination);
  return destination;
}
