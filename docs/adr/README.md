# Architecture Decision Records

This directory records the significant design decisions behind Synx: what was
decided, why, which alternatives were weighed, and what each decision costs.
Each record is short (one or two pages) and links to the detailed design
documents and the code that implements it.

Records 0001-0016 were decided during the from-scratch rewrite of Google
Drive Sync into Synx. Records 0017-0019 came out of the final review and the
two rounds of fixes after it, which also added dated update sections to
several earlier records. Record 0020 added the one-step move from the old
plugin before the first release. All of them were written down on 2026-12-05, while
preparing the first release (0.1.0). The date in each record is the day it was
recorded, not the day each question was first discussed. The
detailed reasoning, in Russian, is in [PLAN.md](../PLAN.md) (design; the
amendments A1-A25 in its section 10 override earlier sections),
[SLA.md](../SLA.md) (guarantees I1-I12) and [AUDIT.md](../AUDIT.md) (what was
wrong with the old plugin). Where those documents and the code disagree, the
code is authoritative, and the records follow the code.

## Index

| ADR | Title | Status | Date |
| --- | --- | --- | --- |
| [0001](0001-rewrite-as-separate-plugin.md) | Rewrite from scratch as a separate plugin | Accepted | 2026-12-05 |
| [0002](0002-three-way-sync-with-md5-base.md) | Three-way, state-based sync with a persisted base, compared by MD5 | Accepted | 2026-12-05 |
| [0003](0003-never-edit-note-content.md) | Sync never edits note content | Accepted | 2026-12-05 |
| [0004](0004-flat-layout-in-synx-folder.md) | Flat file layout in `Synx/<vault>/` on Google Drive | Accepted | 2026-12-05 |
| [0005](0005-changes-api-with-confirmed-listings.md) | Remote updates through the Changes API, with periodic confirmed full listings | Accepted | 2026-12-05 |
| [0006](0006-conflicts-keep-both-versions.md) | Conflicts keep both versions | Accepted | 2026-12-05 |
| [0007](0007-deletions-proven-reversible-reviewed.md) | Deletions are proven, reversible, and held for review when suspicious | Accepted | 2026-12-05 |
| [0008](0008-own-oauth-client-device-flow.md) | Own OAuth client, device-code sign-in, `drive.file` scope, no token server | Accepted | 2026-12-05 |
| [0009](0009-one-time-import-through-old-server.md) | One-time import of the old plugin's files through its sign-in server | Accepted | 2026-12-05 |
| [0010](0010-persistent-status-ui-no-notifications.md) | Persistent status indicator and Sync panel instead of notifications | Accepted | 2026-12-05 |
| [0011](0011-crash-safe-state-and-idempotent-actions.md) | Crash-safe sync state and idempotent actions | Accepted | 2026-12-05 |
| [0012](0012-state-bound-to-device-account-client-folder.md) | Bind the sync state to device, account, OAuth client and Drive folder | Accepted | 2026-12-05 |
| [0013](0013-obsidian-free-core-tested-by-simulation.md) | Sync core independent of Obsidian, tested with fakes and a seeded simulation | Accepted | 2026-12-05 |
| [0014](0014-no-runtime-dependencies.md) | No runtime dependencies; network only through `requestUrl` | Accepted | 2026-12-05 |
| [0015](0015-single-flight-sync-controller.md) | One sync cycle at a time, scheduled by an explicit controller | Accepted | 2026-12-05 |
| [0016](0016-semver-from-0-1-0.md) | Semantic Versioning from 0.1.0, release tags without a "v" prefix | Accepted | 2026-12-05 |
| [0017](0017-durable-rechecks-with-in-flight-journal.md) | Durable re-checks of uploads and trashes, with an in-flight journal | Accepted | 2026-12-05 |
| [0018](0018-sign-out-this-device-disconnect-all-devices.md) | Sign out on this device, disconnect for every device; sign-ins never in `data.json` | Accepted | 2026-12-05 |
| [0019](0019-ask-before-joining-existing-folder.md) | Ask before the first link joins an existing folder | Accepted | 2026-12-05 |
| [0020](0020-one-step-move-from-google-drive-sync.md) | Move from Google Drive Sync in one step | Accepted | 2026-12-05 |

