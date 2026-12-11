import assert from 'node:assert/strict';
import test from 'node:test';
import bcrypt from 'bcryptjs';
import mongoose from 'mongoose';
import { MongoMemoryReplSet } from 'mongodb-memory-server-core';
import { MongoClient, ObjectId } from 'mongodb';
import { runAtlasConsolidation, sanitizeErrorMessage } from '../../scripts/consolidate-atlas-bookit.mjs';
import User from '../../models/User.js';
import Court from '../../models/Court.js';
import Booking from '../../models/Booking.js';
import BookingSlotClaim from '../../models/BookingSlotClaim.js';
import { createReservationWithClaims, updateReservation } from '../../lib/bookings/reservationOwnership.js';
import { bookingScopeForAdmin, operatorPermissionsForCourt } from '../../lib/bookings/arenaAccess.js';
import { buildReservationEmail } from '../../lib/messaging/bookingReservationEmail.js';

const GOOGLE_API_KEYS = ['maps', 'calendar', 'analytics', 'recaptcha', 'youtube', 'sheets', 'gmail', 'search'];

async function startIsolatedReplSet() {
  const mongodArgs = process.platform === 'win32' ? [] : ['--nounixsocket'];
  return MongoMemoryReplSet.create({
    replSet: { count: 1, storageEngine: 'wiredTiger', args: mongodArgs },
  });
}

