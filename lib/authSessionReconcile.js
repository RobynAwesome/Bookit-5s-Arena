import { canAssumeRole, defaultActiveRole, normalizeRoles } from './roles.js';

/**
 * Reconcile an existing JWT token against the active User store.
 * - Preserved `_id` records refresh roles/email/username/profileImage from live DB.
 * - Superseded or missing `_id` records (e.g., pre-cutover JWT carrying a colliding `test._id`)
 *   fail closed (`sessionInvalidated: true`) so the caller must sign in again and receive
 *   a fresh JWT bound to the surviving `bookit._id`.
 *
 * @param {Record<string, any>} token
 * @param {{ findUserById: (id: string) => Promise<any> }} deps
 * @returns {Promise<Record<string, any>>}
 */
export async function reconcileJwtTokenWithUserStore(token, { findUserById }) {
  if (!token?.id) {
    return {
      ...token,
      id: null,
      email: null,
      roles: [],
      activeRole: null,
      role: null,
      sessionInvalidated: true,
      invalidationReason: 'MISSING_USER_ID',
    };
  }

  const dbUser = await findUserById(String(token.id));
  if (!dbUser) {
    return {
      ...token,
      id: null,
      email: null,
      roles: [],
      activeRole: null,
      role: null,
      sessionInvalidated: true,
      invalidationReason: 'USER_RECORD_NOT_FOUND_REAUTH_REQUIRED',
    };
  }

  const email = typeof dbUser.email === 'string' ? dbUser.email.toLowerCase().trim() : token.email;
  const roles = normalizeRoles(email, dbUser.roles || [dbUser.role || 'user']);
  const activeRole = canAssumeRole(email, roles, token.activeRole)
    ? token.activeRole
    : defaultActiveRole(email, roles);

  return {
    ...token,
    id: String(dbUser._id),
    email,
    roles,
    activeRole,
    role: activeRole,
    username: dbUser.username ?? token.username,
    ...(dbUser.profileImage ? { picture: dbUser.profileImage } : {}),
    sessionInvalidated: false,
    invalidationReason: null,
  };
}

/**
 * Project a validated JWT token onto the NextAuth session object.
 * Invalidated tokens fail closed to `null` so protected routes return 401 and
 * clients redirect to `/login` for a fresh sign-in.
 *
 * @param {Record<string, any>} session
 * @param {Record<string, any> | null | undefined} token
 * @returns {Record<string, any> | null}
 */
export function projectSessionFromToken(session, token) {
  if (!token || token.sessionInvalidated || !token.id) {
    return null;
  }
  const roles = normalizeRoles(token.email, token.roles || [token.role || 'user']);
  const activeRole = canAssumeRole(token.email, roles, token.activeRole)
    ? token.activeRole
    : defaultActiveRole(token.email, roles);

  const nextUser = {
    ...(session?.user || {}),
    id: token.id,
    email: token.email ?? session?.user?.email,
    roles,
    activeRole,
    role: activeRole,
    username: token.username,
    ...(token.picture ? { image: token.picture } : {}),
  };

  return {
    ...(session || {}),
    user: nextUser,
  };
}
