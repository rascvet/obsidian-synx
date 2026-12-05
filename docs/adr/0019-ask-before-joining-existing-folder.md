# 0019. Ask before the first link joins an existing folder

- **Status:** Accepted
- **Date:** 2026-12-05
- **Related:** refines [0004](0004-flat-layout-in-synx-folder.md) (folders are found by name); the approval is bound to the device like the state in [0012](0012-state-bound-to-device-account-client-folder.md); waits for a confirming listing as in [0005](0005-changes-api-with-confirmed-listings.md); a join merges files by the rules of [0006](0006-conflicts-keep-both-versions.md)
- **Sources:** [PLAN.md](../PLAN.md) amendment A24 (section 10.2) and the items deferred at the end of section 10, [SLA.md](../SLA.md) I11; code: [`src/sync/SyncEngine.ts`](../../src/sync/SyncEngine.ts) (`bind`, `confirmJoin`, `JoinCheckPending`), [`src/sync/SyncController.ts`](../../src/sync/SyncController.ts) (`recordResult`), [`src/main.ts`](../../src/main.ts) (`approveJoin`, `recordBinding`), [`src/ui/format.ts`](../../src/ui/format.ts) (`joinPrompt`), [`src/ui/SettingsTab.ts`](../../src/ui/SettingsTab.ts), [`src/ui/SyncView.ts`](../../src/ui/SyncView.ts)

## Context

Devices find their vault folder on Drive by name, `Synx/<vault name>`, the
oldest one first ([0004](0004-flat-layout-in-synx-folder.md)). The name is
the vault's name unless the user sets another one. Two different vaults with
the same name, or a vault set to the name of another vault's folder, would
therefore link to the same folder on their first sync, and the first sync
merges both sets of files: files missing on one side are copied over, and
same-named files that differ become conflict copies. Nothing is lost, but
two vaults get mixed on every device, and undoing that is manual work.

Asking only when the folder holds files is not enough on its own: Drive's
search lags ([0005](0005-changes-api-with-confirmed-listings.md)), so the
first listing of a folder that does hold files can come back empty.

PLAN.md had deferred this confirmation.

## Decision

**The first link of a vault that holds files to an existing folder that
holds files is the user's decision.**

- **When it applies.** `SyncEngine.bind` checks it when this vault has no
  link yet (a first sync, or after the state was reset), the folder was found
  rather than created just now, and the settings do not approve that folder.
  A vault with no files, or only excluded ones, links without asking.
- **Empty listing.** If the folder's listing is empty and the remote index is
  confirmed, the folder is empty and the link proceeds. If the index is not
  confirmed yet, a cycle links nothing and waits: the status says "Checking
  the folder on Google Drive…", and the controller runs one cycle once a
  listing that can confirm the index is possible, about 20 seconds later
  (`confirmDueAt`). That cycle links an empty folder or asks. A link the user
  starts by hand (creating the folder in the settings) asks at once instead of
  making them wait.
- **Asking.** Sync stops with a `config` error of reason `confirm-join`,
  carrying the folder id, its name, its creation time and the number of files
  it holds (phase "needs setup"). The settings and the Sync panel ask "Sync
  with the existing folder?", say that files on both sides are kept and
  same-named files that differ are saved as conflict copies, and offer "Sync
  with this folder" or "Use a different name".
- **Approval is per device.** Approving stores `joinApprovedFolderId` together
  with `joinApprovedBy`, the install id of this device and vault. An approval
  counts only where `joinApprovedBy` matches, so a `data.json` copied to
  another device or vault does not carry it over. Once linked, the folder is
  recorded as approved for this install, so after a reset of the sync state
  this device links again to the folder it already synced with, without
  asking.

## Alternatives considered

- **Link without asking** (the earlier behaviour). Rejected for the mixing
  described above.
- **Ask on every first link, also for an empty folder or an empty vault.** Not
  chosen: those links cannot mix two sets of files, and every new device of a
  vault (which starts empty) would have to answer a question.
- **Trust the first listing.** Rejected: an empty first listing proves nothing
  while search lags, which is the case where asking matters most.
- **Store the approval in the settings without the install id.** Rejected:
  `data.json` is copied with the vault, and the approval would travel with it
  to a device where it was never given.

## Consequences

### Positive

- Two vaults that share a name are not merged without the user's consent
  ([SLA.md](../SLA.md) I11).
- New devices of a vault, which start empty, link without a question; so does
  a vault linking to an empty folder.
- An approval cannot leak to another device through a copied `data.json`.

### Negative

- A device with files that joins an existing vault on purpose has to answer
  the question once, and it may first wait about 20 seconds for the
  confirming listing.
- Until the user answers, nothing syncs on that device; the question is shown
  in the settings and the panel, and the status asks for attention.
- After the state is lost together with the settings, or on a new install id,
  the question comes back.
- More states in the controller and the UI (the waiting message, the
  question, the approval).
