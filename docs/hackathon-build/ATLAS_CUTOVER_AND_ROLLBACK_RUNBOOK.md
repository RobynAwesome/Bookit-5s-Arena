# Bookit-5s-Arena — Atlas `test` → `bookit` Cutover & Rollback Runbook

> **Status:** `PRE-RELEASE / MERGE_HOLD` — Live Atlas remains strictly **read-only** until Chief Architect (Forge) completes independent verification and Master Robyn (`RobynAwesome`) explicitly authorizes cutover execution and PR #60 release.

---

## 1. Ownership & Pre-Cutover Backup Gate

| Responsibility | Named Owner | Mandatory Proof Before Proceeding |
|---|---|---|
| **Atlas Backup & Restore** | **Master Robyn (`RobynAwesome`) / Authorized Atlas Operator** | Take an on-demand Atlas snapshot (or `mongodump --archive` covering **both** `test` and `bookit`) immediately after all writers are paused; verify backup timestamp, archive checksum, and restore-target accessibility in an isolated DB before issuing any write. |
| **Cutover Execution & Vercel Promotion** | **Master Robyn (`RobynAwesome`)** (supported by AG Seat 10 LD for read-only verification scripts) | Explicit single-turn authorization naming `targetFingerprint` (`c01a00d87cef` for `Bookit-5s-Arena/bookit`) and exact per-record `--reconcile-email=<emailFp>:<testIdFp>:<bookitIdFp>` tuple. |
| **Post-Cutover Operator Follow-Up** | **Master Robyn / Venue Operator** | Owns any booking captured in the Operator Hold Queue if rollback to `150b347` (`test`) is ever invoked. |
| **Independent Verification** | **Codex Forge (Chief Architect)** | Independent recheck of PR #60 SHA, isolated rehearsal, and post-cutover verification receipt. |

---

## 2. Populated Collections Impact Map (`test` vs `bookit`)

| Collection | `test` (Observed Read-Only) | `bookit` (Observed Read-Only) | Cutover Disposition |
|---|---:|---:|---|
| `users` | 14 (active prod signups) | 1 (owner of all 4 courts) | Consolidate 13 non-colliding users via `$setOnInsert` preserving `_id` & bcrypt hashes; reconcile the 1 reviewed email collision (`08107e03e012`: test `1b77c59f9016` → bookit `9c8ab6db7962`) ONLY via explicit `--reconcile-email` tuple with exact role parity (`rolesMatch: true`, zero role unions, `bookit` already holds password hash). Pre-cutover JWTs carrying preserved `_id`s refresh roles from `bookit.users`; pre-cutover JWTs carrying superseded `test._id` fail closed and require fresh sign-in. |
| `courts` | 0 | 4 | Authoritative in `bookit`; migration blocks if `test.courts > 0`. |
| `bookings` | 0 | 2 | Authoritative in `bookit`; migration blocks if `test.bookings > 0`. |
| `bookingslotclaims` | Absent | 2 | Authoritative in `bookit`; freshly re-read alongside active `bookit.bookings` immediately before retiring `court_1_date_1_start_time_1`. |
| `googleapiconfigs` | 8 | 0 | Consolidate to `bookit` keyed strictly on unique `apiKey` (redacted SHA-256 fingerprints only in receipts). |
| `newslettersubscribers` | 7 | 0 | Consolidate to `bookit` keyed on normalized lowercase `email`. |
| `featureaccesses` | 0 | 47 | Authoritative in `bookit`; migration blocks if `test.featureaccesses > 0`. |
| `bookingdeliveries` | Absent | 4 | Authoritative in `bookit`; migration blocks if populated in `test`. |
| `accountwelcomedeliveries` | 0 | 0 | Authoritative in `bookit`; migration blocks if populated in `test`. |
| `pageviews` | 4,861 | 69 | Non-blocking analytics collection; historical `test.pageviews` retained read-only in `test` archive. |

---

## 3. Freeze ALL Writers on BOTH Databases (`test` AND `bookit`) Before Final Reconciliation

> **Why every writer on BOTH `test` AND `bookit` must be paused:** Live `test.users` grew from `13` to `14` during audit (`2026-12-11`), AND Vercel Preview deployments sharing `MONGODB_URI` (`0fYTJQmuC5IlSfIm`) can write directly to `bookit`. An insert-only delta cannot reconcile password changes or role edits to already-copied records, and a concurrent writer hitting `bookit.bookings` during consolidation can invalidate slot-claim parity before `court_1_date_1_start_time_1` is retired.

