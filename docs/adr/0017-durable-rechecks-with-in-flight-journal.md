# 0017. Durable re-checks of uploads and trashes, with an in-flight journal

- **Status:** Accepted
- **Date:** 2026-12-05
- **Related:** refines [0006](0006-conflicts-keep-both-versions.md) (recovered versions narrow the upload race), [0007](0007-deletions-proven-reversible-reviewed.md) (an edit that lands during a trash wins) and [0011](0011-crash-safe-state-and-idempotent-actions.md) (adds the in-flight journal and creates by client id); bound to the folder like the state in [0012](0012-state-bound-to-device-account-client-folder.md)
- **Sources:** [PLAN.md](../PLAN.md) amendment A24 (section 10.2), [SLA.md](../SLA.md) I2, I3 and I7; code: [`src/sync/StateStore.ts`](../../src/sync/StateStore.ts) (`PendingCreate`, `PendingUpdate`, `TrashInFlight`, `persistInFlight`), [`src/sync/Executor.ts`](../../src/sync/Executor.ts) (`checkLostUpdate`, `recoverLost`, `trashIfUnchanged`), [`src/sync/SyncEngine.ts`](../../src/sync/SyncEngine.ts) (`settleTrashes`, `settleUnknownUploads`, `settlePendingUpdates`), [`src/sync/remote.ts`](../../src/sync/remote.ts) (`IdPool`), [`src/drive/DriveClient.ts`](../../src/drive/DriveClient.ts) (`generateIds`, `createFile`)

## Context

Drive v3 has no conditional write for content. Synx checks the remote file
by id right before it writes, but another device's change can still land
between that check and the write:

- **Upload after upload.** Another device's upload lands between this
  device's check and its upload. Ours replaces it on Drive, and that version
  survives only in Drive's revision history. A transfer can take minutes, so
  the window is real.
- **Trash after edit.** Another device edits or renames a file between this
  device's check and its trash. The edit would go to the trash with the file.
- **Create with a lost answer.** A create that times out or loses its answer
  may have happened. Retrying it blindly could make a second file; not
  retrying leaves the outcome unknown.

A check right after each request closes most of these, but only if it runs.
A timeout, a lost connection, a pause or the app being killed can end the
cycle between the request and its check. The state itself is saved coalesced
(during a cycle at most every 15 seconds,
[0011](0011-crash-safe-state-and-idempotent-actions.md)), so a record kept
only there can be lost in a crash right after the request.

## Decision

**Every create, upload into an existing file and trash on Drive leaves a
record before it is sent, and the record stays until the outcome is known.**

- **Creates (K4).** New files get an id generated in advance
  (`files.generateIds`, fetched 20 at a time by `IdPool`). The pending create
  records the id, the path (which follows local renames), the MD5, the name it
  was created under (`createdName`), the id of the base entry it replaces
  (`baseId`, for a re-create) and whether the local file was deleted since. A
  create with an id is retried safely: Drive refuses a repeat with 409
  (reason `id-exists`). A later cycle looks an unknown create up by id: a
  file found with the uploaded content is recorded (or trashed, if the local
  file was deleted meanwhile); a file found under another name was renamed on
  another device and is treated as such; a re-create of a vanished file is
  adopted, not trashed.
- **Uploads into existing files (K2).** The record holds the Drive id, the
  path, the revision and MD5 that the check saw (the version knowingly
  replaced), the MD5 uploaded, the revision the upload made once Drive
  answers, and the time. After the upload, the file's revision history is
  listed. Versions between the one checked and ours, with content that is
  neither the replaced one nor ours, were lost: each is downloaded, verified
  and saved next to the file as a recovered version (conflict kind
  `recovered`, at most 3 per upload, the newest), which the next scan uploads
  as a new file.
- **Trashes (K3).** Deletions, duplicate resolution, pending deletions and
  clean-ups of damaged uploads all trash through one path: the file must have
  the expected content and name before the trash, and it is looked up by id
  again afterwards. A file that another device changed or renamed meanwhile is
  restored from the Drive trash; the edit wins.
- **In-flight journal.** Before each of these requests, `persistInFlight()`
  writes the in-flight records alone (pending creates, pending updates,
  trashes in flight) to `sync-state.flight.a.json` or
  `sync-state.flight.b.json` in the plugin folder, alternately, in the same
  header-plus-data format as the state: a few hundred bytes instead of the
  whole state. Concurrent callers share one write. A failed journal write is
  logged, and the request goes out anyway. On load a journal is used only when
  it was written after the state slot that is loaded and belongs to the same
  vault folder; a stale journal is ignored.
- **Settling before planning.** At the start of every cycle, before the plan,
  the engine settles what is left: it looks at trashes in flight, looks up
  unknown creates by id, and runs the lost-update checks that did not
  complete. A record whose request may still land (its id is locked) waits for
  it. A check that fails is retried with backoff from 30 seconds doubling to 1
  hour. A lost-update check or a trash re-check that cannot complete for 7
  days is given up with a log warning. Paths and ids still unsettled are
  frozen for that cycle.

## Alternatives considered

- **Write the whole state before every request.** Not chosen: every state
  write serialises the whole state, which grows with the vault, and a busy
  cycle sends many requests. The journal holds only the records in flight.
- **Keep the records only in the state, saved as usual.** Rejected: a crash
  within the save interval right after a request would lose its record, and
  with it the check.
- **Check once, right after the request, and give up when that fails.**
  Rejected: the cases that matter most (a lost answer, a timeout, a killed
  app) are exactly the ones where that check does not run.
- **Rely only on the duplicate rule for creates** (the earlier decision in
  [0011](0011-crash-safe-state-and-idempotent-actions.md)). Replaced: a create
  whose answer never arrives would turn into a stray copy on Drive that every
  device downloads. With an id chosen in advance, it is recognised by that id
  later, under whatever name the file has by then. The duplicate rule stays as
  the safety net.

## Consequences

### Positive

- An upload that replaced another device's version no longer loses it
  silently: the version comes back as a recovered conflict copy on every
  device ([SLA.md](../SLA.md) I2).
- An edit or rename that lands during a trash wins, also when the trash timed
  out or the app was killed before the look afterwards ([SLA.md](../SLA.md) I3).
- A create with an unknown outcome never makes a second file and is resolved
  by id, including renames and deletions made meanwhile ([SLA.md](../SLA.md) I7).
- The checks survive restarts, so recovery needs no user action.

### Negative

- Two more files in the plugin folder, written before every create, upload
  and trash. Instructions that reset or remove the sync state must list them
  with `sync-state.a.json` and `sync-state.b.json`.
- More requests: a revision listing after each upload into an existing file
  (and a download per recovered version), a lookup after each trash, and one
  `generateIds` request per 20 new files.
- What remains: an abandoned upload of this device that lands after its path
  lock expired and after its check already ran is not detected (Drive's
  revision history still has the replaced version). A crash within the save
  interval right after a failed journal write can lose an in-flight record;
  the duplicate rule and full listings then make the outcome converge. A check
  given up after 7 days leaves the replaced version only in Drive's history.
- Recovered versions are new files the user has to compare and delete by hand.
- The bookkeeping (three kinds of in-flight records plus clean-up records,
  their settling and backoff) is intricate; it is covered by
  [`tests/races.scenarios.test.ts`](../../tests/races.scenarios.test.ts), the
  scenario tests and the simulation
  ([0013](0013-obsidian-free-core-tested-by-simulation.md)).
