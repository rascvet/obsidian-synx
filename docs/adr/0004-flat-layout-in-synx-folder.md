# 0004. Flat file layout in `Synx/<vault>/` on Google Drive

- **Status:** Accepted
- **Date:** 2026-12-05 (decided during the rewrite; recorded with the other records)
- **Related:** [0005](0005-changes-api-with-confirmed-listings.md), [0008](0008-own-oauth-client-device-flow.md), [0009](0009-one-time-import-through-old-server.md), [0012](0012-state-bound-to-device-account-client-folder.md)
- **Sources:** [PLAN.md](../PLAN.md) §1 (goal 4 and non-goals), amendments A5 and A22, [SLA.md](../SLA.md) §5 and §6.5; code: [`src/sync/SyncEngine.ts`](../../src/sync/SyncEngine.ts) (`ROOT_FOLDER_NAME`, folder discovery), [`src/drive/DriveClient.ts`](../../src/drive/DriveClient.ts), [`src/sync/RemoteIndex.ts`](../../src/sync/RemoteIndex.ts)

## Context

The old plugin kept each vault in `obsidian/<vault name>/` on Drive and stored
every file directly in that folder, with the file's full vault path as its Drive
name (for example a file named `Notes/Ideas/plan.md`). Drive allows `/` in
names. The original plan kept this layout so that existing data would be picked
up without migration, and listed a real folder hierarchy on Drive as out of
scope (PLAN.md §1).

Amendment A22 then gave Synx its own OAuth client with the `drive.file` scope
([0008](0008-own-oauth-client-device-flow.md)). With that scope an app sees only
what its own client created, so the old `obsidian` folder is invisible to Synx
anyway and compatibility no longer dictates the layout. The root folder had to
change; the question was whether the file layout should change too.

## Decision

- One root folder named exactly `Synx` at the top level of the user's Drive.
  Under it, one folder per vault: `Synx/<vault name>`. The name defaults to the
  local vault name and can be changed in settings.
- **Every synced file is a direct child of the vault folder, and its Drive name
  is its full vault path**, for example `Notes/Ideas/plan.md`. Folders found
  inside the vault folder are ignored by the index. The flat scheme of the old
  plugin is kept, under the new root ([SLA.md](../SLA.md) §5).
- Renaming or moving a file is one request that changes its Drive name.
- Folder discovery: if several `Synx` roots or several `Synx/<vault>` folders
  exist (for example created by two devices at once), the oldest `Synx/<vault>`
  folder across all `Synx` roots is used (a new vault folder goes into the
  oldest root).
  A device that finds an older twin than the one it is bound to moves to it with
  a safe first sync ([0012](0012-state-bound-to-device-account-client-folder.md)).
  If the bound folder is deleted or trashed, Synx looks for it again and, if
  nothing is found, asks the user to set it up.
- Several Drive files with the same name in one vault folder are resolved the
  same way on every device: the oldest stays, a duplicate with the same content
  is trashed, and one with different content is renamed to
  `name (conflict <id8>).ext` (PLAN.md A5). Names are compared case-insensitively
  and after Unicode normalization.

## Alternatives considered

- **Mirror the vault's folders as real Drive folders.** Not adopted; it remains
  outside the scope of PLAN.md. Nothing in the engine, index or import supports
  it, and the flat layout keeps several parts simple (see Positive below). If
  real folders are wanted later, a new record must supersede this one, together
  with a migration of existing vault folders.
- **Keep the old root name `obsidian`.** Rejected in A22: the new client cannot
  see the old folder, and a second folder with the same name next to it would
  only confuse users.

## Consequences

### Positive

- A full listing is one paged query (`'<vault folder>' in parents`), and the
  change feed is filtered by a single parent id
  ([0005](0005-changes-api-with-confirmed-listings.md)). There is no folder tree
  to track.
- A rename or move is one metadata request, with no parent changes and no
  folders to create or clean up on Drive.
- No duplicate or racing folder creation inside the vault folder: duplicates can
  only occur at the file level, where the A5 rule resolves them.
- The import reads the old plugin's folders with the same naming scheme
  ([0009](0009-one-time-import-through-old-server.md)).

### Negative

- In the Google Drive web interface the vault looks like one long list of files
  named like `Notes/Ideas/plan.md`, not like browsable folders.
- Renaming a vault folder means one request per file inside it.
- Empty folders are not synced ([SLA.md](../SLA.md) §6.5).
- Files that users put into the vault folder through the Drive web interface are
  not seen at all (a `drive.file` limit, see
  [0008](0008-own-oauth-client-device-flow.md)), and subfolders created there
  are ignored.
