# Bookit-5s-Arena — Atlas `test` → `bookit` Cutover & Rollback Runbook

> **Status:** `PRE-RELEASE / MERGE_HOLD` — Live Atlas remains strictly **read-only** until Chief Architect (Forge) completes independent verification and Master Robyn (`RobynAwesome`) explicitly authorizes cutover execution and PR #60 release.

---

## 1. Ownership & Pre-Cutover Backup Gate

| Responsibility | Named Owner | Mandatory Proof Before Proceeding |
|---|---|---|
| **Atlas Backup & Restore** | **Master Robyn (`RobynAwesome`) / Authorized Atlas Operator** | Take an on-demand Atlas snapshot (or `mongodump --archive` covering both `test` and `bookit`) immediately before the write-pause window; verify backup timestamp, archive checksum, and restore-target accessibility in an isolated DB before issuing any write. |
| **Cutover Execution & Vercel Promotion** | **Master Robyn (`RobynAwesome`)** (supported by AG Seat 10 LD for read-only verification scripts) | Explicit single-turn authorization naming `targetFingerprint` (`c01a00d87cef` for `Bookit-5s-Arena/bookit`). |
| **Independent Verification** | **Codex Forge (Chief Architect)** | Independent recheck of PR #60 SHA, isolated rehearsal, and post-cutover verification receipt. |

---

## 2. Populated Collections Impact Map (`test` vs `bookit`)

| Collection | `test` (Observed Read-Only) | `bookit` (Observed Read-Only) | Cutover Disposition |
|---|---:|---:|---|
| `users` | 14 (active prod signups) | 1 (owner of all 4 courts) | Consolidate non-colliding users via `$setOnInsert` preserving `_id` & bcrypt hashes; explicitly audit & reconcile the 1 email collision (`08107e03e012`) preserving `bookit._id` (4/4 `courts.owner` intact) while checking password & role parity. |
| `courts` | 0 | 4 | Authoritative in `bookit`; migration blocks if `test.courts > 0`. |
| `bookings` | 0 | 2 | Authoritative in `bookit`; migration blocks if `test.bookings > 0`. |
| `bookingslotclaims` | Absent | 2 | Authoritative in `bookit`; verified per `(court, date, hour, booking)` before retiring legacy index. |
| `googleapiconfigs` | 8 | 0 | Consolidate to `bookit` keyed strictly on unique `apiKey` (redacted SHA-256 fingerprints only in receipts). |
| `newslettersubscribers` | 7 | 0 | Consolidate to `bookit` keyed on normalized lowercase `email`. |
| `featureaccesses` | 0 | 47 | Authoritative in `bookit`; migration blocks if `test.featureaccesses > 0`. |
| `bookingdeliveries` | Absent | 4 | Authoritative in `bookit`; migration blocks if populated in `test`. |
| `accountwelcomedeliveries` | 0 | 0 | Authoritative in `bookit`; migration blocks if populated in `test`. |
| `pageviews` | 4,834 | 0 | Historical analytics retained read-only in `test` archive (explicitly classified; zero silent loss). |

---

## 3. Source Write Pause, Final Reconciliation & Target Write Start

> **Why an insert-only delta is insufficient:** Live `test.users` increased from `13` to `14` during this audit window (`2026-12-11`). Because `$setOnInsert` cannot propagate **password changes** or **role edits** to records copied in an earlier pass, consolidation MUST run inside a paused write window — never as a rolling insert-only sync against live mutable `test.users`.

1. **Freeze Source (`test`) Writes (Maintenance Window):**
   * Enable maintenance pause on production (`fivesarena.com`) or temporarily halt mutating auth/profile/admin routes (Vercel Firewall maintenance rule or deployment pause) so **zero** registrations, OAuth upserts, password updates, or role edits can land in `test.users` during final reconciliation.
   * Confirm `test.users` count and latest `updatedAt` stop advancing across two read-only checks separated by 60 seconds.
