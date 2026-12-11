import { canAssumeRole, defaultActiveRole, normalizeRoles } from './roles.js';

const OBJECT_ID_REGEX = /^[a-fA-F0-9]{24}$/;

/**
 * Produce a fail-closed invalidated JWT payload with zero retained privileges.
 *
 * @param {Record<string, any> | null | undefined} token
 * @param {string} reason
 * @returns {Record<string, any>}
 */
export function invalidateJwtToken(token, reason) {
  return {
    ...(token || {}),
    id: null,
    email: null,
    roles: [],
    activeRole: null,
    role: null,
    sessionInvalidated: true,
    invalidationReason: reason,
  };
}

/**
 * Reconcile an existing JWT token against the live User store for both ordinary
 * session reads and `session.update()` triggers.
 *
 * Fail-closed guarantees:
 * - Missing or malformed `token.id` -> invalidated (`MISSING_USER_ID` / `INVALID_USER_ID`).
 * - User record absent (e.g., superseded pre-cutover `test._id`) -> invalidated
 *   (`USER_RECORD_NOT_FOUND_REAUTH_REQUIRED`).
 * - User store lookup error (DB down / query error) -> invalidated
 *   (`USER_STORE_LOOKUP_FAILED`), NEVER falls back to cached JWT claims.
 * - Live DB roles always supersede cached JWT roles; revoked roles are stripped
 *   immediately on both ordinary reads and `session.update()`.
 *
 * @param {Record<string, any>} token
 * @param {{
 *   findUserById: (id: string) => Promise<any>,
 *   trigger?: string,
 *   updateSession?: Record<string, any> | null,
 *   onLookupError?: (error: unknown) => void,
 * }} deps
 * @returns {Promise<Record<string, any>>}
 */
export async function reconcileJwtTokenWithUserStore(
  token,
  { findUserById, trigger, updateSession, onLookupError },
) {
  if (!token?.id) {
    return invalidateJwtToken(token, 'MISSING_USER_ID');
  }

  const userId = String(token.id).trim();
  if (!OBJECT_ID_REGEX.test(userId)) {
    return invalidateJwtToken(token, 'INVALID_USER_ID');
  }

  let dbUser;
  try {
    dbUser = await findUserById(userId);
  } catch (error) {
    if (typeof onLookupError === 'function') {
      onLookupError(error);
    }
    return invalidateJwtToken(token, 'USER_STORE_LOOKUP_FAILED');
  }

  if (!dbUser) {
    return invalidateJwtToken(token, 'USER_RECORD_NOT_FOUND_REAUTH_REQUIRED');
  }

  const email = typeof dbUser.email === 'string' ? dbUser.email.toLowerCase().trim() : token.email;
  const roles = normalizeRoles(email, dbUser.roles || [dbUser.role || 'user']);

  let nextActiveRole = canAssumeRole(email, roles, token.activeRole)
    ? token.activeRole
    : defaultActiveRole(email, roles);

  const nextToken = {
    ...token,
    id: String(dbUser._id),
    email,
    roles,
    activeRole: nextActiveRole,
    role: nextActiveRole,
    username: dbUser.username ?? token.username,
    ...(dbUser.profileImage ? { picture: dbUser.profileImage } : {}),
    sessionInvalidated: false,
    invalidationReason: null,
  };

  // Apply explicit session.update() mutations ONLY AFTER live user and role reconciliation.
  if (trigger === 'update' && updateSession && typeof updateSession === 'object') {
    if (updateSession.name !== undefined) nextToken.name = updateSession.name;
    if (updateSession.username !== undefined) nextToken.username = updateSession.username;
    if (updateSession.image !== undefined) nextToken.picture = updateSession.image;

    if (updateSession.activeRole !== undefined) {
      if (canAssumeRole(email, roles, updateSession.activeRole)) {
        nextActiveRole = updateSession.activeRole;
      } else {
        nextActiveRole = defaultActiveRole(email, roles);
      }
      nextToken.activeRole = nextActiveRole;
      nextToken.role = nextActiveRole;
    }
  }

  if (!canAssumeRole(email, roles, nextToken.activeRole)) {
    const fallbackRole = defaultActiveRole(email, roles);
    nextToken.activeRole = fallbackRole;
    nextToken.role = fallbackRole;
  }

  return nextToken;
}

/**
 * Project a validated JWT token onto the NextAuth session object.
 * Invalidated or lookup-failed tokens fail closed to `null` so protected routes
 * return 401 and clients redirect to `/login` for a fresh sign-in.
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
  if (roles.length === 0) {
    return null;
  }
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
