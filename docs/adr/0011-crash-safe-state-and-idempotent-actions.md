# 0011. Crash-safe sync state and idempotent actions

- **Status:** Accepted
- **Date:** 2026-12-05 (decided during the rewrite; recorded with the other records)
- **Related:** [0002](0002-three-way-sync-with-md5-base.md), [0003](0003-never-edit-note-content.md), [0006](0006-conflicts-keep-both-versions.md), [0012](0012-state-bound-to-device-account-client-folder.md), [0015](0015-single-flight-sync-controller.md)
- **Sources:** [PLAN.md](../PLAN.md) D5, §3.4, amendments A3, A9, A10 and A18, [SLA.md](../SLA.md) I1, I7 and §3; code: [`src/sync/StateStore.ts`](../../src/sync/StateStore.ts), [`src/vault/VaultPort.ts`](../../src/vault/VaultPort.ts), [`src/obsidian/ObsidianVault.ts`](../../src/obsidian/ObsidianVault.ts), [`src/obsidian/vaultEvents.ts`](../../src/obsidian/vaultEvents.ts), [`src/sync/Executor.ts`](../../src/sync/Executor.ts)

## Context

Three-way sync depends on the base: the record of what was last synced
([0002](0002-three-way-sync-with-md5-base.md)). The base must survive any
interruption: Obsidian crashing, the plugin being disabled mid-cycle, a mobile
OS killing the app, the network dropping. [SLA.md](../SLA.md) I7 requires that
none of these loses data or duplicates content.

Constraints found while planning:

- The usual atomic write (write a temporary file, then rename it over the old
  one) does not work through Obsidian's `DataAdapter`: its rename does not
  replace an existing file (A9).
- The old plugin wrote its whole Drive file list into `data.json` on every
  poll, even on errors, mixing settings with fast-changing state.
- Between planning an action and running it, the user can edit or rename the
  file. Committing by a stale path could bring back an old entry and end with
  two entries for one Drive id (A3).
- A request abandoned after a timeout can still complete later and roll a file
  back (A10).

## Decision

**State file with two slots.** The base lives in the plugin's folder, separate
from `data.json` and from the vault: `sync-state.a.json` and
`sync-state.b.json`. Each slot holds a generation number, an MD5 checksum of
the exact serialized data, and the data. A save always overwrites the older
slot. Loading takes the valid slot with the highest generation. If both are
unreadable, sync starts from an empty base, which is safe: with no base nothing
is deleted, equal files are adopted by MD5 and differing ones become conflict
copies ([0006](0006-conflicts-keep-both-versions.md)).

**When it is written.** Only when something changed, debounced by 1 second,
flushed at the end of each cycle. A failed write is retried with backoff from 2
seconds up to 5 minutes. After the plugin unloads, the store refuses to write.

**Invariants of the base.** A Drive id belongs to at most one entry. Results
are committed under the path that was planned; renames that happen during the
cycle are recorded in a per-cycle journal and applied, so a commit never
resurrects an old path. Vault events that sync itself caused are expected,
one-shot, and lapse after 5 seconds.

**Compare-and-swap on the vault.** Every write to a vault file states what it
expects: "must not exist", or "size and mtime as seen when planning". Moving a
file to the trash states it too. If the file changed meanwhile, the action is
skipped and the next cycle plans again ([0003](0003-never-edit-note-content.md)).

**Idempotent actions.** Any action interrupted after it took effect but before
the base was saved is recognised by the next cycle as already done (adopt,
forget, or a name already in sync). File creation on Drive is never retried
blindly; a duplicate from a lost response is resolved by the duplicate rule
([0004](0004-flat-layout-in-synx-folder.md)). Conflict copy names are derived
from content, so a repeated resolution does not add copies.

**Abandoned requests.** A request that timed out locks its path and Drive id
until it settles (at most 15 minutes, then a warning and a full listing). The
planner does not touch locked paths. A cancellation flag is checked before each
action, and a reloaded plugin waits for the previous instance to finish its
cycle and save.

## Alternatives considered

- **Temporary file plus rename** (the original D5). Rejected: `DataAdapter`
  cannot rename over an existing file, so the old state would have to be
  deleted first, leaving a window with no state at all.
- **Keep the state in `data.json`** through Obsidian's `saveData` (as the old
  plugin did). Rejected: it rewrites settings with every state change, grows
  with the vault, and has the same torn-write risk.
- **A single state file written in place.** Rejected: a torn write would lose
  the whole base.

## Consequences

### Positive

- A torn or interrupted write leaves the previous generation intact. A
  corrupted state costs a slower first cycle, never data.
- Any action can be repeated safely, so recovery needs no special code path:
  the next cycle repairs whatever was left half done.
- Edits and renames made while a cycle runs are never overwritten by it.

### Negative

- After a crash the newest commits (up to the debounce interval) may be lost.
  The next cycle repairs this by adopting files by MD5, at the cost of reading
  and hashing them again.
- The bookkeeping is intricate (rename journal, expected events, locks,
  pending deletions). It is covered by tests and the simulation
  ([0013](0013-obsidian-free-core-tested-by-simulation.md)), but changes to it
  need care.
- Two state files per vault instead of one.
- A path locked by an abandoned request does not sync until the request
  settles or the lock expires; the panel shows it as waiting.

## Update 2026-12-05

After the final review and two rounds of fixes (amendment A24 in
[PLAN.md](../PLAN.md)), the code differs from the decision above in these
points. Two slots, commit by planned path, compare-and-swap and idempotent
actions stand.

- **Slot format.** Each slot file starts with a header line
  `{version, generation, checksum}`, followed by the data JSON exactly as
  checksummed (state version 3). A slot of another version is ignored like an
  unreadable one.
- **When it is written.** Between cycles, changes are still debounced by 1
  second. During a cycle, where every commit marks the state dirty, they are
  written at most every 15 seconds (`CYCLE_SAVE_MS`), and the engine flushes at
  the end of the cycle. A crash can therefore lose up to about 15 seconds of
  in-cycle commits, which the next cycle repairs as described above.
- **In-flight journal.** Before every create, upload into an existing file and
  trash on Drive, the records a later cycle needs if the outcome stays unknown
  are written on their own to `sync-state.flight.a.json` or `.b.json`. See
  [0017](0017-durable-rechecks-with-in-flight-journal.md).
- **File creation is idempotent by id.** New Drive files are created with an
  id generated in advance (`files.generateIds`), so a create with an unknown
  outcome is retried safely (Drive refuses a repeat with 409) and looked up by
  that id in a later cycle. This replaces "File creation on Drive is never
  retried blindly" above; the duplicate rule
  ([0004](0004-flat-layout-in-synx-folder.md)) remains the safety net. Folder
  creation is still never retried.
- **Abandoned requests.** A lock lasts until the request settles, at most 15
  minutes or the request's time budget plus 5 minutes, whichever is longer.
  Locks are kept in a registry per install id on the window, so a reloaded
  plugin still waits for requests the previous instance gave up on; a restart
  of Obsidian ends them. Pause, stop and unload no longer wait for a request in
  flight: the client stops waiting for it (checked every 500 milliseconds), and
  the request is locked like one that timed out.

Code: [`src/sync/StateStore.ts`](../../src/sync/StateStore.ts) (`CYCLE_SAVE_MS`,
`persistInFlight`), [`src/sync/SyncEngine.ts`](../../src/sync/SyncEngine.ts)
(`LockRegistry`, `lock`), [`src/drive/DriveClient.ts`](../../src/drive/DriveClient.ts)
(`createFile`, `unlessCancelled`).
