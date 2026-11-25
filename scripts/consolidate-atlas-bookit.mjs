#!/usr/bin/env node

// Consolidates split-brain `test` and `bookit` collections into `bookit`.
// Defaults strictly to read-only `--dry-run`. Executing writes requires BOTH
// `--execute` AND `--confirm-target=<targetFingerprint>` AND
// `BOOKIT_ALLOW_ATLAS_CONSOLIDATION=true`. Outputs strictly sanitized metadata.
import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { MongoClient } from 'mongodb';

const COLLECTIONS = [
  'courts',
  'users',
  'bookings',
  'bookingslotclaims',
  'featureaccesses',
  'googleapiconfigs',
  'newslettersubscribers',
];

const fingerprint = (value) =>
  createHash('sha256').update(String(value)).digest('hex').slice(0, 12);

async function collectionStats(db, name) {
  const exists = await db.listCollections({ name }, { nameOnly: true }).hasNext();
  if (!exists) return { exists: false, count: 0, indexes: [] };
  const [count, rawIndexes] = await Promise.all([
    db.collection(name).countDocuments(),
    db.collection(name).indexes(),
  ]);
  return {
    exists: true,
    count,
    indexes: rawIndexes.map((idx) => ({
      name: idx.name,
      key: idx.key,
      unique: Boolean(idx.unique),
      sparse: Boolean(idx.sparse),
    })),
  };
}

function configKey(doc) {
  if (doc?.serviceKey) return `serviceKey:${String(doc.serviceKey).trim().toLowerCase()}`;
  if (doc?.key) return `key:${String(doc.key).trim().toLowerCase()}`;
  if (doc?.name) return `name:${String(doc.name).trim().toLowerCase()}`;
  return `id:${String(doc._id)}`;
}

function hoursForSlot(startTime, duration) {
  if (!/^(?:[01]\d|2[0-3]):00$/.test(String(startTime || ''))) return [];
  const dur = Number(duration);
  if (!Number.isInteger(dur) || dur < 1 || dur > 12) return [];
  const baseHour = Number(startTime.slice(0, 2));
  return Array.from({ length: dur }, (_, offset) => String(baseHour + offset).padStart(2, '0') + ':00');
}

