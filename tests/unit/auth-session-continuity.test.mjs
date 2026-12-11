import assert from 'node:assert/strict';
import test from 'node:test';
import bcrypt from 'bcryptjs';
import mongoose from 'mongoose';
import { MongoMemoryReplSet } from 'mongodb-memory-server-core';
import { ObjectId } from 'mongodb';
import { encode } from 'next-auth/jwt';
import { getServerSession } from 'next-auth';
import { NextRequest } from 'next/server';

const TEST_SECRET = 'isolated-test-nextauth-secret-32chars-min';
const TEST_ORIGIN = 'https://preview.bookit.example.invalid';

async function startIsolatedReplSet() {
  const mongodArgs = process.platform === 'win32' ? [] : ['--nounixsocket'];
  return MongoMemoryReplSet.create({
    replSet: { count: 1, storageEngine: 'wiredTiger', args: mongodArgs },
  });
}

function makeMockRes() {
  const headers = new Map();
  return {
    getHeader(name) {
      return headers.get(String(name).toLowerCase());
    },
    setHeader(name, value) {
      headers.set(String(name).toLowerCase(), value);
    },
    setCookie() {},
  };
}

async function makeSessionReq(tokenPayload, secret = TEST_SECRET) {
  const jwt = await encode({ token: tokenPayload, secret });
  const cookieName = TEST_ORIGIN.startsWith('https://')
    ? '__Secure-next-auth.session-token'
    : 'next-auth.session-token';
  return {
    headers: {
      host: new URL(TEST_ORIGIN).host,
      cookie: `${cookieName}=${jwt}`,
    },
    cookies: {
      [cookieName]: jwt,
    },
  };
}

async function makeMiddlewareReq(pathWithQuery, tokenPayload, secret = TEST_SECRET) {
  const headers = new Headers();
  if (tokenPayload) {
    const jwt = await encode({ token: tokenPayload, secret });
    const cookieName = TEST_ORIGIN.startsWith('https://')
      ? '__Secure-next-auth.session-token'
      : 'next-auth.session-token';
    headers.set('cookie', `${cookieName}=${jwt}`);
  }
  return new NextRequest(`${TEST_ORIGIN}${pathWithQuery}`, { headers });
}

