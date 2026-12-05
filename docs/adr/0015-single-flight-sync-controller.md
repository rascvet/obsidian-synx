# 0015. One sync cycle at a time, scheduled by an explicit controller

- **Status:** Accepted
- **Date:** 2026-12-05 (decided during the rewrite; recorded with the other records)
- **Related:** [0005](0005-changes-api-with-confirmed-listings.md), [0010](0010-persistent-status-ui-no-notifications.md), [0011](0011-crash-safe-state-and-idempotent-actions.md)
- **Sources:** [PLAN.md](../PLAN.md) D7, §3.2, amendments A12, A13, A15, A18 and A19, [AUDIT.md](../AUDIT.md) §4 and §10, [SLA.md](../SLA.md) §2.1 and §3; code: [`src/sync/SyncController.ts`](../../src/sync/SyncController.ts), [`src/sync/SyncEngine.ts`](../../src/sync/SyncEngine.ts), [`src/sync/Executor.ts`](../../src/sync/Executor.ts), [`src/main.ts`](../../src/main.ts)

## Context

The old plugin coordinated its work with about a dozen boolean flags and one
shared timer ([AUDIT.md](../AUDIT.md) §4). Flags were set after an `await`
instead of before, so handlers raced. One flag could stay `true` forever and
hang the upload queue until restart. Full refreshes could run in parallel.
Nothing was cancelled when the plugin was disabled, so "reload the plugin",
the usual advice, produced two running instances (§10).

## Decision

**The engine runs one cycle at a time; a controller decides when.**

- `SyncEngine.runCycle` does one complete pass: refresh the remote index, scan
  the vault, plan, apply the deletion guards, execute, save the state. Inside a
  cycle, renames run first and one by one, then transfers and conflicts with up
  to 4 in parallel, then deletions.
- `SyncController` is the only thing that starts cycles. It has explicit
  phases: signed out, needs setup, idle, syncing, paused, offline, sign-in
  error, error, blocked. The indicator and the panel render that state
  ([0010](0010-persistent-status-ui-no-notifications.md)).
- **Requests, not commands.** Local edits, polls, returning to the app, opening
  a file, coming back online, settings changes and "Sync now" are requests with
  a reason. Requests made while a cycle runs are remembered and replayed
  afterwards, so no wake-up is lost and cycles never overlap. Local edits wait
  for a 3-second pause in typing, but continuous typing is pushed at least
  every 30 seconds.
- **Errors back off by kind.** Offline: 5 seconds doubling to 5 minutes, with
  jitter, retried at once when the network returns. Rate limits: never sooner
  than Google's `Retry-After`. Drive full: uploads stop, downloads and
  deletions continue. Errors limited to one file give that file its own backoff
  (30 seconds doubling up to 1 hour) without stopping the others; from the third
  failure on, the file is flagged as a problem in the panel and the indicator
  gets a badge. A file that another plugin rewrites after every
  download is quarantined for an hour after three such rounds (A13).
- **No manual bypasses.** The old "Force upload" and "Force download" commands
  were removed (A19). "Sync now" is the only manual trigger; it skips any
  backoff.
- **Exclusive tasks** (for example signing in or out, resetting the sync
  state, creating the Drive folder, the import, rebinding, removing `lastSync`
  properties) run
  between cycles, one at a time, in call order.
- **Clean shutdown.** A cancellation flag is checked before each action; on
  unload the controller stops, the current cycle ends after its current action,
  and the state is flushed. A reloaded plugin waits for the previous instance.
  Nothing requires reloading the plugin to recover.

## Alternatives considered

- **Flags and independent timers** (the old approach). Rejected: races and
  deadlocks as described above.
- **Event-driven per-file sync** (upload a file when it changes, download when
  Drive reports a change). Rejected with the operation log in
  [0002](0002-three-way-sync-with-md5-base.md): events only wake the
  controller, and the cycle compares full snapshots, so concurrent per-file
  work and its ordering problems do not arise.

## Consequences

### Positive

- No overlapping cycles, no stuck flags, no lost wake-ups. Every state is named
  and shown to the user.
- Failures recover on their own once the cause is gone, without a reload.
- Pause, automatic sync on or off, and "Sync now" have one clear meaning each.

### Negative

- A single cycle at a time limits throughput: a large first sync must finish
  (or be interrupted) before new local edits are uploaded.
- Edits reach Drive after a short delay by design (the 3-second pause plus a
  cycle), not instantly.
- The scheduling rules (reasons, gates per phase, follow-up backoff, replay
  order) are detailed and easy to get subtly wrong; they are covered by
  controller tests on fake timers.
- With automatic sync off, nothing retries on its own except once when the
  network returns after an offline failure; the user has to press "Sync now".

## Update 2026-12-05

After the final review and two rounds of fixes (amendment A24 in
[PLAN.md](../PLAN.md)), the code differs from the decision above in these
points. One cycle at a time, requests with reasons and backoff by kind stand.

- **Stopping returns at once.** Pause, `stop()` and unload no longer wait for
  the current action: a request in flight is abandoned (it cannot be aborted)
  and its path stays locked until it ends
  ([0011](0011-crash-safe-state-and-idempotent-actions.md), update). A cycle
  stopped this way is no failure: no backoff, no activity row, and the status
  says "Sync paused", "Not signed in" or "Sync interrupted"; after "Sync
  interrupted" a follow-up finishes the work. `stop()` is final. This replaces
  "the current cycle ends after its current action" under Clean shutdown.
- **Follow-ups.** Only a cycle that executed something other than `adopt`, or
  made a conflict copy, counts as progress: it resets the follow-up backoff and
  gets a row in Recent activity. A local edit does not reset the follow-up
  backoff, and a bare follow-up waits for the pause in typing instead of taking
  every autosave along. With automatic sync off, the first follow-up that
  achieves nothing ends the chain.
- **The confirming cycle.** When deletions wait for a listing that confirms
  the remote index, or a first link waits to see whether a folder holds files,
  the engine reports when such a listing can run (`confirmDueAt`), and the
  controller runs one cycle then, also with automatic sync off, once per chain
  started by a request ([0005](0005-changes-api-with-confirmed-listings.md),
  update).
- **Errors.** A `config` error (the OAuth client refused, the vault folder
  gone) stops the cycle without charging any file. A broken OAuth client shows
  in the `error` phase with its own message and badge, and is retried every 5
  minutes; other `config` errors wait for the user in "needs setup". After a
  5xx, local edits wait at most 10 seconds after the failure (or their usual
  pause, if longer) instead of the whole backoff; a lone 5xx on the same file
  that stops 2 cycles in a row is charged to that file, so one bad file cannot
  hold the whole sync in backoff. A failed Sync now while paused shows "Sync
  paused (last attempt failed: …)". The status carries the reason and details
  of a failure (for example which folder, or how many files) in the phases
  "sign-in error", "needs setup" and "error", so the UI can offer the matching
  action.
- **Signing in and out.** A new sign-in or a sign-out is stored at once, not
  in an exclusive task; only switching the sync session to it waits for the
  end of a running cycle.

Code: [`src/sync/SyncController.ts`](../../src/sync/SyncController.ts),
[`src/sync/remote.ts`](../../src/sync/remote.ts) (`ABORT_KINDS`),
[`src/app/AccountSession.ts`](../../src/app/AccountSession.ts).
