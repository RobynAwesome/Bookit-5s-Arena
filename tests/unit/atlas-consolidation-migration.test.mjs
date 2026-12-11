import assert from 'node:assert/strict';
import test from 'node:test';
import bcrypt from 'bcryptjs';
import mongoose from 'mongoose';
import { MongoMemoryReplSet } from 'mongodb-memory-server-core';
import { MongoClient, ObjectId } from 'mongodb';
import {
  parseEmailCollisionResolutionArg,
  runAtlasConsolidation,
  sanitizeErrorMessage,
} from '../../scripts/consolidate-atlas-bookit.mjs';
import {
  projectSessionFromToken,
  reconcileJwtTokenWithUserStore,
} from '../../lib/authSessionReconcile.js';
import User from '../../models/User.js';
import Court from '../../models/Court.js';
import Booking from '../../models/Booking.js';
import BookingSlotClaim from '../../models/BookingSlotClaim.js';
import {
  createReservationWithClaims,
  updateReservation,
} from '../../lib/bookings/reservationOwnership.js';
import {
  bookingScopeForAdmin,
  operatorPermissionsForCourt,
} from '../../lib/bookings/arenaAccess.js';
import { buildReservationEmail } from '../../lib/messaging/bookingReservationEmail.js';

const GOOGLE_API_KEYS = [
  'maps',
  'calendar',
  'analytics',
  'recaptcha',
  'youtube',
  'sheets',
  'gmail',
  'search',
];

async function startIsolatedReplSet() {
  const mongodArgs = process.platform === 'win32' ? [] : ['--nounixsocket'];
  return MongoMemoryReplSet.create({
    replSet: { count: 1, storageEngine: 'wiredTiger', args: mongodArgs },
  });
}

test('CLI resolution parser validates explicit per-record collision tokens', () => {
  const basic = parseEmailCollisionResolutionArg('08107e03e012:1b77c59f9016:9c8ab6db7962');
  assert.deepEqual(basic, {
    emailFingerprint: '08107e03e012',
    testUserIdFingerprint: '1b77c59f9016',
    bookitUserIdFingerprint: '9c8ab6db7962',
    allowBackfillMissingPassword: false,
  });

  const withBackfill = parseEmailCollisionResolutionArg(
    '08107e03e012:1b77c59f9016:9c8ab6db7962:backfill-missing-password',
  );
  assert.equal(withBackfill.allowBackfillMissingPassword, true);

  assert.throws(() => parseEmailCollisionResolutionArg('bad-format'), /Invalid --reconcile-email/);
  assert.throws(
    () => parseEmailCollisionResolutionArg('08107e03e012:1b77c59f9016:9c8ab6db7962:merge-roles'),
    /Invalid --reconcile-email/,
  );
});

