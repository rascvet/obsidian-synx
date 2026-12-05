# 0005. Remote updates through the Changes API, with periodic confirmed full listings

- **Status:** Accepted
- **Date:** 2026-12-05 (decided during the rewrite; recorded with the other records)
- **Related:** [0002](0002-three-way-sync-with-md5-base.md), [0004](0004-flat-layout-in-synx-folder.md), [0007](0007-deletions-proven-reversible-reviewed.md), [0015](0015-single-flight-sync-controller.md)
- **Sources:** [PLAN.md](../PLAN.md) D6, §9 (risks), amendments A1, A2 and A15, [AUDIT.md](../AUDIT.md) §2.1 and §8, [SLA.md](../SLA.md) I3, I4 and §2.2; code: [`src/sync/RemoteIndex.ts`](../../src/sync/RemoteIndex.ts), [`src/drive/DriveClient.ts`](../../src/drive/DriveClient.ts)

## Context

The old plugin listed the whole Drive folder every 5 seconds and again after
every write. For a 1,000-file vault that was about 720 listing requests per
hour per idle device, each 150-200 KB ([AUDIT.md](../AUDIT.md) §8). Worse, the
listing never followed `nextPageToken`, so only the first page was read, and
the plugin treated that partial list as the complete picture and moved notes
missing from it to the trash (§2.1).

Two properties of the Drive API shape any replacement:

- **Search is eventually consistent.** `files.list` may not show a file created
  seconds ago. "Missing from a listing" does not mean "deleted". A lookup by id
  (`files.get`) is strongly consistent.
- **The change feed** (`changes.list` from a saved page token) reports every
  change visible to the app since the token, cheaply. PLAN.md §9 notes the risk
  that it might not report everything under the `drive.file` scope.

## Decision

The remote side is an in-memory index of the vault folder, kept current by the
change feed and checked by periodic full listings:

- **Normally, one request per poll:** `changes.list` from the saved token. A
  change is applied when the item's parents include the vault folder. An item
  that moved out of the folder, or was trashed or removed, leaves the index. A
  change without parent information triggers a lookup by id, or a full listing.
- **A full listing** (`'<folder>' in parents and trashed = false`, every page,
  failing on `incompleteSearch`) runs on the first refresh, every 30 minutes,
  when the saved token is rejected, and when the feed is ambiguous.
- **A listing never stands alone.** The start token is taken before listing.
  Afterwards the feed is replayed from the previous token, so files created
  in the meantime are added back. Known items that the listing lacks, with no
  change explaining it, are looked up by id (up to 25; beyond that the listing
  counts as unconfirmed).
- **Unconfirmed listings.** The first listing after a start, a reset or a new
  binding has nothing to check against. Until a listing started at least 20
  seconds later has been done (the index schedules it), the engine does not
  treat a file missing from the index as deleted on Drive: local deletions wait.
  Nothing else waits.
- **Three states of a remote item:** present and syncable, confirmed absent,
  and present but not syncable (Google Docs, shortcuts, no checksum). The third
  never counts as a deletion (A2).
- Before a local file is deleted because its Drive file is gone, the absence is
  confirmed once more by id ([0007](0007-deletions-proven-reversible-reviewed.md)).
- **Polling** (when automatic sync is on): every 30 seconds by default (10 to
  3,600, with ±10 % jitter), plus a check when the user returns to the app and
  when a file is opened, subject to any error backoff. Idle cycles skip the
  local scan and planning when nothing changed (A15).

## Alternatives considered

- **List the whole folder on every poll** (the old approach, done correctly
  with paging). Rejected: expensive on mobile data, and because of search lag a
  listing alone still cannot prove a deletion.
- **The change feed alone, without periodic listings.** Rejected: any missed
  change would make the index drift for good, and PLAN.md §9 lists
  incomplete feeds under `drive.file` as a risk. The 30-minute listing is the
  safety net.
- **Push notifications (`changes.watch`).** Not used: Drive delivers them to a
  web-hook URL, which would need a server, and Synx has none
  ([0008](0008-own-oauth-client-device-flow.md)).

## Consequences

### Positive

- An idle device makes one small change-feed request per poll interval (about
  120 per hour at 30 seconds), plus a full listing every 30 minutes (and one
  extra listing about 20 seconds after start, to confirm the first).
- A partial, lagging or failed listing never leads to a deletion.
- Items that cannot be synced are visible to the planner and never mistaken for
  deletions.

### Negative

- The index logic (replay, lookups by id, confirmation window) is the most
  subtle code in the project. It is covered by unit tests and by the simulation,
  which models search lag ([0013](0013-obsidian-free-core-tested-by-simulation.md)),
  but it is hard to change safely.
- A device that has just started applies another device's deletions only
  after about 20-30 seconds.
- Sync is not real-time: remote changes arrive at the next poll, and on mobile
  only while Obsidian is open.
- A full listing of a large vault is still a heavy request, made at least every
  30 minutes.

## Update 2026-12-05

After the final review and two rounds of fixes (amendment A24 in
[PLAN.md](../PLAN.md)), the code differs from the text above in these points.
The decision itself stands.

- The index does not schedule the confirming listing by itself. It reports
  the earliest time a listing can confirm it (`confirmableAt`, 20 seconds after
  the start of the unconfirmed listing). The engine passes that on as
  `CycleResult.confirmDueAt`, and the controller runs one cycle at that time,
  also with automatic sync off, once per chain of cycles started by a request
  ([0015](0015-single-flight-sync-controller.md)). Pending remote deletions and
  the first link to an existing folder wait for the same listing
  ([0019](0019-ask-before-joining-existing-folder.md)).
- Changes without parent information that a full listing replays are looked
  up by id, up to 25; for the rest the listing decides, and the index stays
  unconfirmed until a later listing settles them.
- A file without parents (orphaned, or moved where Synx cannot see it) counts
  as outside the vault folder, in the index, the engine and the executor alike
  (`isLiveIn` in [`src/sync/remote.ts`](../../src/sync/remote.ts)).
