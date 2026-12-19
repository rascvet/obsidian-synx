<p align="center">
  <img src="docs/assets/logo.svg" width="96" height="96" alt="Synx logo: two arrows circling a dot">
</p>

<h1 align="center">Synx</h1>

<p align="center">
  Two-way sync between your Obsidian vault and a folder in your own Google Drive, on desktop and mobile.
</p>

<p align="center">
  <a href="https://github.com/rascvet/obsidian-synx/actions/workflows/ci.yml"><img src="https://github.com/rascvet/obsidian-synx/actions/workflows/ci.yml/badge.svg" alt="CI status"></a>
  <a href="https://github.com/rascvet/obsidian-synx/releases"><img src="https://img.shields.io/github/v/release/rascvet/obsidian-synx?include_prereleases&sort=semver" alt="Latest release"></a>
  <a href="LICENSE"><img src="https://img.shields.io/github/license/rascvet/obsidian-synx" alt="License"></a>
  <a href="https://github.com/rascvet/obsidian-synx/commits/master"><img src="https://img.shields.io/github/last-commit/rascvet/obsidian-synx" alt="Last commit"></a>
  <img src="https://img.shields.io/badge/Obsidian-1.5.7%2B-7c3aed?logo=obsidian&logoColor=white" alt="Obsidian 1.5.7 or newer">
  <img src="https://img.shields.io/badge/platforms-desktop%20%7C%20mobile-informational" alt="Platforms: desktop and mobile">
  <img src="https://img.shields.io/badge/status-pre--release-orange" alt="Status: pre-release">
</p>

<p align="center">
  <a href="https://rascvet.github.io/obsidian-synx/">Website</a> ·
  <a href="#install">Install</a> ·
  <a href="#set-up">Set up</a> ·
  <a href="#how-it-works">How it works</a> ·
  <a href="#moving-from-google-drive-sync">Moving from Google Drive Sync</a> ·
  <a href="#troubleshooting">Troubleshooting</a> ·
  <a href="docs/GUIDE.md">Guide</a> ·
  <a href="docs/REFERENCE.md">Reference</a> ·
  <a href="docs/ARCHITECTURE.md">Architecture</a> ·
  <a href="CHANGELOG.md">Changelog</a>
</p>

Synx keeps a vault in step with a folder in your Google Drive. It compares every file on three sides: this device, Google Drive, and the state both had at the last sync. Only real changes travel. When the same file changed on both sides, both versions are kept. Syncing never adds anything to your notes.