export async function runAtlasConsolidation({
  uri,
  bookitDbName = 'bookit',
  testDbName = 'test',
  execute = false,
  confirmTarget = '',
  allowEnv = process.env.BOOKIT_ALLOW_ATLAS_CONSOLIDATION === 'true',
  outPath = null,
} = {}) {
  if (!uri) {
    throw new Error('No MongoDB URI provided.');
  }
  const parsed = new URL(uri);
  const host = parsed.hostname || 'unknown-host';
  const targetFingerprint = fingerprint(`${host}/${bookitDbName}`);

  if (execute) {
    if (!allowEnv) {
      throw new Error('Refusing --execute without BOOKIT_ALLOW_ATLAS_CONSOLIDATION=true.');
    }
    if (confirmTarget !== targetFingerprint) {
      throw new Error(
        `Refusing --execute: --confirm-target (${confirmTarget || 'missing'}) does not match targetFingerprint (${targetFingerprint}).`
      );
    }
  }

  let client;
  try {
    client = new MongoClient(uri, { serverSelectionTimeoutMS: 8000, connectTimeoutMS: 8000 });
    await client.connect();
    const bookitDb = client.db(bookitDbName);
    const testDb = client.db(testDbName);

    const readStats = async (db) => {
      const entries = await Promise.all(COLLECTIONS.map(async (c) => [c, await collectionStats(db, c)]));
      return Object.fromEntries(entries);
    };

    const [beforeBookit, beforeTest] = await Promise.all([readStats(bookitDb), readStats(testDb)]);

    const [bookitUsers, testUsers, bookitConfigs, testConfigs, bookitSubs, testSubs, bookitCourts, activeBookings] =
      await Promise.all([
        bookitDb.collection('users').find({}, { projection: { _id: 1, email: 1 } }).toArray(),
        testDb.collection('users').find({}).toArray(),
        bookitDb.collection('googleapiconfigs').find({}, { projection: { _id: 1, serviceKey: 1, key: 1, name: 1 } }).toArray(),
        testDb.collection('googleapiconfigs').find({}).toArray(),
        bookitDb.collection('newslettersubscribers').find({}, { projection: { _id: 1, email: 1 } }).toArray(),
        testDb.collection('newslettersubscribers').find({}).toArray(),
        bookitDb.collection('courts').find({}, { projection: { _id: 1, owner: 1 } }).toArray(),
        bookitDb.collection('bookings').find({ status: { $ne: 'cancelled' } }, { projection: { _id: 1, court: 1, date: 1, start_time: 1, duration: 1 } }).toArray(),
      ]);

    const bookitEmails = new Set(bookitUsers.map((u) => String(u.email || '').trim().toLowerCase()).filter(Boolean));
    const bookitUserIds = new Set(bookitUsers.map((u) => String(u._id)));

    const usersToCopy = [];
    const collidingUsersSkipped = [];
    for (const u of testUsers) {
      const normEmail = String(u.email || '').trim().toLowerCase();
      if ((normEmail && bookitEmails.has(normEmail)) || bookitUserIds.has(String(u._id))) {
        collidingUsersSkipped.push({
          testUserIdFingerprint: fingerprint(u._id),
          emailFingerprint: normEmail ? fingerprint(normEmail) : null,
          reason: 'already_exists_in_bookit_preserved_owner_id',
        });
      } else {
        usersToCopy.push(u);
      }
    }

    const bookitConfigKeys = new Set(bookitConfigs.map(configKey));
    const configsToCopy = testConfigs.filter((doc) => !bookitConfigKeys.has(configKey(doc)));

    const bookitSubEmails = new Set(bookitSubs.map((s) => String(s.email || '').trim().toLowerCase()).filter(Boolean));
    const bookitSubIds = new Set(bookitSubs.map((s) => String(s._id)));
    const subsToCopy = testSubs.filter((s) => {
      const em = String(s.email || '').trim().toLowerCase();
      return !(em && bookitSubEmails.has(em)) && !bookitSubIds.has(String(s._id));
    });

    const resolvedCourtOwnersBefore = bookitCourts.filter((c) => c.owner && bookitUserIds.has(String(c.owner))).length;
    const legacyBookingIndexPresentBefore = beforeBookit.bookings.indexes.some((i) => i.name === 'court_1_date_1_start_time_1');
    const slotOwnershipIndexPresentBefore = beforeBookit.bookingslotclaims.indexes.some((i) => i.name === 'booking_slot_ownership');

    const existingClaims = await bookitDb.collection('bookingslotclaims').find({}, { projection: { court: 1, date: 1, hour: 1 } }).toArray();
    const existingClaimKeys = new Set(existingClaims.map((c) => `${c.court}:${c.date}:${c.hour}`));
    const missingSlotClaims = [];
    for (const booking of activeBookings) {
      for (const hour of hoursForSlot(booking.start_time, booking.duration)) {
        const key = `${booking.court}:${booking.date}:${hour}`;
        if (!existingClaimKeys.has(key)) {
          existingClaimKeys.add(key);
          missingSlotClaims.push({
            booking: booking._id,
            court: booking.court,
            date: booking.date,
            hour,
            createdAt: new Date(),
            updatedAt: new Date(),
          });
        }
      }
    }

    const actionsExecuted = {
      usersInserted: 0,
      googleApiConfigsInserted: 0,
      newsletterSubscribersInserted: 0,
      slotClaimsBackfilled: 0,
      slotOwnershipIndexEnsured: false,
      legacyBookingIndexDropped: false,
    };

    if (execute) {
      if (!slotOwnershipIndexPresentBefore) {
        await bookitDb.collection('bookingslotclaims').createIndex(
          { court: 1, date: 1, hour: 1 },
          { unique: true, name: 'booking_slot_ownership' }
        );
        actionsExecuted.slotOwnershipIndexEnsured = true;
      }

      for (const claim of missingSlotClaims) {
        const res = await bookitDb.collection('bookingslotclaims').updateOne(
          { court: claim.court, date: claim.date, hour: claim.hour },
          { $setOnInsert: claim },
          { upsert: true }
        );
        if (res.upsertedCount > 0) actionsExecuted.slotClaimsBackfilled += 1;
      }

      for (const userDoc of usersToCopy) {
        const { _id, ...rest } = userDoc;
        const normEmail = String(rest.email || '').trim().toLowerCase();
        const filter = normEmail ? { email: normEmail } : { _id };
        const res = await bookitDb.collection('users').updateOne(
          filter,
          { $setOnInsert: { _id, ...rest } },
          { upsert: true }
        );
        if (res.upsertedCount > 0) actionsExecuted.usersInserted += 1;
      }

      for (const cfgDoc of configsToCopy) {
        try {
          await bookitDb.collection('googleapiconfigs').insertOne(cfgDoc);
          actionsExecuted.googleApiConfigsInserted += 1;
        } catch (err) {
          if (err?.code !== 11000) throw err;
        }
      }

      for (const subDoc of subsToCopy) {
        const { _id, ...rest } = subDoc;
        const normEmail = String(rest.email || '').trim().toLowerCase();
        const filter = normEmail ? { email: normEmail } : { _id };
        const res = await bookitDb.collection('newslettersubscribers').updateOne(
          filter,
          { $setOnInsert: { _id, ...rest } },
          { upsert: true }
        );
        if (res.upsertedCount > 0) actionsExecuted.newsletterSubscribersInserted += 1;
      }

      if (legacyBookingIndexPresentBefore) {
        await bookitDb.collection('bookings').dropIndex('court_1_date_1_start_time_1');
        actionsExecuted.legacyBookingIndexDropped = true;
      }
    }

    const [afterBookit, afterTest] = execute
      ? await Promise.all([readStats(bookitDb), readStats(testDb)])
      : [beforeBookit, beforeTest];

    const totalWrites = execute
      ? actionsExecuted.usersInserted +
        actionsExecuted.googleApiConfigsInserted +
        actionsExecuted.newsletterSubscribersInserted +
        actionsExecuted.slotClaimsBackfilled +
        (actionsExecuted.slotOwnershipIndexEnsured ? 1 : 0) +
        (actionsExecuted.legacyBookingIndexDropped ? 1 : 0)
      : 0;

    const report = {
      schemaVersion: 1,
      observedAt: new Date().toISOString(),
      mode: execute ? 'execute' : 'dry-run',
      readOnly: !execute,
      productionWrites: totalWrites,
      targetFingerprint,
      bookitDb: bookitDbName,
      testDb: testDbName,
      plan: {
        missingUsersToCopyCount: usersToCopy.length,
        collidingUsersPreservedInBookit: collidingUsersSkipped,
        missingGoogleApiConfigsCount: configsToCopy.length,
        missingNewsletterSubscribersCount: subsToCopy.length,
        missingSlotClaimsToBackfillCount: missingSlotClaims.length,
        courtCountInBookit: bookitCourts.length,
        courtOwnersResolvedInBookitUsers: resolvedCourtOwnersBefore,
        slotOwnershipIndexPresentBefore,
        legacyBookingIndexPresentBefore,
      },
      before: { bookit: beforeBookit, test: beforeTest },
      after: { bookit: afterBookit, test: afterTest },
      actionsExecuted,
    };

    if (outPath) {
      const resolved = path.resolve(outPath);
      await mkdir(path.dirname(resolved), { recursive: true });
      await writeFile(resolved, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
    }

    return report;
  } finally {
    await client?.close().catch(() => {});
  }
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  const args = process.argv.slice(2);
  const execute = args.includes('--execute');
  const confirmArg = args.find((a) => a.startsWith('--confirm-target='));
  const confirmTarget = confirmArg ? confirmArg.split('=', 2)[1] : '';
  const outIdx = args.indexOf('--out');
  const outPath = outIdx >= 0 ? args[outIdx + 1] : null;
  const uriVar = ['MONGODB_URI', 'MONGODB_DIRECT_URI', 'MONGODB_URI_DIRECT', 'DATABASE_URL'].find(
    (name) => process.env[name]
  );

  if (!uriVar) {
    console.error('No MongoDB URI configured in process environment.');
    process.exit(2);
  }

  runAtlasConsolidation({ uri: process.env[uriVar], execute, confirmTarget, outPath })
    .then((report) => {
      console.log(JSON.stringify(report, null, 2));
    })
    .catch((err) => {
      console.error(err.message);
      process.exit(1);
    });
}
