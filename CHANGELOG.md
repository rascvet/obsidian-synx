# Changelog

All notable changes to Synx are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow
[Semantic Versioning](https://semver.org/spec/v2.0.0.html). Before 1.0.0,
minor versions may contain breaking changes.

## [Unreleased]

## [0.1.2]

### Fixed

- Folders that a sync leaves empty on a device now go to the trash, like the
  deleted files (the system trash, or the vault's `.trash` folder). With a
  recent Obsidian on desktop they used to stay in the vault, and on mobile they
  were removed outright. On any device, a folder also stayed when several of
  its subfolders emptied in the same sync.

## [0.1.1]

### Added

- Release files (`main.js`, `manifest.json` and `styles.css`) come with a
  signed GitHub build attestation, which ties them to the release workflow and
  the tagged commit. Check a downloaded file with
  `gh attestation verify main.js --repo rascvet/obsidian-synx`.

### Changed

- Changes asked for by the review of Obsidian's community plugin directory;
  nothing changes in how Synx works. Two calls to Obsidian APIs that changed
  after Obsidian 1.5.7 (opening the Sync panel, the style of destructive
  buttons) are behind version checks, and text meant only for screen readers
  is hidden without `clip-path`.

## [0.1.0]

First release. Synx is a from-scratch rewrite of the Google Drive Sync plugin
(`obsidian-gdrive-sync` 0.9.x by stravo1) and installs as a separate plugin.

### Added

- Three-way sync (this device, Google Drive, last synced state) with MD5
  comparison: only real changes are transferred.
- Conflicts keep both versions: the Google Drive version stays in place and
  this device's version is saved next to it as
  `name (conflict YYYY-MM-DD abcdef).ext`.
- Recovered versions: when two devices upload the same file at nearly the
  same moment, Google Drive keeps only the last upload. After every upload into
  an existing file, Synx checks the file's version history on Drive and saves
  up to the three newest versions from other devices that the upload replaced
  next to the file, as conflict copies. The Sync panel lists them separately.
  The check is recorded before the upload is sent and runs again in later
  syncs and after a restart, for up to a week.
- Renames and moves sync as renames, including folders and case-only renames.
- Deletions sync only after they are confirmed. Large batches, and cycles in
  which many synced files seem to be missing at once, are held for review
  instead of being applied; an incomplete listing from Google Drive applies
  nothing. Right after Obsidian starts, deletions made on other devices are
  applied once a second listing confirms them, about 20-30 seconds later. A
  file that went to the Drive trash while another device changed or renamed it
  is taken back out of the trash: the edit wins.
- Interrupted syncs are picked up where they stopped, also after a crash or a
  restart. New files get their Drive id before they are uploaded, and every
  upload, new file and move to the trash is recorded before it is sent
  (`sync-state.flight.a.json` and `sync-state.flight.b.json` in the plugin
  folder), so the next sync recognises what already happened and creates no
  duplicates.
- Linking a vault that has files to an existing Synx folder that also has
  files asks first ("Sync with the existing folder?"), so two different vaults
  are not merged by accident.
- Incremental remote updates through the Drive Changes API instead of
  re-listing the folder on every check.
- Sync panel and a persistent status indicator (status bar and ribbon icon)
  in place of pop-up notifications. "Synced, N files not synced" shows in the
  warning colour; a badge stays on while something needs your attention. The
  status indicator can be reached and opened with the keyboard, and the Sync
  panel announces changes to screen readers.
- Pause, sign-out and turning the plugin off take effect at once. A transfer
  that was already sent finishes in the background, and its file is left
  alone until it ends.
- Transfers get a time limit that grows with the file size, up to 3 hours.
  Up to four files transfer at once; files over 8 MB go one at a time to keep
  memory use down.
- With automatic sync turned off, a sync you start still finishes its work:
  follow-up syncs run until one achieves nothing, and deletions that wait for
  a confirming listing get one more sync when it is due.
- Exclusion rules with folder, pattern and `contains:` forms.
- Sign-in with a code at google.com/device, directly with Google: no server
  in between and no tokens to copy. Signing out forgets the sign-in on this
  device only; "Disconnect Synx from your Google account" in the settings
  withdraws the access at Google for every device. When Google no longer
  accepts the sign-in, the settings and the Sync panel offer "Sign in again".
- The sign-in token is kept on the device, outside the vault: in Obsidian's
  secure storage where available, otherwise in Obsidian's local storage. It is
  never written to `data.json`; a token found there is moved out on start.
- A settings file (`data.json`) that cannot be read is never overwritten:
  Synx keeps a copy as `data.corrupt-<date and time>.json` and offers "Reload
  settings file" and "Reset settings". Changes made to `data.json` while
  Obsidian runs, for example by another sync tool, are picked up. A setting
  takes effect only once it is saved.
- "Copy debug log" replaces file and folder names with short codes, so the
  log can go into a public bug report; "Copy with file names" keeps them.
- Vaults live in the `Synx` folder in Google Drive.
- Moving from Google Drive Sync 0.9: its settings are taken over on first
  start, and its files can be imported once (Synx cannot see them otherwise).
  The import never overwrites or deletes anything. Sync and the import do not
  start while the old plugin is still enabled. The import uses the server
  addresses the old plugin was set up with and names the server before it
  sends the old sign-in there; a missing or rejected old sign-in can be
  pasted. The import counts as complete only when nothing is left to bring
  over; then the old sign-in is deleted, and blanked in the old plugin's
  settings file once that plugin is disabled.
- Moving from Google Drive Sync in one step: when Synx finds the old plugin,
  it opens a "Move to Synx" window. One button turns the old plugin off, signs
  in with a code, finds the vault's folder on Google Drive, imports the old
  files, removes the old plugin's `lastSync` lines and log files (optional, on
  by default), creates the folder and runs the first sync, with an animation
  that shows the progress. It asks only what nobody else can answer: the
  sign-in code, whether to join a folder another device made (the import is
  then skipped on that device), and a token when the old sign-in is missing.
  Closing the window does not stop the move; a failed step can be tried again.
  The last screen offers to uninstall the old plugin. Also available from the
  Sync panel, the settings and the command "Move from Google Drive Sync".

### Removed

- The `lastSync` property in notes. Synx never edits note content; the move
  to Synx, or a button in the settings ("Remove lastSync properties"), removes
  the properties left by the old plugin.
- Force upload and force download commands.
- Sign-in through the old plugin's token server. The server is used only for
  the one-time import of the old plugin's files.
- Runtime dependencies (`axios`, `short-unique-id`).

[Unreleased]: https://github.com/rascvet/obsidian-synx/compare/0.1.2...HEAD
[0.1.2]: https://github.com/rascvet/obsidian-synx/compare/0.1.1...0.1.2
[0.1.1]: https://github.com/rascvet/obsidian-synx/compare/0.1.0...0.1.1
[0.1.0]: https://github.com/rascvet/obsidian-synx/releases/tag/0.1.0