How the records relate:

- The data-safety core is [0002](0002-three-way-sync-with-md5-base.md) (three-way
  sync). [0006](0006-conflicts-keep-both-versions.md),
  [0007](0007-deletions-proven-reversible-reviewed.md),
  [0011](0011-crash-safe-state-and-idempotent-actions.md) and
  [0012](0012-state-bound-to-device-account-client-folder.md) build on it.
- [0008](0008-own-oauth-client-device-flow.md) (own OAuth client with the
  `drive.file` scope) is the reason for the new `Synx` root folder in
  [0004](0004-flat-layout-in-synx-folder.md) and for the import in
  [0009](0009-one-time-import-through-old-server.md).
- [0001](0001-rewrite-as-separate-plugin.md) (separate plugin) is the reason
  for [0016](0016-semver-from-0-1-0.md) (versions start at 0.1.0).
- [0017](0017-durable-rechecks-with-in-flight-journal.md) (durable re-checks)
  narrows the upload race left open in
  [0006](0006-conflicts-keep-both-versions.md), makes the trash check of
  [0007](0007-deletions-proven-reversible-reviewed.md) survive interruptions,
  and extends the crash safety of
  [0011](0011-crash-safe-state-and-idempotent-actions.md) with an in-flight
  journal and creates by client-generated id.
- [0018](0018-sign-out-this-device-disconnect-all-devices.md) (sign out per
  device, disconnect for all) replaces the sign-out and token-storage parts of
  [0008](0008-own-oauth-client-device-flow.md); the old plugin's token in
  [0009](0009-one-time-import-through-old-server.md) follows the same storage
  rules.
- [0019](0019-ask-before-joining-existing-folder.md) (ask before joining an
  existing folder) guards the discovery by name in
  [0004](0004-flat-layout-in-synx-folder.md), waits for the confirmed listings
  of [0005](0005-changes-api-with-confirmed-listings.md), and binds the
  approval to the device as [0012](0012-state-bound-to-device-account-client-folder.md)
  binds the state.
- [0020](0020-one-step-move-from-google-drive-sync.md) (the move in one step)
  puts the sign-in of [0008](0008-own-oauth-client-device-flow.md), the import
  of [0009](0009-one-time-import-through-old-server.md) and the question of
  [0019](0019-ask-before-joining-existing-folder.md) in a safe order behind
  one button, in a window rather than a notice
  ([0010](0010-persistent-status-ui-no-notifications.md)).

## Statuses

- **Proposed:** under discussion; not implemented yet.
- **Accepted:** decided and implemented. The code is expected to match it.
- **Rejected:** considered and not adopted. Kept so that the discussion is not
  repeated.
- **Deprecated:** no longer relevant (for example, the feature was removed),
  without a direct replacement.
- **Superseded by NNNN:** replaced by a later record, which is linked.

The usual life cycle is Proposed, then Accepted or Rejected. An Accepted
record later becomes Deprecated or Superseded.

## Adding a record

1. Copy [template.md](template.md) to `NNNN-short-title-with-dashes.md`, using
   the next free number.
2. Fill in every section. Name real alternatives and real downsides; link the
   code and the related records.
3. Set the status to Proposed and open a pull request. Discussion happens on
   the pull request.
4. When the pull request is merged, set the status to Accepted (or Rejected)
   and add a row to the index above.

Do not rewrite the decision of an Accepted record. To replace a decision, add
a new record that supersedes the old one, and change only the old record's
status line to `Superseded by [NNNN](NNNN-title.md)`. When the code changes
part of an Accepted decision but the decision as a whole still stands, leave
the original text as it is and append a section `## Update YYYY-MM-DD` at the
end of the record: say what changed, which earlier sentences it replaces, and
link the new record if there is one. The record keeps its status. Fixing typos
and broken links is fine.

Write a record for decisions that are hard to reverse or that a contributor
could reasonably undo by accident: data-safety rules, the Drive layout,
authentication, the state format, the UI model, dependencies, release rules.
Bug fixes, refactorings and tuning a constant do not need one, unless the
constant is part of a guarantee in [SLA.md](../SLA.md).
