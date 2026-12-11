import { resolveSafeLocalRedirect } from "./security/sanitize.js";

export const DEFAULT_LOGIN_REDIRECT = "/role-select";

function isBlockedAuthRoute(destination) {
  const [pathname = ""] = String(destination || "").split(/[?#]/, 1);
  let normalizedPath;
  try {
    normalizedPath = decodeURIComponent(pathname).replace(/\/+/g, "/").toLowerCase();
  } catch {
    return true;
  }

  return (
    normalizedPath === "/login" ||
    normalizedPath.startsWith("/login/") ||
    normalizedPath === "/api/auth" ||
    normalizedPath.startsWith("/api/auth/")
  );
}

/**
 * Resolve a validated local post-login destination against `appOrigin`,
 * rejecting external, ambiguous, and self-referential auth-loop routes back to `fallback`.
 *
 * @param {{ callbackCandidate: any, appOrigin: string, fallback?: string }} params
 * @returns {string}
 */
export function getLoginDestination({
  callbackCandidate,
  appOrigin,
  fallback = DEFAULT_LOGIN_REDIRECT,
}) {
  const candidateFallback = resolveSafeLocalRedirect(fallback, appOrigin, DEFAULT_LOGIN_REDIRECT);
  const safeFallback = isBlockedAuthRoute(candidateFallback)
    ? DEFAULT_LOGIN_REDIRECT
    : candidateFallback;

  const resolved = resolveSafeLocalRedirect(callbackCandidate, appOrigin, safeFallback);
  if (isBlockedAuthRoute(resolved)) {
    return safeFallback;
  }

  return resolved;
}

/**
 * Redirect an already-authenticated visitor away from /login via `router.replace`.
 *
 * @param {{ callbackCandidate: any, appOrigin: string, router: { replace: Function }, fallback?: string }} params
 * @returns {string}
 */
export function navigateAuthenticatedLogin({
  callbackCandidate,
  appOrigin,
  router,
  fallback = DEFAULT_LOGIN_REDIRECT,
}) {
  const destination = getLoginDestination({ callbackCandidate, appOrigin, fallback });
  router.replace(destination);
  return destination;
}

/**
 * Complete navigation after a successful credentials sign-in or registration flow.
 *
 * @param {{ callbackCandidate: any, appOrigin: string, router: { push: Function, refresh?: Function }, fallback?: string }} params
 * @returns {string}
 */
export function navigateAfterCredentialsAuth({
  callbackCandidate,
  appOrigin,
  router,
  fallback = DEFAULT_LOGIN_REDIRECT,
}) {
  const destination = getLoginDestination({ callbackCandidate, appOrigin, fallback });
  router.push(destination);
  router.refresh?.();
  return destination;
}

/**
 * Trigger Google OAuth sign-in with a validated local `callbackUrl`.
 *
 * @param {{ callbackCandidate: any, appOrigin: string, signIn: Function, fallback?: string }} params
 * @returns {Promise<string>}
 */
export async function startGoogleLogin({
  callbackCandidate,
  appOrigin,
  signIn,
  fallback = DEFAULT_LOGIN_REDIRECT,
}) {
  const destination = getLoginDestination({ callbackCandidate, appOrigin, fallback });
  await signIn("google", { callbackUrl: destination });
  return destination;
}
