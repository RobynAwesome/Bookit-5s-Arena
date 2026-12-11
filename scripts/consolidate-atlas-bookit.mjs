#!/usr/bin/env node

// Consolidates split-brain `test` and `bookit` collections into `bookit`.
// Defaults strictly to read-only `--dry-run`. Executing writes requires BOTH
// `--execute` AND `--confirm-target=<targetFingerprint>` AND
// `BOOKIT_ALLOW_ATLAS_CONSOLIDATION=true`.
// - Replaces global collision approval with explicit per-record resolutions tied to
//   exact reviewed (emailFingerprint, testUserIdFingerprint, bookitUserIdFingerprint).
// - Blocks automatic role unions or privilege changes (ROLE_MISMATCH_ON_EMAIL_COLLISION).
// - Blocks BEFORE ANY WRITE whenever unresolved collisions, dangling references,
//   slot-claim ownership mismatches, active overlaps, or index option mismatches exist.
// - Immediately before dropping `court_1_date_1_start_time_1`, freshly rereads BOTH
//   active `bookit.bookings` AND `bookit.bookingslotclaims` plus live index options together.
// - Outputs strictly redacted metadata (counts, index specs, 12-char SHA-256 fingerprints).
import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { MongoClient } from 'mongodb';
import { normalizeRoles } from '../lib/roles.js';

const TRACKED_COLLECTIONS = [
  'courts',
  'users',
  'bookings',
  'bookingslotclaims',
  'featureaccesses',
  'bookingdeliveries',
  'accountwelcomedeliveries',
  'googleapiconfigs',
  'newslettersubscribers',
  'pageviews',
];

const AUTHORITATIVE_BOOKIT_ONLY_COLLECTIONS = [
  'courts',
  'bookings',
  'bookingslotclaims',
  'featureaccesses',
  'bookingdeliveries',
  'accountwelcomedeliveries',
];

const ARCHIVE_OR_OPTIONAL_TEST_COLLECTIONS = new Set(['pageviews']);

const fingerprint = (value) =>
  createHash('sha256').update(String(value)).digest('hex').slice(0, 12);

export function sanitizeErrorMessage(error) {
  const code = error?.code !== undefined ? `code=${error.code} ` : '';
  const raw = String(error?.message || error || 'Unknown error');
  const redacted = raw
    .replace(/mongodb(?:\+srv)?:\/\/[^\s'"]+/gi, 'mongodb://<redacted>')
    .replace(/dup key:\s*\{[^}]*\}/gi, 'dup key: {<redacted>}')
    .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, '<redacted-email>');
  return `${code}${redacted}`.trim();
}

export function parseEmailCollisionResolutionArg(arg) {
  // Format: <emailFp>:<testIdFp>:<bookitIdFp>[:backfill-missing-password]
  const parts = String(arg || '').split(':').map((p) => p.trim());
  if (
    parts.length < 3 ||
    parts.length > 4 ||
    !parts[0] ||
    !parts[1] ||
    !parts[2] ||
    (parts.length === 4 && parts[3] !== 'backfill-missing-password')
  ) {
    throw new Error(
      'Invalid --reconcile-email format. Expected <emailFingerprint>:<testUserIdFingerprint>:<bookitUserIdFingerprint>[:backfill-missing-password].',
    );
  }
  return {
    emailFingerprint: parts[0],
    testUserIdFingerprint: parts[1],
    bookitUserIdFingerprint: parts[2],
    allowBackfillMissingPassword: parts[3] === 'backfill-missing-password',
  };
}

