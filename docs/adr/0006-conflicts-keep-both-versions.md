# 0006. Conflicts keep both versions

- **Status:** Accepted
- **Date:** 2026-12-05 (decided during the rewrite; recorded with the other records)
- **Related:** [0002](0002-three-way-sync-with-md5-base.md), [0003](0003-never-edit-note-content.md), [0004](0004-flat-layout-in-synx-folder.md), [0011](0011-crash-safe-state-and-idempotent-actions.md)
- **Sources:** [PLAN.md](../PLAN.md) §1 (non-goals), D9 and amendment A6 (which replaces D9), [AUDIT.md](../AUDIT.md) §3, [SLA.md](../SLA.md) I2 and §6.1-§6.2; code: [`src/sync/conflict.ts`](../../src/sync/conflict.ts), [`src/sync/Executor.ts`](../../src/sync/Executor.ts) (`conflict`), [`src/sync/planner.ts`](../../src/sync/planner.ts)

## Context

The old plugin could not detect a conflict. An upload replaced the Drive file
with no check that Drive still held the version this device had last seen. A
download replaced the local file whenever Drive's time looked newer, without
checking for local edits. The overwritten version was not kept anywhere. The
audit's example: Daily Notes creates today's note on device B before the
version from device A arrives; typing on B then wipes A's entries on both
devices ([AUDIT.md](../AUDIT.md) §3).

The three-way comparison ([0002](0002-three-way-sync-with-md5-base.md)) can
now tell when both sides changed. What remains is what to do then.

The first plan (D9) kept the version that was newer by the clock at the
original path. Review found two problems with that (A6): it depends on device
clocks agreeing, and it can swap the text under the cursor of the user who is
typing.

## Decision

**A conflict never discards a version.** A conflict is when the local file and
the Drive file both differ from the base and from each other (or, with no base,
simply differ).

- **The Drive version stays at the original path.** Other devices already have
  it.
- **This device's version is saved next to it** as
  `name (conflict YYYY-MM-DD abcdef).ext`, where the date is the local version's
  modification date and `abcdef` the first six hex digits of its MD5. If that
  name is taken by other content, ` 2`, ` 3` and so on are added inside the
  parentheses (`name (conflict YYYY-MM-DD abcdef 2).ext`). The copy is
  an ordinary file and syncs to every device.
- **Order of steps:** the copy is written first; only then is the original
  replaced by the Drive version, with a compare-and-swap on the local file
  ([0011](0011-crash-safe-state-and-idempotent-actions.md)). Because the copy's
  name is derived from its content, repeating an interrupted resolution reuses
  the same copy instead of creating a second one.
- **Resolution waits while the file is being edited** (the "hot" rule in
  [0003](0003-never-edit-note-content.md)).
- **No real conflict, no copy:** if one side is empty, the non-empty side wins
  (this also repairs empty placeholder files left by the old plugin). For `.md`
  notes, versions that differ only by the old plugin's `lastSync` line are
  equal.
- Conflict copies are listed in the Sync panel with a link to open them.
- Same-name duplicates on Drive with different content get a related name,
  `name (conflict <id8>).ext`, from the duplicate rule in
  [0004](0004-flat-layout-in-synx-folder.md).

There is no automatic merging of text.

## Alternatives considered

- **Last writer wins by timestamp** (the old behaviour). Rejected: it loses
  data silently and depends on clocks.
- **The newer version by the clock stays in place** (the original D9).
  Rejected in A6: clock-dependent, and it can replace the text the user is
  typing on this device. Keeping the Drive version in place needs no clock and
  matches what other devices already show.
- **Three-way text merge.** Out of scope (PLAN.md §1 non-goals): keeping both
  versions is safe and predictable, and a merge needs the user to trust it with
  their text. The architecture does not rule out adding it later.

## Consequences

### Positive

- No version is lost without a copy ([SLA.md](../SLA.md) I2).
- Deterministic: the copy's name follows from its content, so retries after a
  crash do not multiply copies, and the Drive version stays in place on every
  device.
- No dependency on device clocks.

### Negative

- The user has to reconcile the two files by hand, and copies accumulate until
  they are deleted.
- The file at the original path may change under the user (to the Drive
  version) once they stop typing. Their own text is then in the copy, not where
  they left it.
- The date in the copy's name is the local version's modification date, not the
  time the conflict was detected, which can be surprising.
- A narrow race remains: Drive v3 offers no conditional write for content, so
  if two devices upload the same file within the few hundred milliseconds
  between check and upload, one version is replaced on Drive. It survives only
  in Drive's revision history ([SLA.md](../SLA.md) §6.2). Checking revisions
  after upload was deferred (PLAN.md §10).

## Update 2026-12-05

After the final review and two rounds of fixes (amendment A24 in
[PLAN.md](../PLAN.md)), the race in the last point above is narrowed, and
conflict copies come in two kinds. The decision itself stands: no version is
discarded.

- **Recovered versions.** Every upload into an existing Drive file is followed
  by a check of the file's revision history. A version from another device
  that landed between this device's check and its upload, and that the upload
  replaced, is downloaded, verified and saved next to the file, named like any
  conflict copy (at most 3 per upload, the newest). The check survives crashes
  and restarts and is retried in later cycles
  ([0017](0017-durable-rechecks-with-in-flight-journal.md)).
- **Two kinds of copy.** A conflict record has the kind `local-copy` (this
  device's version, saved next to the Drive version, as described above) or
  `recovered` (another device's version, saved next to this device's). The
  Sync panel lists them separately: "N versions from another device
  recovered", with rows "another device's version of …" and the advice to
  compare the two before deleting the copy, and the usual conflicts with rows
  "this device's version of …". Each kind has its own "Dismiss all".
- **What remains of the race.** An abandoned upload of this device that lands
  after its path lock expired and after its check already ran is not detected;
  the replaced version then survives only in Drive's revision history. A check
  that cannot run for 7 days is given up with a log warning.

Code: `checkLostUpdate` and `recoverLost` in
[`src/sync/Executor.ts`](../../src/sync/Executor.ts),
`settlePendingUpdates` in [`src/sync/SyncEngine.ts`](../../src/sync/SyncEngine.ts),
`ConflictKind` in [`src/sync/types.ts`](../../src/sync/types.ts),
[`src/ui/SyncView.ts`](../../src/ui/SyncView.ts).
