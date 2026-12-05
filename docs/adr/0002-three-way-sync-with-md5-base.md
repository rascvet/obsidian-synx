# 0002. Three-way, state-based sync with a persisted base, compared by MD5

- **Status:** Accepted
- **Date:** 2026-12-05 (decided during the rewrite; recorded with the other records)
- **Related:** [0003](0003-never-edit-note-content.md), [0006](0006-conflicts-keep-both-versions.md), [0007](0007-deletions-proven-reversible-reviewed.md), [0011](0011-crash-safe-state-and-idempotent-actions.md), [0012](0012-state-bound-to-device-account-client-folder.md)
- **Sources:** [PLAN.md](../PLAN.md) D1-D3 and §3, [AUDIT.md](../AUDIT.md) §2-§5, [SLA.md](../SLA.md) I2, I6-I8; code: [`src/sync/planner.ts`](../../src/sync/planner.ts), [`src/sync/LocalScanner.ts`](../../src/sync/LocalScanner.ts), [`src/sync/Executor.ts`](../../src/sync/Executor.ts), [`src/util/md5.ts`](../../src/util/md5.ts)

## Context

The old plugin decided what to transfer in three ways, and each one failed:

- **Timestamps.** It downloaded a file when Drive's `modifiedTime` was newer
  than a `lastSync` time the device wrote into the note, plus 3 seconds. The two
  clocks are not the same clock, so clock skew or a slow upload either hid
  remote edits or caused endless re-downloads. Local edits were never checked,
  so a newer remote version silently replaced them.
- **An event journal.** Offline changes were queued in a file and replayed
  later. The journal was lost, duplicated, or disagreed with the disk after a
  crash, and it missed edits made outside Obsidian.
- **A marker in the note.** "Synced" meant "has a `lastSync` property". This
  could not distinguish "deleted here" from "created on another device", which
  led to deletions (see [0007](0007-deletions-proven-reversible-reviewed.md)).

Comparing only the two sides (local and Drive) has the same gap: without
knowing the last agreed state, a file present on one side only is ambiguous.

## Decision

Sync is **state-based and three-way**:

- Vault events only wake the syncer. What to do is decided each cycle by
  comparing three snapshots: **local** (the vault files and their MD5),
  **remote** (the Drive index, see [0005](0005-changes-api-with-confirmed-listings.md))
  and **base**, the state of each file at its last successful sync: Drive id,
  MD5, size, mtime and the file's name on Drive. The base is persisted
  ([0011](0011-crash-safe-state-and-idempotent-actions.md)).
- **Content identity is MD5.** Drive reports `md5Checksum` for every binary
  file at no cost. Locally, Synx computes MD5 itself, in 1 MiB chunks that
  yield to the UI. A file is read and hashed again only when its size or mtime
  differ from the base or from a cached hash. A size and mtime match is not
  trusted within 3 seconds of the recorded mtime, because some file systems
  have coarse timestamps. Empty files use the MD5 of empty input when Drive
  omits the checksum.
- **A pure planner**, `plan()`, takes the three snapshots (plus exclusions and
  the paths that must not be touched this cycle) and returns a list of
  actions (upload, download, adopt, rename, conflict, delete, forget), following
  the decision table in PLAN.md §3.3. For example: local changed and remote
  unchanged means upload; both changed to different content means conflict
  ([0006](0006-conflicts-keep-both-versions.md)); both changed to the same
  content means adopt (record the new base, transfer nothing). A tracked path
  is matched to its Drive file by id, an untracked one by name.
- **Integrity checks.** After an upload, the MD5 Drive reports must equal the
  MD5 of the bytes sent. After a download, the MD5 of the received bytes must
  equal `md5Checksum`. Otherwise the result is discarded and the base is not
  updated.
- Drive items without a checksum (Google Docs, shortcuts) are listed as
  "present but not syncable". They are never transferred, and they never look
  like a deletion.

## Alternatives considered

- **Timestamps and a `lastSync` marker** (the old plugin). Rejected for the
  reasons above: it depends on clocks agreeing, it cannot detect conflicts, and
  it requires writing into notes ([0003](0003-never-edit-note-content.md)).
- **An operation log of vault events.** Rejected: a log is lost or diverges on
  crashes, and it does not see changes made while Obsidian or the plugin was
  not running.
- **Two-way comparison without a base.** Rejected: it cannot tell a deletion
  on one side from a creation on the other, or which side changed.

## Consequences

### Positive

- Each cycle is a function of three snapshots, so an interrupted cycle can be
  repeated safely, and every device reaches the same decision for the same
  inputs ([SLA.md](../SLA.md) I6, I7).
- Edits made outside Obsidian, while offline or while the plugin was off are
  found by the next scan. No journal has to survive.
- Clock skew between devices does not matter.
- On a first sync with existing data, files with equal content are adopted by
  MD5 without transferring anything.

### Negative

- Changed files have to be read in full to hash them, and the first sync
  hashes every local file that could match a remote file of the same size.
- The base is now critical state. A wrong or foreign base could turn
  differences into deletions, which is why
  [0011](0011-crash-safe-state-and-idempotent-actions.md) and
  [0012](0012-state-bound-to-device-account-client-folder.md) exist.
- Google Docs and other files without a checksum in the vault folder cannot be
  synced.
- MD5 is not collision-resistant against a deliberate attacker. Synx uses it
  only to detect changes in the user's own files, where this is acceptable.
- Sync works by polling, not in real time; latency depends on the poll
  interval ([0005](0005-changes-api-with-confirmed-listings.md)).