> [!IMPORTANT]
> **Synx is pre-release software (0.x).** It has a large automated test suite but has not had broad real-world use yet. Keep a backup of your vault until 1.0. See [Project status](#project-status).

## Why Synx

- **Three-way sync.** Each file is compared by MD5 checksum on this device, on Google Drive, and as it was at the last sync. That is how Synx tells "deleted here" from "new there", and "changed here" from "changed there".
- **Conflicts keep both versions.** The Google Drive version stays in place, and this device's version is saved next to it. Nothing is merged and nothing is overwritten. If an upload from this device replaced another device's version on Google Drive at the same moment, Synx gets that version back from Google Drive's version history and saves it next to the file too.
- **Deletions are confirmed.** Synx deletes a file on one side only after it has confirmed that the file was really deleted on the other. Large batches and listings that look incomplete are held for your review.
- **Deletions are reversible.** On your device, deleted files go to the system trash or the vault's `.trash` folder. On Google Drive, they go to the Drive trash. Synx never deletes a file permanently.
- **Sync never edits your notes.** There are no `lastSync` stamps and no added properties. Synx writes to a note only to bring in a version from Google Drive, and only after checking that the file has not changed since Synx last read it. If you changed it too, your version is first saved as a conflict copy.
- **No server in between.** You sign in with a short code at [google.com/device](https://www.google.com/device). After that, Synx talks to Google directly.
- **Minimal access.** Synx asks only for the `drive.file` scope, so Google lets it see only the files it created. The rest of your Drive is invisible to it.
- **Status you can always see.** A status-bar indicator, a ribbon icon and a Sync panel show what is going on. Synx shows no pop-up notifications.

## How it works

```mermaid
flowchart LR
    subgraph laptop ["Laptop"]
        LB[("Last synced state")]
        LV["Vault"]
    end
    GD[("Google Drive folder: Synx/My Vault")]
    subgraph phone ["Phone"]
        PV["Vault"]
        PB[("Last synced state")]
    end
    LB -.-|"compared by MD5"| LV
    LV <-->|"changed files only"| GD
    GD <-->|"changed files only"| PV
    PV -.-|"compared by MD5"| PB
```

Every device keeps its own record of the last sync: the Drive file id, the MD5 checksum and the size of every file. The record lives in the plugin's folder, not in your notes. On each sync, Synx compares the vault, the Google Drive folder and that record, then decides per file:

| This device | Google Drive | Result |
|---|---|---|
| Changed | Unchanged | Uploaded |
| Unchanged | Changed | Downloaded |
| Changed | Changed | Conflict: both versions are kept (unless both now have the same content) |
| Deleted | Unchanged | Moved to the Google Drive trash |
| Unchanged | Deleted | Moved to the trash on this device |
| Deleted | Changed | The changed version comes back: an edit beats a deletion |
| Changed | Deleted | Uploaded again: an edit beats a deletion |
| Renamed or moved | Unchanged | Renamed on Google Drive, not uploaded again |
| New | Not there | Uploaded |
| Not there | New | Downloaded |

**Conflicts.** This device's version is saved as `Note (conflict 2026-03-14 a1b2c3).md`. The date is when that version was last modified, and the six characters are the start of its MD5 checksum. Compare the two files, keep what you need and delete the copy. If one of the two versions is empty, there is no conflict: the non-empty version wins.

Google Drive cannot check and write a file in one step, so another device's upload can land just before this device's upload of the same file. After every upload into an existing file, Synx looks at the file's version history on Google Drive. A version from another device that the upload replaced is downloaded and saved under the same kind of conflict name, as a **recovered version**. If that check cannot run right away (offline, Obsidian closed), it runs again with later syncs, also after a restart. The Sync panel lists recovered versions separately from ordinary conflict copies.

**Deletions.** A file missing on Google Drive is deleted here only after Synx has looked it up on Drive by id, right before acting. A file missing here is deleted on Drive only after Obsidian reported the deletion, or after two scans at least a minute apart. Right after Obsidian starts, deletions from other devices also wait for a second look at the Drive folder about 20 seconds later. After moving a file to the Drive trash, Synx looks at it once more: if another device changed or renamed it in the meantime, Synx takes it out of the trash again, because an edit beats a deletion. Deletions are held for your review when:

- a sync would delete 50 or more files;
- a sync would delete at least 10 files that make up 10% or more of the synced files;
- one side suddenly looks much smaller than expected, for example while a mobile device is still loading files.

You can turn off the first two checks with **Review large deletions**. The third one is always on.

**On Google Drive**, the vault lives in `Synx/<vault name>/`. Files are stored in that one folder, each named by its full path in the vault, for example `Daily/2026-03-14.md`.

The full set of guarantees and their tests is in [docs/SLA.md](docs/SLA.md) (in Russian). [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) describes the code.

## Project status

| | |
|---|---|
| Version | 0.1.2, pre-release. Before 1.0, a minor version may contain breaking changes. |
| Community plugin directory | [Listed](https://community.obsidian.md/plugins/synx). See [Install](#install). |
| Automated tests | More than 1,500 tests (vitest): unit tests, scenario tests, and a seeded multi-device simulation. [CI](.github/workflows/ci.yml) runs them, with typecheck, lint and build, on every pull request and every push to `master`. |
| Real-world use | Limited so far. Please [report problems](https://github.com/rascvet/obsidian-synx/issues). |
| Your data | Keep a backup of your vault until 1.0. |

The simulation runs two or three devices against one in-memory Google Drive. It mixes random edits, renames and deletions with interrupted and failing sync cycles, lost responses, delayed search results and unsafe file names. After each run it checks that nothing was lost, that the devices agree, and that deletions happened only where a user deleted something.

What changed in each version is in [CHANGELOG.md](CHANGELOG.md). Ideas under consideration are in the [Roadmap](#roadmap).

## Install

Synx needs Obsidian 1.5.7 or newer. It is listed in Obsidian's [community plugin directory](https://community.obsidian.md/plugins/synx).

**From Community plugins (recommended, gets updates):**

1. In Obsidian, open Settings → Community plugins and select **Browse**. If community plugins are turned off, turn them on first.
2. Search for **Synx** and select it. **Add to Obsidian** on the directory page brings you to the same place.
3. Select **Install**, then **Enable**.

**With BRAT (also gets beta versions):**

1. Install and enable [BRAT](https://github.com/TfTHacker/obsidian42-brat) from the community plugins.
2. In BRAT, add a beta plugin with the repository `rascvet/obsidian-synx`.
3. Enable **Synx** in Settings → Community plugins.

**Manually:**

1. Download `main.js`, `manifest.json` and `styles.css` from the [latest release](https://github.com/rascvet/obsidian-synx/releases).
2. Put them in `<your vault>/.obsidian/plugins/synx/`. The `.obsidian` folder is hidden; turn on hidden files in your file manager.
3. Reload Obsidian and enable **Synx** in Settings → Community plugins.

> [!WARNING]
> If you use **Google Drive Sync** (`obsidian-gdrive-sync`), read [Moving from Google Drive Sync](#moving-from-google-drive-sync) first. Synx offers to move the vault over in one step; it does not sync while the old plugin is enabled.

## Set up

1. Open Settings → Synx and select **Sign in with Google**. Synx shows a short code.
2. Select **Open Google page**, or go to [google.com/device](https://www.google.com/device) in any browser on any device.
3. Sign in to Google, enter the code, and allow access. Synx notices within a few seconds; there is nothing to copy back.
4. On the first device, select **Create and upload this vault**. Each additional device finds the same folder by name.

Sign in with the same Google account on every device. To use a folder name other than the vault name, change **Folder name** under **Google Drive folder**. Every device that syncs this vault must use the same name. After the first sync, Synx writes the linked folder's name into **Folder name**, so renaming the vault later does not move the device to another folder.

If this vault already has files and the folder on Google Drive has files too, Synx asks before it syncs the two for the first time ("Sync with the existing folder?"), in the Sync panel and in settings. Select **Sync with this folder** to merge them (files that differ are kept twice, nothing is deleted), or **Use a different name**. When the folder looks empty at first, Synx checks it again about 20 seconds later before it decides.

## Everyday use

Synx runs on its own. It syncs a few seconds after you stop typing, and at least every 30 seconds during long editing sessions. It checks Google Drive for changes every 30 seconds (adjustable from 10 to 3600), when you switch back to Obsidian, and when you open a file. Each check asks Google Drive only for changes since the previous one, so an idle vault costs almost nothing. With **Sync automatically** turned off, Synx syncs only when Obsidian starts, when you select **Sync now** or **Resume**, and after you change a setting or make a decision in the Sync panel. Such a sync may be followed by a few short follow-up syncs that finish its work, for example applying deletions from other devices once Google Drive has confirmed them.

**Pause** takes effect at once, also in the middle of a large upload or download. Obsidian cannot cancel a request that is already on its way, so that transfer keeps running in the background until it ends; Synx leaves its file alone until then.

**Where to look:**

- **Status bar** (desktop) and **ribbon icon** (all platforms). The icon changes with the state. It turns red when a sync fails or cannot run, and takes your theme's warning colour while deletions are held or files are not synced ("Synced, 2 files not synced"). A dot appears when something needs you, and stays until it is solved. The status bar item can also be reached with the keyboard and opened with Enter or Space.
- **Sync panel.** Click either one to open it. It shows the current state and the last sync, a **Needs your attention** list with an action next to each item, files that are **Not synced right now** and why, and **Recent activity**.

**Commands:** Sync now · Pause or resume sync · Open sync panel · Review held deletions · Copy debug log (file names hidden) · Copy debug log with file names · Move from Google Drive Sync (while there is something to move).

**What is never synced:** the `.obsidian` configuration folder, hidden files and folders, files larger than the size limit (50 MB on desktop and 20 MB on mobile by default, adjustable), files you exclude, and Google Docs or shortcuts placed in the Drive folder. Turn off **Sync attachments** to sync notes only.

**Excluding files.** In Settings → Synx → **Do not sync**, write one rule per line:

| Rule | Excludes |
|---|---|
| `Templates` | Every file or folder named `Templates`, anywhere |
| `Daily/Archive` | That folder, from the vault root |
| `*.mp4` | Files matching the pattern: `*` matches within a name, `**` across folders |
| `contains:draft` | Any path that contains the text |

Rules apply when you leave the field, select **Apply** or close settings. Excluded files are left alone on both sides. When a file becomes excluded, Synx stops syncing it and deletes neither copy.

The [user guide](docs/GUIDE.md) walks through daily use, conflicts and deletion reviews. The [reference](docs/REFERENCE.md) lists every setting and command.

## Moving from Google Drive Sync

Synx is a from-scratch rewrite of [Google Drive Sync](https://github.com/stravo1/obsidian-gdrive-sync) (`obsidian-gdrive-sync` 0.9.x) and installs as a separate plugin. It has its own Google sign-in, and Google lets an app see only the files it created itself. So Synx cannot see the files the old plugin uploaded. It brings them over once instead.

**Move all your devices at once.** The old plugin deletes files it does not recognize, so it must not run next to Synx on another device.

Install Synx (see [Install](#install)) and keep the old plugin installed for now. When Obsidian starts and Synx finds Google Drive Sync in the vault, it opens **Move to Synx**. Select **Move to Synx**, and Synx works through the move while you watch:

1. **Turns off Google Drive Sync.** If Obsidian does not let it, Synx asks you to turn it off and goes on by itself once it is off.
2. **Signs in to Google.** This is the one thing you do: open Google's page and enter the short code Synx shows.
3. **Finds this vault on Google Drive.** If another device has moved this vault already, Synx asks before it syncs with that device's folder, and then does not import the old files again on this device.
4. **Brings over the old plugin's files,** with the old sign-in it took over from the old plugin's settings. If that sign-in is missing or no longer works, Synx asks you to paste a new token from the old sign-in page, or to skip the import.
5. **Removes the old plugin's traces:** the `lastSync` line it added to every note, and its journal and log files. Turn off **Also remove the old plugin's traces** before you start to keep them.
6. **Creates the folder on Google Drive** (or links the one it found) and runs the first sync.

The last screen sums up what each step did and offers **Uninstall Google Drive Sync**. You can close the window at any time: the move goes on, and the Sync panel brings the window back. If a step fails, **Try again** goes on from that step. If you select **Later**, start the move from the Sync panel, from Settings → Synx → **Moving from Google Drive Sync**, or with the command **Move from Google Drive Sync**.

On first start, Synx also takes over the old plugin's settings: the check interval (at least 30 seconds), the blacklist (as `contains:` rules with the same meaning) and debug logging. It keeps the old plugin's sign-in for the import only, with the addresses of the old plugin's sign-in server as they were set there.

**Doing it by hand instead.** Disable the old plugin (Synx does not sync, and the import does not run, until you do), sign in to Synx with a code, then in Settings → Synx → **Moving from Google Drive Sync** select **Import files**. The section shows which server the old sign-in is sent to before you start. If the old sign-in is not available on this device, or no longer works, select **Open old sign-in page**, sign in, and paste the token you get. The next sync uploads the imported files to the Synx folder.

The import adds files that are missing here and leaves identical files alone, including files that differ only by the old `lastSync` line. When a file differs, including a file whose name differs only in letter case, your version stays in place and the old plugin's version is saved next to it as a conflict copy. Leftovers of failed uploads by the old plugin (empty, or holding only its `lastSync` block) are ignored when the file here has content. **The import never overwrites or deletes anything.** If Synx has already synced this vault, files you deleted or renamed since the switch come back with the import (renamed ones under their old name); Synx asks before such an import. One device is enough: on the others, the move skips the import when it joins the folder the first device made. Moving by hand, select **Not needed** in the Sync panel instead.

The import counts as complete only when nothing is left behind that you can still bring over, for example files over the size limit or excluded by your rules on this device. Until then, settings list the files and why, and the reminder stays. Once the import is complete, or you select **Not needed**, Synx deletes the old sign-in, and also clears it from the old plugin's own settings file once that plugin is disabled.

Without the move, the same settings section can also remove the journal and log files the old plugin kept in the vault, and the `lastSync` property it added to every note (both only while the old plugin is disabled). When the import is complete, you can delete the old `obsidian` folder in Google Drive yourself. Keep it until then.

Details and edge cases: [Moving from Google Drive Sync in the user guide](docs/GUIDE.md#5-move-from-google-drive-sync-09).

## Privacy and security

- Synx talks only to Google: the Drive API and Google's sign-in service. There is no server in between, and no analytics or telemetry. The one exception is the import from the old plugin, which you start yourself: it gets access to the old files through the old plugin's sign-in server, which settings name before anything is sent. The old sign-in is deleted once the import is complete or you select **Not needed**.
- Google grants access to **only the files Synx created** (the `drive.file` scope).
- You sign in on Google's own page. Synx never sees your password, and signing in to Synx involves no copying of tokens. The only exception is the import: when this device does not have the old plugin's sign-in, or it stopped working, the import asks you to paste a token from the old plugin's sign-in page.
- Sign-in tokens are never stored in the plugin's settings file (`data.json`) or anywhere else in the vault. Synx keeps them in Obsidian's secure storage (Obsidian 1.11.4 and newer), otherwise in Obsidian's local storage on this device, outside the vault folder; if neither can be used, only in memory until Obsidian closes. The settings say which one is in use. A token Synx finds in a settings file at start (the old plugin's, or one left by an earlier build) is moved out, and the file is saved without it.
- **Sign out** forgets the sign-in on this device only; your other devices keep syncing. **Disconnect Synx from your Google account** (in settings) withdraws Synx's access at Google for every device. You can also review the access at [myaccount.google.com/permissions](https://myaccount.google.com/permissions).
- The debug log is kept in memory and copied only when you ask. Tokens are removed from it. **Copy debug log** replaces file and folder names with short codes, so the log can go into a public issue; a second button in settings copies it with file names.
- Release files are built on GitHub from the tagged commit. Releases after 0.1.0 come with a signed [build attestation](https://docs.github.com/en/actions/concepts/security/artifact-attestations); `gh attestation verify main.js --repo rascvet/obsidian-synx` checks a file you downloaded.

The full [privacy policy](https://rascvet.github.io/obsidian-synx/privacy.html) lists every piece of data Synx touches and where it is kept.

To report a vulnerability, see [SECURITY.md](SECURITY.md). Please do not open a public issue for it.

## Known limitations

- **No text merging.** Simultaneous edits of the same note on two devices produce a conflict copy, not a combined note.
- **Not real-time.** Changes from other devices arrive at the next check: every 30 seconds by default, every 10 seconds at the fastest.
- **Mobile apps sync only while Obsidian is open.** iOS and Android do not let plugins run in the background.
- **Files added to the Drive folder by hand are invisible to Synx.** This includes files added through the Google Drive website or another app (a consequence of the `drive.file` scope).
- **All devices need builds with the same Google client.** A build made with a different Google OAuth client cannot see the files of another one. The official releases all use the same client.
- **Empty folders are not synced.** Files on Google Drive are stored by their full vault path, so renaming a folder renames each file in it, one request per file.
- **Names that differ only in letter case.** On Windows and macOS, two such files cannot both exist. One is synced, and the other is listed in the Sync panel.
- **Do not combine Synx with another sync service on the same vault**, such as iCloud, Syncthing or Obsidian Sync.
- **Simultaneous uploads.** Google Drive has no "write only if unchanged", so when two devices upload the same file at nearly the same moment, the later upload replaces the other version. Synx recovers that version from the file's version history as a recovered version (see [How it works](#how-it-works)). One rare case remains: an upload that Synx had given up on (after a timeout or a pause) and that lands only after its check has run is not noticed; Google Drive still keeps the replaced version in the file's version history.
- **Very large files on slow connections.** Each upload or download moves the whole file in one go and must finish within its time limit (at most 3 hours); an interrupted transfer starts again from the beginning, because uploads in resumable parts are not implemented. A very large file on a very slow connection may never finish. Raise **Largest file to sync (MB)** only as far as your connection allows.

## Troubleshooting

- **Check the Sync panel first.** Every problem Synx knows about is listed there, with an action next to it.
- **"Not syncing" and a mention of Google Drive Sync:** select **Move to Synx** in the Sync panel, or disable or uninstall the old plugin yourself. Sync starts by itself.
- **Sign-in problems** ("Sign-in needed") are shown in red. Select **Sign in again** in the Sync panel or in settings and confirm the new code; you do not need to sign out first. If the panel says Drive access was not granted, sign in again and allow access to Drive files on Google's page.
- **"Setup needed":** the vault is not linked to a Drive folder yet, the folder was deleted or moved to the Drive trash, or Synx is waiting for you to confirm syncing with an existing folder. Check **Folder name**, restore the folder from the Drive trash, create it again, or answer "Sync with the existing folder?".
- **"Synx could not read its settings file":** `data.json` is damaged. Synx never writes over it and keeps a copy as `data.corrupt-<date and time>.json` when it can. At startup, sync waits instead of running with default settings; if the file breaks while Synx runs, sync goes on with the settings in use, but setting changes cannot be saved. Fix the file and select **Reload settings file**, or select **Reset settings** (Settings → Synx).
- **"This Synx build cannot sign in to Google (OAuth client problem)":** the build's Google client was refused. Settings cannot fix this; update Synx or report it.
- **A file keeps failing:** it is retried with growing delays. Select **Retry now** after fixing the cause, for example a file locked by another app.
- **Reset sync state** (Settings → Synx → Advanced) makes Synx forget what was synced. Nothing is deleted. The next sync compares both sides from scratch: identical files are kept, and files that differ are kept twice.
- **Reporting a bug:** reproduce the problem, select **Copy debug log** in the Sync panel, and attach the log to an [issue](https://github.com/rascvet/obsidian-synx/issues/new/choose). Tokens are removed from the log, and file and folder names are replaced by short codes.

More cases are covered in the [user guide](docs/GUIDE.md).

## Documentation

| Document | What it covers |
|---|---|
| [User guide](docs/GUIDE.md) | Setting up, daily use, conflicts, deletion reviews, moving from Google Drive Sync, troubleshooting |
| [Reference](docs/REFERENCE.md) | Settings, commands, status states, exclusion rules, limits and timings |
| [Architecture](docs/ARCHITECTURE.md) | How the code is organised and how a sync cycle runs |
| [Architecture decision records](docs/adr/README.md) | Why the main design choices were made |
| [Changelog](CHANGELOG.md) | Changes in each version |
| [Contributing](CONTRIBUTING.md) | Building, testing and submitting changes |
| [Privacy policy](https://rascvet.github.io/obsidian-synx/privacy.html) | What data Synx accesses and where it is kept (source: [docs/site/privacy.html](docs/site/privacy.html)) |
| [Security policy](SECURITY.md) | Reporting vulnerabilities privately |
| [Code of conduct](CODE_OF_CONDUCT.md) | How we work together |

**Design notes (in Russian):**

| Document | What it covers |
|---|---|
| [PLAN.md](docs/PLAN.md) | The design. Section 10 lists the amendments A1–A24, which override earlier sections. |
| [SLA.md](docs/SLA.md) | Guarantees (invariants I1–I12), targets, behaviour on failures, and limits |
| [AUDIT.md](docs/AUDIT.md) | Problems found in the original Google Drive Sync plugin |
| [GOOGLE_CLOUD.md](docs/GOOGLE_CLOUD.md) | For maintainers: the website, the Google consent screen and the OAuth client for builds |

## Roadmap

Nothing here is promised. These are the items the design notes defer or leave out on purpose.

**Considering:**

- Merging simultaneous edits of the same note instead of keeping a conflict copy.
- Uploads in resumable parts, so that very large files can sync over slow connections.

**Not planned:**

- A real folder hierarchy on Google Drive (files stay in one folder per vault, named by path).
- Syncing empty folders, hidden files or the `.obsidian` configuration folder.
- Carrying over the old plugin's unfinished offline queue. The first sync finds all differences anyway.

## Contributing

Bug reports, questions about behaviour and pull requests are welcome. Start with [CONTRIBUTING.md](CONTRIBUTING.md) and the [code of conduct](CODE_OF_CONDUCT.md).

```bash
npm install
npm run dev        # rebuild main.js on change
npm run check      # typecheck, lint, tests, production build
```

The sync core in `src/sync` does not depend on Obsidian. It is tested in Node against an in-memory vault and an in-memory Google Drive. The randomized simulation in `tests/sync.random.test.ts` takes `SIM_RUNS`, `SIM_STEPS` and `SIM_SEED` to change its size or replay one run.

**Google sign-in in your build.** Synx signs in with a Google OAuth client of the "TVs and Limited Input devices" type. Its ID and secret are injected at build time and are not in the repository. Set `SYNX_GOOGLE_CLIENT_ID` and `SYNX_GOOGLE_CLIENT_SECRET`, or create an untracked `google-oauth.local.json`:

```json
{ "clientId": "….apps.googleusercontent.com", "clientSecret": "…" }
```

Without a client the plugin still builds, but sign-in is unavailable. Creating a client takes about 20 minutes and is described in [docs/GOOGLE_CLOUD.md](docs/GOOGLE_CLOUD.md) (in Russian).

Versions follow [Semantic Versioning](https://semver.org/). Release tags match the version exactly, with no `v` prefix.

## Credits

Synx was inspired by [Google Drive Sync](https://github.com/stravo1/obsidian-gdrive-sync) by [stravo1](https://github.com/stravo1) and its contributors, who had the original idea of syncing an Obsidian vault through your own Google Drive. Synx is a from-scratch rewrite and shares no code with it. It can import the files that plugin uploaded, so moving over loses nothing.

## License

[MIT](LICENSE)
