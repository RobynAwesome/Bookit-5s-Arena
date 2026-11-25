import assert from 'node:assert/strict';
import test from 'node:test';
import { MongoMemoryReplSet } from 'mongodb-memory-server-core';
import { MongoClient, ObjectId } from 'mongodb';
import { runAtlasConsolidation } from '../../scripts/consolidate-atlas-bookit.mjs';

test('Atlas consolidation dry-run leaves DB untouched and execute resolves split-brain + legacy unique index idempotently', async () => {
  const mongodArgs = process.platform === 'win32' ? [] : ['--nounixsocket'];
  const replSet = await MongoMemoryReplSet.create({
    replSet: { count: 1, storageEngine: 'wiredTiger', args: mongodArgs },
  });
  let client;

  try {
    const uri = replSet.getUri();
    client = await new MongoClient(uri).connect();
    const bookitDb = client.db('bookit');
    const testDb = client.db('test');

    const bookitAdminId = new ObjectId('69b2cdff969f461c1dbc1fbc');
    const testDuplicateAdminId = new ObjectId();
    const courtId = new ObjectId();

    await bookitDb.collection('users').insertOne({
      _id: bookitAdminId,
      name: 'Bookit Admin',
      email: 'rkholofelo@gmail.com',
      roles: ['user', 'security_guard', 'manager', 'admin'],
    });
    await bookitDb.collection('courts').insertMany([
      { _id: courtId, owner: bookitAdminId, name: 'Premier Court', price_per_hour: 400 },
      { _id: new ObjectId(), owner: bookitAdminId, name: 'Second Court', price_per_hour: 400 },
      { _id: new ObjectId(), owner: bookitAdminId, name: 'Third Court', price_per_hour: 400 },
      { _id: new ObjectId(), owner: bookitAdminId, name: 'Fourth Court', price_per_hour: 400 },
    ]);
    await bookitDb.collection('bookings').createIndex(
      { court: 1, date: 1, start_time: 1 },
      { unique: true, name: 'court_1_date_1_start_time_1' }
    );
    await bookitDb.collection('featureaccesses').insertOne({ featureKey: 'admin.bookings.view', defaultEnabled: true });

    const cancelledBookingId = new ObjectId();
    await bookitDb.collection('bookings').insertMany([
      { _id: cancelledBookingId, court: courtId, date: '2030-05-01', start_time: '11:00', duration: 1, status: 'cancelled' },
      { _id: new ObjectId(), court: courtId, date: '2030-05-01', start_time: '14:00', duration: 1, status: 'confirmed' },
    ]);

    // Pre-migration defect: cancelling a booking leaves legacy court_1_date_1_start_time_1 blocking reuse
    await assert.rejects(
      () =>
        bookitDb.collection('bookings').insertOne({
          _id: new ObjectId(),
          court: courtId,
          date: '2030-05-01',
          start_time: '11:00',
          duration: 1,
          status: 'pending',
        }),
      (err) => err?.code === 11000
    );

    const testUsers = [
      { _id: testDuplicateAdminId, name: 'Duplicate Super', email: 'rkholofelo@gmail.com', roles: ['user', 'admin'] },
      { _id: new ObjectId(), name: 'Venue Guard', email: 'rkholofelo@kopanolabs.com', roles: ['user', 'security_guard', 'admin'] },
      ...Array.from({ length: 10 }, (_, idx) => ({
        _id: new ObjectId(),
        name: `Player ${idx + 1}`,
        email: `player${idx + 1}@example.invalid`,
        roles: ['user'],
      })),
    ];
    await testDb.collection('users').insertMany(testUsers);
    await testDb.collection('googleapiconfigs').insertMany(
      Array.from({ length: 8 }, (_, idx) => ({ _id: new ObjectId(), serviceKey: `svc_${idx + 1}` }))
    );
    await testDb.collection('newslettersubscribers').insertMany(
      Array.from({ length: 7 }, (_, idx) => ({ _id: new ObjectId(), email: `sub${idx + 1}@example.invalid` }))
    );

    const dryRun = await runAtlasConsolidation({ uri, execute: false });
    assert.equal(dryRun.readOnly, true);
    assert.equal(dryRun.productionWrites, 0);
    assert.equal(dryRun.plan.missingUsersToCopyCount, 11);
    assert.equal(dryRun.plan.collidingUsersPreservedInBookit.length, 1);
    assert.equal(dryRun.plan.missingGoogleApiConfigsCount, 8);
    assert.equal(dryRun.plan.missingNewsletterSubscribersCount, 7);
    assert.equal(dryRun.plan.legacyBookingIndexPresentBefore, true);
    assert.equal(dryRun.plan.slotOwnershipIndexPresentBefore, false);
    assert.equal(dryRun.plan.missingSlotClaimsToBackfillCount, 1);
    assert.equal(await bookitDb.collection('users').countDocuments(), 1);

    await assert.rejects(
      () =>
        runAtlasConsolidation({
          uri,
          execute: true,
          confirmTarget: dryRun.targetFingerprint,
          allowEnv: false,
        }),
      /Refusing --execute/
    );

    const executed = await runAtlasConsolidation({
      uri,
      execute: true,
      confirmTarget: dryRun.targetFingerprint,
      allowEnv: true,
    });
    assert.equal(executed.readOnly, false);
    assert.equal(executed.actionsExecuted.usersInserted, 11);
    assert.equal(executed.actionsExecuted.googleApiConfigsInserted, 8);
    assert.equal(executed.actionsExecuted.newsletterSubscribersInserted, 7);
    assert.equal(executed.actionsExecuted.slotClaimsBackfilled, 1);
    assert.equal(executed.actionsExecuted.slotOwnershipIndexEnsured, true);
    assert.equal(executed.actionsExecuted.legacyBookingIndexDropped, true);

    assert.equal(await bookitDb.collection('users').countDocuments(), 12);
    const preservedOwner = await bookitDb.collection('users').findOne({ email: 'rkholofelo@gmail.com' });
    assert.equal(String(preservedOwner._id), String(bookitAdminId));
    assert.equal(await bookitDb.collection('courts').countDocuments({ owner: bookitAdminId }), 4);
    assert.equal(await testDb.collection('users').countDocuments(), 12);

    // Idempotent second run makes zero writes
    const secondRun = await runAtlasConsolidation({
      uri,
      execute: true,
      confirmTarget: dryRun.targetFingerprint,
      allowEnv: true,
    });
    assert.equal(secondRun.productionWrites, 0);

    // Cancelled slot can now be rebooked, while active slot overlap is blocked by booking_slot_ownership
    await bookitDb.collection('bookings').insertOne({
      _id: new ObjectId(),
      court: courtId,
      date: '2030-05-01',
      start_time: '11:00',
      duration: 1,
      status: 'pending',
    });
    await assert.rejects(
      () =>
        bookitDb.collection('bookingslotclaims').insertOne({
          booking: new ObjectId(),
          court: courtId,
          date: '2030-05-01',
          hour: '14:00',
        }),
      (err) => err?.code === 11000
    );
  } finally {
    await client?.close().catch(() => {});
    await replSet.stop().catch(() => {});
  }
});