test('Isolated cutover, pre-cutover JWT session handling & post-cutover booking rollback rehearsal', async () => {
  const replSet = await startIsolatedReplSet();
  let client;

  try {
    const uri = replSet.getUri();
    assert.match(uri, /^mongodb:\/\/127\.0\.0\.1:/);
    client = await new MongoClient(uri).connect();
    const bookitDb = client.db('bookit');
    const testDb = client.db('test');

    const ownerHash = await bcrypt.hash('OwnerPass#2026', 8);
    const playerHash = await bcrypt.hash('PlayerPass#2026', 8);
    const guardHash = await bcrypt.hash('GuardPass#2026', 8);

    const bookitAdminId = new ObjectId('69b2cdff969f461c1dbc1fbc');
    const testDuplicateAdminId = new ObjectId();
    const guardId = new ObjectId();
    const playerId = new ObjectId();
    const otherAdminId = new ObjectId();
    const court1Id = new ObjectId();

    // Seed bookit: 1 owner with matching roles and missing password, 4 courts, 2 bookings, legacy index
    await bookitDb.collection('users').insertOne({
      _id: bookitAdminId,
      name: 'Bookit Owner Admin',
      email: 'owner-admin@example.invalid',
      roles: ['user', 'admin'],
      referralCode: 'ADM001',
    });
    await bookitDb.collection('courts').insertMany([
      {
        _id: court1Id,
        owner: bookitAdminId,
        name: 'A&B <Court 2>',
        price_per_hour: 400,
        active: true,
        staffAssignments: [{ user: guardId, scopes: ['bookings.view', 'bookings.confirm'] }],
      },
      { _id: new ObjectId(), owner: bookitAdminId, name: 'Secondary Court', price_per_hour: 400, active: true },
      { _id: new ObjectId(), owner: bookitAdminId, name: 'Third Court', price_per_hour: 400, active: true },
      { _id: new ObjectId(), owner: bookitAdminId, name: 'Fourth Court', price_per_hour: 400, active: true },
    ]);
    await bookitDb.collection('bookings').createIndex(
      { court: 1, date: 1, start_time: 1 },
      { unique: true, name: 'court_1_date_1_start_time_1' },
    );
    await bookitDb.collection('bookings').createIndex(
      { paystackLastEventId: 1 },
      { partialFilterExpression: { paystackLastEventId: { $gt: '' } }, name: 'paystackLastEventId_1' },
    );
    await bookitDb.collection('featureaccesses').insertOne({ featureKey: 'admin.bookings.view', defaultEnabled: true });
    await bookitDb.collection('bookingdeliveries').insertOne({ booking: new ObjectId(), status: 'sent' });

    const confirmedBookingId = new ObjectId();
    await bookitDb.collection('bookings').insertMany([
      {
        _id: new ObjectId(),
        court: court1Id,
        user: bookitAdminId,
        date: '2030-05-01',
        start_time: '11:00',
        duration: 1,
        total_price: 400,
        status: 'cancelled',
      },
      {
        _id: confirmedBookingId,
        court: court1Id,
        user: playerId,
        date: '2030-05-01',
        start_time: '14:00',
        duration: 1,
        total_price: 400,
        status: 'confirmed',
      },
    ]);

    // Pre-migration defect: legacy unique index blocks rebooking cancelled 11:00 slot
    await assert.rejects(
      () =>
        bookitDb.collection('bookings').insertOne({
          _id: new ObjectId(),
          court: court1Id,
          date: '2030-05-01',
          start_time: '11:00',
          duration: 1,
          total_price: 400,
          status: 'pending',
        }),
      (err) => err?.code === 11000,
    );

    // Seed test: 14 users (1 colliding email with IDENTICAL roles), 8 googleapiconfigs, 7 subscribers, pageviews
    const testUsers = [
      {
        _id: testDuplicateAdminId,
        name: 'Duplicate Owner Admin',
        email: 'owner-admin@example.invalid',
        password: ownerHash,
        roles: ['user', 'admin'],
        referralCode: 'SUP001',
      },
      {
        _id: guardId,
        name: 'Venue Guard',
        email: 'guard@example.invalid',
        password: guardHash,
        roles: ['user', 'security_guard'],
        referralCode: 'GRD001',
      },
      {
        _id: playerId,
        name: 'Primary Player',
        email: 'player@example.invalid',
        password: playerHash,
        roles: ['user', 'manager'],
        referralCode: 'PLY001',
      },
      {
        _id: otherAdminId,
        name: 'Other Arena Admin',
        email: 'other-admin@example.invalid',
        password: playerHash,
        roles: ['user', 'admin'],
        referralCode: 'OTH001',
      },
      ...Array.from({ length: 10 }, (_, idx) => ({
        _id: new ObjectId(),
        name: `Player ${idx + 2}`,
        email: `player${idx + 2}@example.invalid`,
        password: playerHash,
        roles: ['user'],
        referralCode: `PLY${String(idx + 2).padStart(3, '0')}`,
      })),
    ];
    await testDb.collection('users').insertMany(testUsers);
    await testDb.collection('googleapiconfigs').insertMany(
      GOOGLE_API_KEYS.map((apiKey) => ({ _id: new ObjectId(), apiKey, label: `Label ${apiKey}`, enabled: true })),
    );
    await testDb.collection('newslettersubscribers').insertMany(
      Array.from({ length: 7 }, (_, idx) => ({ _id: new ObjectId(), email: `sub${idx + 1}@example.invalid` })),
    );
    await testDb.collection('pageviews').insertMany([{ path: '/' }, { path: '/courts' }]);

    const preCutoverTestUsersSnapshot = await testDb.collection('users').find({}).toArray();

    // 1. Read-only dry-run reports redacted collision decision & leaks zero raw PII / apiKey strings
    const dryRun = await runAtlasConsolidation({ uri, execute: false });
    assert.equal(dryRun.schemaVersion, 3);
    assert.equal(dryRun.readOnly, true);
    assert.equal(dryRun.productionWrites, 0);
    assert.equal(dryRun.blocked, true);
    assert.ok(dryRun.blockers.some((b) => b.code === 'UNRECONCILED_EMAIL_COLLISION'));
    assert.equal(dryRun.plan.missingUsersToCopyCount, 13);
    assert.equal(dryRun.plan.emailCollisions.length, 1);

    const collision = dryRun.plan.emailCollisions[0];
    assert.equal(collision.passwordState, 'bookit_missing_password');
    assert.equal(collision.rolesMatch, true);
    assert.equal(collision.storedRolesMatch, true);
    assert.equal(collision.explicitResolutionMatched, false);

    assert.equal(dryRun.plan.collisionDecisions.length, 1);
    const decision = dryRun.plan.collisionDecisions[0];
    assert.equal(decision.survivingUserIdFingerprint, collision.bookitUserIdFingerprint);
    assert.equal(decision.supersededTestUserIdFingerprint, collision.testUserIdFingerprint);
    assert.equal(decision.rolesDecision, 'exact_match_keep_bookit_roles_no_union');
    assert.equal(decision.preCutoverSessionBehavior, 'fail_closed_reauth_required_for_superseded_test_id');
    assert.equal(decision.dependentReferences.courtsOwnedBySurvivingId, 4);
    assert.equal(decision.dependentReferences.courtsOwnedBySupersededId, 0);
    assert.equal(decision.dependentReferences.bookingsReferencingSupersededId, 0);

    assert.equal(dryRun.plan.courtOwnersResolvedAfterReconciliation, 4);
    assert.equal(dryRun.plan.missingGoogleApiConfigsCount, 8);
    assert.equal(dryRun.plan.missingNewsletterSubscribersCount, 7);
    assert.equal(dryRun.plan.missingSlotClaimsToBackfillCount, 1);
    assert.equal(dryRun.plan.paystackIndexCheckBefore.valid, true);
    assert.equal(dryRun.collectionImpactMap.pageviews.disposition, 'analytics_historical_in_test_retain_archive');
    assert.equal(dryRun.collectionImpactMap.featureaccesses.disposition, 'authoritative_in_bookit');
    assert.equal(dryRun.collectionImpactMap.bookingdeliveries.disposition, 'authoritative_in_bookit');

    const serializedDryRun = JSON.stringify(dryRun);
    assert.equal(serializedDryRun.includes('owner-admin@example.invalid'), false);
    assert.equal(serializedDryRun.includes('player@example.invalid'), false);
    assert.equal(serializedDryRun.includes(ownerHash), false);
    assert.equal(serializedDryRun.includes('"maps"'), false);
    assert.equal(serializedDryRun.includes('"calendar"'), false);

    // 2. Default --execute MUST block BEFORE any write while collision lacks explicit per-record approval
    await assert.rejects(
      () =>
        runAtlasConsolidation({
          uri,
          execute: true,
          confirmTarget: dryRun.targetFingerprint,
          allowEnv: true,
          emailCollisionResolutions: [],
        }),
      /UNRECONCILED_EMAIL_COLLISION/,
    );
    assert.equal(await bookitDb.collection('users').countDocuments(), 1);
    assert.equal(await bookitDb.collection('googleapiconfigs').countDocuments(), 0);

    // Explicit resolution WITHOUT allowBackfillMissingPassword must block when bookit lacks password
    await assert.rejects(
      () =>
        runAtlasConsolidation({
          uri,
          execute: true,
          confirmTarget: dryRun.targetFingerprint,
          allowEnv: true,
          emailCollisionResolutions: [
            {
              emailFingerprint: collision.emailFingerprint,
              testUserIdFingerprint: collision.testUserIdFingerprint,
              bookitUserIdFingerprint: collision.bookitUserIdFingerprint,
              allowBackfillMissingPassword: false,
            },
          ],
        }),
      /PASSWORD_BACKFILL_NOT_APPROVED/,
    );
    assert.equal(await bookitDb.collection('users').countDocuments(), 1);

    const approvedResolution = [
      {
        emailFingerprint: collision.emailFingerprint,
        testUserIdFingerprint: collision.testUserIdFingerprint,
        bookitUserIdFingerprint: collision.bookitUserIdFingerprint,
        allowBackfillMissingPassword: true,
      },
    ];

    // 3. Step A: Execute consolidation with explicit per-record resolution (legacy index NOT dropped yet)
    const stepA = await runAtlasConsolidation({
      uri,
      execute: true,
      confirmTarget: dryRun.targetFingerprint,
      allowEnv: true,
      emailCollisionResolutions: approvedResolution,
      retireLegacyBookingIndex: false,
    });
    assert.equal(stepA.blocked, false);
    assert.equal(stepA.actionsExecuted.usersInserted, 13);
    assert.equal(stepA.actionsExecuted.emailCollisionsReconciled, 1);
    assert.equal(stepA.actionsExecuted.googleApiConfigsInserted, 8);
    assert.equal(stepA.actionsExecuted.newsletterSubscribersInserted, 7);
    assert.equal(stepA.actionsExecuted.slotClaimsBackfilled, 1);
    assert.equal(stepA.actionsExecuted.slotOwnershipIndexEnsured, true);
    assert.equal(stepA.actionsExecuted.legacyBookingIndexDropped, false);
    assert.equal(await bookitDb.collection('users').countDocuments(), 14);

    // 4. Step B: Gated legacy index retirement with fresh pre-drop booking & claim re-read
    const stepB = await runAtlasConsolidation({
      uri,
      execute: true,
      confirmTarget: dryRun.targetFingerprint,
      allowEnv: true,
      emailCollisionResolutions: approvedResolution,
      retireLegacyBookingIndex: true,
    });
    assert.equal(stepB.actionsExecuted.freshPreDropReadPerformed, true);
    assert.equal(stepB.actionsExecuted.postBackfillOwnershipVerified, true);
    assert.equal(stepB.actionsExecuted.legacyBookingIndexDropped, true);

    // Idempotent re-run performs zero writes
    const stepC = await runAtlasConsolidation({
      uri,
      execute: true,
      confirmTarget: dryRun.targetFingerprint,
      allowEnv: true,
      emailCollisionResolutions: approvedResolution,
      retireLegacyBookingIndex: true,
    });
    assert.equal(stepC.productionWrites, 0);

    // 5. Post-cutover auth verification: fresh login AND pre-cutover JWT session handling
    await mongoose.connect(uri, { dbName: 'bookit', bufferCommands: false });
    try {
      const findUserById = async (id) =>
        User.findById(id).select('email roles role username profileImage').lean();

      // 5a. Fresh credentials login & Google normalized email lookup resolve to surviving bookitAdminId
      const reconciledOwner = await User.findOne({ email: 'owner-admin@example.invalid' });
      assert.ok(reconciledOwner);
      assert.equal(String(reconciledOwner._id), String(bookitAdminId));
      assert.equal(await reconciledOwner.comparePassword('OwnerPass#2026'), true);
      assert.deepEqual(reconciledOwner.roles, ['user', 'admin']);

      const googleResolvedOwner = await User.findOne({
        email: '  OWNER-ADMIN@EXAMPLE.INVALID '.toLowerCase().trim(),
      }).lean();
      assert.ok(googleResolvedOwner);
      assert.equal(String(googleResolvedOwner._id), String(bookitAdminId));

      // 5b. Pre-cutover JWT carrying superseded colliding test._id fails closed & forces fresh sign-in
      const supersededJwt = await reconcileJwtTokenWithUserStore(
        {
          id: String(testDuplicateAdminId),
          email: 'owner-admin@example.invalid',
          roles: ['user', 'admin'],
          activeRole: 'admin',
          role: 'admin',
        },
        { findUserById },
      );
      assert.equal(supersededJwt.sessionInvalidated, true);
      assert.equal(supersededJwt.invalidationReason, 'USER_RECORD_NOT_FOUND_REAUTH_REQUIRED');
      assert.equal(supersededJwt.id, null);
      assert.equal(projectSessionFromToken({ user: {} }, supersededJwt), null);

      // 5c. Pre-cutover JWT carrying preserved non-colliding _id refreshes live roles from bookit DB
      await User.updateOne({ _id: playerId }, { $set: { roles: ['user'] } });
      const refreshedPlayerJwt = await reconcileJwtTokenWithUserStore(
        {
          id: String(playerId),
          email: 'player@example.invalid',
          roles: ['user', 'manager'],
          activeRole: 'manager',
          role: 'manager',
        },
        { findUserById },
      );
      assert.equal(refreshedPlayerJwt.sessionInvalidated, false);
      assert.equal(refreshedPlayerJwt.id, String(playerId));
      assert.deepEqual(refreshedPlayerJwt.roles, ['user']);
      assert.equal(refreshedPlayerJwt.activeRole, 'user');
      const projectedPlayerSession = projectSessionFromToken({ user: {} }, refreshedPlayerJwt);
      assert.ok(projectedPlayerSession);
      assert.deepEqual(projectedPlayerSession.user.roles, ['user']);
      assert.equal(projectedPlayerSession.user.activeRole, 'user');

      // 5d. All 4 courts resolve cleanly to surviving owner
      const allCourts = await Court.find({ active: { $ne: false } }).lean();
      assert.equal(allCourts.length, 4);
      assert.ok(allCourts.every((c) => String(c.owner) === String(bookitAdminId)));

      const migratedPlayer = await User.findById(playerId);
      const courtDoc = await Court.findById(court1Id);

      // Rebook previously cancelled 11:00 slot (proves legacy index retirement worked)
      const created = await createReservationWithClaims({
        court: courtDoc,
        date: '2030-05-01',
        start_time: '11:00',
        duration: 1,
        bookingFields: {
          user: migratedPlayer._id,
          total_price: 400,
          status: 'pending',
          paymentStatus: 'reserved',
        },
      });
      assert.equal(created.replayed, false);
      const claimsForNew = await BookingSlotClaim.find({ booking: created.booking._id }).lean();
      assert.equal(claimsForNew.length, 1);
      assert.equal(claimsForNew[0].hour, '11:00');

      // Overlapping active booking on 14:00 MUST fail with BOOKING_SLOT_TAKEN
      await assert.rejects(
        () =>
          createReservationWithClaims({
            court: courtDoc,
            date: '2030-05-01',
            start_time: '14:00',
            duration: 1,
            bookingFields: {
              user: migratedPlayer._id,
              total_price: 400,
              status: 'pending',
              paymentStatus: 'reserved',
            },
          }),
        (err) => err?.code === 'BOOKING_SLOT_TAKEN',
      );

      // Operator visibility: delegated guard sees booking; other arena admin does NOT
      const guardSession = {
        user: {
          id: String(guardId),
          email: 'guard@example.invalid',
          activeRole: 'security_guard',
          roles: ['user', 'security_guard'],
        },
      };
      const otherAdminSession = {
        user: {
          id: String(otherAdminId),
          email: 'other-admin@example.invalid',
          activeRole: 'admin',
          roles: ['user', 'admin'],
        },
      };
      const guardScope = await bookingScopeForAdmin(guardSession, 'view');
      const guardVisible = await Booking.find({ ...guardScope, _id: created.booking._id }).lean();
      assert.equal(guardVisible.length, 1);
      assert.equal(operatorPermissionsForCourt(courtDoc, guardSession).canConfirm, true);

      const otherScope = await bookingScopeForAdmin(otherAdminSession, 'view');
      const otherVisible = await Booking.find({ ...otherScope, _id: created.booking._id }).lean();
      assert.equal(otherVisible.length, 0);

      // Escaped test receipt for court containing HTML markup & CRLF
      const receipt = buildReservationEmail({
        recipientName: 'Primary <Player> & Co',
        recipientType: 'user',
        booking: created.booking,
        court: { name: 'A&B <Court 2>\r\nBcc: evil@example.invalid' },
      });
      assert.equal(receipt.subject.includes('\r'), false);
      assert.equal(receipt.subject.includes('\n'), false);
      assert.equal(receipt.html.includes('A&amp;B &lt;Court 2&gt;'), true);
      assert.equal(receipt.html.includes('<Court 2>'), false);
      assert.equal(receipt.html.includes(String(created.booking._id)), true);

      // Cancel & rebook the same 11:00 slot cleanly
      await updateReservation({ booking: created.booking, changes: { status: 'cancelled' } });
      assert.equal(await BookingSlotClaim.countDocuments({ booking: created.booking._id }), 0);

      // 6. Rollback rehearsal WITH a post-cutover booking + slot claims + account password/role edits
      const cutoverTime = new Date();
      const postCutoverReservation = await createReservationWithClaims({
        court: courtDoc,
        date: '2030-05-02',
        start_time: '16:00',
        duration: 2,
        bookingFields: {
          user: migratedPlayer._id,
          total_price: 800,
          status: 'confirmed',
          paymentStatus: 'reserved',
          createdAt: new Date(cutoverTime.getTime() + 500),
        },
      });
      const postCutoverRef = String(postCutoverReservation.booking._id);
      const postCutoverClaims = await BookingSlotClaim.find({
        booking: postCutoverReservation.booking._id,
      }).lean();
      assert.equal(postCutoverClaims.length, 2);
      assert.deepEqual(
        postCutoverClaims.map((c) => c.hour).sort(),
        ['16:00', '17:00'],
      );

      // 6a. Recovery Path 1 (Preferred: Forward Fix under Freeze — bookit stays authoritative)
      // Booking & reference stay intact, delegated operator sees it, and both slots stay protected from double booking
      const operatorPostCutoverView = await Booking.find({
        ...guardScope,
        _id: postCutoverReservation.booking._id,
      }).lean();
      assert.equal(operatorPostCutoverView.length, 1);
      assert.equal(String(operatorPostCutoverView[0]._id), postCutoverRef);
      await assert.rejects(
        () =>
          createReservationWithClaims({
            court: courtDoc,
            date: '2030-05-02',
            start_time: '17:00',
            duration: 1,
            bookingFields: {
              user: migratedPlayer._id,
              total_price: 400,
              status: 'pending',
              paymentStatus: 'reserved',
            },
          }),
        (err) => err?.code === 'BOOKING_SLOT_TAKEN',
      );

      // 6b. Recovery Path 2 (Mandatory Revert to 150b347 on test + Operator Hold Queue + $set user delta)
      // Export post-cutover booking into an Operator Hold Queue preserving ref, slots, and named follow-up owner
      const postCutoverBookings = await bookitDb
        .collection('bookings')
        .find({ _id: postCutoverReservation.booking._id })
        .toArray();
      assert.equal(postCutoverBookings.length, 1);
      const operatorHoldQueue = postCutoverBookings.map((b) => ({
        bookingRef: String(b._id),
        courtId: String(b.court),
        date: b.date,
        start_time: b.start_time,
        duration: b.duration,
        status: b.status,
        followUpOwner: 'Master Robyn / Venue Operator',
        operatorView: 'bookit.bookings + exported hold queue (test.courts=0 while reverted)',
        slotProtectionSource: 'bookit.bookingslotclaims (preserved intact during revert)',
      }));
      assert.equal(operatorHoldQueue.length, 1);
      assert.equal(operatorHoldQueue[0].bookingRef, postCutoverRef);
      assert.equal(operatorHoldQueue[0].followUpOwner, 'Master Robyn / Venue Operator');

      // While reverted to 150b347, test.courts=0 prevents public booking; bookit.bookingslotclaims stays intact
      // so any re-cutover or direct claim attempt on 16:00 or 17:00 fails with duplicate-key E11000
      assert.equal(await testDb.collection('courts').countDocuments(), 0);
      await assert.rejects(
        () =>
          bookitDb.collection('bookingslotclaims').insertOne({
            _id: new ObjectId(),
            booking: new ObjectId(),
            court: court1Id,
            date: '2030-05-02',
            hour: '16:00',
          }),
        (err) => err?.code === 11000,
      );

      // Post-cutover password/role edit requires full $set upsert (insert-only misses edits)
      const newPasswordHash = await bcrypt.hash('PostCutoverNew#2026', 8);
      await bookitDb.collection('users').updateOne(
        { _id: playerId },
        {
          $set: {
            password: newPasswordHash,
            roles: ['user', 'manager'],
            updatedAt: new Date(cutoverTime.getTime() + 1000),
          },
        },
      );
      const modifiedPlayer = await bookitDb.collection('users').findOne({ _id: playerId });
      await testDb.collection('users').updateOne(
        { email: modifiedPlayer.email },
        { $setOnInsert: modifiedPlayer },
        { upsert: true },
      );
      const staleTestPlayer = await testDb.collection('users').findOne({ _id: playerId });
      assert.equal(staleTestPlayer.password, playerHash, 'Insert-only delta leaves stale password hash in test');

      const changedSinceCutover = await bookitDb
        .collection('users')
        .find({ updatedAt: { $gte: cutoverTime } })
        .toArray();
      assert.equal(changedSinceCutover.length, 1);
      for (const doc of changedSinceCutover) {
        await testDb.collection('users').updateOne(
          { email: doc.email },
          { $set: { password: doc.password, roles: doc.roles, updatedAt: doc.updatedAt } },
          { upsert: true },
        );
      }
      const reconciledTestPlayer = await testDb.collection('users').findOne({ _id: playerId });
      assert.equal(await bcrypt.compare('PostCutoverNew#2026', reconciledTestPlayer.password), true);
      assert.deepEqual(reconciledTestPlayer.roles, ['user', 'manager']);
      assert.equal(preCutoverTestUsersSnapshot.length, 14);
    } finally {
      await mongoose.disconnect();
    }
  } finally {
    await client?.close().catch(() => {});
    await replSet.stop().catch(() => {});
  }
});