function stableJson(value) {
  if (value === null || value === undefined) return 'null';
  if (typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  const entries = Object.keys(value)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${stableJson(value[k])}`);
  return `{${entries.join(',')}}`;
}

function keyOrderEquals(actualKey, expectedEntries) {
  if (!actualKey || typeof actualKey !== 'object') return false;
  const actualEntries = Object.entries(actualKey);
  if (actualEntries.length !== expectedEntries.length) return false;
  return expectedEntries.every(
    ([expK, expV], idx) => actualEntries[idx][0] === expK && actualEntries[idx][1] === expV,
  );
}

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
      partialFilterExpression: idx.partialFilterExpression || null,
    })),
  };
}

function hoursForSlot(startTime, duration) {
  if (!/^(?:[01]\d|2[0-3]):00$/.test(String(startTime || ''))) return null;
  const dur = Number(duration);
  if (!Number.isInteger(dur) || dur < 1 || dur > 3) return null;
  const baseHour = Number(String(startTime).slice(0, 2));
  if (baseHour < 10 || baseHour + dur > 22) return null;
  return Array.from({ length: dur }, (_, offset) => String(baseHour + offset).padStart(2, '0') + ':00');
}

function normalizeEmail(value) {
  return typeof value === 'string' ? value.trim().toLowerCase() : '';
}

function normalizeReferralCode(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function normalizeGoogleApiKey(doc) {
  return typeof doc?.apiKey === 'string' ? doc.apiKey.trim().toLowerCase() : '';
}

function evaluateSlotOwnershipIndex(indexes) {
  const idx = indexes.find((i) => i.name === 'booking_slot_ownership');
  if (!idx) {
    return { present: false, valid: false, reason: 'missing' };
  }
  const keyMatches = keyOrderEquals(idx.key, [
    ['court', 1],
    ['date', 1],
    ['hour', 1],
  ]);
  const valid =
    keyMatches &&
    idx.unique === true &&
    idx.sparse === false &&
    idx.partialFilterExpression === null;
  return {
    present: true,
    valid,
    reason: valid ? 'valid' : 'key_or_options_mismatch',
    observed: {
      key: idx.key,
      unique: idx.unique,
      sparse: idx.sparse,
      partialFilterExpression: idx.partialFilterExpression,
    },
  };
}

function evaluatePaystackIndex(indexes) {
  const idx = indexes.find((i) => i.name === 'paystackLastEventId_1');
  if (!idx) {
    return { present: false, valid: true, reason: 'absent_will_match_model' };
  }
  const keyMatches = keyOrderEquals(idx.key, [['paystackLastEventId', 1]]);
  const partialMatches =
    stableJson(idx.partialFilterExpression) ===
    stableJson({ paystackLastEventId: { $gt: '' } });
  const valid = keyMatches && idx.unique === false && idx.sparse === false && partialMatches;
  return {
    present: true,
    valid,
    reason: valid ? 'matches_model' : 'options_conflict_with_model',
    observed: {
      key: idx.key,
      unique: idx.unique,
      sparse: idx.sparse,
      partialFilterExpression: idx.partialFilterExpression,
    },
  };
}

function auditSlotOwnership(activeBookings, existingClaims) {
  const requiredBySlotKey = new Map();
  const malformedActiveBookings = [];
  const activeBookingOverlaps = [];

  for (const booking of activeBookings) {
    const hours = hoursForSlot(booking.start_time, booking.duration);
    if (!hours) {
      malformedActiveBookings.push({
        bookingFingerprint: fingerprint(booking._id),
        courtFingerprint: fingerprint(booking.court),
        date: typeof booking.date === 'string' ? booking.date : null,
      });
      continue;
    }
    for (const hour of hours) {
      const slotKey = `${booking.court}:${booking.date}:${hour}`;
      const prior = requiredBySlotKey.get(slotKey);
      if (prior && String(prior.booking) !== String(booking._id)) {
        activeBookingOverlaps.push({
          slotFingerprint: fingerprint(slotKey),
          firstBookingFingerprint: fingerprint(prior.booking),
          secondBookingFingerprint: fingerprint(booking._id),
        });
      } else {
        requiredBySlotKey.set(slotKey, {
          booking: booking._id,
          court: booking.court,
          date: booking.date,
          hour,
        });
      }
    }
  }

  const existingBySlotKey = new Map();
  const ownershipMismatches = [];
  const orphanOrCancelledClaims = [];

  for (const claim of existingClaims) {
    const slotKey = `${claim.court}:${claim.date}:${claim.hour}`;
    existingBySlotKey.set(slotKey, claim);
    const required = requiredBySlotKey.get(slotKey);
    if (!required) {
      orphanOrCancelledClaims.push({
        claimFingerprint: fingerprint(claim._id),
        slotFingerprint: fingerprint(slotKey),
        claimBookingFingerprint: fingerprint(claim.booking),
      });
    } else if (String(claim.booking) !== String(required.booking)) {
      ownershipMismatches.push({
        claimFingerprint: fingerprint(claim._id),
        slotFingerprint: fingerprint(slotKey),
        claimBookingFingerprint: fingerprint(claim.booking),
        expectedBookingFingerprint: fingerprint(required.booking),
      });
    }
  }

  const missingSlotClaims = [];
  for (const [slotKey, req] of requiredBySlotKey.entries()) {
    if (!existingBySlotKey.has(slotKey)) {
      missingSlotClaims.push({
        booking: req.booking,
        court: req.court,
        date: req.date,
        hour: req.hour,
        createdAt: new Date(),
        updatedAt: new Date(),
      });
    }
  }

  return {
    requiredSlotCount: requiredBySlotKey.size,
    malformedActiveBookings,
    activeBookingOverlaps,
    ownershipMismatches,
    orphanOrCancelledClaims,
    missingSlotClaims,
  };
}

function classifyPasswordState(testUser, bookitUser) {
  const testPwd = typeof testUser.password === 'string' && testUser.password.length > 0 ? testUser.password : null;
  const bookitPwd = typeof bookitUser.password === 'string' && bookitUser.password.length > 0 ? bookitUser.password : null;
  if (!testPwd && !bookitPwd) return 'both_missing';
  if (testPwd && !bookitPwd) return 'bookit_missing_password';
  if (!testPwd && bookitPwd) return 'test_missing_password';
  return testPwd === bookitPwd ? 'same_hash' : 'divergent_password_hashes';
}

function classifyUpdatedAt(testUser, bookitUser) {
  const t = testUser.updatedAt ? new Date(testUser.updatedAt).getTime() : NaN;
  const b = bookitUser.updatedAt ? new Date(bookitUser.updatedAt).getTime() : NaN;
  if (!Number.isFinite(t) || !Number.isFinite(b)) return 'equal_or_unknown';
  if (t > b) return 'test_newer';
  if (b > t) return 'bookit_newer';
  return 'equal_or_unknown';
}

function classifyCollectionDisposition(name, testCount, bookitCount) {
  if (name === 'users') return 'consolidate_non_colliding_and_reconcile_collisions';
  if (name === 'googleapiconfigs') return 'consolidate_by_apiKey_redacted';
  if (name === 'newslettersubscribers') return 'consolidate_by_normalized_email';
  if (AUTHORITATIVE_BOOKIT_ONLY_COLLECTIONS.includes(name)) {
    return testCount > 0 ? 'blocked_unexpected_test_records' : 'authoritative_in_bookit';
  }
  if (ARCHIVE_OR_OPTIONAL_TEST_COLLECTIONS.has(name)) {
    return testCount > 0 && bookitCount === 0
      ? 'analytics_historical_in_test_retain_archive'
      : 'analytics_non_blocking';
  }
  return testCount > 0 ? 'blocked_unmapped_populated_test_collection' : 'empty_or_bookit_only';
}

export async function runAtlasConsolidation({
  uri,
  bookitDbName = 'bookit',
  testDbName = 'test',
  execute = false,
  confirmTarget = '',
  allowEnv = process.env.BOOKIT_ALLOW_ATLAS_CONSOLIDATION === 'true',
  emailCollisionResolutions = [],
  retireLegacyBookingIndex = false,
  onAfterStep = null,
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
        `Refusing --execute: --confirm-target (${confirmTarget || 'missing'}) does not match targetFingerprint (${targetFingerprint}).`,
      );
    }
  }

  const resolutionIndex = new Map();
  for (const res of Array.isArray(emailCollisionResolutions) ? emailCollisionResolutions : []) {
    if (res?.emailFingerprint && res?.testUserIdFingerprint && res?.bookitUserIdFingerprint) {
      const k = `${res.emailFingerprint}:${res.testUserIdFingerprint}:${res.bookitUserIdFingerprint}`;
      resolutionIndex.set(k, res);
    }
  }

  let client;
  try {
    client = new MongoClient(uri, { serverSelectionTimeoutMS: 8000, connectTimeoutMS: 8000 });
    await client.connect();
    const bookitDb = client.db(bookitDbName);
    const testDb = client.db(testDbName);

    const [bookitColList, testColList] = await Promise.all([
      bookitDb.listCollections({}, { nameOnly: true }).toArray(),
      testDb.listCollections({}, { nameOnly: true }).toArray(),
    ]);
    const allCollectionNames = Array.from(
      new Set([
        ...TRACKED_COLLECTIONS,
        ...bookitColList.map((c) => c.name),
        ...testColList.map((c) => c.name),
      ]),
    ).sort();

    const readTrackedStats = async (db) => {
      const entries = await Promise.all(
        TRACKED_COLLECTIONS.map(async (c) => [c, await collectionStats(db, c)]),
      );
      return Object.fromEntries(entries);
    };

    const [beforeBookit, beforeTest] = await Promise.all([
      readTrackedStats(bookitDb),
      readTrackedStats(testDb),
    ]);

    const collectionImpactMap = {};
    const blockers = [];

    for (const colName of allCollectionNames) {
      const bookitExists = bookitColList.some((c) => c.name === colName);
      const testExists = testColList.some((c) => c.name === colName);
      const [bookitCount, testCount] = await Promise.all([
        bookitExists ? bookitDb.collection(colName).countDocuments() : Promise.resolve(0),
        testExists ? testDb.collection(colName).countDocuments() : Promise.resolve(0),
      ]);
      const disposition = classifyCollectionDisposition(colName, testCount, bookitCount);
      if (bookitCount > 0 || testCount > 0 || TRACKED_COLLECTIONS.includes(colName)) {
        collectionImpactMap[colName] = {
          testCount,
          bookitCount,
          disposition,
        };
      }
      if (disposition === 'blocked_unexpected_test_records') {
        blockers.push({
          code: 'UNEXPECTED_POPULATED_TEST_COLLECTION',
          collection: colName,
          testCount,
        });
      } else if (disposition === 'blocked_unmapped_populated_test_collection') {
        blockers.push({
          code: 'UNMAPPED_POPULATED_TEST_COLLECTION',
          collection: colName,
          testCount,
        });
      }
    }

    const [
      bookitUsers,
      testUsers,
      bookitConfigs,
      testConfigs,
      bookitSubs,
      testSubs,
      bookitCourts,
      bookitAllBookings,
      existingClaims,
    ] = await Promise.all([
      bookitDb.collection('users').find({}).toArray(),
      testDb.collection('users').find({}).toArray(),
      bookitDb.collection('googleapiconfigs').find({}, { projection: { _id: 1, apiKey: 1 } }).toArray(),
      testDb.collection('googleapiconfigs').find({}).toArray(),
      bookitDb.collection('newslettersubscribers').find({}, { projection: { _id: 1, email: 1 } }).toArray(),
      testDb.collection('newslettersubscribers').find({}).toArray(),
      bookitDb.collection('courts').find({}, { projection: { _id: 1, owner: 1, staffAssignments: 1 } }).toArray(),
      bookitDb
        .collection('bookings')
        .find({}, { projection: { _id: 1, court: 1, user: 1, date: 1, start_time: 1, duration: 1, status: 1 } })
        .toArray(),
      bookitDb
        .collection('bookingslotclaims')
        .find({}, { projection: { _id: 1, booking: 1, court: 1, date: 1, hour: 1 } })
        .toArray(),
    ]);

    // ── 1. User identity, collision & explicit per-record reconciliation ─────
    const bookitByEmail = new Map();
    const bookitById = new Map();
    const bookitByReferral = new Map();
    for (const u of bookitUsers) {
      bookitById.set(String(u._id), u);
      const em = normalizeEmail(u.email);
      if (em) bookitByEmail.set(em, u);
      const ref = normalizeReferralCode(u.referralCode);
      if (ref) bookitByReferral.set(ref, u);
    }

    const seenTestEmails = new Map();
    const seenTestReferrals = new Map();
    const intraTestEmailDuplicates = [];
    const intraTestReferralCodeDuplicates = [];
    const emailCollisions = [];
    const collisionDecisions = [];
    const idCollisions = [];
    const referralCodeCollisions = [];
    const usersToCopy = [];
    const explicitEmailReconciliations = [];
    const skippedTestUserIds = new Set();

    for (const u of testUsers) {
      const idStr = String(u._id);
      const normEmail = normalizeEmail(u.email);
      const ref = normalizeReferralCode(u.referralCode);

      if (normEmail) {
        if (seenTestEmails.has(normEmail)) {
          intraTestEmailDuplicates.push({
            emailFingerprint: fingerprint(normEmail),
            firstUserIdFingerprint: fingerprint(seenTestEmails.get(normEmail)),
            secondUserIdFingerprint: fingerprint(idStr),
          });
        } else {
          seenTestEmails.set(normEmail, idStr);
        }
      }

      if (ref) {
        if (seenTestReferrals.has(ref)) {
          intraTestReferralCodeDuplicates.push({
            referralCodeFingerprint: fingerprint(ref),
            firstUserIdFingerprint: fingerprint(seenTestReferrals.get(ref)),
            secondUserIdFingerprint: fingerprint(idStr),
          });
        } else {
          seenTestReferrals.set(ref, idStr);
        }
      }

      const bookitIdMatch = bookitById.get(idStr);
      const bookitEmailMatch = normEmail ? bookitByEmail.get(normEmail) : undefined;
      const bookitReferralMatch = ref ? bookitByReferral.get(ref) : undefined;

      if (bookitIdMatch && normalizeEmail(bookitIdMatch.email) !== normEmail) {
        idCollisions.push({
          userIdFingerprint: fingerprint(idStr),
          testEmailFingerprint: normEmail ? fingerprint(normEmail) : null,
          bookitEmailFingerprint: normalizeEmail(bookitIdMatch.email)
            ? fingerprint(normalizeEmail(bookitIdMatch.email))
            : null,
        });
        skippedTestUserIds.add(idStr);
        continue;
      }

      if (bookitEmailMatch || bookitIdMatch) {
        const targetUser = bookitEmailMatch || bookitIdMatch;
        const testUserIdFp = fingerprint(idStr);
        const bookitUserIdFp = fingerprint(targetUser._id);
        const emailFp = normEmail ? fingerprint(normEmail) : null;
        const passwordState = classifyPasswordState(u, targetUser);
        const testStoredRoles = normalizeRoles('', u.roles || [u.role || 'user']);
        const bookitStoredRoles = normalizeRoles(
          '',
          targetUser.roles || [targetUser.role || 'user'],
        );
        const storedRolesMatch =
          bookitStoredRoles.length === testStoredRoles.length &&
          bookitStoredRoles.every((r) => testStoredRoles.includes(r));
        const testRoles = normalizeRoles(normEmail, u.roles || [u.role || 'user']);
        const bookitRoles = normalizeRoles(
          normalizeEmail(targetUser.email),
          targetUser.roles || [targetUser.role || 'user'],
        );
        const rolesMatch =
          bookitRoles.length === testRoles.length &&
          bookitRoles.every((r) => testRoles.includes(r));

        // Idempotent retry / re-run: an already-copied record with identical _id,
        // email, stored & effective roles, and password hash is synchronized, not a collision.
        if (
          String(targetUser._id) === idStr &&
          rolesMatch &&
          storedRolesMatch &&
          (passwordState === 'same_hash' || passwordState === 'both_missing')
        ) {
          continue;
        }

        const resKey = `${emailFp}:${testUserIdFp}:${bookitUserIdFp}`;
        const matchedResolution = resolutionIndex.get(resKey) || null;

        const record = {
          testUserIdFingerprint: testUserIdFp,
          bookitUserIdFingerprint: bookitUserIdFp,
          emailFingerprint: emailFp,
          sameObjectId: String(targetUser._id) === idStr,
          passwordState,
          rolesMatch,
          storedRolesMatch,
          updatedAtComparison: classifyUpdatedAt(u, targetUser),
          explicitResolutionMatched: Boolean(matchedResolution),
          requiresReconciliation: true,
        };
        emailCollisions.push(record);
        if (String(targetUser._id) !== idStr) {
          skippedTestUserIds.add(idStr);
        }

        const decision = {
          emailFingerprint: emailFp,
          survivingUserIdFingerprint: bookitUserIdFp,
          supersededTestUserIdFingerprint: testUserIdFp,
          explicitResolutionMatched: Boolean(matchedResolution),
          credentialsDecision:
            passwordState === 'same_hash' || passwordState === 'test_missing_password'
              ? 'keep_bookit_credentials_unchanged'
              : passwordState === 'both_missing'
                ? 'oauth_only_no_password'
                : passwordState === 'bookit_missing_password'
                  ? matchedResolution?.allowBackfillMissingPassword
                    ? 'explicitly_backfill_missing_bookit_password_from_test'
                    : 'blocked_password_backfill_not_approved'
                  : 'blocked_divergent_password_hashes',
          googleContinuity: 'resolved_by_normalized_lowercase_email_to_surviving_bookit_id',
          rolesDecision: rolesMatch
            ? 'exact_match_keep_bookit_roles_no_union'
            : 'blocked_role_mismatch_no_automatic_union',
          storedRolesMatch,
          preCutoverSessionBehavior:
            String(targetUser._id) === idStr
              ? 'refresh_roles_from_live_bookit_user'
              : 'fail_closed_reauth_required_for_superseded_test_id',
          dependentReferences: {
            courtsOwnedBySurvivingId: 0,
            courtsOwnedBySupersededId: 0,
            courtStaffAssignmentsOnSupersededId: 0,
            bookingsReferencingSurvivingId: 0,
            bookingsReferencingSupersededId: 0,
            testUsersReferringToSupersededId: 0,
          },
        };
        collisionDecisions.push(decision);

        if (!rolesMatch) {
          blockers.push({
            code: 'ROLE_MISMATCH_ON_EMAIL_COLLISION',
            emailFingerprint: emailFp,
            testUserIdFingerprint: testUserIdFp,
            bookitUserIdFingerprint: bookitUserIdFp,
          });
        } else if (passwordState === 'divergent_password_hashes') {
          blockers.push({
            code: 'DIVERGENT_PASSWORD_HASHES_ON_EMAIL_COLLISION',
            emailFingerprint: emailFp,
            testUserIdFingerprint: testUserIdFp,
            bookitUserIdFingerprint: bookitUserIdFp,
          });
        } else if (!matchedResolution) {
          blockers.push({
            code: 'UNRECONCILED_EMAIL_COLLISION',
            emailFingerprint: emailFp,
            testUserIdFingerprint: testUserIdFp,
            bookitUserIdFingerprint: bookitUserIdFp,
          });
        } else if (
          passwordState === 'bookit_missing_password' &&
          !matchedResolution.allowBackfillMissingPassword
        ) {
          blockers.push({
            code: 'PASSWORD_BACKFILL_NOT_APPROVED',
            emailFingerprint: emailFp,
            testUserIdFingerprint: testUserIdFp,
            bookitUserIdFingerprint: bookitUserIdFp,
          });
        } else {
          // Strict zero-privilege-change patch: NEVER union or alter roles.
          const patch = {};
          if (
            passwordState === 'bookit_missing_password' &&
            matchedResolution.allowBackfillMissingPassword &&
            typeof u.password === 'string' &&
            u.password
          ) {
            patch.password = u.password;
          }
          if (!targetUser.username && typeof u.username === 'string' && u.username.trim()) {
            patch.username = u.username.trim();
          }
          if (!targetUser.profileImage && typeof u.profileImage === 'string' && u.profileImage) {
            patch.profileImage = u.profileImage;
          }
          explicitEmailReconciliations.push({
            bookitUserId: targetUser._id,
            patch,
            record,
          });
        }
        continue;
      }

      if (bookitReferralMatch) {
        referralCodeCollisions.push({
          referralCodeFingerprint: fingerprint(ref),
          testUserIdFingerprint: fingerprint(idStr),
          bookitUserIdFingerprint: fingerprint(bookitReferralMatch._id),
        });
        continue;
      }

      usersToCopy.push({
        ...u,
        ...(normEmail ? { email: normEmail } : {}),
      });
    }

    if (intraTestEmailDuplicates.length) {
      blockers.push({ code: 'INTRA_TEST_EMAIL_DUPLICATE', count: intraTestEmailDuplicates.length });
    }
    if (intraTestReferralCodeDuplicates.length) {
      blockers.push({
        code: 'INTRA_TEST_REFERRAL_CODE_DUPLICATE',
        count: intraTestReferralCodeDuplicates.length,
      });
    }
    if (idCollisions.length) {
      blockers.push({ code: 'USER_ID_COLLISION', count: idCollisions.length });
    }
    if (referralCodeCollisions.length) {
      blockers.push({ code: 'USER_REFERRAL_CODE_COLLISION', count: referralCodeCollisions.length });
    }

    // ── 2. Reference integrity across courts, staffAssignments, bookings & referrals ─
    const projectedBookitUserIds = new Set([
      ...bookitUsers.map((u) => String(u._id)),
      ...usersToCopy.map((u) => String(u._id)),
    ]);

    const unresolvedReferences = [];
    let resolvedCourtOwnersAfter = 0;

    for (const court of bookitCourts) {
      const ownerId = court.owner ? String(court.owner) : null;
      if (ownerId && projectedBookitUserIds.has(ownerId)) {
        resolvedCourtOwnersAfter += 1;
      } else {
        unresolvedReferences.push({
          kind: 'court.owner',
          entityFingerprint: fingerprint(court._id),
          targetUserFingerprint: ownerId ? fingerprint(ownerId) : null,
        });
      }
      if (Array.isArray(court.staffAssignments)) {
        for (const assignment of court.staffAssignments) {
          const staffUserId = assignment?.user ? String(assignment.user) : null;
          if (!staffUserId || !projectedBookitUserIds.has(staffUserId)) {
            unresolvedReferences.push({
              kind: 'court.staffAssignments.user',
              entityFingerprint: fingerprint(court._id),
              targetUserFingerprint: staffUserId ? fingerprint(staffUserId) : null,
            });
          }
        }
      }
    }

    for (const booking of bookitAllBookings) {
      if (booking.user) {
        const userId = String(booking.user);
        if (!projectedBookitUserIds.has(userId)) {
          unresolvedReferences.push({
            kind: 'booking.user',
            entityFingerprint: fingerprint(booking._id),
            targetUserFingerprint: fingerprint(userId),
          });
        }
      }
    }

    for (const u of usersToCopy) {
      if (u.referredBy && skippedTestUserIds.has(String(u.referredBy))) {
        unresolvedReferences.push({
          kind: 'user.referredBy_colliding_test_id',
          entityFingerprint: fingerprint(u._id),
          targetUserFingerprint: fingerprint(u.referredBy),
        });
      }
      if (Array.isArray(u.referralChain)) {
        for (const entry of u.referralChain) {
          if (entry?.user && skippedTestUserIds.has(String(entry.user))) {
            unresolvedReferences.push({
              kind: 'user.referralChain.user_colliding_test_id',
              entityFingerprint: fingerprint(u._id),
              targetUserFingerprint: fingerprint(entry.user),
            });
          }
        }
      }
    }

    if (unresolvedReferences.length) {
      blockers.push({ code: 'UNRESOLVED_USER_REFERENCE', count: unresolvedReferences.length });
    }

    for (const decision of collisionDecisions) {
      const survivingFp = decision.survivingUserIdFingerprint;
      const supersededFp = decision.supersededTestUserIdFingerprint;
      for (const court of bookitCourts) {
        const ownerFp = court.owner ? fingerprint(court.owner) : null;
        if (ownerFp === survivingFp) decision.dependentReferences.courtsOwnedBySurvivingId += 1;
        if (ownerFp === supersededFp && supersededFp !== survivingFp) {
          decision.dependentReferences.courtsOwnedBySupersededId += 1;
        }
        if (Array.isArray(court.staffAssignments)) {
          for (const assignment of court.staffAssignments) {
            if (assignment?.user && fingerprint(assignment.user) === supersededFp && supersededFp !== survivingFp) {
              decision.dependentReferences.courtStaffAssignmentsOnSupersededId += 1;
            }
          }
        }
      }
      for (const booking of bookitAllBookings) {
        const bookingUserFp = booking.user ? fingerprint(booking.user) : null;
        if (bookingUserFp === survivingFp) decision.dependentReferences.bookingsReferencingSurvivingId += 1;
        if (bookingUserFp === supersededFp && supersededFp !== survivingFp) {
          decision.dependentReferences.bookingsReferencingSupersededId += 1;
        }
      }
      for (const u of usersToCopy) {
        if (u.referredBy && fingerprint(u.referredBy) === supersededFp && supersededFp !== survivingFp) {
          decision.dependentReferences.testUsersReferringToSupersededId += 1;
        }
        if (Array.isArray(u.referralChain)) {
          for (const entry of u.referralChain) {
            if (entry?.user && fingerprint(entry.user) === supersededFp && supersededFp !== survivingFp) {
              decision.dependentReferences.testUsersReferringToSupersededId += 1;
            }
          }
        }
      }
    }

    // ── 3. GoogleApiConfig deduplication strictly on `apiKey` (redacted) ─────
    const bookitApiKeySet = new Set();
    for (const cfg of bookitConfigs) {
      const k = normalizeGoogleApiKey(cfg);
      if (k) bookitApiKeySet.add(k);
    }
    const seenTestApiKeys = new Set();
    const configsToCopy = [];
    const invalidGoogleApiConfigs = [];
    const duplicateTestGoogleApiKeys = [];

    for (const cfg of testConfigs) {
      const apiKey = normalizeGoogleApiKey(cfg);
      if (!apiKey) {
        invalidGoogleApiConfigs.push({ docFingerprint: fingerprint(cfg._id) });
        continue;
      }
      if (seenTestApiKeys.has(apiKey)) {
        duplicateTestGoogleApiKeys.push({ apiKeyFingerprint: fingerprint(apiKey) });
        continue;
      }
      seenTestApiKeys.add(apiKey);
      if (!bookitApiKeySet.has(apiKey)) {
        configsToCopy.push({ ...cfg, apiKey });
      }
    }

    if (invalidGoogleApiConfigs.length) {
      blockers.push({ code: 'MISSING_GOOGLE_API_KEY_FIELD', count: invalidGoogleApiConfigs.length });
    }
    if (duplicateTestGoogleApiKeys.length) {
      blockers.push({ code: 'DUPLICATE_TEST_GOOGLE_API_KEY', count: duplicateTestGoogleApiKeys.length });
    }

    // ── 4. Newsletter subscribers deduplication ──────────────────────────────
    const bookitSubEmails = new Set(bookitSubs.map((s) => normalizeEmail(s.email)).filter(Boolean));
    const bookitSubIds = new Set(bookitSubs.map((s) => String(s._id)));
    const subsToCopy = testSubs.filter((s) => {
      const em = normalizeEmail(s.email);
      return !(em && bookitSubEmails.has(em)) && !bookitSubIds.has(String(s._id));
    });

    // ── 5. Slot ownership & index contract verification ──────────────────────
    const activeBookings = bookitAllBookings.filter((b) => b.status !== 'cancelled');
    const slotAuditBefore = auditSlotOwnership(activeBookings, existingClaims);
    const slotIndexCheckBefore = evaluateSlotOwnershipIndex(beforeBookit.bookingslotclaims.indexes);
    const paystackIndexCheckBefore = evaluatePaystackIndex(beforeBookit.bookings.indexes);
    const legacyBookingIndexPresentBefore = beforeBookit.bookings.indexes.some(
      (i) => i.name === 'court_1_date_1_start_time_1',
    );

    if (slotAuditBefore.malformedActiveBookings.length) {
      blockers.push({
        code: 'MALFORMED_ACTIVE_BOOKING_SLOT',
        count: slotAuditBefore.malformedActiveBookings.length,
      });
    }
    if (slotAuditBefore.activeBookingOverlaps.length) {
      blockers.push({
        code: 'ACTIVE_BOOKING_OVERLAP',
        count: slotAuditBefore.activeBookingOverlaps.length,
      });
    }
    if (slotAuditBefore.ownershipMismatches.length) {
      blockers.push({
        code: 'SLOT_CLAIM_OWNERSHIP_MISMATCH',
        count: slotAuditBefore.ownershipMismatches.length,
      });
    }
    if (slotAuditBefore.orphanOrCancelledClaims.length) {
      blockers.push({
        code: 'ORPHAN_OR_CANCELLED_SLOT_CLAIM',
        count: slotAuditBefore.orphanOrCancelledClaims.length,
      });
    }
    if (slotIndexCheckBefore.present && !slotIndexCheckBefore.valid) {
      blockers.push({
        code: 'INVALID_SLOT_OWNERSHIP_INDEX_OPTIONS',
        observed: slotIndexCheckBefore.observed,
      });
    }
    if (!paystackIndexCheckBefore.valid) {
      blockers.push({
        code: 'PAYSTACK_INDEX_OPTIONS_CONFLICT',
        observed: paystackIndexCheckBefore.observed,
      });
    }

    if (execute && blockers.length > 0) {
      const codes = blockers.map((b) => b.code).join(', ');
      const err = new Error(`Refusing --execute: unresolved migration blockers (${codes}). Zero writes performed.`);
      err.blockers = blockers;
      throw err;
    }

    const actionsExecuted = {
      usersInserted: 0,
      emailCollisionsReconciled: 0,
      googleApiConfigsInserted: 0,
      newsletterSubscribersInserted: 0,
      slotClaimsBackfilled: 0,
      slotOwnershipIndexEnsured: false,
      legacyBookingIndexDropped: false,
      postBackfillOwnershipVerified: false,
      freshPreDropReadPerformed: false,
    };

    if (execute) {
      if (!slotIndexCheckBefore.present) {
        await bookitDb.collection('bookingslotclaims').createIndex(
          { court: 1, date: 1, hour: 1 },
          { unique: true, name: 'booking_slot_ownership' },
        );
        actionsExecuted.slotOwnershipIndexEnsured = true;
      }

      for (const claim of slotAuditBefore.missingSlotClaims) {
        const res = await bookitDb.collection('bookingslotclaims').updateOne(
          { court: claim.court, date: claim.date, hour: claim.hour },
          { $setOnInsert: claim },
          { upsert: true },
        );
        if (res.upsertedCount > 0) actionsExecuted.slotClaimsBackfilled += 1;
      }
      if (typeof onAfterStep === 'function') {
        await onAfterStep('after_slot_claims_backfilled', { bookitDb, testDb });
      }

      for (const rec of explicitEmailReconciliations) {
        if (Object.keys(rec.patch).length > 0) {
          const res = await bookitDb
            .collection('users')
            .updateOne({ _id: rec.bookitUserId }, { $set: rec.patch });
          if (res.modifiedCount > 0) actionsExecuted.emailCollisionsReconciled += 1;
        }
      }

      for (const userDoc of usersToCopy) {
        const { _id, ...rest } = userDoc;
        const normEmail = normalizeEmail(rest.email);
        const filter = normEmail ? { email: normEmail } : { _id };
        const res = await bookitDb
          .collection('users')
          .updateOne(filter, { $setOnInsert: { _id, ...rest } }, { upsert: true });
        if (res.upsertedCount > 0) actionsExecuted.usersInserted += 1;
      }
      if (typeof onAfterStep === 'function') {
        await onAfterStep('after_users_inserted', { bookitDb, testDb });
      }

      if (configsToCopy.length > 0) {
        await bookitDb
          .collection('googleapiconfigs')
          .createIndex({ apiKey: 1 }, { unique: true, name: 'apiKey_1' });
      }
      for (const cfgDoc of configsToCopy) {
        const { _id, ...rest } = cfgDoc;
        const res = await bookitDb
          .collection('googleapiconfigs')
          .updateOne(
            { apiKey: cfgDoc.apiKey },
            { $setOnInsert: { _id, ...rest } },
            { upsert: true },
          );
        if (res.upsertedCount > 0) actionsExecuted.googleApiConfigsInserted += 1;
      }

      for (const subDoc of subsToCopy) {
        const { _id, ...rest } = subDoc;
        const normEmail = normalizeEmail(rest.email);
        const filter = normEmail ? { email: normEmail } : { _id };
        const res = await bookitDb
          .collection('newslettersubscribers')
          .updateOne(filter, { $setOnInsert: { _id, ...rest } }, { upsert: true });
        if (res.upsertedCount > 0) actionsExecuted.newsletterSubscribersInserted += 1;
      }

      // Gated retirement of legacy `court_1_date_1_start_time_1` ONLY after FRESHLY
      // rereading BOTH active `bookit.bookings` AND `bookit.bookingslotclaims` plus
      // live replacement index options together immediately before drop.
      if (retireLegacyBookingIndex && legacyBookingIndexPresentBefore) {
        if (typeof onAfterStep === 'function') {
          await onAfterStep('before_legacy_index_drop', { bookitDb, testDb });
        }
        const [freshActiveBookings, freshClaims, freshClaimStats, freshBookingStats] =
          await Promise.all([
            bookitDb
              .collection('bookings')
              .find(
                { status: { $ne: 'cancelled' } },
                { projection: { _id: 1, court: 1, date: 1, start_time: 1, duration: 1, status: 1 } },
              )
              .toArray(),
            bookitDb
              .collection('bookingslotclaims')
              .find({}, { projection: { _id: 1, booking: 1, court: 1, date: 1, hour: 1 } })
              .toArray(),
            collectionStats(bookitDb, 'bookingslotclaims'),
            collectionStats(bookitDb, 'bookings'),
          ]);
        actionsExecuted.freshPreDropReadPerformed = true;

        const freshAudit = auditSlotOwnership(freshActiveBookings, freshClaims);
        const freshSlotIdx = evaluateSlotOwnershipIndex(freshClaimStats.indexes);
        const freshPaystackIdx = evaluatePaystackIndex(freshBookingStats.indexes);
        const verified =
          freshSlotIdx.valid &&
          freshPaystackIdx.valid &&
          freshAudit.missingSlotClaims.length === 0 &&
          freshAudit.ownershipMismatches.length === 0 &&
          freshAudit.orphanOrCancelledClaims.length === 0 &&
          freshAudit.activeBookingOverlaps.length === 0 &&
          freshAudit.malformedActiveBookings.length === 0;
        actionsExecuted.postBackfillOwnershipVerified = verified;
        if (!verified) {
          throw new Error(
            'Refusing to drop legacy court_1_date_1_start_time_1: fresh pre-drop booking/claim ownership or index verification failed.',
          );
        }
        await bookitDb.collection('bookings').dropIndex('court_1_date_1_start_time_1');
        actionsExecuted.legacyBookingIndexDropped = true;
      }
    }

    const [afterBookit, afterTest] = execute
      ? await Promise.all([readTrackedStats(bookitDb), readTrackedStats(testDb)])
      : [beforeBookit, beforeTest];

    const totalWrites = execute
      ? actionsExecuted.usersInserted +
        actionsExecuted.emailCollisionsReconciled +
        actionsExecuted.googleApiConfigsInserted +
        actionsExecuted.newsletterSubscribersInserted +
        actionsExecuted.slotClaimsBackfilled +
        (actionsExecuted.slotOwnershipIndexEnsured ? 1 : 0) +
        (actionsExecuted.legacyBookingIndexDropped ? 1 : 0)
      : 0;

    const report = {
      schemaVersion: 3,
      observedAt: new Date().toISOString(),
      mode: execute ? 'execute' : 'dry-run',
      readOnly: !execute,
      productionWrites: totalWrites,
      targetFingerprint,
      bookitDb: bookitDbName,
      testDb: testDbName,
      blocked: blockers.length > 0,
      blockers,
      collectionImpactMap,
      plan: {
        missingUsersToCopyCount: usersToCopy.length,
        emailCollisions,
        collisionDecisions,
        idCollisions,
        referralCodeCollisions,
        intraTestEmailDuplicates,
        intraTestReferralCodeDuplicates,
        unresolvedReferences,
        missingGoogleApiConfigsCount: configsToCopy.length,
        googleApiConfigFingerprintsToCopy: configsToCopy.map((c) => fingerprint(c.apiKey)),
        missingNewsletterSubscribersCount: subsToCopy.length,
        missingSlotClaimsToBackfillCount: slotAuditBefore.missingSlotClaims.length,
        slotOwnershipAudit: {
          requiredSlotCount: slotAuditBefore.requiredSlotCount,
          malformedActiveBookings: slotAuditBefore.malformedActiveBookings,
          activeBookingOverlaps: slotAuditBefore.activeBookingOverlaps,
          ownershipMismatches: slotAuditBefore.ownershipMismatches,
          orphanOrCancelledClaims: slotAuditBefore.orphanOrCancelledClaims,
        },
        courtCountInBookit: bookitCourts.length,
        courtOwnersResolvedAfterReconciliation: resolvedCourtOwnersAfter,
        slotOwnershipIndexCheckBefore: slotIndexCheckBefore,
        paystackIndexCheckBefore,
        legacyBookingIndexPresentBefore,
        legacyIndexRetirementRequested: Boolean(retireLegacyBookingIndex),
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
  } catch (error) {
    const safeErr = new Error(sanitizeErrorMessage(error));
    if (error?.blockers) safeErr.blockers = error.blockers;
    throw safeErr;
  } finally {
    await client?.close().catch(() => {});
  }
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  const args = process.argv.slice(2);
  const execute = args.includes('--execute');
  const retireLegacyBookingIndex = args.includes('--retire-legacy-index');
  const emailCollisionResolutions = args
    .filter((a) => a.startsWith('--reconcile-email='))
    .map((a) => parseEmailCollisionResolutionArg(a.slice('--reconcile-email='.length)));
  const confirmArg = args.find((a) => a.startsWith('--confirm-target='));
  const confirmTarget = confirmArg ? confirmArg.split('=', 2)[1] : '';
  const outIdx = args.indexOf('--out');
  const outPath = outIdx >= 0 ? args[outIdx + 1] : null;
  const uriVar = ['MONGODB_URI', 'MONGODB_DIRECT_URI', 'MONGODB_URI_DIRECT', 'DATABASE_URL'].find(
    (name) => process.env[name],
  );

  if (!uriVar) {
    console.error('No MongoDB URI configured in process environment.');
    process.exit(2);
  }

  runAtlasConsolidation({
    uri: process.env[uriVar],
    execute,
    confirmTarget,
    emailCollisionResolutions,
    retireLegacyBookingIndex,
    outPath,
  })
    .then((report) => {
      console.log(JSON.stringify(report, null, 2));
    })
    .catch((err) => {
      console.error(sanitizeErrorMessage(err));
      process.exit(1);
    });
}