test('Real NextAuth callbacks, middleware, and protected API guards enforce live user/role reconciliation and fail closed on superseded IDs, revoked roles, and DB failures', async () => {
  const replSet = await startIsolatedReplSet();
  const prevEnv = {
    MONGODB_URI: process.env.MONGODB_URI,
    MONGODB_DB_NAME: process.env.MONGODB_DB_NAME,
    NEXTAUTH_SECRET: process.env.NEXTAUTH_SECRET,
    NEXTAUTH_URL: process.env.NEXTAUTH_URL,
  };

  try {
    const uri = replSet.getUri();
    assert.match(uri, /^mongodb:\/\/127\.0\.0\.1:/);

    process.env.MONGODB_URI = uri;
    delete process.env.MONGODB_DB_NAME;
    process.env.NEXTAUTH_SECRET = TEST_SECRET;
    process.env.NEXTAUTH_URL = TEST_ORIGIN;
    global.mongoose = { conn: null, promise: null };

    const [
      { default: connectDB },
      { authOptions },
      { middleware },
      { default: User },
      { default: Court },
      { default: Booking },
      { bookingAdminAccessError, bookingScopeForAdmin },
      { canManageBooking },
      { SUPER_ADMIN_EMAIL },
    ] = await Promise.all([
      import('../../lib/mongodb.js'),
      import('../../lib/authOptions.js'),
      import('../../middleware.js'),
      import('../../models/User.js'),
      import('../../models/Court.js'),
      import('../../models/Booking.js'),
      import('../../lib/bookings/arenaAccess.js'),
      import('../../lib/bookings/bookingAccess.js'),
      import('../../lib/roles.js'),
    ]);

    await connectDB();
    assert.equal(mongoose.connection.name, 'bookit');

    const ownerHash = await bcrypt.hash('OwnerPass#2026', 8);
    const guardHash = await bcrypt.hash('GuardPass#2026', 8);
    const playerHash = await bcrypt.hash('PlayerPass#2026', 8);

    const survivingOwnerId = new ObjectId('69b2cdff969f461c1dbc1fbc');
    const supersededTestId = new ObjectId();
    const guardId = new ObjectId();
    const playerId = new ObjectId();
    const court1Id = new ObjectId();

    await User.collection.insertMany([
      {
        _id: survivingOwnerId,
        name: 'Surviving Arena Owner',
        email: 'owner-admin@example.invalid',
        password: ownerHash,
        username: 'arena_owner',
        roles: ['user', 'admin'],
      },
      {
        _id: guardId,
        name: 'Delegated Guard',
        email: 'guard@example.invalid',
        password: guardHash,
        username: 'venue_guard',
        roles: ['user', 'security_guard'],
      },
      {
        _id: playerId,
        name: 'Standard Player',
        email: 'player@example.invalid',
        password: playerHash,
        username: 'standard_player',
        roles: ['user'],
      },
    ]);

    await Court.collection.insertMany([
      {
        _id: court1Id,
        owner: survivingOwnerId,
        name: 'Premier Court',
        price_per_hour: 400,
        active: true,
        staffAssignments: [{ user: guardId, scopes: ['bookings.view', 'bookings.confirm'] }],
      },
      { _id: new ObjectId(), owner: survivingOwnerId, name: 'Secondary Court', price_per_hour: 400, active: true },
      { _id: new ObjectId(), owner: survivingOwnerId, name: 'Third Court', price_per_hour: 400, active: true },
      { _id: new ObjectId(), owner: survivingOwnerId, name: 'Fourth Court', price_per_hour: 400, active: true },
    ]);

    const bookingDoc = await Booking.create({
      court: court1Id,
      user: playerId,
      date: '2030-08-01',
      start_time: '15:00',
      duration: 1,
      total_price: 400,
      status: 'confirmed',
    });

    // ── 1. Surviving session keeps valid access & authorized session.update() role switch works ──
    {
      const baseToken = {
        id: String(survivingOwnerId),
        email: 'owner-admin@example.invalid',
        roles: ['user', 'admin'],
        activeRole: 'user',
        role: 'user',
        username: 'arena_owner',
      };

      // Switch activeRole via actual authOptions.callbacks.jwt(trigger: 'update')
      const updatedToken = await authOptions.callbacks.jwt({
        token: { ...baseToken },
        trigger: 'update',
        session: { activeRole: 'admin' },
      });
      assert.equal(updatedToken.sessionInvalidated, false);
      assert.equal(updatedToken.activeRole, 'admin');
      assert.deepEqual(updatedToken.roles, ['user', 'admin']);

      // Real getServerSession using encrypted next-auth.session-token cookie
      const req = await makeSessionReq(updatedToken);
      const session = await getServerSession(req, makeMockRes(), authOptions);
      assert.ok(session?.user?.id);
      assert.equal(session.user.id, String(survivingOwnerId));
      assert.equal(session.user.activeRole, 'admin');
      assert.deepEqual(session.user.roles, ['user', 'admin']);

      // Real middleware allows /admin/bookings for valid operator token
      const mwRes = await middleware(await makeMiddlewareReq('/admin/bookings', updatedToken));
      assert.equal(mwRes.headers.get('x-middleware-next'), '1');

      // Protected server route guards authorize operator read & edit on owned courts
      assert.equal(await bookingAdminAccessError(session, 'view'), null);
      assert.equal(await bookingAdminAccessError(session, 'edit'), null);
      const scope = await bookingScopeForAdmin(session, 'view');
      assert.equal(scope.court.$in.length, 4);
      const visible = await Booking.find({ ...scope, _id: bookingDoc._id }).lean();
      assert.equal(visible.length, 1);
      assert.equal(
        await canManageBooking({ request: new Request(TEST_ORIGIN), session, booking: bookingDoc, action: 'read' }),
        true,
      );
    }

    // ── 2. Superseded pre-cutover user ID fails closed across getServerSession, session.update(), middleware, and protected guards ──
    {
      const supersededToken = {
        id: String(supersededTestId),
        email: 'owner-admin@example.invalid',
        roles: ['user', 'admin'],
        activeRole: 'admin',
        role: 'admin',
      };

      // Ordinary read via real getServerSession returns null
      const req = await makeSessionReq(supersededToken);
      const readSession = await getServerSession(req, makeMockRes(), authOptions);
      assert.equal(readSession, null);

      // session.update() MUST NOT bypass user lookup or retain cached claims
      const updateToken = await authOptions.callbacks.jwt({
        token: { ...supersededToken },
        trigger: 'update',
        session: { activeRole: 'admin', name: 'Spoofed Name' },
      });
      assert.equal(updateToken.sessionInvalidated, true);
      assert.equal(updateToken.invalidationReason, 'USER_RECORD_NOT_FOUND_REAUTH_REQUIRED');
      assert.equal(updateToken.id, null);
      assert.deepEqual(updateToken.roles, []);
      assert.equal(updateToken.activeRole, null);
      const updateSession = await authOptions.callbacks.session({ session: { user: {} }, token: updateToken });
      assert.equal(updateSession, null);

      // Protected API guard rejects null session with 401
      const viewErr = await bookingAdminAccessError(readSession, 'view');
      assert.equal(viewErr?.status, 401);
      const editErr = await bookingAdminAccessError(updateSession, 'edit');
      assert.equal(editErr?.status, 401);

      // Real middleware rejects invalidated cookie (even if email were SUPER_ADMIN_EMAIL) -> redirect /login
      const mwInvalid = await middleware(await makeMiddlewareReq('/admin/bookings', updateToken));
      assert.equal(mwInvalid.status, 307);
      assert.match(mwInvalid.headers.get('location') || '', /\/login\?callbackUrl=%2Fadmin%2Fbookings$/);

      const mwSuperAdminInvalid = await middleware(
        await makeMiddlewareReq('/admin/bookings', {
          id: null,
          email: SUPER_ADMIN_EMAIL,
          roles: ['user', 'admin'],
          activeRole: 'admin',
          sessionInvalidated: true,
        }),
      );
      assert.equal(mwSuperAdminInvalid.status, 307);
      assert.match(mwSuperAdminInvalid.headers.get('location') || '', /\/login\?callbackUrl=/);
    }

    // ── 3. Revoked role loses protected access immediately on ordinary read, session.update(), middleware, and protected APIs ──
    {
      const staleAdminToken = {
        id: String(survivingOwnerId),
        email: 'owner-admin@example.invalid',
        roles: ['user', 'admin'],
        activeRole: 'admin',
        role: 'admin',
      };

      // Revoke admin role in live DB
      await User.updateOne({ _id: survivingOwnerId }, { $set: { roles: ['user'] } });

      try {
        // Ordinary read via real getServerSession strips admin role immediately
        const readSession = await getServerSession(
          await makeSessionReq(staleAdminToken),
          makeMockRes(),
          authOptions,
        );
        assert.ok(readSession?.user?.id);
        assert.deepEqual(readSession.user.roles, ['user']);
        assert.equal(readSession.user.activeRole, 'user');

        // session.update({ activeRole: 'admin' }) MUST reject revoked role against live DB
        const updatedAfterRevoke = await authOptions.callbacks.jwt({
          token: { ...staleAdminToken },
          trigger: 'update',
          session: { activeRole: 'admin' },
        });
        assert.equal(updatedAfterRevoke.sessionInvalidated, false);
        assert.deepEqual(updatedAfterRevoke.roles, ['user']);
        assert.equal(updatedAfterRevoke.activeRole, 'user');
        assert.equal(updatedAfterRevoke.role, 'user');

        const updatedSession = await authOptions.callbacks.session({
          session: { user: {} },
          token: updatedAfterRevoke,
        });
        assert.equal(updatedSession?.user?.activeRole, 'user');

        // Protected API guards reject downgraded session with 403
        const viewErr = await bookingAdminAccessError(readSession, 'view');
        assert.equal(viewErr?.status, 403);
        const editErr = await bookingAdminAccessError(updatedSession, 'edit');
        assert.equal(editErr?.status, 403);
        assert.equal(
          await canManageBooking({
            request: new Request(TEST_ORIGIN),
            session: updatedSession,
            booking: bookingDoc,
            action: 'read',
          }),
          false,
        );

        // Middleware blocks /admin/bookings for downgraded token AND for a token with stale activeRole:'admin' not in roles:['user']
        const mwRevoked = await middleware(await makeMiddlewareReq('/admin/bookings', updatedAfterRevoke));
        assert.equal(mwRevoked.status, 307);
        assert.equal(mwRevoked.headers.get('location'), `${TEST_ORIGIN}/`);

        const mwStaleActive = await middleware(
          await makeMiddlewareReq('/admin/bookings', {
            id: String(survivingOwnerId),
            email: 'owner-admin@example.invalid',
            roles: ['user'],
            activeRole: 'admin',
            role: 'admin',
          }),
        );
        assert.equal(mwStaleActive.status, 307);
        assert.equal(mwStaleActive.headers.get('location'), `${TEST_ORIGIN}/`);
      } finally {
        // Restore admin role for subsequent checks
        await User.updateOne({ _id: survivingOwnerId }, { $set: { roles: ['user', 'admin'] } });
      }
    }

    // ── 4. Database lookup failure fails closed — cached claims CANNOT authorize protected actions ──
    {
      const cachedAdminToken = {
        id: String(survivingOwnerId),
        email: 'owner-admin@example.invalid',
        roles: ['user', 'admin'],
        activeRole: 'admin',
        role: 'admin',
      };

      const originalFindById = User.findById;
      User.findById = () => {
        throw new Error('SIMULATED_ATLAS_LOOKUP_OUTAGE');
      };

      try {
        // Ordinary read via real getServerSession fails closed to null
        const failedReadSession = await getServerSession(
          await makeSessionReq(cachedAdminToken),
          makeMockRes(),
          authOptions,
        );
        assert.equal(failedReadSession, null);

        // session.update() during DB outage also fails closed
        const failedUpdateToken = await authOptions.callbacks.jwt({
          token: { ...cachedAdminToken },
          trigger: 'update',
          session: { activeRole: 'admin' },
        });
        assert.equal(failedUpdateToken.sessionInvalidated, true);
        assert.equal(failedUpdateToken.invalidationReason, 'USER_STORE_LOOKUP_FAILED');
        assert.equal(failedUpdateToken.id, null);
        assert.deepEqual(failedUpdateToken.roles, []);
        assert.equal(
          await authOptions.callbacks.session({ session: { user: {} }, token: failedUpdateToken }),
          null,
        );

        // Protected API guards reject failed session with 401
        const viewErr = await bookingAdminAccessError(failedReadSession, 'view');
        assert.equal(viewErr?.status, 401);
        const editErr = await bookingAdminAccessError(failedReadSession, 'edit');
        assert.equal(editErr?.status, 401);

        // Middleware redirects failed/invalidated token to /login
        const mwFailed = await middleware(await makeMiddlewareReq('/admin/bookings', failedUpdateToken));
        assert.equal(mwFailed.status, 307);
        assert.match(mwFailed.headers.get('location') || '', /\/login\?callbackUrl=/);
      } finally {
        User.findById = originalFindById;
      }
    }

    // ── 5. Fresh credentials sign-in & Google account lookup resolve to the surviving account in isolated bookit ──
    {
      const credentialsProvider = authOptions.providers.find(
        (p) => p.id === 'credentials' || p.options?.name === 'credentials',
      );
      assert.ok(credentialsProvider, 'Credentials provider must be registered');
      const authorize = credentialsProvider.options?.authorize || credentialsProvider.authorize;
      assert.equal(typeof authorize, 'function');

      const authorizedUser = await authorize({
        email: '  OWNER-ADMIN@EXAMPLE.INVALID ',
        password: 'OwnerPass#2026',
      });
      assert.equal(authorizedUser.id, String(survivingOwnerId));
      assert.equal(authorizedUser.email, 'owner-admin@example.invalid');
      assert.deepEqual(authorizedUser.roles, ['user', 'admin']);

      const credToken = await authOptions.callbacks.jwt({
        token: {},
        user: authorizedUser,
        account: { type: 'credentials', provider: 'credentials' },
      });
      assert.equal(credToken.id, String(survivingOwnerId));
      assert.equal(credToken.sessionInvalidated, false);
      const credSession = await authOptions.callbacks.session({ session: { user: {} }, token: credToken });
      assert.equal(credSession?.user?.id, String(survivingOwnerId));
      assert.deepEqual(credSession?.user?.roles, ['user', 'admin']);

      // Google OAuth lookup with uppercase/padded email resolves to SAME surviving user without creating duplicate
      const usersBeforeGoogle = await User.countDocuments();
      const googleToken = await authOptions.callbacks.jwt({
        token: { email: '  OWNER-ADMIN@EXAMPLE.INVALID ', name: 'Surviving Arena Owner' },
        user: { email: 'OWNER-ADMIN@EXAMPLE.INVALID', name: 'Surviving Arena Owner' },
        account: { provider: 'google', type: 'oauth' },
      });
      assert.equal(googleToken.id, String(survivingOwnerId));
      assert.equal(googleToken.email, 'owner-admin@example.invalid');
      assert.deepEqual(googleToken.roles, ['user', 'admin']);
      assert.equal(googleToken.sessionInvalidated, false);
      assert.equal(await User.countDocuments(), usersBeforeGoogle, 'Google lookup must not mint duplicate user');

      const googleSession = await authOptions.callbacks.session({
        session: { user: {} },
        token: googleToken,
      });
      assert.equal(googleSession?.user?.id, String(survivingOwnerId));
      assert.deepEqual(googleSession?.user?.roles, ['user', 'admin']);
    }

    // ── 6. Delegated security_guard role revocation + middleware x-middleware-subrequest & unauthenticated checks ──
    {
      const guardToken = {
        id: String(guardId),
        email: 'guard@example.invalid',
        roles: ['user', 'security_guard'],
        activeRole: 'security_guard',
        role: 'security_guard',
      };

      const activeGuardSession = await getServerSession(
        await makeSessionReq(guardToken),
        makeMockRes(),
        authOptions,
      );
      assert.equal(activeGuardSession?.user?.activeRole, 'security_guard');
      assert.equal(await bookingAdminAccessError(activeGuardSession, 'view'), null);
      assert.equal(await bookingAdminAccessError(activeGuardSession, 'edit'), null);

      // Revoke security_guard role in DB -> next read & session.update() both strip access
      await User.updateOne({ _id: guardId }, { $set: { roles: ['user'] } });
      try {
        const revokedGuardSession = await getServerSession(
          await makeSessionReq(guardToken),
          makeMockRes(),
          authOptions,
        );
        assert.equal(revokedGuardSession?.user?.activeRole, 'user');
        assert.equal((await bookingAdminAccessError(revokedGuardSession, 'view'))?.status, 403);

        const revokedUpdate = await authOptions.callbacks.jwt({
          token: { ...guardToken },
          trigger: 'update',
          session: { activeRole: 'security_guard' },
        });
        assert.equal(revokedUpdate.activeRole, 'user');
        assert.deepEqual(revokedUpdate.roles, ['user']);

        const mwRevokedGuard = await middleware(await makeMiddlewareReq('/admin/bookings', revokedUpdate));
        assert.equal(mwRevokedGuard.status, 307);
        assert.equal(mwRevokedGuard.headers.get('location'), `${TEST_ORIGIN}/`);
      } finally {
        await User.updateOne({ _id: guardId }, { $set: { roles: ['user', 'security_guard'] } });
      }

      // Unauthenticated request to protected route redirects to /login with callbackUrl
      const mwAnon = await middleware(await makeMiddlewareReq('/admin/bookings?status=pending', null));
      assert.equal(mwAnon.status, 307);
      assert.match(
        mwAnon.headers.get('location') || '',
        /\/login\?callbackUrl=%2Fadmin%2Fbookings%3Fstatus%3Dpending$/,
      );

      // x-middleware-subrequest bypass header blocked with 403
      const bypassReq = new NextRequest(`${TEST_ORIGIN}/admin/bookings`, {
        headers: { 'x-middleware-subrequest': 'middleware' },
      });
      const mwBypass = await middleware(bypassReq);
      assert.equal(mwBypass.status, 403);
    }
  } finally {
    await mongoose.disconnect().catch(() => {});
    global.mongoose = { conn: null, promise: null };
    if (prevEnv.MONGODB_URI === undefined) delete process.env.MONGODB_URI;
    else process.env.MONGODB_URI = prevEnv.MONGODB_URI;
    if (prevEnv.MONGODB_DB_NAME === undefined) delete process.env.MONGODB_DB_NAME;
    else process.env.MONGODB_DB_NAME = prevEnv.MONGODB_DB_NAME;
    if (prevEnv.NEXTAUTH_SECRET === undefined) delete process.env.NEXTAUTH_SECRET;
    else process.env.NEXTAUTH_SECRET = prevEnv.NEXTAUTH_SECRET;
    if (prevEnv.NEXTAUTH_URL === undefined) delete process.env.NEXTAUTH_URL;
    else process.env.NEXTAUTH_URL = prevEnv.NEXTAUTH_URL;
    await replSet.stop().catch(() => {});
  }
});