2. **Take Final Pre-Cutover Backup:**
   * Named Atlas backup owner captures the point-in-time snapshot of both `test` and `bookit` AFTER the write pause begins.
3. **Run Final Read-Only Dry-Run:**
   * Execute `node scripts/consolidate-atlas-bookit.mjs` (default `--dry-run`, `productionWrites: 0`).
   * Verify `targetFingerprint`, `blockers` (only the audited email collision if `--reconcile-email-collisions` is not yet passed), `courtOwnersResolvedAfterReconciliation === 4`, `slotOwnershipAudit` has zero overlaps/mismatches/orphans, and `paystackIndexCheckBefore.valid === true`.
4. **Execute Consolidation + Gated Legacy Index Retirement:**
   * Step 4A (Consolidate & verify ownership):
     `BOOKIT_ALLOW_ATLAS_CONSOLIDATION=true node scripts/consolidate-atlas-bookit.mjs --execute --confirm-target=<targetFingerprint> --reconcile-email-collisions`
   * Step 4B (Retire `court_1_date_1_start_time_1` after verifying `booking_slot_ownership` unique index + 1:1 claim parity):
     `BOOKIT_ALLOW_ATLAS_CONSOLIDATION=true node scripts/consolidate-atlas-bookit.mjs --execute --confirm-target=<targetFingerprint> --reconcile-email-collisions --retire-legacy-index`
5. **Start Target (`bookit`) Writes:**
   * Target writes may start **ONLY AFTER** Step 4B reports `productionWrites` clean, `postBackfillOwnershipVerified: true`, `legacyBookingIndexDropped: true`, and `courtOwnersResolvedAfterReconciliation: 4`.
   * Merge and deploy PR #60 to Vercel Production (`MONGODB_DB_NAME` unset or `bookit`), lift the maintenance pause, and run read-only smoke verification (`GET /api/courts` → `200`, `X-FivesArena-Data-State: verified-source`, 4 courts; `GET /api/availability` → `200`; existing consolidated account sign-in).

---

## 4. Rollback Plan (Post-Cutover Accounts, Bookings, Password Changes & Role Edits)

**Rule:** Never blindly roll production back to `test` once live writes have started on `bookit`.

1. **Immediate Freeze:** If a post-cutover defect requires rollback, re-enable the production write freeze FIRST so `bookit` stops mutating.
2. **Classify Post-Cutover Mutations on `bookit` (since cutover timestamp `T_cutover`):**
   * **Case A — Zero post-cutover writes on `bookit`:** Safe to roll Vercel Production back to `150b347` (`test` remained unmodified as a cold baseline) and lift maintenance pause.
   * **Case B — Post-cutover accounts, bookings, password changes, or role edits exist on `bookit`:**
     * *Do NOT run an insert-only delta back into `test`.* Insert-only copy drops password changes and role edits on pre-existing users and leaves `bookit.bookings` / `bookit.bookingslotclaims` invisible to `150b347` (which queries `test.bookings` and lacks `BookingSlotClaim`).
     * **Preferred Option (Forward Fix under Freeze):** Keep `bookit` authoritative and deploy a forward fix commit so zero customer reservations or password updates are lost.
     * **Mandatory Revert Option (If Vercel must revert to `150b347`):**
       1. Export every `bookit.users` document with `updatedAt >= T_cutover` (new signups, password resets, and role edits) and apply a full-document upsert (`$set` on `password`, `roles`, `role`, `username`, `profileImage`, `updatedAt`) into `test.users` by email/ID under the write freeze so password and role edits survive rollback.
       2. Export all `bookit.bookings` created/modified since `T_cutover` into an operator hold queue and contact affected customers (or cancel/rebook once `bookit` returns), because `150b347` on `test` serves `0` courts (`database-empty`).
       3. Retain the pre-cutover Atlas snapshot of `bookit` for full restore and post-incident reconciliation.