test('Isolated cutover & rollback rehearsal: preserves accounts/roles/4 courts, reconciles slots, verifies operator view & receipt, and exercises rollback', async () => {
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

    // Seed bookit (matching live split-brain shape: 1 owner without password, 4 courts, 2 bookings, legacy index)
    await bookitDb.collection('users').insertOne({
      _id: bookitAdminId,
      name: 'Bookit Admin',
      email: 'rkholofelo@gmail.com',
      roles: ['user', 'security_guard', 'manager', 'admin'],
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
      { _id: new ObjectId(), court: court1Id, user: bookitAdminId, date: '2030-05-01', start_time: '11:00', duration: 1, total_price: 400, status: 'cancelled' },
      { _id: confirmedBookingId, court: court1Id, user: playerId, date: '2030-05-01', start_time: '14:00', duration: 1, total_price: 400, status: 'confirmed' },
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

    // Seed test (14 users incl. 1 colliding email, 8 googleapiconfigs with real apiKey enum, 7 subscribers, pageviews)
    const testUsers = [
      {
        _id: testDuplicateAdminId,
        name: 'Duplicate Super',
        email: 'rkholofelo@gmail.com',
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
        roles: ['user'],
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

    // Pre-cutover snapshot of test & bookit users for rollback rehearsal
    const preCutoverTestUsersSnapshot = await testDb.collection('users').find({}).toArray();

    // 1. Read-only dry-run reports collision, maps populated collections, and leaks zero raw PII / apiKey strings
    const dryRun = await runAtlasConsolidation({ uri, execute: false });
    assert.equal(dryRun.readOnly, true);
    assert.equal(dryRun.productionWrites, 0);
    assert.equal(dryRun.blocked, true);
    assert.ok(dryRun.blockers.some((b) => b.code === 'UNRECONCILED_EMAIL_COLLISION'));
    assert.equal(dryRun.plan.missingUsersToCopyCount, 13);
    assert.equal(dryRun.plan.emailCollisions.length, 1);
    assert.equal(dryRun.plan.emailCollisions[0].passwordState, 'bookit_missing_password');
    assert.equal(dryRun.plan.courtOwnersResolvedAfterReconciliation, 4);
    assert.equal(dryRun.plan.missingGoogleApiConfigsCount, 8);
    assert.equal(dryRun.plan.missingNewsletterSubscribersCount, 7);
    assert.equal(dryRun.plan.missingSlotClaimsToBackfillCount, 1);
    assert.equal(dryRun.plan.paystackIndexCheckBefore.valid, true);
    assert.equal(dryRun.collectionImpactMap.pageviews.disposition, 'analytics_historical_in_test_retain_archive');
    assert.equal(dryRun.collectionImpactMap.featureaccesses.disposition, 'authoritative_in_bookit');
    assert.equal(dryRun.collectionImpactMap.bookingdeliveries.disposition, 'authoritative_in_bookit');

    const serializedDryRun = JSON.stringify(dryRun);
    assert.equal(serializedDryRun.includes('rkholofelo@gmail.com'), false);
    assert.equal(serializedDryRun.includes('player@example.invalid'), false);
    assert.equal(serializedDryRun.includes(ownerHash), false);
    assert.equal(serializedDryRun.includes('"maps"'), false);
    assert.equal(serializedDryRun.includes('"calendar"'), false);

    // 2. Default --execute MUST block BEFORE any write while email collision is un-reconciled
    await assert.rejects(
      () =>
        runAtlasConsolidation({
          uri,
          execute: true,
          confirmTarget: dryRun.targetFingerprint,
          allowEnv: true,
          reconcileEmailCollisions: false,
        }),
      /UNRECONCILED_EMAIL_COLLISION/,
    );
    assert.equal(await bookitDb.collection('users').countDocuments(), 1);
    assert.equal(await bookitDb.collection('googleapiconfigs').countDocuments(), 0);

    // 3. Step A: Execute consolidation with explicit collision reconciliation (legacy index NOT dropped yet)
    const stepA = await runAtlasConsolidation({
      uri,
      execute: true,
      confirmTarget: dryRun.targetFingerprint,
      allowEnv: true,
      reconcileEmailCollisions: true,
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

    // 4. Step B: Gated legacy index retirement after ownership & replacement index verification
    const stepB = await runAtlasConsolidation({
      uri,
      execute: true,
      confirmTarget: dryRun.targetFingerprint,
      allowEnv: true,
      reconcileEmailCollisions: true,
      retireLegacyBookingIndex: true,
    });
    assert.equal(stepB.actionsExecuted.postBackfillOwnershipVerified, true);
    assert.equal(stepB.actionsExecuted.legacyBookingIndexDropped, true);

    // Idempotent re-run performs zero writes
    const stepC = await runAtlasConsolidation({
      uri,
      execute: true,
      confirmTarget: dryRun.targetFingerprint,
      allowEnv: true,
      reconcileEmailCollisions: true,
      retireLegacyBookingIndex: true,
    });
    assert.equal(stepC.productionWrites, 0);

    // 5. Post-cutover application verification via Mongoose models on isolated bookit DB
    await mongoose.connect(uri, { dbName: 'bookit', bufferCommands: false });
    try {
      const reconciledOwner = await User.findOne({ email: 'rkholofelo@gmail.com' });
      assert.ok(reconciledOwner);
      assert.equal(String(reconciledOwner._id), String(bookitAdminId));
      assert.equal(await reconciledOwner.comparePassword('OwnerPass#2026'), true);
      assert.ok(reconciledOwner.roles.includes('admin'));

      const migratedPlayer = await User.findOne({ email: 'player@example.invalid' });
      assert.ok(migratedPlayer);
      assert.equal(String(migratedPlayer._id), String(playerId));
      assert.equal(await migratedPlayer.comparePassword('PlayerPass#2026'), true);
      assert.deepEqual(migratedPlayer.roles, ['user']);

      const migratedGuard = await User.findOne({ email: 'guard@example.invalid' });
      assert.ok(migratedGuard);
      assert.equal(String(migratedGuard._id), String(guardId));
      assert.equal(await migratedGuard.comparePassword('GuardPass#2026'), true);
      assert.ok(migratedGuard.roles.includes('security_guard'));

      // All 4 courts resolve cleanly
      const allCourts = await Court.find({ active: { $ne: false } }).lean();
      assert.equal(allCourts.length, 4);
      assert.ok(allCourts.every((c) => String(c.owner) === String(bookitAdminId)));

      // Rebook previously cancelled 11:00 slot (proves legacy index retirement worked)
      const courtDoc = await Court.findById(court1Id);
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

      // Operator visibility: owner & delegated guard see booking; other arena admin does NOT
      const guardSession = { user: { id: String(guardId), email: 'guard@example.invalid', activeRole: 'security_guard', roles: ['user', 'security_guard'] } };
      const otherAdminSession = { user: { id: String(otherAdminId), email: 'other-admin@example.invalid', activeRole: 'admin', roles: ['user', 'admin'] } };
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

      const rebooked = await createReservationWithClaims({
        court: courtDoc,
        date: '2030-05-01',
        start_time: '11:00',
        duration: 1,
        bookingFields: {
          user: migratedPlayer._id,
          total_price: 400,
          status: 'confirmed',
          paymentStatus: 'reserved',
        },
      });
      assert.equal(await BookingSlotClaim.countDocuments({ booking: rebooked.booking._id }), 1);

      // 6. Rollback rehearsal: prove post-cutover password/role edit requires full upsert (not insert-only)
      const cutoverTime = new Date();
      const newPasswordHash = await bcrypt.hash('PostCutoverNew#2026', 8);
      await bookitDb.collection('users').updateOne(
        { _id: playerId },
        { $set: { password: newPasswordHash, roles: ['user', 'manager'], updatedAt: new Date(cutoverTime.getTime() + 1000) } },
      );

      // Demonstrate insert-only copy fails to capture post-cutover password/role edits back to test
      const modifiedPlayer = await bookitDb.collection('users').findOne({ _id: playerId });
      await testDb.collection('users').updateOne(
        { email: modifiedPlayer.email },
        { $setOnInsert: modifiedPlayer },
        { upsert: true },
      );
      const staleTestPlayer = await testDb.collection('users').findOne({ _id: playerId });
      assert.equal(staleTestPlayer.password, playerHash, 'Insert-only delta leaves stale password hash in test');
      assert.deepEqual(staleTestPlayer.roles, ['user'], 'Insert-only delta leaves stale roles in test');

      // Explicit rollback reconciliation ($set under write freeze) preserves post-cutover password + role edits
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

test('Migration failure modes: blocks BEFORE ANY WRITE on identity collisions, unresolved refs, bad slot ownership, overlaps, and index option mismatches', async () => {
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

    // Case 1: Divergent password hashes on email collision blocks even with reconcileEmailCollisions: true
    {
      const { bookitDbName, testDbName, bDb, tDb } = await resetPair('f1');
      await bDb.collection('users').insertOne({ _id: new ObjectId(), email: 'a@example.invalid', password: 'hashA' });
      await tDb.collection('users').insertOne({ _id: new ObjectId(), email: 'a@example.invalid', password: 'hashB' });
      await tDb.collection('users').insertOne({ _id: new ObjectId(), email: 'b@example.invalid', password: 'hashC' });
      const dry = await runAtlasConsolidation({ uri, bookitDbName, testDbName, execute: false, reconcileEmailCollisions: true });
      assert.ok(dry.blockers.some((b) => b.code === 'DIVERGENT_PASSWORD_HASHES_ON_EMAIL_COLLISION'));
      await assert.rejects(
        () =>
          runAtlasConsolidation({
            uri,
            bookitDbName,
            testDbName,
            execute: true,
            confirmTarget: dry.targetFingerprint,
            allowEnv: true,
            reconcileEmailCollisions: true,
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

    // Case 3: Unresolved court owner, staffAssignment, booking user, and referredBy colliding test _id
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
      const stillPresent = (await bDb.collection('bookings').indexes()).some((i) => i.name === 'court_1_date_1_start_time_1');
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
