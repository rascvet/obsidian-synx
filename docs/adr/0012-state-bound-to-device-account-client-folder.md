# 0012. Bind the sync state to device, account, OAuth client and Drive folder

- **Status:** Accepted
- **Date:** 2026-12-05 (decided during the rewrite; recorded with the other records)
- **Related:** [0002](0002-three-way-sync-with-md5-base.md), [0004](0004-flat-layout-in-synx-folder.md), [0007](0007-deletions-proven-reversible-reviewed.md), [0008](0008-own-oauth-client-device-flow.md), [0011](0011-crash-safe-state-and-idempotent-actions.md)
- **Sources:** [PLAN.md](../PLAN.md) amendment A4 (and A22 for the client id), [SLA.md](../SLA.md) I11 and §6.9; code: [`src/sync/StateStore.ts`](../../src/sync/StateStore.ts) (`StateIdentity`, `RemoteBinding`), [`src/sync/SyncEngine.ts`](../../src/sync/SyncEngine.ts) (`ensureIdentity`, `bind`), [`src/obsidian/secrets.ts`](../../src/obsidian/secrets.ts) (`getInstallId`)

## Context

The base says "this file was synced in this state" ([0002](0002-three-way-sync-with-md5-base.md)).
It is only true for the device, Google account, OAuth client and Drive folder it
was recorded with. Used anywhere else, every ordinary difference looks like a
deletion that already happened on the other side.

Review of the plan found realistic ways to end up with a foreign base (A4):

- the vault, including its `.obsidian/plugins/synx/` folder, is copied to
  another device by iCloud, Syncthing, a backup restore or a plain copy;
- the user signs in with a different Google account;
- a build with a different OAuth client is installed, which under `drive.file`
  sees different files ([0008](0008-own-oauth-client-device-flow.md));
- the vault is pointed at a different Drive folder.

## Decision

The state records **who it belongs to** and is checked at every start:

- **Identity:**
  - `installId`: a random id per device and vault, stored outside the vault in
    Obsidian's local storage (`saveLocalStorage`, with a `localStorage`
    fallback for older Obsidian versions), so it is never copied with the vault;
  - `permissionId`: the Google account, from Drive's `about.get`;
  - `clientId`: the OAuth client id of the build. State written by earlier
    builds that recorded a token server URL instead counts as a different
    client.
- **Binding:** the ids of the `Synx` root folder and of the vault folder, and
  the vault folder's name.

If any part of the identity differs, the base is discarded (and the binding too
when the account or the OAuth client changed, since the folder may no longer be
visible), and the next cycle is a **safe first sync**: with no base, nothing can be deleted;
files with equal content are adopted by MD5 and differing ones become conflict
copies. Binding to a different folder id also resets the base. A changed folder
name that still resolves to the same folder keeps it. Moving to an older twin
folder ([0004](0004-flat-layout-in-synx-folder.md)) is a safe first sync too.

## Alternatives considered

- **Trust whatever state file is found** (the original plan). Rejected: a
  copied or stale state is exactly the case that leads to mass deletions, and
  the deletion guards in [0007](0007-deletions-proven-reversible-reviewed.md)
  should be a last line of defence, not the only one.
- **Keep the whole state outside the vault.** Not chosen: the place Obsidian
  provides for plugin data is the plugin's folder inside the vault's config
  directory. Browser-style local storage, which is outside the vault, has a
  small size limit and suits a short id, not a base with an entry per file. So
  only the install id is kept there, and it is enough to detect a copied state.

## Consequences

### Positive

- A copied vault, a switched account or a different build cannot turn
  differences into deletions ([SLA.md](../SLA.md) I11).
- The reset is automatic and safe; the user does not need to know it happened.

### Negative

- After a reset the first cycle is slower: files that could match are read and
  hashed again, and any differing versions become conflict copies.
- Anything that loses Obsidian's local storage (a reinstall, clearing app data)
  produces a new install id and therefore a safe first sync.
- Using another sync tool on the same vault at the same time is still not
  supported. Synx notices a copied state and recovers safely, but two sync
  systems can still produce conflict copies ([SLA.md](../SLA.md) §6.9).
- The identity check costs one `about.get` request per session.

## Update 2026-12-05

After the final review and two rounds of fixes (amendment A24 in
[PLAN.md](../PLAN.md)), the code differs from the decision above in these
points. Binding the state to device, account, OAuth client and folder stands.

- **Incomplete identities.** A stored identity counts only with all three
  fields (`installId`, `permissionId`, `clientId`). Any other record, including
  one from an earlier build that recorded a token server URL, is not
  translated: the base is dropped, and the next cycle is a safe first sync.
  This replaces "State written by earlier builds that recorded a token server
  URL instead counts as a different client" above.
- **In-flight records are bound too.** The in-flight journal
  ([0017](0017-durable-rechecks-with-in-flight-journal.md)) is used only when
  it belongs to the same vault folder and is not older than the state.
- **Joining an existing folder is bound to the device.** Approval to link a
  vault that has files with an existing Drive folder that holds files is
  stored as `joinApprovedFolderId` together with `joinApprovedBy`, the install
  id of the device that gave it. A `data.json` copied to another device
  therefore does not carry the approval over. The folder this device already
  synced with is recorded as approved, so it is not asked about again after a
  state reset. See [0019](0019-ask-before-joining-existing-folder.md).

Code: `checkIdentity` and `load` in
[`src/sync/StateStore.ts`](../../src/sync/StateStore.ts), `bind` in
[`src/sync/SyncEngine.ts`](../../src/sync/SyncEngine.ts), `recordBinding` in
[`src/main.ts`](../../src/main.ts).
