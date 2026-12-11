import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_LOGIN_REDIRECT,
  getLoginDestination,
  navigateAfterCredentialsAuth,
  navigateAuthenticatedLogin,
  startGoogleLogin,
} from "../../lib/loginRedirect.js";

const APP_ORIGIN = "https://fivesarena.com";
const WORKTREE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

const VALID_CASES = [
  {
    name: "relative route with query string and fragment",
    input: "/bookings?court=2&slot=18:00#confirm",
    expected: "/bookings?court=2&slot=18:00#confirm",
  },
  {
    name: "same-origin absolute URL with query string and fragment",
    input: "https://fivesarena.com/fixtures?league=pl&tab=upcoming#court-2",
    expected: "/fixtures?league=pl&tab=upcoming#court-2",
  },
  {
    name: "outer whitespace around valid local route",
    input: " /events?type=5v5#register ",
    expected: "/events?type=5v5#register",
  },
  {
    name: "root route",
    input: "/",
    expected: "/",
  },
];

const REJECTED_CASES = [
  null,
  undefined,
  "",
  "   ",
  "not-a-route",
  "https://evil.com/phish?x=1#y",
  "https://fivesarena.com.evil.com/admin",
  "https://user:pass@fivesarena.com/admin",
  "https://fivesarena.com@evil.com/admin",
  "https://fivesarena.com//evil.com",
  "http://fivesarena.com/bookings",
  "https://fivesarena.com:8443/bookings",
  "//evil.com/phish",
  "///evil.com/phish",
  "  //evil.com",
  "\u00a0//evil.com",
  "/\\evil.com",
  "\\/evil.com",
  "\\evil.com",
  "/%5cevil.com",
  "/%5Cevil.com",
  "https://fivesarena.com/\\evil.com",
  "/%2f/evil.com",
  "/%2fevil.com",
  "/foo/..//evil.com",
  "/%E0%A4%A",
  "javascript:alert(1)",
  "http:evil.com",
  "/admin\t",
  "\n/admin",
  "/admin\r\n",
  "/admin\x00",
  "/%09/admin",
  "/admin%0a",
  "/login",
  "/login/",
  "/LOGIN",
  "/login#frag",
  "/login?callbackUrl=%2Flogin",
  "/%6cogin",
  "/l%6fgin?x=1",
  "/login/reset",
  "/api/auth",
  "/api/auth/",
  "/api/auth/signout",
  "/api/%61uth/signout",
  "/api//auth/signout",
  "/API/AUTH/SIGNOUT",
  "/api/auth/signin/google",
];

function createSpyRouter({ includeRefresh = true } = {}) {
  const calls = { replace: [], push: [], refreshCount: 0 };
  return {
    calls,
    router: {
      replace: (dest) => calls.replace.push(dest),
      push: (dest) => calls.push.push(dest),
      ...(includeRefresh
        ? {
            refresh: () => {
              calls.refreshCount += 1;
            },
          }
        : {}),
    },
  };
}

test("login callbackUrl preserves valid local destinations across all four auth navigation paths", async () => {
  for (const { name, input, expected } of VALID_CASES) {
    assert.equal(
      getLoginDestination({ callbackCandidate: input, appOrigin: APP_ORIGIN }),
      expected,
      `getLoginDestination failed for ${name}`,
    );

    // Path 1: already-signed-in redirect (router.replace)
    const authSpy = createSpyRouter();
    const authDest = navigateAuthenticatedLogin({
      callbackCandidate: input,
      appOrigin: APP_ORIGIN,
      router: authSpy.router,
    });
    assert.equal(authDest, expected);
    assert.deepEqual(authSpy.calls.replace, [expected], `Path 1 replace arg for ${name}`);
    assert.deepEqual(authSpy.calls.push, []);
    assert.equal(authSpy.calls.refreshCount, 0);

    // Path 2: post-credentials login redirect (router.push + router.refresh)
    const loginSpy = createSpyRouter();
    const loginDest = navigateAfterCredentialsAuth({
      callbackCandidate: input,
      appOrigin: APP_ORIGIN,
      router: loginSpy.router,
    });
    assert.equal(loginDest, expected);
    assert.deepEqual(loginSpy.calls.push, [expected], `Path 2 push arg for ${name}`);
    assert.equal(loginSpy.calls.refreshCount, 1);
    assert.deepEqual(loginSpy.calls.replace, []);

    // Path 3: post-registration redirect (router.push + optional router.refresh)
    const registerSpy = createSpyRouter({ includeRefresh: false });
    const registerDest = navigateAfterCredentialsAuth({
      callbackCandidate: input,
      appOrigin: APP_ORIGIN,
      router: registerSpy.router,
    });
    assert.equal(registerDest, expected);
    assert.deepEqual(registerSpy.calls.push, [expected], `Path 3 push arg for ${name}`);
    assert.equal(registerSpy.calls.refreshCount, 0);
    assert.deepEqual(registerSpy.calls.replace, []);

    // Path 4: Google OAuth signIn(..., { callbackUrl })
    const googleCalls = [];
    const googleDest = await startGoogleLogin({
      callbackCandidate: input,
      appOrigin: APP_ORIGIN,
      signIn: async (provider, options) => {
        googleCalls.push([provider, options]);
      },
    });
    assert.equal(googleDest, expected);
    assert.deepEqual(
      googleCalls,
      [["google", { callbackUrl: expected }]],
      `Path 4 signIn arg for ${name}`,
    );
  }
});

