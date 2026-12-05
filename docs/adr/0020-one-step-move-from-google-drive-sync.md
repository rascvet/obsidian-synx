# 0020. Move from Google Drive Sync in one step

- **Status:** Accepted
- **Date:** 2026-12-05
- **Related:** drives the import of [0009](0009-one-time-import-through-old-server.md) and the sign-in of [0008](0008-own-oauth-client-device-flow.md); asks before joining a folder as [0019](0019-ask-before-joining-existing-folder.md) requires; shows its progress in a window the user opens and closes, in line with [0010](0010-persistent-status-ui-no-notifications.md); runs its Drive work as exclusive tasks of [0015](0015-single-flight-sync-controller.md); removes `lastSync` only on request, as [0003](0003-never-edit-note-content.md) allows
- **Sources:** [PLAN.md](../PLAN.md) amendment A25 (section 10.3); code: [`src/app/MoveFlow.ts`](../../src/app/MoveFlow.ts), [`src/ui/MoveModal.ts`](../../src/ui/MoveModal.ts), [`src/main.ts`](../../src/main.ts) (`offerMove`, `openMove`, `createMove`, `inspectRemote`, `linkRemote`, `syncOnce`), [`src/sync/SyncEngine.ts`](../../src/sync/SyncEngine.ts) (`inspect`), [`src/obsidian/legacyPlugin.ts`](../../src/obsidian/legacyPlugin.ts) (`disableLegacyPlugin`, `uninstallLegacyPlugin`)

## Context

Moving a vault from Google Drive Sync 0.9 took six separate actions in three
places: turn the old plugin off (Community plugins), sign in to Synx with a
code (settings), import the old files (settings), clean up `lastSync` and the
old log files (settings, two buttons), create the folder (settings or panel),
and uninstall the old plugin (Community plugins). The order matters, and some
orders are unsafe or wasteful:

- the import refuses to run while the old plugin is enabled;
- on a second device, importing again after joining the first device's
  folder brings back what was deleted or renamed there since;
- creating the folder before the import is safe, but uploads the vault twice
  when the import then adds files.

Every user of the old plugin goes through this once per device. Most of the
steps need no decision: only the sign-in code, joining a folder another device
made, and (rarely) a pasted token are things Synx cannot decide alone.

## Decision

**When Synx finds the old plugin, it offers the whole move behind one button,
and asks only what it cannot decide.**

- **Offer.** Once per start, after the layout is ready and the sync state is
  loaded, `main.ts` opens the **Move to Synx** window when the old plugin is
  enabled, or when the import is pending and this device has never synced.
  It does not open in a build without a Google client, or while `data.json`
  cannot be read. The Sync panel (next to the "old plugin enabled" and
  "import pending" items), the settings ("Move to Synx in one step") and the
  command "Move from Google Drive Sync" open it as well.
- **One flow, no UI.** `MoveFlow` (in `src/app`, no `obsidian` import) runs
  six steps in a fixed order: turn the old plugin off, sign in, inspect the
  folder on Drive, import, clean up, link and sync. Each step finds work that
  is already done and finishes at once, so a retry continues from the step
  that failed. The flow belongs to the plugin, not to the window: closing the
  window does not stop it, and the panel shows "The move from Google Drive
  Sync is not finished" until it ends. An unload ends it silently.
- **Turning the old plugin off.** Through Obsidian's plugin manager
  (`disablePluginAndSave`), feature-detected. If it is missing or does not
  work, the window asks the user to do it and polls every second. Uninstalling
  (`uninstallPlugin`) is offered only on the last screen, and only while the
  old plugin is disabled: its folder holds the settings and sign-in Synx
  migrated on first start.
- **Looking before linking.** `SyncEngine.inspect` finds the folder by name
  as `bind` does, but links nothing: `linked`, `missing`, `exists` (with the
  number of files) or `checking` (the index cannot confirm an empty listing
  yet). The flow waits for `checking` to resolve, at most a minute per look.
- **Joining.** A folder that holds files is joined only after "Sync with this
  folder" ([0019](0019-ask-before-joining-existing-folder.md)). A device that
  joined skips the import and marks it not needed: the first device brought
  the old files over.
- **Import before the first upload.** On the first device the import runs
  before the folder is created, so the first sync uploads imported files
  with everything else. If this device has synced before, the import asks
  first, as the settings do. A missing or refused old sign-in becomes a
  question (paste a token, retry the stored one, or skip), not a failure.
- **Clean-up on by default.** A switch on the first screen, on by default,
  adds the removal of `lastSync` lines and of the old plugin's journal and log
  files. Problems there (notes open in an editor) are warnings, not failures.
- **Linking and syncing.** `linkRemote` runs `bind` as an exclusive task and
  maps its outcomes back to the inspection kinds, so a folder another device
  created meanwhile is asked about too (at most five tries). Then one sync
  runs; if it does not finish, the move still ends, with a warning, because
  the normal sync keeps trying.
- **Window.** `MoveModal` shows a picture of files moving from the old
  plugin to Synx, a checklist of the steps, and the current step's progress
  or question. The progress ring and bar are updated in place, so the
  animation keeps running. With reduced motion, nothing moves.

## Alternatives considered

- **Keep the separate steps and add a checklist.** Less code, but the user
  still does each step by hand and can still pick an unsafe order.
- **Run the move without asking at all.** Joining a folder is the user's
  decision ([0019](0019-ask-before-joining-existing-folder.md)), and Synx
  cannot sign in without the user entering the code.
- **Uninstall the old plugin at the start.** Simpler for the user, but its
  folder holds the data Synx migrated from; if the move fails early, nothing
  would be left to retry with. Turning it off is enough for safety.
- **A pop-up notice that offers the move.** Rejected with
  [0010](0010-persistent-status-ui-no-notifications.md): a window the user
  can close, plus a persistent entry in the panel and settings.

## Consequences

### Positive

- The common move is one button and one sign-in code.
- The order is always safe: import before the first upload, no import after
  a join.
- The separate steps remain in the settings for doing it by hand.

### Negative

- Turning the old plugin off and uninstalling it use Obsidian's non-public
  plugin manager. Both are feature-detected and fall back to asking the user.
- The window adds UI and CSS that cannot be tested in Node; `MoveFlow` is
  tested instead ([MoveFlow.test.ts](../../tests/MoveFlow.test.ts)).