### 3A. Writer Inventory & Pause Checklist (Both `test` and `bookit`)
Pause **every** writer below before taking the final pre-cutover snapshot:
1. **Production (`fivesarena.com`, `150b347`, writes `test`):** Enable Vercel maintenance mode / Firewall block on all mutating routes (`/api/auth/*`, `/api/bookings/*`, `/api/courts/*`, `/api/admin/*`, `/api/newsletter/*`, `/api/analytics/*`) or pause the project.
2. **All Vercel Preview Deployments sharing `0fYTJQmuC5IlSfIm` (writes `bookit` on PR #60 previews or `test` on older previews):** Disable/pause preview deployments or verify Vercel Deployment Protection blocks all non-operator traffic and zero operator/automated preview requests run during the window.
3. **Payment Webhooks (Paystack & Stripe):** Pause webhook delivery or hold at edge Firewall (`/api/payments/*`, `/api/webhooks/*`) so no webhook writes `paystackLastEventId` or mutates `bookings` mid-cutover; providers retry automatically after window closes.
4. **Scheduled Jobs / Cron / Local Operator Scripts:** Confirm zero Vercel Cron jobs, zero GitHub Actions workflows, and zero local `.env.local` scripts (`seed*`, `consolidate*`, `diagnose*`) are running.
5. **Dual-DB Quiescence Verification:** Run two read-only checks separated by 60 seconds confirming zero count or `updatedAt` changes across BOTH `test` and `bookit`.

### 3B. Final Snapshot, Consolidation & Fresh Pre-Drop Index Retirement
1. **Take Final Pre-Cutover Snapshot (Owner):** Named Atlas backup owner captures snapshot of BOTH `test` and `bookit` AFTER quiescence is confirmed.
2. **Final Read-Only Dry-Run:**
   `node scripts/consolidate-atlas-bookit.mjs --reconcile-email=08107e03e012:1b77c59f9016:9c8ab6db7962`
   Verify `blocked: false`, `productionWrites: 0`, `courtOwnersResolvedAfterReconciliation: 4`, zero role mismatches, zero unresolved references, zero slot-claim mismatches/overlaps, valid `booking_slot_ownership` and `paystackLastEventId_1` options.
3. **Step A — Consolidate & Verify Ownership (without dropping legacy index):**
   `BOOKIT_ALLOW_ATLAS_CONSOLIDATION=true node scripts/consolidate-atlas-bookit.mjs --execute --confirm-target=c01a00d87cef --reconcile-email=08107e03e012:1b77c59f9016:9c8ab6db7962`
   *(If interrupted mid-write, `court_1_date_1_start_time_1` stays in place; re-running the exact same command recovers idempotently.)*
4. **Step B — Gated Retirement of `court_1_date_1_start_time_1` (Fresh Pre-Drop Re-Read):**
   `BOOKIT_ALLOW_ATLAS_CONSOLIDATION=true node scripts/consolidate-atlas-bookit.mjs --execute --confirm-target=c01a00d87cef --reconcile-email=08107e03e012:1b77c59f9016:9c8ab6db7962 --retire-legacy-index`
   Immediately before dropping `court_1_date_1_start_time_1`, the script freshly re-reads active `bookit.bookings`, `bookit.bookingslotclaims`, and live index options together (`freshPreDropReadPerformed: true`, `postBackfillOwnershipVerified: true`). Any discrepancy aborts before drop.
5. **Start Target (`bookit`) Writes:** Target writes may start **ONLY AFTER** Step B exits cleanly with `legacyBookingIndexDropped: true`. Merge/deploy PR #60 to Production (`MONGODB_DB_NAME` unset or `bookit`), unpause webhooks and production traffic, and verify `GET /api/courts` (`200`, `verified-source`, 4 courts) + `GET /api/availability` (`200`) + fresh sign-in.

---

## 4. Rollback Plan (Post-Cutover Accounts, Bookings, Slot Claims, Password Changes & Role Edits)

**Hard Rule:** Never blindly roll production back to `test` once writes have started on `bookit`.

1. **Immediate Dual-DB Write Freeze:** Re-enable the maintenance freeze across Production, Previews, and Webhooks so `bookit` stops accepting mutations immediately.
2. **Case A — Zero Post-Cutover Writes on `bookit`:** Safe to roll Vercel Production back to `150b347` (`test` remained untouched as cold baseline) and lift maintenance freeze.
3. **Case B — Post-Cutover Accounts, Bookings, Password Changes, or Role Edits Exist on `bookit`:**
   * **Path 1 (Preferred — Forward Fix under Freeze, `bookit` Stays Authoritative):**
     1. Keep `bookit` as the sole database and keep the maintenance freeze active while deploying the forward fix commit.
     2. Every post-cutover booking (`Booking`), its reference (`booking._id`), and its `BookingSlotClaim` rows stay intact in `bookit`, visible in the venue operator's `/admin/bookings` (`bookingScopeForAdmin`) view, and protected from double booking by unique `booking_slot_ownership`.
     3. Every post-cutover password change, role edit, and new account stays intact in `bookit.users`.
   * **Path 2 (Mandatory Revert to `150b347` on `test` with Operator Hold Queue):**
     1. **Account / Password / Role Reconciliation (NEVER insert-only):** Export all `bookit.users` with `updatedAt >= T_cutover` (new accounts, password resets, role edits) and apply full-field upserts (`$set` on `password`, `roles`, `role`, `username`, `profileImage`, `updatedAt`) to `test.users` under the freeze so no password change or role edit is lost.
     2. **Post-Cutover Booking Preservation & Slot Protection (Operator Hold Queue):**
        * Export every `bookit.bookings` document created or modified since `T_cutover` into an **Operator Hold Queue** record containing `{ bookingRef, courtId, date, start_time, duration, status, paymentStatus, customerIdOrGuest, owner: "Master Robyn / Venue Operator" }`.
        * **Where the operator sees it:** In the exported Operator Hold Queue artifact AND directly in `bookit.bookings` (which remains preserved read-only during rollback — NEVER deleted).
        * **Who owns follow-up:** **Master Robyn / Venue Operator** contacts affected customers using the preserved booking reference and confirms or reschedules once `bookit` returns.
        * **How the slot stays protected from double booking:** While reverted to `150b347` (`test`), `test.courts` is empty (`0` courts, `database-empty`), so online customers cannot double-book that court on `test`; meanwhile `bookit.bookingslotclaims` retains the unique `booking_slot_ownership` claim for `(court, date, hour)`, blocking any duplicate claim (`E11000` / `BOOKING_SLOT_TAKEN`) when `bookit` is restored!
     3. **Backup Retention:** Retain both the pre-cutover Atlas snapshot and the freeze-time `bookit` export until post-incident reconciliation closes.