test("login callbackUrl consistently falls back to /role-select on rejected inputs across all four paths", async () => {
  for (const candidate of REJECTED_CASES) {
    const label = JSON.stringify(candidate);
    assert.equal(
      getLoginDestination({ callbackCandidate: candidate, appOrigin: APP_ORIGIN }),
      DEFAULT_LOGIN_REDIRECT,
      `Expected /role-select for ${label}`,
    );

    // Path 1: already-signed-in redirect
    const authSpy = createSpyRouter();
    navigateAuthenticatedLogin({
      callbackCandidate: candidate,
      appOrigin: APP_ORIGIN,
      router: authSpy.router,
    });
    assert.deepEqual(authSpy.calls.replace, ["/role-select"], `Path 1 fallback for ${label}`);

    // Path 2: credentials sign-in
    const loginSpy = createSpyRouter();
    navigateAfterCredentialsAuth({
      callbackCandidate: candidate,
      appOrigin: APP_ORIGIN,
      router: loginSpy.router,
    });
    assert.deepEqual(loginSpy.calls.push, ["/role-select"], `Path 2 fallback for ${label}`);
    assert.equal(loginSpy.calls.refreshCount, 1);

    // Path 3: registration sign-in
    const registerSpy = createSpyRouter();
    navigateAfterCredentialsAuth({
      callbackCandidate: candidate,
      appOrigin: APP_ORIGIN,
      router: registerSpy.router,
    });
    assert.deepEqual(registerSpy.calls.push, ["/role-select"], `Path 3 fallback for ${label}`);
    assert.equal(registerSpy.calls.refreshCount, 1);

    // Path 4: Google signIn
    const googleCalls = [];
    await startGoogleLogin({
      callbackCandidate: candidate,
      appOrigin: APP_ORIGIN,
      signIn: async (provider, options) => {
        googleCalls.push([provider, options]);
      },
    });
    assert.deepEqual(
      googleCalls,
      [["google", { callbackUrl: "/role-select" }]],
      `Path 4 fallback for ${label}`,
    );
  }
});

test("login callbackUrl fails closed on unsafe appOrigin and clamps blocked custom fallbacks", async () => {
  for (const badOrigin of ["", "null", "javascript:alert(1)"]) {
    const spy = createSpyRouter();
    const dest = navigateAuthenticatedLogin({
      callbackCandidate: "/bookings?court=1#slot",
      appOrigin: badOrigin,
      router: spy.router,
    });
    assert.equal(dest, "/role-select");
    assert.deepEqual(spy.calls.replace, ["/role-select"]);

    const googleCalls = [];
    await startGoogleLogin({
      callbackCandidate: "https://fivesarena.com/fixtures",
      appOrigin: badOrigin,
      signIn: async (provider, options) => {
        googleCalls.push([provider, options]);
      },
    });
    assert.deepEqual(googleCalls, [["google", { callbackUrl: "/role-select" }]]);
  }

  assert.equal(
    getLoginDestination({
      callbackCandidate: "https://evil.com",
      appOrigin: APP_ORIGIN,
      fallback: "/login",
    }),
    "/role-select",
  );
  assert.equal(
    getLoginDestination({
      callbackCandidate: "https://evil.com",
      appOrigin: APP_ORIGIN,
      fallback: "/api/%61uth/signout",
    }),
    "/role-select",
  );
});

test("app/login/page.jsx wires all four redirect paths through lib/loginRedirect with race and failure guards", async () => {
  const loginSource = await readFile(path.join(WORKTREE_ROOT, "app/login/page.jsx"), "utf8");

  assert.equal(loginSource.includes("@/lib/loginRedirect"), true);
  assert.equal(/searchParams\.get\(["']callbackUrl["']\)\s*(?:\|\||\?\?)/.test(loginSource), false);
  assert.equal(loginSource.includes("navigateAuthenticatedLogin("), true);
  assert.equal(loginSource.match(/navigateAfterCredentialsAuth\(/g)?.length ?? 0, 2);
  assert.equal(loginSource.includes("startGoogleLogin("), true);
  assert.equal(loginSource.includes("authNavigationStartedRef"), true);
  assert.equal(loginSource.match(/!result\?\.ok\s*\|\|\s*result\?\.error/g)?.length ?? 0, 2);
  assert.equal(loginSource.includes("setGoogleLoading(false)"), true);
});