test('Mid-write interruption & fresh pre-drop verification preserve slot ownership and legacy index until recovery succeeds', async () => {
  const replSet = await startIsolatedReplSet();
  let client;

  try {
    const uri = replSet.getUri();
    client = await new MongoClient(uri).connect();

    // Part A: Mid-write interruption after partial writes commit keeps legacy index in place; retry recovers cleanly
    {
      const bookitDbName = 'interrupt_bookit';
      const testDbName = 'interrupt_test';
      const bDb = client.db(bookitDbName);
      const tDb = client.db(testDbName);

      const ownerId = new ObjectId();
      const player1Id = new ObjectId();
      const courtId = new ObjectId();
      const activeBookingId = new ObjectId();

      await bDb.collection('users').insertOne({ _id: ownerId, email: 'owner@example.invalid', roles: ['user', 'admin'] });
      await bDb.collection('courts').insertOne({ _id: courtId, owner: ownerId, name: 'Pitch 1', active: true });
      await bDb.collection('bookings').createIndex(
        { court: 1, date: 1, start_time: 1 },
        { unique: true, name: 'court_1_date_1_start_time_1' },
      );
      await bDb.collection('bookings').insertOne({
        _id: activeBookingId,
        court: courtId,
        user: player1Id,
        date: '2030-07-01',
        start_time: '15:00',
        duration: 1,
        status: 'confirmed',
      });
      await tDb.collection('users').insertOne({
        _id: player1Id,
        email: 'p1@example.invalid',
        roles: ['user'],
      });
      await tDb.collection('googleapiconfigs').insertOne({
        _id: new ObjectId(),
        apiKey: 'maps',
        enabled: true,
      });

      const dry = await runAtlasConsolidation({ uri, bookitDbName, testDbName, execute: false });
      assert.equal(dry.blocked, false);

      await assert.rejects(
        () =>
          runAtlasConsolidation({
            uri,
            bookitDbName,
            testDbName,
            execute: true,
            confirmTarget: dry.targetFingerprint,
            allowEnv: true,
            retireLegacyBookingIndex: true,
            onAfterStep: async (step) => {
              if (step === 'after_users_inserted') {
                throw new Error('SIMULATED_MID_WRITE_INTERRUPTION');
              }
            },
          }),
        /SIMULATED_MID_WRITE_INTERRUPTION/,
      );

      // Partial writes committed (claim + user), later steps did not run, legacy index MUST still be in place
      assert.equal(await bDb.collection('bookingslotclaims').countDocuments(), 1);
      assert.equal(await bDb.collection('users').countDocuments(), 2);
      assert.equal(await bDb.collection('googleapiconfigs').countDocuments(), 0);
      const indexStillPresentAfterInterrupt = (await bDb.collection('bookings').indexes()).some(
        (i) => i.name === 'court_1_date_1_start_time_1',
      );
      assert.equal(indexStillPresentAfterInterrupt, true);

      // Retry recovers remaining writes, freshly re-reads bookings+claims, preserves ownership, and retires legacy index
      const recovered = await runAtlasConsolidation({
        uri,
        bookitDbName,
        testDbName,
        execute: true,
        confirmTarget: dry.targetFingerprint,
        allowEnv: true,
        retireLegacyBookingIndex: true,
      });
      assert.equal(recovered.actionsExecuted.usersInserted, 0);
      assert.equal(recovered.actionsExecuted.slotClaimsBackfilled, 0);
      assert.equal(recovered.actionsExecuted.googleApiConfigsInserted, 1);
      assert.equal(recovered.actionsExecuted.freshPreDropReadPerformed, true);
      assert.equal(recovered.actionsExecuted.postBackfillOwnershipVerified, true);
      assert.equal(recovered.actionsExecuted.legacyBookingIndexDropped, true);

      const claim = await bDb.collection('bookingslotclaims').findOne({ booking: activeBookingId });
      assert.ok(claim);
      assert.equal(claim.hour, '15:00');
      const indexAfterRecovery = (await bDb.collection('bookings').indexes()).some(
        (i) => i.name === 'court_1_date_1_start_time_1',
      );
      assert.equal(indexAfterRecovery, false);
    }

    // Part B: Unfrozen concurrent write inserting an unclaimed active booking immediately before drop aborts retirement
    {
      const bookitDbName = 'freshcheck_bookit';
      const testDbName = 'freshcheck_test';
      const bDb = client.db(bookitDbName);

      const ownerId = new ObjectId();
      const courtId = new ObjectId();
      await bDb.collection('users').insertOne({ _id: ownerId, email: 'owner2@example.invalid', roles: ['user', 'admin'] });
      await bDb.collection('courts').insertOne({ _id: courtId, owner: ownerId, name: 'Pitch 2', active: true });
      await bDb.collection('bookings').createIndex(
        { court: 1, date: 1, start_time: 1 },
        { unique: true, name: 'court_1_date_1_start_time_1' },
      );

      const dry = await runAtlasConsolidation({ uri, bookitDbName, testDbName, execute: false });
      assert.equal(dry.blocked, false);

      await assert.rejects(
        () =>
          runAtlasConsolidation({
            uri,
            bookitDbName,
            testDbName,
            execute: true,
            confirmTarget: dry.targetFingerprint,
            allowEnv: true,
            retireLegacyBookingIndex: true,
            onAfterStep: async (step, { bookitDb }) => {
              if (step === 'before_legacy_index_drop') {
                await bookitDb.collection('bookings').insertOne({
                  _id: new ObjectId(),
                  court: courtId,
                  user: ownerId,
                  date: '2030-07-02',
                  start_time: '18:00',
                  duration: 1,
                  status: 'confirmed',
                });
              }
            },
          }),
        /fresh pre-drop booking\/claim ownership or index verification failed/,
      );

      const indexStillPresent = (await bDb.collection('bookings').indexes()).some(
        (i) => i.name === 'court_1_date_1_start_time_1',
      );
      assert.equal(indexStillPresent, true, 'Legacy index must stay in place when fresh pre-drop read detects unclaimed booking');
    }
  } finally {
    await client?.close().catch(() => {});
    await replSet.stop().catch(() => {});
  }
});

