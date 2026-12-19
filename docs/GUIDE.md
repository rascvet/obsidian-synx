# Synx user guide

This guide shows you how to use Synx, from the first sign-in to removing the plugin. Each part is a task. Most parts end with a **checkpoint**, so you can confirm a step worked before you move on.

- For a short overview, see the [README](../README.md).
- For a list of all settings and messages, see the [reference](REFERENCE.md).
- For how sync works inside, see the [architecture notes](ARCHITECTURE.md).

> **Warning**
> Synx is pre-release software (version 0.x). It has a large automated test suite, including simulated runs with several devices, but few people have used it on real vaults yet. Keep your own backup of the vault, such as a copy of the vault folder, until you are confident in it.

## Contents

- [What you will learn](#what-you-will-learn)
- [Before you start](#before-you-start)
- [1. Set up the first device](#1-set-up-the-first-device)
- [2. Add another device](#2-add-another-device)
- [3. Everyday use](#3-everyday-use)
- [4. Exclude files](#4-exclude-files)
- [5. Move from Google Drive Sync 0.9](#5-move-from-google-drive-sync-09)
- [6. Recover files](#6-recover-files)
- [7. Troubleshooting](#7-troubleshooting)
- [8. Sign out and remove Synx](#8-sign-out-and-remove-synx)
- [Summary and next steps](#summary-and-next-steps)

## What you will learn

After working through this guide, you will be able to:

- install Synx and connect a vault to a folder in your own Google Drive;
- add a second device without overwriting anything on either side;
- tell from the status indicator whether everything is synced, and find what needs you when it is not;
- resolve a conflict, review held deletions, and pause sync;
- keep files out of sync with exclusion rules;
- move a vault from Google Drive Sync 0.9 in one step, without leaving files behind;
- recover deleted or overwritten files;
- solve common problems based on the message Synx shows;
- sign out and remove Synx cleanly.

## Before you start

### Prerequisites

- **Obsidian 1.5.7 or newer** on every device. Synx runs on desktop and mobile.
- **A Google account** with free space in Google Drive. Use the same account on every device.
- **A backup** of your vault.
- **Basic Obsidian skills:** opening settings, enabling community plugins, and using the command palette.
- **One sync tool per vault.** Do not sync the same vault with iCloud, Syncthing, Obsidian Sync, or a Dropbox or OneDrive folder at the same time. Two sync tools on one vault create conflict copies.
- **Using Google Drive Sync 0.9 in this vault?** Then read [part 5](#5-move-from-google-drive-sync-09) before you install anything.

### How Synx compares files

Two people edit printed copies of the same letter. If both still have the original they started from, each can see what the other changed. Without the original, they can only see that the copies differ.

Synx works the same way. For every file, it knows three versions:

- the copy on **this device**;
- the copy on **Google Drive**;
- the **last synced state**: what the file looked like when both sides last agreed.

Synx compares the content of the files, using an MD5 checksum, not their dates. Then:

- If only this device changed the file, Synx uploads it.
- If only Google Drive changed, Synx downloads it.
- If both changed in different ways, that is a **conflict**: Synx keeps both versions and never picks a winner.
- When there is no last synced state yet, for example on a device's first sync, Synx cannot tell which side is newer. It then never overwrites and never deletes anything.

### Where your files live on Google Drive

Synx keeps each vault in **My Drive → Synx → *folder name***. The folder name is the vault name unless you choose another.

All files of a vault sit directly in that one folder. Each file is named by its full path in the vault, for example `Daily/2026-03-14.md`. This is normal.

Google gives Synx access only to the files Synx created itself (the `drive.file` permission). Synx cannot see the rest of your Drive. For the same reason, Synx cannot see files that you add to its folder through the Google Drive website or another app.

### How long it takes

These are rough estimates. Uploading and downloading a large vault takes longer.

| Part | Time |
|---|---|
| 1. Set up the first device | 10-15 minutes, plus the upload |
| 2. Add another device | 5-10 minutes per device, plus the download |
| 3. Everyday use, with the exercises | about 20 minutes |
| 4. Exclude files | about 5 minutes |
| 5. Move from Google Drive Sync 0.9 | 30-60 minutes for all devices |
| 6-8. Recovery, troubleshooting, removal | Read when you need them |

### Choose your path

```mermaid
flowchart TD
    start(["Start here"]) --> old{"Does this vault use Google Drive Sync 0.9 now?"}
    old -->|Yes| p5["Part 5: Move from Google Drive Sync 0.9"]
    old -->|No| other{"Is Synx already set up on another device?"}
    other -->|No| p1["Part 1: Set up the first device"]
    other -->|Yes| p2["Part 2: Add another device"]
    p1 --> p3["Part 3: Everyday use"]
    p2 --> p3
    p5 --> p3
```

## 1. Set up the first device

The first device creates the folder on Google Drive and uploads the vault. On this device, you go through these states:

```mermaid
flowchart LR
    a["Not signed in"] -->|"Sign in with Google"| b["Setup needed"]
    b -->|"Create and upload this vault"| c["Syncing"]
    c --> d["Synced"]
```

### 1.1 Install Synx

Synx is listed in Obsidian's [community plugin directory](https://community.obsidian.md/plugins/synx). Install it from Community plugins, with BRAT, or manually. If community plugins are turned off, first turn them on in **Settings → Community plugins**.

**Option A: from Community plugins (recommended)**

1. In **Settings → Community plugins**, select **Browse**.
2. Search for **Synx** and select it. **Add to Obsidian** on the directory page brings you to the same place.
3. Select **Install**, then **Enable**.

To get a new version later, select **Check for updates** in **Settings → Community plugins**, then **Update all**.

**Option B: with BRAT (also installs beta versions)**

1. In **Settings → Community plugins**, select **Browse**, then find, install, and enable **BRAT**.
2. Open the command palette and run BRAT's command for adding a beta plugin. It is called **Add a beta plugin for testing**, but the wording differs between BRAT versions.
3. Enter `rascvet/obsidian-synx` and confirm.
4. In **Settings → Community plugins**, make sure **Synx** is enabled.

**Option C: manually**

1. Open the [latest release](https://github.com/rascvet/obsidian-synx/releases) and download `main.js`, `manifest.json` and `styles.css`.
2. Create the folder `<your vault>/.obsidian/plugins/synx/` and put the three files into it.
   - The `.obsidian` folder is hidden. Turn on hidden files in your file manager.
   - If you renamed Obsidian's configuration folder, use that folder instead.
3. Restart Obsidian, then enable **Synx** in **Settings → Community plugins**.

On mobile, use option A or B: the hidden folder is hard to reach there.

> **Checkpoint**
>
> - [ ] **Synx** is enabled in **Settings → Community plugins**.
> - [ ] The ribbon has a Synx icon. On desktop, the status bar at the bottom shows **Not signed in**.
> - [ ] Clicking the icon or the status bar opens the **Sync panel** in the right sidebar. Under **Needs your attention**, it shows "Not signed in to Google Drive".
>
> Do you see **Not syncing** and a message about the old Google Drive Sync plugin instead? Stop here and go to [part 5](#5-move-from-google-drive-sync-09).

### 1.2 Sign in with a code

1. Open **Settings → Synx**. Under **Account**, select **Sign in with Google**. Synx shows a short code and when it expires.
2. Select **Open Google page**, or go to [google.com/device](https://www.google.com/device) in any browser on any device. For example, if Obsidian runs on your phone, you can enter the code on your computer. **Copy code** puts the code on the clipboard.
3. Sign in to Google, enter the code, and allow the access Synx asks for. Google lists it: only the Drive files Synx itself creates.
4. Go back to Obsidian. After a few seconds, the code disappears and the **Account** section shows that you are signed in. There is nothing to copy back.

> **Note**
> Your password never goes through Obsidian, you never copy tokens for Synx's own sign-in, and there is no server between Synx and Google. (The one-time import from Google Drive Sync is the only exception: it may ask for the old plugin's token, see [part 5](#5-move-from-google-drive-sync-09).) The sign-in is kept on this device, outside the vault, and never in Synx's settings file. On Obsidian 1.11.4 and newer, it is kept in Obsidian's secure storage. On older versions it is kept in Obsidian's storage on this device, and the settings tab says so. If the device cannot store it at all, the sign-in lasts until Obsidian closes, and the settings tab says that too.

If sign-in fails, the reason appears in red under the button. See [7.2 Signing in](#72-signing-in).

> **Checkpoint**
>
> - [ ] **Settings → Synx → Account** says you are signed in, and offers **Sign out**. Below it is **Disconnect Synx from your Google account**, which you need only to withdraw access for every device ([8.1](#81-sign-out)).
> - [ ] The indicator now shows **Setup needed** in red, with a dot. This is expected on the first device: the folder on Google Drive does not exist yet.

### 1.3 Choose the folder name

Under **Google Drive folder**, the **Folder name** field is empty by default. Empty means the vault name, so this vault syncs with `Synx/<vault name>`.

To use another name, type it and select **Apply**. The name cannot contain slashes, and cannot be `.` or `..`.

Every device that syncs this vault must use exactly the same name, including upper and lower case. Choose the name now: changing it later merges this vault into a different folder (see [7.1](#71-the-indicator-and-the-panel-header)).

Once the vault is linked to a folder, Synx writes the folder's name into **Folder name**, and the setting says `Linked to "Synx/<name>" on Google Drive.` From then on the linked folder counts, not the vault name: renaming the vault does not move this device to another folder.

### 1.4 Create the folder and run the first sync

Synx uploads every file in the vault, except:

- hidden files and folders, including the `.obsidian` configuration folder;
- files larger than the size limit: 50 MB on desktop, 20 MB on mobile by default;
- anything you exclude.

To keep something out of Google Drive from the start, set up [exclusions](#4-exclude-files) first.

1. In **Settings → Synx → Google Drive folder**, find **Create the folder**. It says that no folder with this name was found on Google Drive.
2. Select **Create and upload this vault**, then confirm with **Create and upload**.
3. Synx creates `Synx/<folder name>` in your Drive and starts uploading.

If a folder with this name exists on Google Drive by then after all (for example, another device created it a moment ago) and it may hold files, Synx does not merge this vault into it on its own. It asks first, as described in [2.2](#22-connect-to-the-same-folder).

> **Checkpoint**
>
> - [ ] The status bar shows progress, such as **Syncing 25/340**, then **Synced** with the time, such as **Synced 14:05**.
> - [ ] In the panel, **Recent activity** has a line such as "340 uploaded".
> - [ ] On [drive.google.com](https://drive.google.com), **My Drive → Synx → *folder name*** contains your files, with names such as `Daily/2026-03-14.md`.

> **Warning**
> Do not rename, move, or add files in the Synx folders on Google Drive by hand. Make all changes in Obsidian. Synx cannot see files it did not create, and the folder names are how your devices find each other.

### 1.5 Read the indicator and the panel

Synx never shows pop-up notifications. Its state is always visible in two places:

- **the ribbon icon**, on all platforms;
- **the status bar item**, on desktop only.

On mobile, there is no status bar. Use the ribbon icon or the **Open sync panel** command. On desktop, you can also reach the status bar item with the Tab key and open the panel with Enter or Space.

**Indicator states**

| Text | Look | Meaning | What to do |
|---|---|---|---|
| Not signed in | Plain | This device has no Google sign-in | [Sign in](#12-sign-in-with-a-code) |
| Not synced yet | Plain | Signed in and starting; no sync has finished yet. Linking to an existing folder can take about 20 seconds, while the panel says "Checking the folder on Google Drive…" | Wait a moment |
| Syncing 3/10 | Spinning | A sync is running; 3 of 10 changes are done | Nothing |
| Synced 14:05 | Plain | The last sync finished at 14:05 | Nothing |
| Synced 14:05 | Warning colour | The last sync finished, but some files are not synced. The panel says "Synced, N files not synced" | Read the panel |
| Paused | Plain | You paused sync | **Resume** when ready |
| Offline | Plain | Google could not be reached; Synx retries on its own | Nothing, or check your connection |
| Setup needed | Red | No folder with this name was found on Google Drive, or Synx asks before it syncs this vault with an existing folder | See [1.4](#14-create-the-folder-and-run-the-first-sync) or [2.2](#22-connect-to-the-same-folder) |
| Sign-in needed | Red | Google no longer accepts this device's sign-in | Select **Sign in again** ([7.1](#71-the-indicator-and-the-panel-header)) |
| Sync error | Red | The last sync failed for another reason; Synx retries with growing pauses | Read the panel |
| Not syncing | Red | Synx cannot start, or waits (for example, the old plugin is enabled, or the settings file cannot be read) | Read the panel |

Two more signals:

- **A warning colour** means deletions are on hold for your review, or the last sync left some files unsynced.
- **A dot** means something needs you. It stays until the problem is solved. Hover over the icon to see "needs your attention". It shows, for example, for sign-in or setup problems, held deletions, files that keep failing, new conflict copies, a settings file that cannot be read, and a problem with the Google sign-in built into Synx.

**The Sync panel**

Click the ribbon icon or the status bar to open the panel. Its tab is titled **Synx**. From top to bottom, it shows:

1. **Header:** the state, details such as "Last synced 2 min ago · next check in 25 s", and the Google account. During a sync, it shows the progress, such as "25 of 340".
2. **Buttons:** **Sync now**, **Pause** or **Resume**, and **Copy debug log**.
3. **Needs your attention:** each problem, with the action next to it. For example: sign-in problems with **Sign in again**, the question whether to sync with an existing folder, held deletions with **Review**, files that keep failing with **Retry now**, and conflict copies and recovered versions with links that open them.
4. **Not synced right now (N):** a collapsed list of files Synx skips, with the reason for each. For example: the name is not allowed on this device, the file is too large, or it is being retried.
5. **Recent activity:** the last syncs that changed something. For example: "3 uploaded, 1 downloaded, 1 conflict", or an error message.

**Commands** (in the command palette, prefixed with "Synx:")

| Command | What it does |
|---|---|
| Sync now | Syncs right away. Available when signed in. |
| Pause or resume sync | Same as the **Pause** and **Resume** button |
| Open sync panel | Opens the panel |
| Review held deletions | Opens the review dialog. Available only while deletions are held. |
| Copy debug log (file names hidden) | Copies the log for a bug report, with file and folder names replaced by short codes (see [7.7](#77-reporting-a-problem)) |
| Copy debug log with file names | Copies the log as it is, for looking into a problem yourself |

> **Try it**
> Edit any note and stop typing. A few seconds later, the indicator shows **Syncing**, then **Synced** with the current time. **Recent activity** shows "1 uploaded".

## 2. Add another device

### 2.1 Install and sign in

On the new device:

1. Install Synx as in [1.1](#11-install-synx).
2. Sign in as in [1.2](#12-sign-in-with-a-code), with **the same Google account** as on the first device. The panel header and the **Account** section show which account is signed in.

> **Note**
> Does this device not have the notes yet? Then start with a new, empty vault. Its first sync just downloads everything. Give it the same name as the first device's folder, or set the folder name as in 2.2.

### 2.2 Connect to the same folder

- **The vault has the same name as the folder on the first device:** Synx finds the folder.
  - If this vault is empty, Synx starts syncing. There is nothing to click.
  - If this vault already has files, Synx asks before it merges them with the folder. The indicator shows **Setup needed**, and the panel, under **Needs your attention**, asks **Sync with the existing folder?**: `Synx/<name> already exists on Google Drive (created <date>). Sync this vault with it? Files on both sides are kept; same-named files that differ are saved as conflict copies.` Select **Sync with this folder**. The same question appears in **Settings → Synx → Google Drive folder**. If this is not the right folder, select **Use a different name** and enter another name.
  - When Google Drive cannot tell yet whether the folder holds files (its search can lag behind for a short while), Synx waits about 20 seconds first. The panel then says "Checking the folder on Google Drive…". Afterwards, Synx links an empty folder without asking, and asks about one that holds files.
- **The names differ:** the indicator shows **Setup needed**, and the panel says `No vault named "<name>" on Google Drive`. In **Settings → Synx → Google Drive folder**, enter the first device's folder name in **Folder name**, and select **Apply**. Or, under **Create the folder**, select **Show existing folders**: Synx lists the vault folders in `Synx` on Google Drive, and **Use this folder** next to one sets it as the folder name.

Synx asks only before the first link of a vault that has files to a folder that has files, because another vault may use the same folder name. It never asks about a folder this device created or was already linked to, also after **Reset sync state**.

> **Warning**
> On a second device, **Setup needed** almost always means the folder name does not match, or Synx is asking whether to sync with the folder. Fix the name, or answer the question. Do not select **Create and upload this vault** with a different name: that creates a second, separate folder, and your devices stop seeing each other's changes.

> **Checkpoint**
>
> - [ ] **Settings → Synx → Google Drive folder** says `Linked to "Synx/<name>" on Google Drive.`
> - [ ] The indicator shows **Syncing**, then **Synced**.

### 2.3 What the first sync does

This device has no last synced state yet. So its first sync is a **safe first sync**: it adds and links files, but never overwrites or deletes anything.

| On this device | On Google Drive | Result |
|---|---|---|
| Missing | Present | Downloaded |
| Present | Missing | Uploaded |
| Same content | Same content | Linked; nothing is transferred |
| Different content | Different content | Conflict: the Google Drive version stays in place, and this device's version is saved next to it as a conflict copy ([3.3](#33-conflicts)) |
| Empty file | File with content, or the other way round | The version with content wins; no copy is made |
| Note that differs only in the old `lastSync` line | | Treated as the same note |

> **Note**
> Files that you deleted on another device, but that still exist on this one, come back: this device uploads them again. After the first sync, delete them again.

A safe first sync also happens:

- after **Reset sync state**;
- after you switch to another folder;
- after you sign in with a different Google account;
- when a vault is copied to another computer.

> **Checkpoint**
>
> - [ ] The indicator shows **Synced**.
> - [ ] A note you recently changed on the first device has the same content here.
> - [ ] If the panel lists conflict copies, review them as in [3.3](#33-conflicts).

> **Try it**
> On the first device, create a note named `Synx test`. On this device, it appears within about 30 seconds, or right away if you select **Sync now**.

<details>
<summary>What if two devices created the folder at the same time?</summary>

Google Drive then has two folders with the same name. Synx always uses the older one, on every device. A device that was syncing with the newer folder switches to the older one with a safe first sync, so nothing is lost. The newer folder stays on Google Drive. Once all devices show **Synced**, you can delete it on Google Drive.

</details>

## 3. Everyday use

### 3.1 When Synx syncs

- **Your edits:** about 3 seconds after you stop typing. If you type without a pause, Synx still syncs at least every 30 seconds.
- **Changes from other devices:** Synx checks Google Drive every 30 seconds by default. Change this in **Settings → Synx → Sync → Check Google Drive every (seconds)**, from 10 to 3600. Synx also checks when you return to Obsidian, and when you open a file (at most once every 15 seconds).
- **Changes made by other apps:** Obsidian notices them, and Synx also rescans the vault at least every 10 minutes.
- **On mobile:** only while Obsidian is open. iOS and Android do not let plugins run in the background.
- **Any time:** select **Sync now**.

Synx never overwrites a file while you work on it. A download into a note you are typing in waits until you have stopped for about 10 seconds. In a canvas, base, or another non-Markdown view, it waits while the file is open in the tab in front or in the view that has the focus, also in a sidebar, and for about 10 seconds after you leave it.

**Sync automatically** is on by default. When you turn it off, Synx syncs only:

- when Obsidian starts;
- when you select **Sync now** or **Resume**;
- about a second after you change a Synx setting or make a decision in the panel, such as reviewing deletions or selecting **Retry now**;
- once when the connection comes back after a sync failed for lack of network.

A sync started this way may be followed by a few more, seconds apart, that finish its work, for example a rename that has to wait for a download. The first of them that achieves nothing ends the chain. Deletions made on other devices may also need one more sync about 20 seconds after the first one after a start, when Google Drive can confirm them; Synx runs that sync on its own too. Failed syncs are not retried on their own.

### 3.2 Working offline

Keep working. The indicator shows **Offline**. Synx tries again on its own:

- with pauses that grow from 5 seconds to 5 minutes;
- right away when the connection comes back;
- right away when you return to Obsidian.

Synx syncs edits, renames, and deletions that you make offline later, even if you restart Obsidian in between. If the same file also changed on another device in the meantime, you get a conflict copy (see 3.3).

On mobile, keep Obsidian open for a moment after you reconnect, until the indicator shows **Synced**.

> **Try it**
> Turn on airplane mode and edit a note. The indicator shows **Offline**. Turn airplane mode off and return to Obsidian. The indicator shows **Syncing**, then **Synced**.

### 3.3 Conflicts

A conflict happens when a file changed on both sides since the last sync, and the two versions differ. Synx does not merge text. It keeps both versions:

- **The version from Google Drive** stays under the original name.
- **This device's version** is saved next to it as `Name (conflict YYYY-MM-DD abcdef).ext`. The date is when this device's version was last modified. The six characters are the start of its MD5 checksum.
- The copy syncs to all devices like any other file.

Example: you edit `Plan.md` offline on your phone while your laptop also changes it.

```mermaid
sequenceDiagram
    participant Laptop
    participant Drive as Google Drive
    participant Phone
    Note over Laptop,Phone: Both have the same Plan.md from the last sync
    Phone->>Phone: You edit Plan.md while offline
    Laptop->>Drive: You edit Plan.md and Synx uploads it
    Phone->>Drive: Back online, Synx checks for changes
    Drive-->>Phone: Plan.md changed on Drive too
    Phone->>Phone: Saves the phone version as Plan (conflict 2026-03-14 a1b2c3).md
    Drive-->>Phone: Downloads the laptop version into Plan.md
    Phone->>Drive: Uploads the conflict copy
    Drive-->>Laptop: The next check downloads the conflict copy
```

**Recovered versions.** Google Drive cannot refuse an upload when the file changed a moment earlier. So if another device uploads its version of a file while this device is uploading its own, this device's upload can replace the other device's version on Google Drive. Synx checks for this after every upload that replaces a file: it looks at the file's version history on Google Drive, and if another device's version was replaced, it downloads that version and saves it next to the file as a conflict copy, named like any other conflict copy (with the date and checksum of the recovered version). This device's version stays under the original name. If the check cannot run right away (no connection, Obsidian closed), Synx runs it again with later syncs, also after a restart, for up to a week.

The panel lists the two kinds of copies separately:

| Under **Needs your attention** | Each row | The copy holds |
|---|---|---|
| "N versions from another device recovered" | `<copy> · another device's version of <file> · <time>` | Another device's edits, recovered from Google Drive's version history. Compare the two before you delete it |
| "N conflicts resolved by keeping both versions" | `<copy> · this device's version of <file> · <time>` | This device's version; the version from Google Drive stayed in place |

**To resolve a conflict:**

1. In the panel, under **Needs your attention**, find "N conflicts resolved by keeping both versions" or "N versions from another device recovered". Click the name of a copy to open it.
2. Open the original next to it, for example in a split view, and compare the two.
3. Copy what you need into the original.
4. Delete the conflict copy. Like any deletion, this moves the copy on Google Drive to the Drive trash.
5. Remove the entry from the list with **x**, or with **Dismiss all**. Each of the two lists has its own **Dismiss all**. Dismissing only clears the list; it does not delete anything.

The list is cleared when Obsidian restarts, but the copies stay in your vault. To find them later, search file names for `conflict`, for example with `file:conflict` in Obsidian's search.

> **Note**
> If the same conflict comes up again, Synx does not make a second copy. The copy's name comes from its content, so Synx recognizes a copy it already made.

<details>
<summary>Copies named <code>Name (conflict 1a2B3c4D).md</code></summary>

Two devices can create a file with the same name before either has synced, for example today's daily note. Google Drive then briefly holds two files with that name. Synx keeps the oldest one under the name, on every device:

- If the other one has the same content, Synx moves it to the Google Drive trash.
- If its content differs, Synx renames it to `Name (conflict <8 letters and digits>).md`. The eight characters come from the Drive file's ID.

**Recent activity** shows this as "duplicate fixed". Resolve such a copy like any other conflict copy.

</details>

> **Try it: make a test conflict**
>
> 1. On device B, select **Pause** in the panel.
> 2. On device A, edit the `Synx test` note and wait until A shows **Synced**.
> 3. On device B, make a different edit to the same note. Wait about 10 seconds without typing.
> 4. On device B, select **Resume**.
>
> Device B keeps device A's text in `Synx test.md` and saves its own edit as `Synx test (conflict <date> <code>).md`. The panel lists the copy. Resolve it as described above.

**To avoid conflicts:** before you switch devices, let the device you used last show **Synced**. On mobile, open Obsidian and wait for **Synced** before you edit.

### 3.4 Renames and moves

- Renames and moves that you make in Obsidian sync as renames. Nothing is uploaded again, and the other devices rename their copy.
- Renaming a folder renames each file in it, one request per file. Empty folders are not synced.
- Synx records a rename right away, so it survives going offline and restarting Obsidian.
- Changing only the letter case of a name, such as `plan.md` to `Plan.md`, also syncs.
- A file renamed outside Obsidian, or while Obsidian was closed, is recognized when exactly one new file has the same content as the missing one. Otherwise, Synx treats it as a deletion plus a new file.
- If you rename a file on one device and edit it on another, both changes survive.
- If you delete a file on one device and rename it on another, the renamed file is kept and comes back.
- If the new name is already taken on a device, the panel shows `Waiting to be renamed to "<name>", which is taken`. Rename or move the file in the way.

### 3.5 Deletions and the review prompt

When you delete a file in Obsidian, the next sync:

- moves the Google Drive copy to the **Google Drive trash**;
- moves the copy on each other device to that device's trash: the system trash or, where there is none, the vault's `.trash` folder.

A folder that a sync leaves empty on a device, because its files were deleted or moved on another device, goes to that device's trash too.

Synx never deletes anything permanently. When you delete a file yourself, Obsidian's own **Deleted files** setting decides where it goes on this device (see [part 6](#6-recover-files)).

**Safeguards**

1. **Deletions must be confirmed.**
   - On this device, a file counts as deleted when Obsidian reports the deletion. A file deleted outside Obsidian counts as deleted once it has been missing for at least a minute, across two checks.
   - On Google Drive, Synx checks the file again right before it removes the local copy.
   - A device that just started waits about 20-30 seconds for a second look at Google Drive before it applies other devices' deletions.
2. **Edits win over deletions.** If a file was deleted on one side but edited on the other since the last sync, the edited version stays and is synced back. This also holds when the edit or a rename lands on Google Drive at the very moment Synx moves the file to the Drive trash: Synx looks at the file again after moving it, and takes it back out of the trash if another device changed it. If that look cannot run right away, Synx runs it with a later sync, also after a restart.
3. **Large deletions are held for your review.** This happens when one sync would delete:
   - 50 or more files on one side, or
   - 10 or more files that are at least 10% of the synced files.

   You can turn this off in **Settings → Synx → Sync → Review large deletions**. It is on by default.
4. **Deletions are held when one side looks incomplete.** If more than half of the synced files, and at least 3, are missing on one side, Synx holds all deletions of that sync. For example, this happens while a phone is still loading files. The setting does not turn this off.

While deletions are held, everything else keeps syncing.

**To review held deletions:**

1. The indicator turns the warning colour and shows a dot. In the panel, select **Review** next to "N deletions are on hold". The **Review held deletions** command does the same.
2. The dialog lists the files in two groups:
   - deleted on Google Drive or another device, which will be moved to the trash here;
   - deleted on this device, which will be moved to the Google Drive trash.
3. Choose one of the following:
   - **Delete N files** carries out the deletions with the next sync.
   - **Restore files** brings every listed file back from the side that still has it.
   - **Decide later** leaves the deletions on hold. The panel keeps showing them.

> **Try it**
> Delete the `Synx test` note and its conflict copy on device A. Within about 30 seconds, they disappear on device B. On [drive.google.com](https://drive.google.com), both are in **Trash**. You will restore one of them in [part 6](#6-recover-files).

### 3.6 Pausing and syncing by hand

- **Pause** (panel button or the **Pause or resume sync** command) stops all automatic syncing. The indicator shows **Paused**. Synx still records your changes and syncs them after **Resume**.
- Pausing takes effect at once, also in the middle of a large upload or download. Obsidian cannot cancel a transfer that has started, so it may still finish in the background and use the connection until then. Synx leaves that file alone until the transfer has ended: at most 15 minutes, or for a large file its time limit plus 5 minutes. Meanwhile, the panel lists the file with "Waiting for an earlier request to Google Drive to finish". Signing out, disabling, or reloading Synx during a transfer also takes effect at once.
- While sync is paused, **Sync now** still runs one sync. The indicator stays **Paused**. If that sync fails, the panel says "Sync paused (last attempt failed: ...)".
- A pause lasts until you select **Resume**, or until Obsidian restarts or Synx is reloaded.
- To stop syncing for longer:
  - turn off **Sync automatically**: Synx then still syncs when Obsidian starts and when you select **Sync now**;
  - or [sign out](#81-sign-out).

### 3.7 What Synx does not sync

- **Obsidian's configuration folder** (`.obsidian`) and all other hidden files and folders. Settings, themes, and plugins are not synced. Each device keeps its own Synx settings.
- **Empty folders.**
- **Files larger than the size limit.**
- **Google Docs, Sheets, and shortcuts** in the vault folder on Google Drive.
- **Files added to the Synx folder by hand,** through the Google Drive website or another app. Synx cannot see them.
- **The journal and log files of Google Drive Sync 0.9.**

Synx also does not merge text, does not sync in the background on mobile, and is not real-time: changes from other devices arrive with the next check.

Synx sends each file in one piece and cannot resume an interrupted transfer: a new attempt starts from the beginning. It gives each transfer a time limit based on the file's size and allows more time after a transfer timed out, but never more than 3 hours. A very large file on a very slow connection may therefore never finish. Lower **Largest file to sync (MB)** or exclude such files on that device.

## 4. Exclude files

All of these settings are in **Settings → Synx → Sync**:

- **Sync attachments:** when off, only notes (`.md`), canvases (`.canvas`) and bases (`.base`) are synced.
- **Largest file to sync (MB):** from 1 to 1024. The default is 50 on desktop and 20 on mobile.
  - Larger files are skipped on both sides, and the panel lists them as "Larger than the size limit in settings".
  - The copy on the other side is not deleted.
  - The value is applied when you leave the field, press Enter, or close the settings.
- **Do not sync:** your own rules. Write one rule per line. The rules are applied when you leave the field, select **Apply**, or close the settings. Until then, "Unsaved changes" shows next to the setting's name. Synx confirms with "Saved N rules."

| Rule | Excludes |
|---|---|
| `Templates` | Every file or folder named `Templates`, anywhere in the vault, and a note named `Templates.md` |
| `Daily/Archive` | That folder or file, counted from the vault root, and everything in it |
| `/Templates` | Only `Templates` at the vault root. A leading `/` or `./` anchors a single name to the root |
| `*.mp4` | Files that match the pattern. `*` matches within one name |
| `Projects/**/old` | `**` matches across folders, for example `Projects/a/b/old` |
| `Daily/202?-*.md` | `?` matches one character |
| `contains:draft` | Every path that contains the text `draft` |
| `# a comment` | Nothing. Lines that start with `#` and empty lines are ignored |

Rules ignore upper and lower case. A trailing `/` makes no difference.

**When you add a rule**, the matching files are left alone on both sides. Synx does not upload, download, or rename them, and adding a rule deletes nothing: copies that already exist stay where they are, on this device and on Google Drive. One exception: if you delete a file on this device that was synced before you excluded it, the deletion still reaches Google Drive, as long as nobody changed or renamed the file there in the meantime. A file that was never synced has no copy on Google Drive to delete.

**When you remove a rule**, the files sync again with the next sync:

- A file that exists on only one side is copied to the other.
- If both sides have different versions, you get a conflict copy.

**Rules apply only on the device where you set them.** Synx does not sync its settings. A device without the rule keeps syncing those files with Google Drive, so add the rule on every device where you want it.

If the rules in use change while you are typing (for example, because Synx's settings file was reloaded or changed by another app), Synx does not apply your text on its own, because it would replace them. The setting then says `The rules in use changed while you were editing (now: …). Your text is not applied on its own, because it would replace them. Check it, then press Apply.` Select **Apply** to use your text, or **Discard my changes** to go back to the rules in use. If the rules cannot be saved, the setting says `Not saved: <reason>. Sync still uses the previous rules.`

> **Try it**
> Add the rule `Scratch` and select **Apply**. Create the note `Scratch/test.md`. After the next sync, the note is not in the Synx folder on Google Drive, and it does not appear on your other devices.

<details>
<summary>Moving a synced file into an excluded folder</summary>

The file stays on Google Drive and on your other devices under its old name. If you later delete it on this device, the deletion reaches Google Drive and the other devices, as long as nobody changed or renamed the file in the meantime.

</details>

If you moved from Google Drive Sync 0.9, its blacklist entries appear here as `contains:` rules with the same meaning.

## 5. Move from Google Drive Sync 0.9

Synx replaces [Google Drive Sync](https://github.com/stravo1/obsidian-gdrive-sync) (`obsidian-gdrive-sync` 0.9.x, by stravo1). It is a separate plugin with its own Google sign-in. Google lets an app see only the files it created, so Synx cannot see the files the old plugin uploaded to `obsidian/<vault name>` on Google Drive.

Instead, Synx **imports** those files into your vault once. Then it uploads them to its own folder, `Synx/<vault name>`.

Two rules keep this safe:

- **The import never overwrites or deletes anything.**
- **Synx does not sync while the old plugin is enabled.** Two sync plugins on one vault would overwrite each other's changes.

```mermaid
flowchart TD
    a["Let the old plugin finish syncing on every device"] --> b["Install Synx on the first device"]
    b --> c["Move to Synx: select Move to Synx, enter the sign-in code"]
    c --> d["Other devices: install Synx, Move to Synx, Sync with this folder"]
    d --> e["Uninstall the old plugin; delete the old folder once you are sure"]
```

The **Move to Synx** window does the work for you ([5.3](#53-move-in-one-step)). Sections 5.4 to 5.8 describe each of its steps in detail, and how to do them by hand.

### 5.1 Prepare

1. On every device that uses the old plugin, open the vault and let the old plugin finish syncing. The old folder on Google Drive then has the latest version of every file.
2. Back up the vault.
3. Plan to move all devices in one session. A device that still runs the old plugin syncs only with the old folder, so its changes do not reach your Synx devices, and theirs do not reach it.
4. **Do not uninstall the old plugin yet.** On its first start, Synx reads the old plugin's settings and sign-in from the old plugin's folder. The move turns it off for you ([5.3](#53-move-in-one-step)).

### 5.2 Install Synx on the first device

Install Synx as in [1.1](#11-install-synx). Keep the old plugin installed.

On its first start, Synx takes over the old plugin's settings. This happens only if Synx has no settings of its own yet. It takes over:

- **the check interval.** Values under 30 seconds become 30 seconds.
- **the blacklist,** as `contains:` rules with the same meaning. Empty entries are dropped.
- **debug logging.**
- **the old plugin's sign-in,** used only for the import. Synx keeps it on this device outside the vault, like its own sign-in, never in its settings file.
- **the location of the old folder on Google Drive.**
- **the old plugin's sign-in server addresses,** if it was set up with a server other than its default one. The import uses exactly these addresses and never falls back to the default server.

The old sign-in cannot be used for Synx itself. You sign in to Synx separately, during the move.

> **Checkpoint**
>
> - [ ] Synx opens the **Move to Synx** window.
> - [ ] Behind it, the indicator shows **Not syncing** in red, with a dot.
> - [ ] The panel says "The old Google Drive Sync plugin is enabled. Disable or uninstall it: two sync plugins would overwrite each other's changes."
> - [ ] If Synx took over the old sign-in, the panel also says "Files from Google Drive Sync are not in Synx yet".
> - [ ] If the old plugin had a blacklist, **Settings → Synx → Do not sync** lists `contains:` rules.

### 5.3 Move in one step

When Obsidian starts and Synx finds Google Drive Sync enabled in the vault, it opens the **Move to Synx** window. It also opens when the old plugin is already disabled but its files are not imported yet, as long as Synx has not synced this vault before.

1. Leave **Also remove the old plugin's traces** on, unless you want to keep the `lastSync` line in your notes and the old plugin's journal and log files for now (see [5.10](#510-clean-up)).
2. Select **Move to Synx**.
3. When the window shows a code, select **Open Google page** (or **Copy code** first), sign in with the Google account Synx should use, enter the code and allow access. Synx goes on by itself.

The window ticks off its steps one by one. While it works, pages fly from the old plugin to Synx, and during the import and the first sync the ring around the Synx logo fills up with the progress.

| Step | What Synx does | When it asks you |
|---|---|---|
| Turn off Google Drive Sync | Turns the old plugin off and saves that, as in [5.4](#54-disable-the-old-plugin). | Only if Obsidian does not let it: select **Open community plugins** and turn the old plugin off. The move goes on by itself. |
| Sign in to Google | Shows a sign-in code, as in [1.2](#12-sign-in-with-a-code). Skipped if Synx is signed in already. | Enter the code on Google's page. |
| Find this vault on Google Drive | Looks for `Synx/<folder name>` without linking anything yet. While Google Drive is still listing a new folder, it checks again a moment later. | If the folder exists and holds files: another device moved this vault already (see below). |
| Bring over the old plugin's files | Imports, as in [5.6](#56-import-the-old-files), with the old sign-in Synx took over. | If that sign-in is missing or refused, and if Synx has synced this vault before ("This vault already syncs with Synx…"). |
| Remove lastSync and the old plugin's logs | Only with the switch on. Removes the `lastSync` line from every note and moves the journal and log files to the trash, as in [5.10](#510-clean-up). Notes open in an editor keep the line. | Never |
| Sync with Synx | Creates `Synx/<folder name>`, or links the folder it found, and runs the first sync. | If another device created the folder in the meantime. |

**If another device moved this vault already.** The window says `Synx/<name> already exists on Google Drive (created <date>) and holds <N> files.` Select **Sync with this folder** to join it, as in [2.2](#22-connect-to-the-same-folder): nothing is deleted, and files that differ are kept twice. The import is then skipped on this device: the first device brought the old files over, and importing them again would bring back files deleted there since. **Not now** stops the move. To use another folder, change **Folder name** in settings, then select **Try again**.

**If the old sign-in is missing or refused.** The window asks for a token. Select **Open old sign-in page**, sign in with the Google account the old plugin used, copy the token the page shows, paste it into **Old sign-in token** and select **Continue**. After a refusal you can also leave the field empty to try the stored sign-in again. **Skip the import** goes on without the old files; you can import them later in settings ([5.6](#56-import-the-old-files)).

**While it runs** you can select **Hide**. The move goes on, and the Sync panel shows "The move from Google Drive Sync is not finished" with **Show the move**. If a step fails, the window is titled **The move stopped** and says what went wrong. Select **Try again** to go on from the step that stopped; finished steps stay done.

**At the end** the window is titled **Your vault is in Synx** and lists what each step did, for example `Brought over 12 files from the old plugin (840 already here, 3 kept next to yours as conflict copies).` If some files could not be brought over, that line says how many, and settings list them ([5.7](#57-read-the-result)). Select **Uninstall Google Drive Sync** to remove the old plugin from this vault, then **Done**.

If you select **Later**, start the move from the Sync panel (**Move to Synx**), from **Settings → Synx → Moving from Google Drive Sync → Move to Synx in one step**, or with the command **Move from Google Drive Sync**.

> **Checkpoint**
>
> - [ ] The window is titled **Your vault is in Synx**.
> - [ ] The indicator shows **Synced**.
> - [ ] On Google Drive, **My Drive → Synx → *vault name*** contains your files.

Then move the other devices ([5.9](#59-move-the-other-devices)).

### 5.4 Disable the old plugin

Sections 5.4 to 5.8 describe the move's steps one by one, for doing them by hand or when you want the details.

In the panel, select **Open community plugins**, then turn off **Google Drive Sync**. Synx checks every few seconds and starts on its own; you do not need to restart Obsidian.

> **Checkpoint**
>
> - [ ] Within a few seconds, the indicator changes from **Not syncing** to **Not signed in**.

### 5.5 Sign in to Synx

Sign in as in [1.2](#12-sign-in-with-a-code). Usually you use the same Google account as the old plugin, but you do not have to.

### 5.6 Import the old files

Go to **Settings → Synx → Moving from Google Drive Sync → Bring over files from the old plugin**. While the import is pending, this section appears near the top.

The import works only while the old plugin is disabled. While it is enabled, **Import files** cannot be selected, and the section says "Disable Google Drive Sync first (Settings → Community plugins). While it is on, it moves the copies the import makes to the trash."

Before you start, the section says where the old sign-in goes, for example `To reach the old files, the old sign-in is sent to <host> (the old plugin's own server).` If the old plugin was set up with another server, it says `(the token server the old plugin was set up with)` instead. If that address does not use an encrypted connection, the line is red and adds "The connection is not encrypted: anyone on that network can read the token."

- **If Synx took over the old sign-in:** select **Import files**.
- **If not** (for example, the old plugin was already uninstalled, or its sign-in expired):
  1. Select **Open old sign-in page**. The section says which host the page is on.
  2. Sign in with the Google account the old plugin used.
  3. Copy the token the page shows.
  4. Paste it into the **Old sign-in token** field.
  5. Select **Import files**.

If Synx has already synced this vault, it asks first: **Import into a vault Synx already syncs?** Files you deleted or renamed since you moved to Synx are still in the old plugin's folder, so the import brings them back (renamed ones under their old name), and Synx then syncs them to your other devices. Select **Import** to go on. The details after the import list every file that was added.

While it runs, the section shows "Looking for the old folder on Google Drive…" and then "Importing… 120 of 850 files".

> **Note**
> The import is the only time Synx contacts the old plugin's sign-in server, and only when you select **Import files**. The old plugin's files belong to its Google app, so they can only be read with its sign-in.

**What the import does**

It reads every folder named like this vault inside any `obsidian` folder on Google Drive. The old plugin sometimes created duplicate folders.

| In the old folder | In your vault | Result |
|---|---|---|
| A file | Missing | Added |
| A file | Same content, or differs only in the old `lastSync` line | Left alone ("already here") |
| A file | Different content | **Your file stays.** The old version is saved next to it as `Name (conflict YYYY-MM-DD abcdef).ext`, with the date and checksum of the old version |
| A file | A file whose name differs only in upper and lower case | Compared with your file, as above: left alone if equal, otherwise kept next to it as a conflict copy |
| An empty file, or one with only the old `lastSync` block | A file with content | Ignored ("empty ignored") |
| Several versions of one name | Missing | The newest version with content becomes the file. Older, different ones become conflict copies. A version that repeats another is placed only once |
| Excluded, too large, unsafe name, or Google Docs file | | Not brought over, or skipped (see [5.7](#57-read-the-result)) |

The import follows your exclusion rules and size limit, so adjust them first if you need to. Running the import again is safe: versions that were already imported are recognized by their content.

> **Note**
> In the import, **your** file stays in place and the old plugin's version becomes the copy. In normal sync conflicts it is the other way round (see [3.3](#33-conflicts)).

### 5.7 Read the result

When the import finishes, the section shows a summary, for example:

> Last import 14.03.2026, 14:05:12: 855 files found, 12 added, 3 kept next to yours as conflict copies, 840 already here. Synx uploads the new files with the next sync. Check the added files in the list below.

The date format follows your system's settings. The summary also counts files that were "empty ignored", "not brought over", "skipped" or "failed", when there are any. If it ends differently, the import is not complete yet:

- "It stopped before the end: run it again to finish." The import was interrupted. Select **Import files** again.
- "Some files are not here yet (see the list). Fix what it says and import again, or import on another device. Keep the old Google Drive folder until then." Some files failed, or were not brought over for a reason you can fix.

Open **Details of the last import (N)** to see each file:

| Line | Meaning | What to do |
|---|---|---|
| `<path>: failed – <message>` | This file could not be imported | Import again |
| `<path>: not brought over – <reason>` | The file was not imported, for a reason you can fix on this device | See the table below, then import again, or import on another device |
| `<path>: kept both – the old version is "<copy>"` | Both versions were kept | Compare them, keep what you need, delete the copy |
| `<path>: skipped – <reason>` | The file was not imported, and never will be | Nothing |
| `<path>: added` | The file was missing here and was added | Check it, especially if Synx already synced this vault: it may be a file you deleted or renamed since |

The list shows files that need you first, and at most 500 lines.

| Reason | Meaning | Kind |
|---|---|---|
| unsafe name | The name could escape the vault or is empty | skipped |
| hidden file | The name or a folder in its path starts with `.` | skipped |
| inside the Obsidian config folder | Synx never writes there | skipped |
| the old plugin's own sync journal | The old plugin's journal and log files | skipped |
| Google Docs file or no checksum | It is not a regular file | skipped |
| name not allowed on this system | For example `<>:"\|?*`, a trailing dot or space, or a reserved name such as `CON` on Windows | not brought over |
| name too long | A part of the path is longer than 255 bytes, or the whole path is longer than 1024 characters | not brought over |
| excluded by your rules on this device | It matches a **Do not sync** rule | not brought over |
| larger than the size limit on this device | Raise **Largest file to sync (MB)** and import again | not brought over |
| the name is taken here by a folder or a file Obsidian does not list; the old version was not compared or copied | Rename the folder or file in the way, then import again | not brought over |

Synx keeps the summary and the details. An import is complete only when no file failed or was not brought over, and it was not interrupted. Then Synx deletes the old sign-in from this device and the button becomes **Import again**. Until then, the old sign-in is kept for the next try, and the panel keeps saying "Some files from Google Drive Sync are not in Synx yet".

When the import is complete, or you select **Not needed**, Synx also removes the old sign-in from the old plugin's own settings file, as soon as that plugin is disabled, so it does not stay in the vault as plain text. The old plugin then needs a new sign-in if you turn it on again.

If you disable or reload Synx while the import runs, it stops and says "Synx was turned off or reloaded during the import. Run it again to finish." Run it again: files that were already imported are recognized.

> **Checkpoint**
>
> - [ ] The summary ends with "Synx uploads the new files with the next sync. Check the added files in the list below."
> - [ ] **Details** lists no failed files and no files that were not brought over.
> - [ ] You have looked at the conflict copies and the added files from the import.

### 5.8 Create the Synx folder

Create the folder as in [1.3](#13-choose-the-folder-name) and [1.4](#14-create-the-folder-and-run-the-first-sync). The first sync uploads the whole vault, including the imported files.

You can also create the folder before you import. The order of 5.6 and 5.8 does not matter.

> **Checkpoint**
>
> - [ ] The indicator shows **Synced**.
> - [ ] On Google Drive, **My Drive → Synx → *vault name*** contains your files.

### 5.9 Move the other devices

On each other device:

1. Install Synx, keeping the old plugin installed for now.
2. Check that the folder name matches the first device's, as in [2.2](#22-connect-to-the-same-folder). Synx looks for `Synx/<folder name>`; with another name, the move would create a second folder.
3. In the **Move to Synx** window, select **Move to Synx** and sign in with the same Google account as on the first device.
4. When the window says the folder already exists, select **Sync with this folder**. The move skips the import here, because the first device already brought the files over.

By hand instead: disable the old plugin, sign in, check the folder name, and when the panel asks **Sync with the existing folder?**, select **Sync with this folder**. Then select **Not needed** next to "Files from Google Drive Sync are not in Synx yet" in the panel. Importing again is safe, but not needed.

The first sync on each device is a safe first sync ([2.3](#23-what-the-first-sync-does)). Files are linked by their content, and different versions are kept twice.

> **Checkpoint**
>
> - [ ] Every device shows **Synced**.
> - [ ] No device has Google Drive Sync enabled.

### 5.10 Clean up

Clean up only after all devices use Synx.

With **Also remove the old plugin's traces** on, the move already did steps 1 and 2 on each device it ran on, and its last screen offered step 3.

Both clean-up buttons below cannot be selected while Google Drive Sync is enabled on the device: it still uses its files, and it would add the properties back.

1. **Remove the old plugin's files, on each device.** In **Settings → Synx → Moving from Google Drive Sync**, under **Remove old plugin files**, select **Clean up**.
   - The section shows "Moved N items to the trash." or "Nothing to clean up."
   - The removed files are `pendingSync-gdrive-plugin`, `error-log-gdrive-plugin.md`, `verbose-log-gdrive-plugin.md` and `.attachment-tracking-obsidian-gdrive-sync/`.
   - Synx never syncs these files, so each device has its own copies to remove. The visible files go where Obsidian's **Deleted files** setting says. The hidden folder goes to the system trash, or to the vault's `.trash` folder where there is none.
2. **Remove the `lastSync` properties, on one device.** Under **Remove lastSync properties**, select **Remove** and confirm.
   - Only the `lastSync` line is removed. If it was the only property, the empty properties block is removed too.
   - Notes that are open in a tab are skipped: "Skipped N open notes; close them and run this again."
   - The changed notes then sync to your other devices.
   - Apart from bringing in versions from your other devices, this is the only time Synx changes the content of your notes, and only because you asked.
3. **Uninstall Google Drive Sync on each device,** in **Settings → Community plugins**.
4. **Optional: delete the old folder on Google Drive.** Delete `obsidian/<vault name>` only after an import is complete: its summary ends with "Synx uploads the new files with the next sync. Check the added files in the list below.", and no file failed or was not brought over. If other vaults still use the old plugin, delete only this vault's folder. Google keeps deleted items in the Drive trash for 30 days.
5. **Optional: remove the old plugin's access to your Google account** at [myaccount.google.com/permissions](https://myaccount.google.com/permissions), once no vault uses it.

> **Warning**
> Remove the `lastSync` properties only after no device runs the old plugin. Otherwise, the old plugin adds them back.

<details>
<summary>Why can Synx not just keep using the old folder?</summary>

Synx asks Google only for the `drive.file` permission: access to the files that Synx itself created, and nothing else in your Drive. Google ties this permission to the app. To Synx, the old plugin's files are files of another app, so Google does not show them to Synx. The import reads them once, through the old plugin's own sign-in, and copies them into your vault. From there, Synx uploads them as its own files.

</details>

## 6. Recover files

Synx never deletes anything permanently, and when two versions differ, it never throws one away. This table shows where to look:

| What happened | Where the file is | How to get it back |
|---|---|---|
| You deleted a file on this device | On this device: where Obsidian's **Settings → Files and links → Deleted files** sends it. On Google Drive and other devices: in the trash, see below | [6.1](#61-restore-from-the-google-drive-trash) or [6.2](#62-restore-from-a-devices-trash) |
| Synx removed a file here because it was deleted on another device | The system trash. Where there is none, the vault's `.trash` folder | [6.2](#62-restore-from-a-devices-trash) |
| Synx removed the Google Drive copy because you deleted the file | The Google Drive trash, for 30 days | [6.1](#61-restore-from-the-google-drive-trash) |
| A file changed on both sides | Both versions are in the vault; one is a conflict copy | [3.3](#33-conflicts) |
| This device's upload replaced another device's version at the same moment | Synx recovered the other version from Google Drive's version history; it is in the vault as a conflict copy | [3.3](#33-conflicts) |
| A change from another device replaced an older version | The file's version history on Google Drive | [6.3](#63-get-an-older-version-back) |
| Deletions are on hold | Nothing is deleted yet | [6.4](#64-undo-held-deletions) |

### 6.1 Restore from the Google Drive trash

This works on every platform and brings the file back on all devices.

1. Open [drive.google.com](https://drive.google.com) and go to **Trash**.
2. Find the file. Its name is its path in the vault, such as `Daily/2026-03-14.md`. Search helps.
3. Right-click it and select **Restore**.

With the next sync, Synx downloads the restored file on every device. If a file with that name exists on a device again, the two are compared like in a first sync: identical files are linked, and different ones are kept twice.

> **Try it**
> Restore `Synx test.md` from the Google Drive trash. Within about 30 seconds, it is back on both devices.

### 6.2 Restore from a device's trash

- **System trash** (Recycle Bin on Windows, Trash on macOS and Linux): restore the file there. It returns to its place in the vault.
- **The vault's `.trash` folder:** Obsidian does not show this hidden folder. Move the file back into the vault with your file manager.

Synx never syncs `.trash`. Once the file is back in the vault, the next sync uploads it as a new file and it reaches all devices.

### 6.3 Get an older version back

Synx updates a file on Google Drive in place, so Google Drive keeps the earlier versions in the file's history. Google's own rules decide how long: usually 30 days or 100 versions. See Google's help for the current rules.

1. On [drive.google.com](https://drive.google.com), open the Synx folder and find the file.
2. Right-click it and open **Manage versions**. In newer layouts, this is under **File information**.
3. Download the version you need, and copy its content into the note in Obsidian.

Obsidian's core **File recovery** plugin keeps local snapshots of notes, which can also help for notes you edited on this device.

### 6.4 Undo held deletions

Open the review (see [3.5](#35-deletions-and-the-review-prompt)) and select **Restore files**. Every listed file comes back from the side that still has it.

### 6.5 If the folder on Google Drive was deleted

The indicator shows **Setup needed**. The panel says `The folder "Synx/<name>" on Google Drive was deleted or moved to the trash`. Nothing in your vault is deleted. You have two options:

- **Restore the folder** from the Google Drive trash, then select **Sync now**. Synx finds it again. It also checks on its own every few minutes.
- **Start over:** on one device, select **Create and upload this vault**. Synx creates a new folder with the same name and uploads this vault. The other devices find the new folder by name and switch to it with a safe first sync.

### 6.6 Reset sync state

**Settings → Synx → Advanced → Reset sync state** makes this device forget what was synced. Select **Reset** and confirm. The next sync compares this device with Google Drive from scratch, as a safe first sync:

- equal files are linked;
- different files are kept twice;
- nothing is deleted.

The setting then says "Done. The next sync compares both sides from scratch." Synx links the vault again to the folder it synced with before, without asking whether to sync with it.

Use it as a last resort, when sync looks stuck and the panel offers no other action. Expect some conflict copies.

## 7. Troubleshooting

Start with these three steps:

1. **Open the panel.** Every problem that Synx knows about is listed under **Needs your attention** or **Not synced right now**, with the action next to it.
2. **Select Sync now.** It skips any waiting time.
3. **If the problem stays,** copy the debug log and report it (see [7.7](#77-reporting-a-problem)).

Each entry below shows the message Synx displays, then the cause and the fix.

### 7.1 The indicator and the panel header

#### Not signed in

- **Cause:** this device has no Google sign-in: you signed out, or used **Disconnect** here. This also happens after you copy a vault to another computer, because the sign-in is stored on the device, outside the vault. On a device that could not store the sign-in, it lasts only until Obsidian closes; the **Account** section says so.
- **Fix:** sign in as in [1.2](#12-sign-in-with-a-code). On a copied vault, the first sync is then a safe first sync.

#### Not synced yet: "Checking the folder on Google Drive…"

- **Cause:** this device links to an existing folder for the first time, and the vault already has files. Google Drive could not tell yet whether the folder holds files.
- **Fix:** none needed. After about 20 seconds, Synx links an empty folder, or asks about one that holds files (see the next entry).

#### Setup needed: "Sync with the existing folder?"

The panel and **Settings → Synx → Google Drive folder** show `Synx/<name> already exists on Google Drive (created <date>). Sync this vault with it? Files on both sides are kept; same-named files that differ are saved as conflict copies.`

- **Cause:** this is the first link of this vault, the vault has files, and a folder with this name already exists on Google Drive and holds files, or Google Drive cannot tell yet. Another vault may use the same folder name, so Synx does not merge the two on its own. Nothing is synced until you decide.
- **Fix:** if this is the folder your other devices sync with, select **Sync with this folder**. In settings, Synx confirms with "Agreed. The next sync links this vault to the folder." Otherwise, select **Use a different name** and enter the right folder name ([2.2](#22-connect-to-the-same-folder)).

#### Setup needed: `No vault named "<name>" on Google Drive`

- **Cause on the first device:** the folder does not exist yet.
- **Cause on another device:** the folder name does not match, including upper and lower case. Other possible causes:
  - you signed in with a different Google account;
  - the folder was created by hand on Google Drive, which Synx cannot see.
- **Fix on the first device:** select **Create and upload this vault** ([1.4](#14-create-the-folder-and-run-the-first-sync)).
- **Fix on another device:** compare the account in the panel header on both devices, then set **Folder name** ([2.2](#22-connect-to-the-same-folder)).

#### Setup needed: `The folder "Synx/<name>" on Google Drive was deleted or moved to the trash`

- **Cause:** the vault folder was deleted on Google Drive.
- **Fix:** see [6.5](#65-if-the-folder-on-google-drive-was-deleted).

#### Sign-in needed: "Sign-in expired or was revoked. Sign in again."

- **Cause:** Google no longer accepts this device's sign-in. For example:
  - you removed Synx's access in your Google account;
  - you selected **Disconnect Synx from your Google account** on another device, which ends the sign-in on every device. (**Sign out** on another device does not affect this one.)

  Synx stops syncing, apart from an occasional check, and deletes nothing.
- **Fix:** select **Sign in again**, in the panel or in **Settings → Synx → Account**, and sign in with the new code. You do not need to sign out first.

  If you use the same Google account, Synx continues where it stopped.

#### Sign-in needed: "Google Drive access was not granted. Sign in again and allow access to Drive files."

- **Cause:** on Google's consent page, Drive access was not allowed.
- **Fix:** select **Sign in again**. On Google's page, allow the Drive access.

#### Offline, or "Offline – will retry"

- **Cause:** Google could not be reached, or a request took too long.
- **Fix:** usually none. Synx retries on its own, and right away when the connection returns or when you come back to Obsidian.
  - If you are online but still see **Offline**, check that a firewall, proxy, or content filter allows `www.googleapis.com` and `oauth2.googleapis.com`. These are the only hosts Synx contacts for syncing. (The import from Google Drive Sync also contacts the old plugin's sign-in server.)
  - With **Sync automatically** off, the indicator shows **Offline**. Synx retries on its own only once, when the connection comes back.

#### Sync error: "Google Drive storage is full"

- **Cause:** your Google storage quota is used up.
- **Effect:** uploads stop, but downloads and deletions continue. Synx checks again every minute, or at your check interval if it is longer.
- **Fix:** free up space in your Google account, or buy more storage.

> **Warning**
> Google counts files in the Drive trash toward your storage. Emptying the trash frees space, but it also removes the copies Synx put there for recovery.

#### Sync error: "Google Drive asked to slow down – waiting"

- **Cause:** Google's rate limit.
- **Fix:** none needed. Synx waits at least as long as Google asks, then continues.

#### Sync error: any other message

- **Cause:** a failure on Google's side, or an unexpected response, for example a message that contains `HTTP 500`.
- **Fix:** Synx retries with pauses that grow from 10 seconds to 10 minutes. After a failure on Google's side, an edit you make is still tried about 10 seconds after the failure, without waiting for the longer pause. Select **Sync now** to try at once. If the error does not go away, report it ([7.7](#77-reporting-a-problem)).
  - If the same file causes such a failure in two syncs in a row while everything else works, Synx counts it as that file's problem: the file is retried on its own schedule, listed in the panel, and the rest of the vault syncs.

#### Sync error: "This Synx build cannot sign in to Google (OAuth client problem). Update Synx or report it."

- **Cause:** the Google sign-in built into this version of Synx is missing, or Google refuses it. Nothing you can change in the settings fixes it. The indicator shows a dot, and the panel lists the message under **Needs your attention**; **Settings → Synx → Account** shows it under "Google sign-in does not work in this build".
- **Fix:** update Synx. If you already have the latest version, select **Copy debug log** next to the message and report it ([7.7](#77-reporting-a-problem)). Synx tries again every 5 minutes.

#### Not syncing: "The old Google Drive Sync plugin is enabled. ..."

- **Cause:** Google Drive Sync is still enabled in this vault.
- **Fix:** select **Move to Synx** to move over in one step ([5.3](#53-move-in-one-step)), or select **Open community plugins** and turn it off, or uninstall it. Sync starts on its own within a few seconds ([5.4](#54-disable-the-old-plugin)).

#### Not syncing: "Sync could not start: ..."

- **Cause:** an error during startup.
- **Fix:** select **Try again** in the panel. If the error comes back, select **Copy debug log** and report it.

If Synx fails even earlier, the indicator shows **Not syncing** and its tooltip says `Synx could not start: <reason>. Reload it in Community plugins.` Disable and enable Synx in **Settings → Community plugins**, and report the problem if it stays.

#### Not syncing: "Synx could not read its settings file ..."

The full message reads `Synx could not read its settings file (data.json: <reason>). A copy of it was saved as data.corrupt-<date and time>.json. Sync waits, so that nothing is synced with default settings. Fix the file and reload it, or reset the settings.`

- **Cause:** Synx's settings file, `.obsidian/plugins/synx/data.json`, exists but cannot be read, for example because it was cut off or edited by hand. Synx never writes over it, and where it can, it keeps a copy next to it, `data.corrupt-<date and time>.json`. Sync waits, because syncing with the default settings would ignore your exclusion rules and upload what they kept out.
- **If the file breaks while Synx is running,** sync goes on with the settings in use, and the message ends with "Sync goes on with the settings in use, but changes to the settings cannot be saved until the file is fixed." The panel lists "Synx's settings file could not be read" under **Needs your attention**, and the indicator shows a dot. A setting you change then is not saved: it says `Not saved: The settings file could not be read, so nothing is saved over it. Fix it and reload it, or reset the settings (Settings → Synx).`
- **Fix:** select **Open settings**. Under **Configuration file**:
  - fix the file (or put back a copy from your backup), then select **Reload settings file**; or
  - select **Reset settings** and confirm. This replaces the file with the default settings: your exclusion rules, the folder name and every other setting in it are gone, and sync runs right away with the default settings and no exclusion rules. If some files must not be uploaded, copy the rules from the broken file into a fixed one and reload it instead. The copy of the broken file stays.

#### Paused: "Sync paused (last attempt failed: ...)"

- **Cause:** you selected **Sync now** while sync was paused, and that sync failed.
- **Fix:** read the message. Select **Resume** when you are ready.

#### Synced, with "Synced, N files not synced"

- **Cause:** the last sync finished, but some files are not synced yet: they failed, or wait for something. The indicator shows the warning colour.
- **Fix:** open **Not synced right now** and **Needs your attention** in the panel ([7.3](#73-items-under-needs-your-attention), [7.4](#74-items-under-not-synced-right-now)).

#### "Sync interrupted"

- **Cause:** a sync was stopped before its end, so that something else could run, for example **Reset sync state**, the import, or a change of the folder.
- **Fix:** none needed. The next sync finishes the work, and this is not counted as a failure.

#### Changing Folder name asks "Sync with "<name>" instead?"

- **Cause:** this device is already linked to a folder, and you entered a different name.
- **Effect:** if you confirm, this device forgets its earlier syncs and merges into the new folder: files that differ are kept twice, and nothing is deleted. Other devices keep the old folder until you change the name there too.
- **Fix:** select **Cancel** if you did not mean to switch.

### 7.2 Signing in

These messages appear in **Settings → Synx → Account**.

| Message | Cause | Fix |
|---|---|---|
| "Could not reach Google. Check your connection and try again." | No connection to Google | Check the connection and select **Sign in with Google** again |
| "The code expired before it was confirmed. Start again." | The code was not entered in time. The settings show when it expires | Start again and enter the new code sooner |
| "The code was already used or expired. Start sign-in again." | Google no longer accepts the code: it was used already, or it has expired | Start again with a new code |
| "Access to Google Drive was not allowed." | You denied access on Google's page | Start again and allow access |
| "Sign-in did not include access to Google Drive. Start again and allow it." | Drive access was left out on Google's page | Start again and allow the Drive access |
| "This build's Google sign-in is not set up correctly. Please report this." | A problem with this build of Synx | Report it ([7.7](#77-reporting-a-problem)) |
| "This build of Synx has no Google sign-in configured. ..." | A build made without a Google client, for example your own build | Install an official release |
| "The sign-in is kept in Obsidian's storage on this device, outside the vault. Obsidian 1.11.4 or later keeps it in its secure storage instead." | Obsidian is older than 1.11.4, which has no secure storage | Nothing; the sign-in is never in the vault. Update Obsidian to use its secure storage |
| "This device could not store the sign-in, so it lasts until Obsidian closes. ..." | No storage on this device accepted the sign-in | Sign in again after each start, or update Obsidian |
| "Google did not confirm that Synx's access was withdrawn. Try again, or remove Synx at myaccount.google.com/permissions." | **Disconnect** could not reach Google, or Google refused. The sign-in on this device is kept | Try again, or remove the access on that page |

### 7.3 Items under "Needs your attention"

#### "N deletions are on hold"

- **Cause:** a large number of deletions, or one side looked incomplete ([3.5](#35-deletions-and-the-review-prompt)).
- **Fix:** select **Review**, then choose **Delete N files**, **Restore files**, or **Decide later**.

#### "N conflicts resolved by keeping both versions"

- **Cause:** files changed on both sides. The version from Google Drive stayed in place; this device's version was saved next to it.
- **Fix:** open each copy, merge what you need, delete the copy, and dismiss the entry ([3.3](#33-conflicts)).

#### "N versions from another device recovered"

- **Cause:** another device changed these files at the same time, and this device's upload replaced its version on Google Drive. Synx got the other device's version back from Google Drive's version history and saved it next to this device's version.
- **Fix:** the copy holds the other device's edits: compare the two before you delete it. Merge what you need, then delete the copy and dismiss the entry ([3.3](#33-conflicts)).

#### "Sync with the existing folder?"

- **Cause:** Synx asks before the first link of this vault to an existing folder that holds files.
- **Fix:** select **Sync with this folder** or **Use a different name** ([7.1](#71-the-indicator-and-the-panel-header)).

#### "Synx's settings file could not be read"

- **Cause:** the settings file broke while Synx was running. Sync goes on with the settings in use, but no change to them can be saved.
- **Fix:** select **Open settings**, then reload the fixed file or reset the settings ([7.1](#71-the-indicator-and-the-panel-header)).

#### "Files from Google Drive Sync are not in Synx yet"

- **Cause:** Synx took over the old plugin's sign-in, but has not imported its files. After an import that left files behind, the entry reads "Some files from Google Drive Sync are not in Synx yet".
- **Fix:** on one device, select **Move to Synx** ([5.3](#53-move-in-one-step)), or **Open settings** and import the files ([5.6](#56-import-the-old-files)). On the other devices, select **Not needed**, or move them with **Move to Synx**: it skips the import when it joins the first device's folder.

#### "Paused: keeps changing after every download"

The detail reads "Another plugin or app keeps changing this file after each download".

- **Cause:** something rewrites the file every time Synx downloads it. For example, a formatter, linter, or template plugin, or an app outside Obsidian. After three such rounds within an hour, Synx stops syncing this file for an hour, so the two do not fight forever.
- **Fix:** turn off that behaviour for synced files, or exclude the file. Then select **Retry now**.

#### "Failing: ..."

A file that has failed three times is listed here, with the time of the next try. Common messages:

| Message | Cause | Fix |
|---|---|---|
| `"<path>" is a folder on this device, so the file with this name cannot be placed here` | A folder has the same name as a file from Google Drive | Rename or move the folder, then select **Retry now** |
| `Upload of <path> was corrupted in transit` or `Downloaded content of <path> does not match its checksum` | The data changed on the way. Synx discards the result and leaves the file unchanged | Usually fixes itself. If it keeps happening, check for a proxy or security software that alters traffic |
| `Moving the deleted file to the Google Drive trash failed: <message>` | You deleted this file and another file took its name, and moving the old one to the Google Drive trash keeps failing | Nothing, or **Retry now**. After five failed attempts in a row, Synx gives up: the deleted file stays on Google Drive |
| `No free name for a conflict copy of <path>` | Too many conflict copies of this file exist | Resolve and delete the old copies |
| Any other message | A problem with this file only. The rest of the vault keeps syncing | Fix the cause if the message names one, for example a file locked by another app. Then select **Retry now**, or report it |

### 7.4 Items under "Not synced right now"

| Message | Cause | Fix |
|---|---|---|
| `Not synced: the name cannot be used on this device (<reason>)` | A file from Google Drive has a name this device cannot use. See the reason codes below | Rename the file on a device where it works |
| `Not synced: "<other path>" differs only in letter case` | Two names differ only in case, such as `Plan.md` and `plan.md`. Windows and macOS cannot keep both | Rename one of them |
| `Not synced: the Google Drive item is not a regular file` | A Google Docs file or a shortcut | Move it out of the vault folder on Google Drive, or ignore it |
| `Waiting to be renamed to "<name>", which is taken` | A rename cannot finish because the name is in use | Rename or move the file in the way |
| `Larger than the size limit in settings` | The file is larger than **Largest file to sync (MB)** | Raise the limit, up to 1024 MB, or exclude the file |
| `Retrying in <time>: Waiting for an earlier request to Google Drive to finish` | A transfer that timed out, or that a pause or a stop gave up on, may still arrive at Google. Synx leaves the file alone until it has ended: at most 15 minutes, or for a large file its time limit plus 5 minutes | Nothing. It clears on its own |
| `Retrying in <time>: <message>` | A file failed once or twice and will be retried | Nothing, unless it moves to **Needs your attention** |

The reason codes in the first message are:

| Code | Meaning |
|---|---|
| `invalid-chars` | Control characters. On Windows also `<>:"\|?*`, a trailing dot or space, or a reserved name such as `CON` or `NUL` |
| `too-long` | A part of the path is longer than 255 bytes, or the whole path is longer than 1024 characters |
| `hidden` | The name or a folder in its path starts with `.` |
| `traversal`, `absolute`, `empty` | The name could escape the vault, or is empty |
| `config-dir` | The path points into Obsidian's configuration folder |

### 7.5 Importing from Google Drive Sync

| Message | Cause | Fix |
|---|---|---|
| "Paste the old sign-in token first." | Synx has no old sign-in on this device | Select **Open old sign-in page**, sign in, and paste the token |
| "Disable Google Drive Sync first (Settings → Community plugins), then import. While it is on, it moves the copies the import makes to the trash." | The old plugin is enabled | Disable it, then import |
| `The old sign-in no longer works. Get a new token from the old plugin's sign-in page (<host>) and paste it.` | The old plugin's sign-in server refused the old sign-in: it expired or was revoked. Synx deleted it | Get a new token and paste it |
| `Google Drive did not let the old sign-in read files. Get a new token from the old plugin's sign-in page (<host>), allow access to Google Drive there, and paste it.` | The old sign-in has no access to Google Drive files. Synx keeps it | Get a new token, allowing Drive access, and paste it into the field "Another old sign-in token (optional)". Leave the field empty to try the stored one again |
| `Google Drive did not accept the old sign-in. Try again later, or get a new token from the old plugin's sign-in page (<host>) and paste it.` | Google Drive refused the old sign-in. Synx keeps it, since it may work again | Try again later, or paste a new token into "Another old sign-in token (optional)" |
| `Could not reach Google Drive or the old sign-in server (<host>). Try again later.` | A network problem, or the old server is down or busy | Try again later. The parts already imported stay |
| `The old plugin was set up with the token server address "<address>", which is not a web address. Synx does not send the old sign-in anywhere else.` | The old plugin was set up with a server address Synx cannot use. Synx never falls back to another server, so the import cannot run here | Import on a device where it can run, or select **Not needed** |
| `No folder "<vault>" from the old plugin was found in that Google account. Was the old plugin signed in with another account, or was the vault renamed?` | The old sign-in belongs to another Google account, or the vault was renamed after the old plugin last synced | Get a token while signed in with the account the old plugin used. If the vault was renamed, rename the folder `obsidian/<old name>` on Google Drive to the vault's current name, then import again |
| "Synx was turned off or reloaded during the import. Run it again to finish." | Synx was disabled or reloaded while the import ran | Run it again |
| "Import failed: ..." | Another error | Select **Import files** again. If it repeats, report it |
| Summary ends with "It stopped before the end: run it again to finish." or "Some files are not here yet (see the list). ..." | The import was interrupted, or some files failed or were not brought over | Fix what the details say, then select **Import files** again. Imported files are recognized and not copied twice ([5.7](#57-read-the-result)) |

### 7.6 "It did not sync"

#### A change from another device does not arrive

Check these, in order:

1. **Both devices show Synced.** The device that made the change must have uploaded it. On mobile, Obsidian must be open.
2. **Same account:** the panel header on both devices shows the same Google account.
3. **Same folder:** **Settings → Synx → Google Drive folder** shows the same `Linked to "Synx/<name>"` on both devices.
4. **Not paused,** and **Sync automatically** is on. Otherwise, select **Sync now**.
5. **Not excluded:** the file does not match a **Do not sync** rule on the receiving device, and it is not larger than the size limit there.
6. **Not open in an editor:** a note you are typing in waits until you pause for about 10 seconds. A canvas or other non-Markdown file waits while it is in the tab in front or in the focused view, and for about 10 seconds after you leave it.
7. **Not waiting for an earlier transfer:** a file whose transfer was given up on (after a timeout, a pause, or a stop) is left alone until that transfer has ended ([7.4](#74-items-under-not-synced-right-now)).

#### A file I deleted is still on my other device

- **Waiting for confirmation:** a device that just started waits about 20-30 seconds before it applies other devices' deletions, also with **Sync automatically** off. A file deleted outside Obsidian counts as deleted after at least a minute.
- **Held for review:** the deletion may be on hold. Check the panel on both devices.
- **Edited there:** if the file was edited on the other device, the edit wins and the file is uploaded again.

#### A file I deleted came back

- It was edited on another device after the last sync. Edits win over deletions.
- Or a device that still had the file ran a safe first sync, for example as a new device, after **Reset sync state**, or after a folder switch, and uploaded its copy again ([2.3](#23-what-the-first-sync-does)).
- Or someone selected **Restore files** in the deletion review.
- Or another device changed or renamed the file at the moment Synx moved it to the Google Drive trash. Synx then takes it back out of the trash: the change wins.

#### Many conflict copies appeared at once

- **Cause:** a safe first sync on a vault that already had different versions of the same files. For example: a second device, a folder switch, **Reset sync state**, or the import.
- **Fix:** expected. Go through the copies as in [3.3](#33-conflicts). Next time, start a new device with an empty vault.

#### A large file never finishes uploading or downloading

- **Cause:** Synx sends a file in one piece and cannot resume an interrupted transfer. Each transfer gets a time limit based on the file's size, which grows after a timeout but never exceeds 3 hours ([3.7](#37-what-synx-does-not-sync)).
- **Fix:** use a faster connection for that file, or lower **Largest file to sync (MB)** or exclude the file on the slow device.

#### A file I added on drive.google.com does not appear in Obsidian

- **Cause:** Synx can only see files it created (see [Where your files live](#where-your-files-live-on-google-drive)).
- **Fix:** add the file to the vault in Obsidian instead.

#### My plugins, themes, or settings are not synced

- **Cause:** by design, Synx never syncs Obsidian's configuration folder or hidden files.

#### An empty folder is not synced

- **Cause:** by design. A folder appears on other devices as soon as it contains a file.

#### The first sync takes long

- **Cause:** on a first sync, Synx computes a checksum of every file and transfers what is missing. The indicator shows the progress, for example **Syncing 120/800**. Later syncs only handle changes.

### 7.7 Reporting a problem

1. Optional: turn on **Settings → Synx → Advanced → Debug logging** to also see the detailed steps in the developer console. The copied log does not depend on it: Synx always keeps the last 1,000 log entries in memory, with every detail, and the last 250 warnings and errors on top of them.
2. Reproduce the problem.
3. Select **Copy debug log**: in the panel, in **Settings → Synx → Advanced → Debug log**, or with the command **Copy debug log (file names hidden)**.
4. Open an issue at [github.com/rascvet/obsidian-synx/issues](https://github.com/rascvet/obsidian-synx/issues). Describe what you did, what you expected, and what happened, and paste the log.

The log starts with the Synx and Obsidian versions, the platform, the current state, and a summary of your settings. Synx removes sign-in tokens from the log. **Copy debug log** also replaces file and folder names, including the vault and folder name, with short codes, so you can paste the log into a public issue as it is. The same name gets the same code throughout one log, and file extensions are kept, so the log stays readable. Very short names (one or two characters) are left as they are.

To look into a problem yourself, **Copy with file names** in **Settings → Synx → Advanced → Debug log**, or the command **Copy debug log with file names**, copies the log as it is. Check that copy before you share it.

For a security problem, do not open a public issue. Use GitHub's private vulnerability reporting in the repository's **Security** tab.

## 8. Sign out and remove Synx

### 8.1 Sign out

1. Go to **Settings → Synx → Account** and select **Sign out**.
2. Confirm. The dialog, **Sign out on this device?**, says: "Sync stops on this device. Your other devices stay signed in and keep syncing. Your files stay where they are, here and on Google Drive."

Synx then deletes its sign-in from this device, at once, also while a sync is running: that sync stops. Nothing is withdrawn at Google, so your other devices keep syncing.

The indicator shows **Not signed in**. Nothing in your vault or on Google Drive is deleted. If you sign in again with the same account, Synx continues where it stopped. With a different account, it runs a safe first sync.

To stop syncing only for a while, use **Pause** instead ([3.6](#36-pausing-and-syncing-by-hand)).

**Disconnect Synx from your Google account.** To withdraw Synx's access for every device, select **Disconnect** under **Disconnect Synx from your Google account**, in the same section, and confirm. Google then withdraws Synx's access to your Google Drive, and every device that syncs with this account stops syncing until it signs in again, not only this one. This device is signed out too. Your files stay where they are, on every device and on Google Drive. If Google does not confirm the withdrawal (for example, without a connection), Synx keeps the sign-in and says "Google did not confirm that Synx's access was withdrawn. Try again, or remove Synx at myaccount.google.com/permissions." You can also remove the access yourself at [myaccount.google.com/permissions](https://myaccount.google.com/permissions).

> **Note**
> After a disconnect, your other devices show **Sign-in needed**. To use Synx there again, select **Sign in again** ([7.1](#71-the-indicator-and-the-panel-header)).

> **Checkpoint**
>
> - [ ] The indicator shows **Not signed in**.

### 8.2 Remove Synx from a device

1. Sign out as in 8.1, so the sign-in does not stay behind on the device.
2. In **Settings → Community plugins**, disable **Synx** and uninstall it. Obsidian deletes the folder `.obsidian/plugins/synx/`, along with:
   - Synx's settings, `data.json`, and any `data.corrupt-*.json` copies of a settings file that could not be read;
   - its record of what was synced, `sync-state.a.json` and `sync-state.b.json`;
   - its record of requests in flight, `sync-state.flight.a.json` and `sync-state.flight.b.json`.
3. If you installed Synx with BRAT, also remove `rascvet/obsidian-synx` from BRAT's list of beta plugins, so BRAT stops updating it.

Your notes stay in the vault. Synx does not delete or change them when it is removed.

Two small items can stay outside the vault:

- a random device ID in Obsidian's local app storage;
- an empty `synx-…` entry in Obsidian's secure storage, emptied when you signed out (where Obsidian allows it, Synx removes the entry instead).

Neither contains your notes.

> **Checkpoint**
>
> - [ ] Synx is no longer listed in **Settings → Community plugins**.
> - [ ] The Synx ribbon icon and status bar item are gone.
> - [ ] Your notes are still in the vault.

### 8.3 Stop using Synx everywhere

1. Remove Synx from every device as in 8.2. On the last device, you can use **Disconnect Synx from your Google account** ([8.1](#81-sign-out)) instead of **Sign out**: it also withdraws Synx's access at Google.
2. **Optional:** on [drive.google.com](https://drive.google.com), delete the folder **Synx → *folder name***, or the whole `Synx` folder if no other vault uses it. It goes to the Google Drive trash first.
3. **Optional:** check [myaccount.google.com/permissions](https://myaccount.google.com/permissions), and remove Synx's access if it is still listed. **Sign out** alone does not remove it.

> **Warning**
> Delete the folder on Google Drive only after Synx is removed from every device. A device that still syncs with it reports that the folder was deleted, and offers to create a new one.

### 8.4 Installing again later

Install and sign in as in parts 1 and 2. If the folder still exists on Google Drive, Synx finds it by name. The first sync on each device is a safe first sync: equal files are linked, different ones are kept twice, and nothing is deleted.

## Summary and next steps

You have learned how to:

- set up Synx on a first device and connect more devices to the same folder;
- read the indicator and use the panel, which replaces pop-up notifications;
- handle conflicts, renames, deletions, and pauses;
- exclude files;
- move from Google Drive Sync 0.9 with a single import that never overwrites or deletes;
- recover files from the trash, the Drive version history, and held deletions;
- solve problems based on their message;
- sign out and remove Synx.

Key ideas to remember:

- **Synx compares three versions**: this device, Google Drive, and the last synced state. Only real changes travel.
- **Nothing is lost silently.** Conflicts keep both versions, a version replaced by a simultaneous upload is recovered from Google Drive's history, deletions go to a trash, and large or suspicious deletions wait for you.
- **The panel is the place to look.** Everything that needs you stays there until it is solved.

**Next steps**

- [README](../README.md): overview, privacy, and known limitations.
- [Reference](REFERENCE.md): every setting, command, and message.
- [Architecture](ARCHITECTURE.md): how the sync engine makes its decisions.
- [CHANGELOG](../CHANGELOG.md): what changed in each version.
- [Issues](https://github.com/rascvet/obsidian-synx/issues): report a bug or ask a question.
