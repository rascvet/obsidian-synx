# 0007. Deletions are proven, reversible, and held for review when suspicious

- **Status:** Accepted
- **Date:** 2026-12-05 (decided during the rewrite; recorded with the other records)
- **Related:** [0002](0002-three-way-sync-with-md5-base.md), [0005](0005-changes-api-with-confirmed-listings.md), [0010](0010-persistent-status-ui-no-notifications.md), [0012](0012-state-bound-to-device-account-client-folder.md)
- **Sources:** [PLAN.md](../PLAN.md) D8, amendments A1, A7 and A8, [AUDIT.md](../AUDIT.md) §2, [SLA.md](../SLA.md) I2-I5 and I9; code: [`src/sync/SyncEngine.ts`](../../src/sync/SyncEngine.ts) (`MASS_DELETE`, `SNAPSHOT_GUARD`), [`src/sync/Executor.ts`](../../src/sync/Executor.ts), [`src/obsidian/ObsidianVault.ts`](../../src/obsidian/ObsidianVault.ts) (`trash`), [`src/ui/modals.ts`](../../src/ui/modals.ts)

## Context

Deletions caused the old plugin's worst data loss ([AUDIT.md](../AUDIT.md) §2):

- a Drive listing cut off after the first page made it trash every local note
  missing from that page, every 5 seconds;
- one snapshot decided a deletion, a failed listing was replaced by a stale one,
  and an empty listing was accepted as is;
- deletions on Drive used `DELETE`, which skips Drive's trash;
- items already in Drive's trash were treated as live.

Review of the new plan added local failure modes (A7): while Obsidian is still
indexing, when iCloud has evicted files, or when an SD card is not mounted, the
vault looks as if many files were deleted.

## Decision

**1. Only reversible deletions.** On Drive a file is moved to the trash
(`trashed = true`, kept by Drive for 30 days), never deleted. Locally a file
goes to the system trash, or to the vault's `.trash` folder when there is no
system trash, whatever Obsidian's "Deleted files" preference says.

**2. Only proven deletions** ([SLA.md](../SLA.md) I3). A deletion is passed to
the other side only if all of these hold:

- the file is in the base (it was synced before);
- its absence is confirmed: on Drive by a lookup by id right before acting,
  after the remote index is confirmed
  ([0005](0005-changes-api-with-confirmed-listings.md)); locally by a delete
  event in this session (a rename event moves the base entry instead, so the
  old path is never treated as deleted), or by its absence in two scans at least 60
  seconds apart, and a direct disk check (including iCloud placeholders) right
  before the Drive file is trashed;
- the other side has not changed since the last sync. If it has, the edit wins
  and the file is restored on the deleting side.

**3. Suspicious batches are held** for the user's review instead of being run:

- **Incomplete snapshot** (I4): more than half of the tracked files are missing
  on one side, with at least 3 missing. A listing marked incomplete by Drive
  fails the cycle before any planning.
- **Mass deletion** (I5): at least 10 files and at least 10 % of the tracked
  files, or at least 50 files. This check can be turned off in settings ("Review
  large deletions", on by default); the incomplete-snapshot check cannot.

Held deletions appear in the indicator and the Sync panel
([0010](0010-persistent-status-ui-no-notifications.md)). The review dialog lists
them by side, and the user chooses: delete them, restore the files from the
side that still has them, or decide later.

**4. Ordering and scope.** The executor runs deletions after all renames and
transfers of a cycle, so a failed upload
never leaves a file deleted on both sides. Excluded paths are never deleted on
either side (I9), and a file over the size limit freezes its path instead of
being deleted (A8).

## Alternatives considered

- **Delete whatever is missing from the current listing** (the old approach).
  Rejected: search lag, truncated pages and incomplete local indexes all look
  like deletions.
- **Permanent deletion on Drive** (the old approach). Rejected: a logic error,
  a corrupted state or an API glitch would destroy data with no way back.
- **Follow Obsidian's "Deleted files" preference for sync deletions.** Not
  chosen: that preference can say "permanently delete". It still applies to
  deletions the user makes; it does not apply to deletions that sync makes.

## Consequences

### Positive

- A bug, a stale state or a bad API response can at worst move files to a
  trash, from which they can be restored.
- Partial snapshots never lead to deletions.
- A deleted file that was edited elsewhere comes back instead of losing the
  edit.

### Negative

- Deletions propagate with delay: a file that disappears locally without an
  event counts as deleted only after 60 seconds; a freshly started device waits
  for a confirmed index.
- Large deliberate clean-ups (deleting a folder of 60 notes) need a click in
  the review dialog.
- Trashes fill up. Drive's trash counts toward the user's storage quota, and on
  devices without a system trash the vault's `.trash` folder grows until
  emptied.
- "The edit wins over the deletion" can bring back a file the user meant to
  delete.
- Each deletion costs an extra lookup request.

## Update 2026-12-05

After the final review and two rounds of fixes (amendment A24 in
[PLAN.md](../PLAN.md)), "the edit wins" also covers an edit that lands while
the file is being moved to the Drive trash. The decision itself stands.

- **Every Drive trash is checked afterwards.** Deletions, duplicate
  resolution, pending deletions and clean-ups of damaged uploads all go
  through one checked path: the file must still have the expected content and
  name before the trash, and it is looked up by id again afterwards. A file
  that another device edited or renamed meanwhile is restored from the Drive
  trash. So a remote deletion now costs a lookup before and one after the
  trash.
- **The check survives interruptions.** The trash is recorded, on disk,
  before it is sent. If the trash or the look afterwards does not complete
  (timeout, lost connection, the app killed), a later cycle looks again, with
  backoff from 30 seconds to 1 hour, and gives up after 7 days
  ([0017](0017-durable-rechecks-with-in-flight-journal.md)).
- **Pending deletions can be given up.** A confirmed local deletion kept by
  Drive id (a renamed file took its path) is abandoned after 5 failed trashes
  in a row, for errors that do not stop the whole cycle. The log says "Gave up
  moving the deleted … to the Google Drive trash"; the file stays on Drive,
  and the file renamed onto the path still reaches Drive. A pending deletion
  of a file that is now excluded is dropped (excluded files are left alone).

Code: `trashIfUnchanged` and `trashPending` in
[`src/sync/Executor.ts`](../../src/sync/Executor.ts), `settleTrashes`,
`pendingDeletions` and `trashPendingDeletions` in
[`src/sync/SyncEngine.ts`](../../src/sync/SyncEngine.ts).

## Update 2026-12-19

"Only reversible deletions" now covers folders too. A folder that sync's own
deletions or renames leave empty on a device is moved to the trash (the system
trash, else the vault's `.trash`), still only when a direct listing shows it
empty on disk.

Up to 0.1.1 such a folder was deleted with `Vault.delete`, without `force`.
That did not hold up, as the code of Obsidian 1.15 shows: on desktop it removes
the folder with a non-recursive `fs.rm`, which fails for every directory, so
the folders stayed; on mobile the removal is always recursive and permanent, so
a file that appeared after the listing would have gone with the folder. A
parent of several emptied folders also stayed behind, because it was looked at
only once, while one of them still existed. Now every folder above a touched
one is looked at after the folders inside it.

Code: `pruneEmptyFolders` in
[`src/obsidian/ObsidianVault.ts`](../../src/obsidian/ObsidianVault.ts).