test('Migration failure modes: blocks BEFORE ANY WRITE on role mismatch, identity collisions, unresolved refs, bad slot ownership, overlaps, and index option mismatches', async () => {
  const replSet = await startIsolatedReplSet();
  let client;

  try {
    const uri = replSet.getUri();
    client = await new MongoClient(uri).connect();

    const resetPair = async (prefix) => {
      const bookitDbName = `${prefix}_bookit`;
      const testDbName = `${prefix}_test`;
      const bDb = client.db(bookitDbName);
      const tDb = client.db(testDbName);
      return { bookitDbName, testDbName, bDb, tDb };
    };

    // Case 0: Mismatched roles on email collision MUST block before ANY write — zero automatic role union
    {
      const { bookitDbName, testDbName, bDb, tDb } = await resetPair('f0');
      const bookitId = new ObjectId();
      const testId = new ObjectId();
      await bDb.collection('users').insertOne({
        _id: bookitId,
        email: 'role-mismatch@example.invalid',
        password: 'sameHash',
        roles: ['user'],
      });
      await tDb.collection('users').insertOne({
        _id: testId,
        email: 'role-mismatch@example.invalid',
        password: 'sameHash',
        roles: ['user', 'admin'],
      });
      await tDb.collection('users').insertOne({
        _id: new ObjectId(),
        email: 'innocent-bystander@example.invalid',
        password: 'hash',
        roles: ['user'],
      });

      const dry = await runAtlasConsolidation({ uri, bookitDbName, testDbName, execute: false });
      assert.equal(dry.blocked, true);
      assert.ok(dry.blockers.some((b) => b.code === 'ROLE_MISMATCH_ON_EMAIL_COLLISION'));
      assert.equal(dry.plan.collisionDecisions[0].rolesDecision, 'blocked_role_mismatch_no_automatic_union');

      const col = dry.plan.emailCollisions[0];
      await assert.rejects(
        () =>
          runAtlasConsolidation({
            uri,
            bookitDbName,
            testDbName,
            execute: true,
            confirmTarget: dry.targetFingerprint,
            allowEnv: true,
            emailCollisionResolutions: [
              {
                emailFingerprint: col.emailFingerprint,
                testUserIdFingerprint: col.testUserIdFingerprint,
                bookitUserIdFingerprint: col.bookitUserIdFingerprint,
                allowBackfillMissingPassword: true,
              },
            ],
          }),
        /ROLE_MISMATCH_ON_EMAIL_COLLISION/,
      );

      // Zero writes occurred & bookit user roles remain strictly ['user']
      assert.equal(await bDb.collection('users').countDocuments(), 1);
      const unchangedBookitUser = await bDb.collection('users').findOne({ _id: bookitId });
      assert.deepEqual(unchangedBookitUser.roles, ['user']);
    }

    // Case 1: Divergent password hashes on email collision blocks even with explicit resolution
    {
      const { bookitDbName, testDbName, bDb, tDb } = await resetPair('f1');
      await bDb.collection('users').insertOne({ _id: new ObjectId(), email: 'a@example.invalid', password: 'hashA', roles: ['user'] });
      await tDb.collection('users').insertOne({ _id: new ObjectId(), email: 'a@example.invalid', password: 'hashB', roles: ['user'] });
      await tDb.collection('users').insertOne({ _id: new ObjectId(), email: 'b@example.invalid', password: 'hashC', roles: ['user'] });
      const dry = await runAtlasConsolidation({ uri, bookitDbName, testDbName, execute: false });
      assert.ok(dry.blockers.some((b) => b.code === 'DIVERGENT_PASSWORD_HASHES_ON_EMAIL_COLLISION'));
      const col = dry.plan.emailCollisions[0];
      await assert.rejects(
        () =>
          runAtlasConsolidation({
            uri,
            bookitDbName,
            testDbName,
            execute: true,
            confirmTarget: dry.targetFingerprint,
            allowEnv: true,
            emailCollisionResolutions: [
              {
                emailFingerprint: col.emailFingerprint,
                testUserIdFingerprint: col.testUserIdFingerprint,
                bookitUserIdFingerprint: col.bookitUserIdFingerprint,
                allowBackfillMissingPassword: true,
              },
            ],
          }),
        /DIVERGENT_PASSWORD_HASHES_ON_EMAIL_COLLISION/,
      );
      assert.equal(await bDb.collection('users').countDocuments(), 1);
    }

    // Case 2: Cross-DB _id collision with differing emails & referralCode collision
    {
      const { bookitDbName, testDbName, bDb, tDb } = await resetPair('f2');
      const sharedId = new ObjectId();
      await bDb.collection('users').insertOne({ _id: sharedId, email: 'one@example.invalid', referralCode: 'REF999' });
      await tDb.collection('users').insertOne({ _id: sharedId, email: 'two@example.invalid', referralCode: 'REF111' });
      await tDb.collection('users').insertOne({ _id: new ObjectId(), email: 'three@example.invalid', referralCode: 'REF999' });
      const dry = await runAtlasConsolidation({ uri, bookitDbName, testDbName, execute: false });
      assert.ok(dry.blockers.some((b) => b.code === 'USER_ID_COLLISION'));
      assert.ok(dry.blockers.some((b) => b.code === 'USER_REFERRAL_CODE_COLLISION'));
      await assert.rejects(
        () => runAtlasConsolidation({ uri, bookitDbName, testDbName, execute: true, confirmTarget: dry.targetFingerprint, allowEnv: true }),
        /USER_ID_COLLISION/,
      );
      assert.equal(await bDb.collection('users').countDocuments(), 1);
    }

    // Case 3: Unresolved court owner, staffAssignment, and booking user
    {
      const { bookitDbName, testDbName, bDb } = await resetPair('f3');
      const danglingOwner = new ObjectId();
      const danglingStaff = new ObjectId();
      const danglingBooker = new ObjectId();
      await bDb.collection('courts').insertOne({
        _id: new ObjectId(),
        owner: danglingOwner,
        staffAssignments: [{ user: danglingStaff, scopes: ['bookings.view'] }],
      });
      await bDb.collection('bookings').insertOne({
        _id: new ObjectId(),
        court: new ObjectId(),
        user: danglingBooker,
        date: '2030-05-02',
        start_time: '10:00',
        duration: 1,
        status: 'confirmed',
      });
      const dry = await runAtlasConsolidation({ uri, bookitDbName, testDbName, execute: false });
      assert.ok(dry.blockers.some((b) => b.code === 'UNRESOLVED_USER_REFERENCE'));
      assert.equal(dry.plan.unresolvedReferences.length, 3);
      await assert.rejects(
        () => runAtlasConsolidation({ uri, bookitDbName, testDbName, execute: true, confirmTarget: dry.targetFingerprint, allowEnv: true }),
        /UNRESOLVED_USER_REFERENCE/,
      );
    }

    // Case 4: Wrong-booking slot claim, orphan claim, and overlapping active bookings
    {
      const { bookitDbName, testDbName, bDb } = await resetPair('f4');
      const owner = new ObjectId();
      const courtId = new ObjectId();
      const bookingA = new ObjectId();
      const bookingB = new ObjectId();
      const wrongBookingId = new ObjectId();
      await bDb.collection('users').insertOne({ _id: owner, email: 'o@example.invalid' });
      await bDb.collection('courts').insertOne({ _id: courtId, owner });
      await bDb.collection('bookings').insertMany([
        { _id: bookingA, court: courtId, user: owner, date: '2030-06-01', start_time: '12:00', duration: 2, status: 'confirmed' },
        { _id: bookingB, court: courtId, user: owner, date: '2030-06-01', start_time: '13:00', duration: 1, status: 'pending' },
      ]);
      await bDb.collection('bookingslotclaims').insertMany([
        { _id: new ObjectId(), booking: wrongBookingId, court: courtId, date: '2030-06-01', hour: '12:00' },
        { _id: new ObjectId(), booking: new ObjectId(), court: courtId, date: '2030-06-01', hour: '19:00' },
      ]);
      const dry = await runAtlasConsolidation({ uri, bookitDbName, testDbName, execute: false });
      assert.ok(dry.blockers.some((b) => b.code === 'ACTIVE_BOOKING_OVERLAP'));
      assert.ok(dry.blockers.some((b) => b.code === 'SLOT_CLAIM_OWNERSHIP_MISMATCH'));
      assert.ok(dry.blockers.some((b) => b.code === 'ORPHAN_OR_CANCELLED_SLOT_CLAIM'));
      await assert.rejects(
        () =>
          runAtlasConsolidation({
            uri,
            bookitDbName,
            testDbName,
            execute: true,
            confirmTarget: dry.targetFingerprint,
            allowEnv: true,
            retireLegacyBookingIndex: true,
          }),
        /ACTIVE_BOOKING_OVERLAP/,
      );
    }

    // Case 5: Non-unique booking_slot_ownership index & conflicting paystackLastEventId_1 options block legacy index drop
    {
      const { bookitDbName, testDbName, bDb } = await resetPair('f5');
      await bDb.collection('bookings').createIndex(
        { court: 1, date: 1, start_time: 1 },
        { unique: true, name: 'court_1_date_1_start_time_1' },
      );
      await bDb.collection('bookings').createIndex(
        { paystackLastEventId: 1 },
        { sparse: true, name: 'paystackLastEventId_1' },
      );
      await bDb.collection('bookingslotclaims').createIndex(
        { court: 1, date: 1, hour: 1 },
        { unique: false, name: 'booking_slot_ownership' },
      );
      const dry = await runAtlasConsolidation({ uri, bookitDbName, testDbName, execute: false });
      assert.ok(dry.blockers.some((b) => b.code === 'INVALID_SLOT_OWNERSHIP_INDEX_OPTIONS'));
      assert.ok(dry.blockers.some((b) => b.code === 'PAYSTACK_INDEX_OPTIONS_CONFLICT'));
      await assert.rejects(
        () =>
          runAtlasConsolidation({
            uri,
            bookitDbName,
            testDbName,
            execute: true,
            confirmTarget: dry.targetFingerprint,
            allowEnv: true,
            retireLegacyBookingIndex: true,
          }),
        /INVALID_SLOT_OWNERSHIP_INDEX_OPTIONS/,
      );
      const stillPresent = (await bDb.collection('bookings').indexes()).some(
        (i) => i.name === 'court_1_date_1_start_time_1',
      );
      assert.equal(stillPresent, true, 'Legacy index must never drop when replacement index options are invalid');
    }

    // Case 6: googleapiconfigs missing apiKey & unexpected populated test.courts block writes; sanitizeErrorMessage redacts URIs/emails/dupKey
    {
      const { bookitDbName, testDbName, bDb, tDb } = await resetPair('f6');
      await tDb.collection('googleapiconfigs').insertOne({ _id: new ObjectId(), serviceKey: 'legacy_only' });
      await tDb.collection('courts').insertOne({ _id: new ObjectId(), name: 'Rogue Test Court' });
      const dry = await runAtlasConsolidation({ uri, bookitDbName, testDbName, execute: false });
      assert.ok(dry.blockers.some((b) => b.code === 'MISSING_GOOGLE_API_KEY_FIELD'));
      assert.ok(dry.blockers.some((b) => b.code === 'UNEXPECTED_POPULATED_TEST_COLLECTION'));
      await assert.rejects(
        () => runAtlasConsolidation({ uri, bookitDbName, testDbName, execute: true, confirmTarget: dry.targetFingerprint, allowEnv: true }),
        /MISSING_GOOGLE_API_KEY_FIELD/,
      );
      assert.equal(await bDb.collection('googleapiconfigs').countDocuments(), 0);

      const scrubbed = sanitizeErrorMessage(
        new Error('E11000 duplicate key error mongodb+srv://user:pass@host.example/db dup key: { email: "secret@example.com" }'),
      );
      assert.equal(scrubbed.includes('pass'), false);
      assert.equal(scrubbed.includes('secret@example.com'), false);
      assert.equal(scrubbed.includes('mongodb://<redacted>'), true);
      assert.equal(scrubbed.includes('dup key: {<redacted>}'), true);
    }
  } finally {
    await client?.close().catch(() => {});
    await replSet.stop().catch(() => {});
  }
});
