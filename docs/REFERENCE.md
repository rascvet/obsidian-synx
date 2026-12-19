# Synx reference

This is the complete user reference for **Synx 0.1.0**. It covers every setting, command, status, panel item, rule, generated file name and message, and it was checked against the source code of that version. For installation and first steps, see the [README](../README.md).

> **Pre-release software.** Synx 0.x has extensive automated tests but has not yet seen broad real-world use. Keep a backup of your vault.

**Conventions**

- Names in **bold** appear in the Obsidian interface exactly as written.
- In messages, `<path>`, `<name>`, `<N>` and similar are placeholders.
- "Drive" means Google Drive. "This device" means the Obsidian installation you are using.
- A **tracked file** is a file Synx has synced before. Synx keeps a record of its last synced state (see [Sync state](#sync-state)).
- A **sync** is one run of Synx: read both sides, decide, act. Only one runs at a time.

## Contents

- [Quick reference](#quick-reference)
- [Settings](#settings)
- [Commands](#commands)
- [Status indicator](#status-indicator)
- [Sync panel](#sync-panel)
- [Move to Synx window](#move-to-synx-window)
- [When Synx syncs](#when-synx-syncs)
- [How changes are decided](#how-changes-are-decided)
- [Exclusion rules](#exclusion-rules)
- [Conflict copies and other generated names](#conflict-copies-and-other-generated-names)
- [What is stored where](#what-is-stored-where)
- [Limits](#limits)
- [Messages and remedies](#messages-and-remedies)
- [Privacy](#privacy)
- [Glossary](#glossary)

## Quick reference

| To do this | Use |
|---|---|
| Sync right away | Command **Sync now**, or **Sync now** in the Sync panel |
| Stop syncing for a while | Command **Pause or resume sync**, or **Pause** in the Sync panel |
| See what Synx is doing | Select the Synx icon in the ribbon (its symbol changes with the state) or the Synx item in the status bar |
| Keep files out of sync | Settings → Synx → **Do not sync** |
| Decide on deletions that are on hold | **Review** in the Sync panel, or command **Review held deletions** |
| Find conflict copies | Sync panel → **Needs your attention** |
| Report a problem | **Copy debug log** (panel, settings or command); file and folder names are replaced by short codes |
| Use another folder in Google Drive | Settings → Synx → **Folder name** |
| Stop syncing on this device only | Settings → Synx → **Sign out** |
| Withdraw Synx's access for every device | Settings → Synx → **Disconnect Synx from your Google account** |
| Start comparing from scratch, deleting nothing | Settings → Synx → **Reset sync state** |
| Move a vault from Google Drive Sync 0.9 in one step | The [Move to Synx window](#move-to-synx-window): it opens on its own; also **Move to Synx** in the Sync panel or in settings, or command **Move from Google Drive Sync** |
| Bring over files from Google Drive Sync 0.9 by hand | Settings → Synx → **Moving from Google Drive Sync** → **Import files** |

## Settings

Open Settings and select **Synx** under Community plugins. The tab has five sections, in this order:

1. **Account**
2. **Google Drive folder**
3. **Sync**
4. **Advanced**
5. **Moving from Google Drive Sync**

While an import from Google Drive Sync is pending, **Moving from Google Drive Sync** moves up and appears right after **Google Drive folder**. While `data.json` cannot be read, a **Configuration file** section appears first (see [Settings file problems](#settings-file-problems)).

Settings are per device. They are saved in Synx's `data.json` inside the vault's configuration folder, and Synx never syncs that folder (see [data.json](#datajson)). Feedback appears as a line of text under the setting, and screen readers announce it; Synx shows no pop-up notifications.

A change is saved first and takes effect only once it is saved. If saving fails, nothing changes: a toggle flips back, a typed value stays in its field, and the reason appears under the setting (`Not saved: <error>`). The tab updates on its own while it is open, for example when a sign-in is confirmed on another device or when `data.json` was changed elsewhere. Text you are typing is kept.

### Settings overview

| Section | Setting | Control | Default | Valid values | Stored as |
|---|---|---|---|---|---|
| Configuration file | [Synx's settings could not be read](#settings-file-problems) | **Reload settings file**, **Reset settings**; only while `data.json` cannot be read | – | – | – |
| Account | [Google account](#google-account) | buttons | signed out | – | token: see [Secure storage](#secure-storage) |
| Account | [Disconnect Synx from your Google account](#disconnect-synx-from-your-google-account) | **Disconnect**, only while signed in | – | – | – |
| Google Drive folder | [Folder name](#folder-name) | text field + **Apply** | empty (the linked folder, or the vault name before the first link) | no `/` or `\`, not `.` or `..` | `remoteVaultName` |
| Google Drive folder | [Sync with the existing folder?](#sync-with-the-existing-folder) | buttons, only when Synx asks | – | – | `joinApprovedFolderId`, `joinApprovedBy` |
| Google Drive folder | [Create the folder](#create-the-folder) | buttons, only when needed | – | – | – |
| Sync | [Sync automatically](#sync-automatically) | toggle | on | on, off | `autoSync` |
| Sync | [Check Google Drive every (seconds)](#check-google-drive-every-seconds) | number | 30 | whole number 10–3600 | `pollIntervalSec` |
| Sync | [Sync attachments](#sync-attachments) | toggle | on | on, off | `syncAttachments` |
| Sync | [Largest file to sync (MB)](#largest-file-to-sync-mb) | number | 50 on desktop, 20 on mobile | whole number 1–1024 | `maxFileSizeMB` |
| Sync | [Do not sync](#do-not-sync) | text area + **Apply** | empty | one rule per line | `excludedPaths` |
| Sync | [Review large deletions](#review-large-deletions) | toggle | on | on, off | `confirmMassDeletion` |
| Advanced | [Debug logging](#debug-logging) | toggle | off | on, off | `debugLogging` |
| Advanced | [Debug log](#copy-debug-log) | **Copy debug log**, **Copy with file names** | – | – | – |
| Advanced | [Reset sync state](#reset-sync-state) | button | – | – | – |
| Moving from Google Drive Sync | [Move to Synx in one step](#move-to-synx-in-one-step) | **Move to Synx** / **Show the move**, only while there is something to move | – | – | – |
| Moving from Google Drive Sync | [Bring over files from the old plugin](#bring-over-files-from-the-old-plugin) | buttons, token field | – | – | `legacyImport`, `legacyImportSummary`, `legacyImportDetails` |
| Moving from Google Drive Sync | [Remove old plugin files](#remove-old-plugin-files) | **Clean up** | – | – | – |
| Moving from Google Drive Sync | [Remove lastSync properties](#remove-lastsync-properties) | **Remove** | – | – | – |

### Google account

- **Section**: Account
- **Control**: buttons; the content depends on the state
- **Default**: signed out

| State | Text shown | Buttons |
|---|---|---|
| Signed out | "Sign in with a short code that you confirm on Google's own page, in any browser on any device. Synx only gets access to the files it creates." Below it, in red, why the last sign-in failed, if it did (see [Sign-in messages](#sign-in-messages)). | **Sign in with Google** |
| Getting a code | "Getting a code from Google…" | **Cancel** |
| Waiting for you to confirm the code | "Open the Google page, sign in, and enter this code. Synx is waiting for you to confirm it." Below it: the code, the page address and "the code expires in `<N>` min". | **Open Google page**, **Copy code**, **Cancel** |
| Signed in | "Signed in as `<email>`." (just "Signed in." until Synx has read the account from Google), and the [token storage note](#secure-storage) when the sign-in is not in secure storage | **Sign out** |
| Sign-in needed (Google refused the sign-in) | "Google no longer accepts this device's sign-in. Sign in again to continue syncing." Below it, in red, the [status message](#status-messages). | **Sign in again**, **Sign out** |
| Build without a Google client | "This build of Synx has no Google sign-in configured. Install a release build, or see the README to build with your own Google Cloud client." | none |

When the build's Google client is refused (status message "This Synx build cannot sign in to Google (OAuth client problem). Update Synx or report it."), an extra row **Google sign-in does not work in this build** above the account shows that message.

**Signing in** uses Google's device sign-in (OAuth 2.0 device flow). There is no server between Synx and Google.

1. Select **Sign in with Google** (or **Sign in again**). Synx asks Google for a code ("Getting a code from Google…").
2. Select **Open Google page**, or open [google.com/device](https://www.google.com/device) in any browser on any device.
3. Sign in to Google, enter the code and allow access.
4. Synx checks with Google at the interval Google sets and finishes on its own. There is nothing to copy back. As soon as Google confirms, the code disappears and the sign-in is stored on this device. A sync that is running at that moment stops and never continues with the new sign-in; the next sync uses it.
5. About a second later a sync starts. If this vault's folder does not exist in Drive yet, the status becomes **Setup needed** (see [Create the folder](#create-the-folder)).

A new sign-in replaces the previous one. In **Sign-in needed** you do not have to sign out first: select **Sign in again**.

Details:

- The code is valid for the time Google states (shown as "the code expires in …"). If Google states none, Synx assumes 30 minutes.
- **Copy code** shows "Copied ✓", or "Clipboard unavailable", for two seconds.
- **Cancel** stops waiting. If you confirm the code at Google right after cancelling, Synx withdraws that unused access at Google.
- Synx asks for one permission only: the `drive.file` scope, which covers the files and folders Synx itself creates. If you untick Drive access on Google's consent screen, sign-in fails with "Sign-in did not include access to Google Drive. Start again and allow it.", and Synx withdraws the incomplete access at Google.
- Losing the connection while you are on Google's page does not cancel the sign-in. Synx keeps waiting until the code expires.

**Signing out**: Synx asks "Sign out on this device?" ("Sync stops on this device. Your other devices stay signed in and keep syncing. Your files stay where they are, here and on Google Drive."). After **Sign out** ("Signing out…"), Synx removes the sign-in from this device at once, even while a sync is running, and a running sync stops. Nothing is withdrawn at Google: all devices signed in with your account share one access grant, so withdrawing it would sign out the other devices too. To withdraw it, use [Disconnect Synx from your Google account](#disconnect-synx-from-your-google-account). No files are touched. The status becomes **Not signed in**.

**Token storage note**: when the sign-in is not in Obsidian's secure storage, the row also says "The sign-in is kept in Obsidian's storage on this device, outside the vault. Obsidian 1.11.4 or later keeps it in its secure storage instead." When it could not be stored at all: "This device could not store the sign-in, so it lasts until Obsidian closes. Obsidian 1.11.4 or later keeps it in its secure storage." See [Secure storage](#secure-storage).

**Another Google account**: sign in with the same Google account on every device. Synx records which account its sync state belongs to. If you sign in with a different account, the records are dropped and the next sync is a [safe first sync](#safe-first-sync).

**See also**: [Sign-in messages](#sign-in-messages), [Privacy](#privacy).

### Disconnect Synx from your Google account

- **Section**: Account
- **Control**: **Disconnect** button
- **Shown**: while signed in, except in **Sign-in needed**

Description: "Withdraws Synx's access at Google. Every device signed in to Synx with this account stops syncing until it signs in again. Your files stay where they are."

Synx asks "Disconnect Synx from your Google account?" ("Google withdraws Synx's access to your Google Drive. Every device that syncs with this account stops syncing until it signs in again, not only this one. Your files stay where they are, on every device and on Google Drive. To stop syncing on this device only, sign out instead."). After **Disconnect** ("Disconnecting…"), Synx asks Google to revoke its access and then removes the sign-in from this device. Your other devices show **Sign-in needed** once Google refuses their sign-in. When Google cannot be reached or does not confirm the revocation, this device stays signed in and Synx says "Google did not confirm that Synx's access was withdrawn. Try again, or remove Synx at myaccount.google.com/permissions." You can always remove the access in your Google account ([myaccount.google.com/permissions](https://myaccount.google.com/permissions)).

### Folder name

- **Section**: Google Drive folder
- **Control**: text field and **Apply**
- **Default**: empty, which means the folder this device is linked to, or the local vault name before the first link (shown as the placeholder)
- **Valid values**: any name without `/` or `\`, other than `.` and `..`; spaces at either end are removed
- **Stored as**: `remoteVaultName`

The name of this vault's folder inside the `Synx` folder in Google Drive. Every device that syncs this vault must use the same folder. If the vault has different names on two devices, enter the same **Folder name** on both.

After the first link, Synx writes the linked folder's name into this field if it was empty. From then on, renaming the vault or resetting the sync state never moves this device to another folder.

The description shows the current link: `Linked to "Synx/<name>" on Google Drive. Every device syncing this vault must use the same name.` Before a link exists it says `Every device syncing this vault must use the same name. Empty means "<name>".`

**When it applies**: only when you select **Apply**.

- An empty field means the linked folder, or the vault name before the first link. If you enter the name that is already saved, Synx says `Unchanged: this vault syncs with "Synx/<name>".` and does nothing else.
- If this device is linked to another folder, Synx asks `Sync with "<name>" instead?` and explains the consequences. Confirm with **Switch folder**.
- On success: `Saved. Sync uses "Synx/<name>".`

**What switching does**: the next sync looks for `Synx/<name>`.

- If it exists, Synx links to it and forgets everything it remembered about syncing with the old folder. That sync is a [safe first sync](#safe-first-sync): files that differ are kept twice, nothing is deleted.
- If it does not exist, the status becomes **Setup needed** and [Create the folder](#create-the-folder) appears. Until Synx links to a new folder, nothing is forgotten.

The old folder in Drive is not changed. Other devices keep syncing with it until you change their **Folder name** too.

**Edge cases**

- Names are matched exactly, including letter case: `Notes` and `notes` are different folders.
- Synx finds folders by name only among folders it created itself. A folder you create by hand in Google Drive is not used, even if it has the right name (see [Limits](#limits), `drive.file`).
- If two folders with the same name exist (for example, created by two devices at the same moment), every device uses the oldest one and logs a warning.

### Sync with the existing folder?

- **Section**: Google Drive folder, and the Sync panel under **Needs your attention**
- **Shown**: while Synx waits for you to confirm the first link to an existing folder (status **Setup needed**)

The first time this device links the vault to a folder that already exists in Drive, Synx asks first when both hold files: another vault may use the same name. The question reads `Synx/<name> already exists on Google Drive (created <date>). Sync this vault with it? Files on both sides are kept; same-named files that differ are saved as conflict copies.`

| Button | Effect |
|---|---|
| **Sync with this folder** | Records your approval ("Agreed. The next sync links this vault to the folder.") and a sync links the vault to the folder. Nothing is deleted on either side: files on one side only are copied to the other, equal files are linked, and files that differ are kept twice. |
| **Use a different name** | Moves to the [Folder name](#folder-name) field (from the panel it opens settings there). |

**When Synx asks**

- Only when this vault has files (excluded files do not count) and the folder in Drive has files too.
- When the first listing of the folder comes back empty, that proves nothing yet: Google Drive's search can lag behind. The status then reads "Checking the folder on Google Drive…", nothing is synced, and about 20 seconds later Synx lists the folder again. If it is still empty, Synx links to it; otherwise it asks.
- A link you start yourself does not wait for the second listing. If the folder turned up after **Create and upload this vault** was offered, selecting it links nothing and says so (`Could not create the folder: "Synx/<name>" already exists on Google Drive…`, ending in "confirm that this vault should sync with it"); the next syncs then check the folder as described above.
- Never for a folder Synx has just created, for a vault without files, or while this device is linked to a folder (switching to another folder has its own question, see [Folder name](#folder-name)).

The approval is stored for this device only (`joinApprovedFolderId` with `joinApprovedBy`, see [data.json](#datajson)). A `data.json` copied to another vault or device does not carry it over. After the first link, the linked folder is recorded the same way, so after [Reset sync state](#reset-sync-state) this device links to the same folder again without asking.

### Create the folder

- **Section**: Google Drive folder
- **Shown**: only while signed in and the folder was not found in Drive (status **Setup needed** with a "not found" or "deleted" message)

Description: `No folder "Synx/<name>" was found on Google Drive. Create it on the first device only; other devices then find it by name. If another device already syncs this vault under a different name, use that name instead.`

**Create and upload this vault** asks `Create "Synx/<name>" on Google Drive?` and, after **Create and upload**, shows "Creating…". Synx creates a `Synx` folder at the top of My Drive (unless it already has one) and `Synx/<name>` inside it, then a sync uploads the vault. The question explains what happens:

- usually: "This vault's files are uploaded to it. Do this on one device; on the others, just sign in.";
- when this device is linked to a folder of another name: creating the new folder links this device there instead, resets what it remembers about earlier syncs and uploads the vault; nothing is deleted, and other devices keep syncing with the old folder;
- when the linked folder was deleted or moved to the Drive trash: a new folder is created and the vault is uploaded to it; nothing is deleted here.

If another device creates the same folder at about the same time, both devices end up using the older of the two folders.

On failure: `Could not create the folder: <reason>`.

**Show existing folders** ("Looking on Google Drive…") lists the vault folders inside `Synx` that Synx can see, each with **Use this folder**, which enters that name as the [Folder name](#folder-name) and applies it. If there are none: `There is no vault folder in "Synx" on Google Drive yet.` On failure: `Could not look on Google Drive: <reason>`.

### Sync automatically

- **Section**: Sync
- **Type**: toggle
- **Default**: on
- **Stored as**: `autoSync`

Description: "Sync after you edit and check Google Drive for changes regularly. When off, use Sync now."

- **On**: Synx syncs after you edit, on a timer, when you return to Obsidian, when you open a file and when the network comes back. Failed syncs are retried on their own. See [When Synx syncs](#when-synx-syncs).
- **Off**: Synx syncs only:
  - when you run **Sync now** or **Resume**;
  - about a second after you change a setting, sign in, decide on held deletions, select **Retry now**, reset the sync state, create the folder or finish an import;
  - once when Obsidian starts;
  - once when the network comes back after a sync failed for lack of network;
  - once more when deletions made on other devices wait for Google Drive to confirm its listing (about 20 seconds after the first listing), so that a sync you started also finishes them.

  Failed syncs are not retried on their own otherwise. When a sync leaves work for a follow-up, follow-ups continue until one achieves nothing.

**When it applies**: immediately. Changing it starts one sync about a second later.

### Check Google Drive every (seconds)

- **Section**: Sync
- **Type**: whole number
- **Default**: 30
- **Valid values**: 10 to 3600
- **Stored as**: `pollIntervalSec`

How often Synx asks Google Drive for changes from other devices. Each check asks only for changes since the previous check. The actual interval varies by ±10% so that devices do not check in lockstep. Description: "10–3600. Obsidian also checks when you come back to it."

**When it applies**: when you leave the field, press Enter or close settings, not while you type. A value outside the range shows "Enter a whole number from 10 to 3600." and is not saved.

**Notes**

- Has no effect while **Sync automatically** is off.
- It is also the longest wait between follow-up syncs (see [When Synx syncs](#when-synx-syncs)).
- Settings taken over from Google Drive Sync with a value below 30 become 30.

### Sync attachments

- **Section**: Sync
- **Type**: toggle
- **Default**: on
- **Stored as**: `syncAttachments`

Description: "Images, PDFs and every other file that is not a note."

Notes are files with the extension `.md`, `.canvas` or `.base`, in any letter case. Everything else is an attachment, including files without an extension.

When off, attachments are treated like [excluded files](#what-exclusion-does): they are left alone on both sides and never uploaded, downloaded or renamed. Turning it off deletes nothing. As with exclusions, an attachment that was synced before and that you then delete on this device is still moved to the Drive trash, unless another device changed or renamed it.

**When it applies**: the next sync, about a second after the change.

### Largest file to sync (MB)

- **Section**: Sync
- **Type**: whole number
- **Default**: 50 on desktop, 20 on mobile. The default is chosen when Synx first creates its settings on a device.
- **Valid values**: 1 to 1024
- **Stored as**: `maxFileSizeMB`

Description: "Larger files are skipped on both sides and listed in the sync panel."

- 1 MB here is 1,048,576 bytes. A file exactly at the limit is synced; a larger one is skipped.
- A skipped file is not uploaded, downloaded, renamed or deleted on either side. Deleting it on one side does not delete it on the other.
- Its sync record is kept, so after you raise the limit Synx continues where it stopped.
- Skipped files appear in the Sync panel under **Not synced right now** as "Larger than the size limit in settings".
- The import from Google Drive Sync respects the limit too ("larger than the size limit").

**When it applies**: when you leave the field, press Enter or close settings. Out-of-range values show "Enter a whole number from 1 to 1024." and are not saved.

### Do not sync

- **Section**: Sync
- **Type**: text area, one rule per line, and **Apply**
- **Default**: empty
- **Stored as**: `excludedPaths`

Files that match a rule are left alone on both sides. The help text in settings shows four examples:

- `Templates` – any file or folder named Templates
- `Daily/Archive` – that folder, from the vault root
- `*.mp4` – by pattern (`*` within a name, `**` across folders)
- `contains:draft` – any path containing the text

**When it applies**: when you leave the field, select **Apply** or close settings, not while you type. While your text differs from the rules in use, the setting's name is followed by "· Unsaved changes". Synx shows "Saving…" and then `Saved <N> rules.`, where `<N>` counts every non-empty line, comments included. Empty lines are removed when the rules are applied. The next sync, about a second later, uses the new rules. If saving fails: `Not saved: <error>. Sync still uses the previous rules.`, and your text stays in the field.

If the rules in use change elsewhere while you edit (another device through Obsidian Sync, a reloaded or reset settings file), your text is not applied when you leave the field or close settings, because it would replace the new rules. Synx says `The rules in use changed while you were editing (now: <rules>). Your text is not applied on its own, because it would replace them. Check it, then press Apply.` and offers **Discard my changes**, which goes back to the rules in use. **Apply** still applies your text.

The full syntax, matching rules and edge cases are in [Exclusion rules](#exclusion-rules).

### Review large deletions

- **Section**: Sync
- **Type**: toggle
- **Default**: on
- **Stored as**: `confirmMassDeletion`

Description: "When a sync would delete many files at once, hold the deletions until you confirm them in the sync panel."

A sync counts as "many" when, in one direction (deleting on this device, or deleting on Drive):

- 50 or more files would be deleted, or
- at least 10 files would be deleted and they are at least 10% of all tracked files.

When that happens, every deletion of that sync waits for your decision, in both directions. All other changes keep syncing. See [Deletion review dialog](#deletion-review-dialog).

When off, this check is skipped. The separate check for an incomplete view of the vault (see [Deletion safeguards](#deletion-safeguards)) always applies and cannot be turned off.

### Debug logging

- **Section**: Advanced
- **Type**: toggle
- **Default**: off
- **Stored as**: `debugLogging`

Description: "Write detailed sync steps to the developer console. The log in memory is always kept."

- Off: the developer console gets warnings and errors only.
- On: the console also gets detailed steps (deferred actions, skipped files, planner warnings).
- Either way, Synx keeps the last 1,000 debug and info entries in memory, and separately the last 250 warnings and errors, so a flood of detail never pushes errors out. Nothing is written to the vault.

**When it applies**: immediately.

### Copy debug log

- **Settings**: the **Debug log** row in **Advanced** ("For bug reports. File and folder names are replaced by short codes, so the log can be shared in a public issue. The copy with file names is for looking into a problem yourself."), with **Copy debug log** and **Copy with file names**.
- **Sync panel**: **Copy debug log** (file names hidden).
- **Commands**: **Copy debug log (file names hidden)** and **Copy debug log with file names**.

It copies to the clipboard:

1. a header: Synx and Obsidian versions, desktop or mobile (and Windows), the current phase (with the reason of a failure, if any) and message, a settings summary (automatic sync, check interval, attachments, size limit, number of exclusion rules), the number of tracked files, where the sign-in is kept (`secret-storage`, `app-storage`, `local-storage` or `memory`), and whether file names are included;
2. the in-memory log (see [Debug logging](#debug-logging)), in the order the entries were written, with UTC timestamps.

Sign-in tokens are replaced with `[redacted]` in both copies. In the default copy, every file and folder name that Synx knows (files in the vault, tracked files, and the paths shown in the panel), as well as the vault and folder names, is replaced by a six-character code. The same name gets the same code throughout the log, so one file can be followed from line to line; the codes change when Synx is loaded again (an Obsidian restart or a plugin reload). File extensions and the conflict-copy suffix are kept. Names shorter than three characters are left as they are. **Copy with file names** copies the log unchanged; check it before you share it.

The buttons show "Copied ✓" or "Clipboard unavailable" for two seconds. The commands open the Sync panel and show "Debug log copied, with file and folder names replaced by short codes.", "Debug log copied, with file names. Check it before sharing it." or "The clipboard is not available."

### Reset sync state

- **Section**: Advanced
- **Control**: **Reset** button

Description: "Forget what was synced. The next sync compares both sides from scratch: equal files are kept, different ones are kept twice. Nothing is deleted."

Synx asks "Reset sync state?" ("The next sync compares this device with Google Drive from scratch. It can create conflict copies, but it never deletes files."). After **Reset** it shows "Resetting…" and then "Done. The next sync compares both sides from scratch." (No sync starts while sync is paused, signed out or not syncing.)

Between two syncs, Synx forgets its records of synced files, any pending deletions, the checks still pending for earlier uploads and trash moves, and the link to the Drive folder. It keeps the record of which device, account and Google client the state belongs to. The next sync finds the folder by **Folder name** again and runs a [safe first sync](#safe-first-sync). It does not ask about [joining the folder](#sync-with-the-existing-folder) again when it is the folder this device was linked to.

Consequence: a deletion that had not reached the other side yet is undone. The file comes back from the side that still has it.

Nothing in normal use requires a reset.

### Move to Synx in one step

- **Section**: Moving from Google Drive Sync
- **Shown**: while the old plugin is enabled, while the import is pending, or while a move is under way or stopped on a problem

Opens the [Move to Synx window](#move-to-synx-window).

| State | Description | Button |
|---|---|---|
| Nothing started | "Turns off Google Drive Sync, signs in, brings over its files and starts syncing. You only enter a sign-in code. The steps below do the same by hand." | **Move to Synx** |
| A move is under way or stopped | "The move is under way or stopped on a problem. Open it to see where it stands." | **Show the move** |

While this setting is shown, **Import files** below is not highlighted.

### Bring over files from the old plugin

- **Section**: Moving from Google Drive Sync
- **Stored as**: `legacyImport` (state), `legacyImportSummary` (last result) and `legacyImportDetails` (per-file lines of the last result)

Synx has its own Google sign-in, and Google shows an app only the files it created. So Synx cannot see the files that Google Drive Sync 0.9.x uploaded. This setting copies them into the vault once; the next sync then uploads them to Synx's folder. One device is enough.

Description: "Synx signs in to Google separately and cannot see the files the old plugin uploaded. This copies them into this vault: missing files are added and different versions are saved next to yours. Nothing is overwritten or deleted. Synx then uploads them to its own folder."

Below the description, the setting shows:

- the summary of the last import, if any;
- where the old sign-in goes, before it is sent: `To reach the old files, the old sign-in is sent to <host> (the old plugin's own server).`, or `(the token server the old plugin was set up with)` when the old plugin used its own server. For an `http://` address it adds, in red, "The connection is not encrypted: anyone on that network can read the token.";
- while the import is pending: "When the import is complete, or you choose Not needed, Synx deletes the old sign-in. It also removes it from the old plugin's own settings file, once that plugin is disabled, so it does not stay in the vault as plain text. The old plugin then needs a new sign-in if you turn it on again."

The import cannot run while:

- the old plugin is enabled: "Disable Google Drive Sync first (Settings → Community plugins). While it is on, it moves the copies the import makes to the trash.";
- the old plugin was set up with a token server address that is not a web address: `The old plugin was set up with the token server address "<address>", which is not a web address. Synx does not send the old sign-in anywhere else.` Synx never falls back to another server in that case.

**Controls**

| Control | Shown | Purpose |
|---|---|---|
| **Open old sign-in page** | when no old sign-in is stored on this device, or Google Drive refused the stored one at the last attempt; only when the old plugin's sign-in page address is a web address ("The old sign-in page is on `<host>`.") | Opens the sign-in page the old plugin was set up with. Sign in with the account the old plugin used and copy the token it shows. |
| Password field "Old sign-in token" ("Another old sign-in token (optional)" when one is stored) | same as above | Paste that token here. When one is stored, leave the field empty to try the stored one again. |
| **Import files** (**Import again** after a complete import) | always; disabled while the import cannot run or is running | Runs the import. |
| **Not needed** | while the import is pending | Marks the import as not needed (for example, done on another device) and deletes the old sign-in (see below). |
| `Details of the last import (<N>)` | after an import | Expandable list, up to 500 lines: files that failed, files not brought over, copies made, files skipped and files added. It opens on its own when the import left files behind. |

When Synx took over the old plugin's settings on first start, it also took over the old sign-in token, so you usually do not need to paste one. The import then shows as pending, and the Sync panel reminds you until the import is complete or you select **Not needed**. A pasted token is used for the import only.

If this vault has been synced by Synx already, **Import files** first asks "Import into a vault Synx already syncs?" ("Files you deleted or renamed since you moved to Synx are still in the old plugin's folder on Google Drive. The import brings them back (renamed ones under their old name), and Synx then syncs them to your other devices. The details after the import list every file that was added."). Confirm with **Import**.

**What the import does**

- It looks for the old plugin's folders: the one recorded in the old settings, and every folder named like the vault inside any `obsidian` folder the old sign-in can see.
- For each file:
  - Missing here: the file is added. If the old folders hold several versions of one name, the newest becomes the file and the older ones become conflict copies. Repeated versions with the same content are placed once.
  - Same content here: left alone. For `.md` files this includes versions that differ only by the old plugin's `lastSync:` line.
  - Different content here, also when the file here has the same name in another letter case: your file stays, and the old plugin's version is saved next to it as a [conflict copy](#conflict-copies-and-other-generated-names) named after that version's date and checksum.
  - Empty, or holding only the old plugin's `lastSync` block, while the file here has content: ignored (leftovers of failed uploads by the old plugin).
- Files are skipped when their name is unsafe, hidden or inside the configuration folder, when they are the old plugin's own sync journal, or when they are Google Docs or have no checksum. These are listed as `skipped`.
- Files are **not brought over** when they match your exclusion rules on this device, are over the size limit on this device, have a name not allowed or too long on this system, or when the name is taken here by a folder or by a file Obsidian does not list. These are listed as `not brought over`: you can still bring them over (change the rule or the limit, free the name, or import on another device).
- Nothing in the vault is overwritten or deleted. Running the import again is safe: versions already imported are recognised by content.
- It runs between syncs, and it also works while sync is held because the old plugin is still enabled.
- Network, timeout, sign-in, rate-limit and configuration errors stop the whole import; run it again later. If Synx is turned off or reloaded during the import, nothing is saved, and running it again finishes it.

**Progress and result**: "Looking for the old folder on Google Drive…", then "Importing… `<done>` of `<total>` files". Afterwards the setting shows a summary line: `Last import <date and time>: <N> files found, <N> added, <N> kept next to yours as conflict copies, <N> already here`, followed, when they apply, by `<N> empty ignored`, `<N> not brought over`, `<N> skipped` and `<N> failed`, and then one of:

- "Synx uploads the new files with the next sync. Check the added files in the list below." (complete);
- "It stopped before the end: run it again to finish.";
- "Some files are not here yet (see the list). Fix what it says and import again, or import on another device. Keep the old Google Drive folder until then."

The import is **complete** only when it ran to the end, no file failed and nothing was left that you can still bring over. Only then is it marked done and the old sign-in deleted.

**The old sign-in**: after a complete import, or after **Not needed**, Synx deletes the old sign-in from this device. Once the old plugin is disabled, Synx also blanks the sign-in fields (`refreshToken`, `accessToken`) in the old plugin's own `data.json`, keeping its other settings, so the token does not stay in the vault as plain text. The old plugin then needs a new sign-in if you turn it on again. While files are left behind, the old sign-in is kept, so importing again needs no new token.

**States** (`legacyImport` in `data.json`)

| Value | Meaning |
|---|---|
| `none` | No old sign-in was found when Synx first started. The section still lets you paste a token and import. |
| `pending` | The old sign-in was taken over, but its files were not imported yet, or the last import left files behind. The Sync panel shows a reminder. |
| `done` | Imported completely on this device. The old sign-in has been deleted (see above). |
| `dismissed` | You selected **Not needed**. The old sign-in has been deleted (see above). |

**See also**: [Import and cleanup messages](#import-and-cleanup-messages).

### Remove old plugin files

- **Section**: Moving from Google Drive Sync
- **Control**: **Clean up**

Description: "The sync journal and log notes that the old Google Drive Sync plugin kept in the vault. They are no longer used or synced."

Moves these items at the vault root to the trash, if they exist: `pendingSync-gdrive-plugin`, `error-log-gdrive-plugin.md`, `verbose-log-gdrive-plugin.md` and the folder `.attachment-tracking-obsidian-gdrive-sync`. Visible files follow Obsidian's **Deleted files** preference (Settings → Files and links). The hidden folder goes to the system trash, or to the vault's `.trash` folder if the system trash is not available.

Result: "Working…", then `Moved <N> items to the trash.` or "Nothing to clean up." Synx never syncs these items in any case.

While the old plugin is enabled, **Clean up** is disabled and the setting says "Disable Google Drive Sync first: it still uses these files."

### Remove lastSync properties

- **Section**: Moving from Google Drive Sync
- **Control**: **Remove**

Description: "The old Google Drive Sync plugin added a lastSync property to every note. It is no longer needed. Notes open in an editor are skipped."

Synx asks "Remove lastSync from all notes?" ("Only the lastSync line in each note's properties is removed. The changed notes then sync to your other devices."). After **Remove**:

- In every Markdown note, lines that start with `lastSync:` are removed from the properties (frontmatter) block at the very top of the note. If the block is then empty, the whole block is removed.
- Notes open in any tab are skipped. Close them and run it again.
- A note that cannot be read or written does not stop the others.

Result: `Updated <N> notes.`, plus `Skipped <N> open notes; close them and run this again.` and `Could not update <N>: <paths>.` when applicable.

While the old plugin is enabled, **Remove** is disabled and the setting says "Disable Google Drive Sync first: it adds the property again to every note it syncs."

Apart from writing versions that come from Google Drive, this is the only action in Synx that changes a note's content, and it runs only when you start it. Sync itself never adds anything to notes.

### Settings taken over from Google Drive Sync 0.9

On the first start of Synx on a device, if Synx has no settings yet and the old plugin's settings file exists (`<config folder>/plugins/obsidian-gdrive-sync/data.json`), Synx takes these values over:

| Old setting | Becomes | Notes |
|---|---|---|
| refresh interval (`refreshTime`) | [Check Google Drive every (seconds)](#check-google-drive-every-seconds) | at least 30 seconds, at most 3600 |
| blacklist (`blacklistPaths`) | [Do not sync](#do-not-sync) | each comma-separated entry becomes `contains:<entry>`, keeping the old substring meaning; empty and repeated entries are dropped |
| verbose logging (`verboseLoggingToFile`) | [Debug logging](#debug-logging) | |
| sign-in token (`refreshToken`) | the old token used by the import only | It is not Synx's own sign-in: you still sign in to Synx with a code. It is moved to this device's [token storage](#secure-storage), never kept in Synx's `data.json`. |
| token server address (`refreshAccessTokenURL`) | the address the import uses to refresh the old token (`legacyRefreshUrl`) | kept exactly as it was set; not stored when it was the old plugin's default. An address that is not a web address stops the import instead of being replaced. |
| sign-in page address (`fetchRefreshTokenURL`) | the page **Open old sign-in page** opens (`legacySignInUrl`) | as above |
| vault folder id (`vaultId`) | where the import looks first | |

## Commands

All commands appear in the command palette as "Synx: …". None has a default hotkey; assign one in Settings → Hotkeys.

| Command | Command ID | Available | What it does |
|---|---|---|---|
| **Sync now** | `synx:sync-now` | only while signed in | Starts a sync at once and clears any waiting after errors. While paused, it runs one sync and sync stays paused. While a sync is running, a new one follows when it ends. Does nothing while the status is **Not syncing**. |
| **Pause or resume sync** | `synx:toggle-pause` | always | Pauses: a running sync stops at once, also in the middle of a transfer (see [Stopping a sync](#stopping-a-sync)), and nothing starts until you resume. Resumes: a sync starts at once. Ignored while the status is **Not syncing**. A pause lasts until you resume, reload Synx or restart Obsidian. |
| **Open sync panel** | `synx:open-panel` | always | Opens the [Sync panel](#sync-panel) in the right sidebar, or shows it if it is already open. |
| **Move from Google Drive Sync** | `synx:move-from-google-drive-sync` | while the old plugin is enabled, the import is pending, or a move is under way | Opens the [Move to Synx window](#move-to-synx-window). |
| **Review held deletions** | `synx:review-deletions` | only while deletions are on hold | Opens the [deletion review dialog](#deletion-review-dialog). |
| **Copy debug log (file names hidden)** | `synx:copy-debug-log` | always | Copies the [debug log](#copy-debug-log) with file and folder names replaced by short codes, opens the Sync panel and shows "Debug log copied, with file and folder names replaced by short codes." or "The clipboard is not available." |
| **Copy debug log with file names** | `synx:copy-debug-log-with-names` | always | Copies the debug log unchanged, opens the Sync panel and shows "Debug log copied, with file names. Check it before sharing it." or "The clipboard is not available." |

Selecting the ribbon icon or the status bar item also opens the Sync panel. The status bar item can be reached with the keyboard (Tab) and opened with Enter or Space.

## Status indicator

Synx shows its state in two places and never uses pop-up notifications:

- **Ribbon icon** (desktop and mobile). The tooltip shows `Synx: <state>`.
- **Status bar item** (desktop only; Obsidian has no status bar on mobile). It shows an icon and a short text. The tooltip shows `Synx: <state>`. It behaves like a button: it can be reached with the keyboard, screen readers announce its tooltip, and Enter or Space opens the panel.

Selecting either one opens the [Sync panel](#sync-panel).

**Colour**

- Red (your theme's error colour): **Sign-in needed**, **Sync error**, **Setup needed**, **Not syncing**.
- Your theme's warning colour, when the state is not red: deletions are on hold, or the last sync finished with files not synced (message `Synced, <N> files not synced`). Such files show the colour at once, before they reach the badge.
- Normal colour: everything else.

**Badge**: a red dot on the icon means something needs you. It stays until the cause is gone. The tooltip then ends with "– needs your attention". The badge appears when any of these is true:

- the state is **Sign-in needed**, **Setup needed** or **Not syncing**;
- the state is **Sync error** because the build's Google client was refused ("This Synx build cannot sign in to Google (OAuth client problem). Update Synx or report it.");
- Synx's settings file cannot be read (see [Settings file problems](#settings-file-problems)), also while sync goes on;
- deletions are on hold;
- a file has failed three or more times in a row, or is paused because it keeps changing after downloads;
- conflict copies or recovered versions are listed in the panel (until you dismiss them).

On their own, **Not signed in**, **Offline** and **Paused** add no badge and no colour. A badge or warning colour caused by held deletions, failing files or listed conflict copies still shows in these states.

If Synx itself fails to load, the indicator shows **Not syncing** with the reason in its tooltip (`Synx could not start: <error>. Reload it in Community plugins.`).

### Phases

| Label | Status bar text | Icon (Lucide name) | Meaning | Retries on its own | What to do |
|---|---|---|---|---|---|
| **Not synced yet** | Not synced yet | cloud (`cloud`) | Synx is running, but no sync has finished since Obsidian started. Message: "Starting…", or "Checking the folder on Google Drive…" while a first link waits for a second listing (see [Sync with the existing folder?](#sync-with-the-existing-folder)). | – | Wait a few seconds. If it stays, open the panel. |
| **Synced** | Synced `HH:MM` | cloud (`cloud`) | The last sync finished at that time. The message may add that files are not synced or that deletions need review. | next check after the interval | Nothing, or see the panel. |
| **Syncing** | Syncing `<done>/<total>`, or Syncing while checking for changes | rotating arrows (`refresh-cw`), spinning | A sync is running. | – | Nothing. **Pause** stops it at once. |
| **Paused** | Paused | pause (`pause-circle`) | You paused sync. | no | **Resume**, or **Sync now** for a single sync. |
| **Not signed in** | Not signed in | sign-in arrow (`log-in`) | No Google sign-in on this device. | no | Settings → **Sign in with Google**. |
| **Setup needed** | Setup needed | folder with plus (`folder-plus`) | This vault's folder was not found in Drive, or the first link to an existing folder waits for your confirmation. | every 5 minutes, if automatic sync is on | See the message. Usually: **Create and upload this vault**, fix **Folder name**, restore the folder from the Drive trash, or answer [Sync with the existing folder?](#sync-with-the-existing-folder) |
| **Offline** | Offline | crossed-out cloud (`cloud-off`) | Google could not be reached: no connection, or a request timed out. | yes: after about 5 seconds, doubling up to 5 minutes; immediately when the network comes back or you return to Obsidian | Check the connection. |
| **Sign-in needed** | Sign-in needed | warning triangle (`alert-triangle`) | Google refused the sign-in: it expired, was revoked, or Drive access was not granted. | every 15 to 60 minutes, as a safety net | **Sign in again** (panel or settings) and allow Drive access. No sign-out is needed first. |
| **Sync error** | Sync error | warning triangle (`alert-triangle`) | Another problem: Drive storage full, Google asked to slow down, a server error, the build's Google client refused, and so on. | yes, see below | See the message in the panel and [Status messages](#status-messages). |
| **Not syncing** | Not syncing | prohibition sign (`ban`) | The old Google Drive Sync plugin is enabled, sync could not start, or Synx's settings file could not be read at startup. | the old plugin is checked every 3 seconds | Disable the old plugin, select **Try again** in the panel, or fix the settings file (see [Settings file problems](#settings-file-problems)). |

**Automatic waits after a failed sync** (with **Sync automatically** on):

| Failure | Next attempt |
|---|---|
| Offline | about 5 seconds, doubling up to 5 minutes, with random spread; at once when the network comes back or you return to Obsidian |
| Sign-in needed | about 15 minutes, doubling up to 60 minutes |
| Setup needed | 5 minutes |
| The build's Google client refused (Sync error) | 5 minutes |
| Drive storage full | every 60 seconds or every check interval, whichever is longer; downloads and deletions keep working meanwhile |
| Google asked to slow down | about 30 seconds, doubling up to 10 minutes, and never before the time Google asked for |
| Any other error | about 10 seconds, doubling up to 10 minutes |

**Sync now** always clears these waits. Timer checks and opening files never shorten them. Your edits do not either, with one exception: after a Google server error (HTTP 5xx), an edit is synced 10 seconds after the failure (or after its usual 3-second pause, if later), however long the wait has grown. A single server error is often one file's problem, and only a sync in which other requests reach Drive can tell. Setting changes wait too, except in **Not signed in**, **Sign-in needed** and **Setup needed**, where a setting may be the fix. With **Sync automatically** off, Synx does not retry on its own, except once when the network comes back after **Offline**.

## Sync panel

The Sync panel opens in the right sidebar (on mobile, in the right-hand drawer). Its tab title is **Synx**. From top to bottom it shows a header, buttons, **Needs your attention**, **Not synced right now** and **Recent activity**. Sections with nothing to show are hidden.

### Header

- The phase icon (spinning while syncing, coloured like the indicator) and the phase label from [Phases](#phases).
- A detail line:
  - while syncing: `<done> of <total>` or "Checking for changes…", then `· Last synced <when>`;
  - otherwise, separated by ` · `: the status message (when it differs from the label), `Last synced <when>` and `next check <when>`.
- The Google account's email address, when known.
- Short feedback, such as the result of the **Copy debug log** command, shown for up to a minute.

Times are relative: "just now", `<N> s ago`, `<N> min ago`, `<N> h ago`, and after a day the full date and time. Future times read `in <N> s` or `in <N> min`. The panel refreshes them every 30 seconds.

For screen readers, the panel announces changes of the phase, and whether something needs your attention, for example `Synx: Sync error: <message>. Needs your attention.` Progress updates are not announced.

### Buttons

| Button | Disabled when | Action |
|---|---|---|
| **Sync now** | a sync is running, the status is **Not syncing**, or you are signed out | Same as the command **Sync now**. |
| **Pause** / **Resume** | the status is **Not syncing** | Same as the command **Pause or resume sync**. |
| **Copy debug log** | never | Copies the [debug log](#copy-debug-log) with file and folder names replaced by short codes; shows "Copied ✓" or "Clipboard unavailable" for two seconds. |

### Needs your attention

Each item has a title, sometimes a detail line, and buttons.

| Title | Detail | Buttons | Shown when |
|---|---|---|---|
| The settings-file message (see [Settings file problems](#settings-file-problems)) | – | **Open settings** | Synx's settings file could not be read at startup (status **Not syncing**). |
| "Synx's settings file could not be read" | the settings-file message | **Open settings** | The settings file broke while sync was running. |
| `Sync could not start: <error>` | "Nothing is synced until it starts." | **Try again**, **Copy debug log** | Starting sync failed. |
| "The move from Google Drive Sync is not finished" | "Open it to see where it stands." | **Show the move** | A move was started and is under way or stopped on a problem. |
| "The old Google Drive Sync plugin is enabled. Disable or uninstall it: two sync plugins would overwrite each other's changes." | "Sync starts on its own once that is done." | **Move to Synx** (not while a move is under way), **Open community plugins** | The old plugin is enabled in this vault. |
| "Files from Google Drive Sync are not in Synx yet", or "Some files from Google Drive Sync are not in Synx yet" after an import that left files behind | "Bring them over once so nothing is left behind in the old plugin's folder. Size limits and exclusions apply per device.", "The last import left files behind; settings list them and say why.", or, while the old plugin is enabled, "Bring them over once Google Drive Sync is disabled, so nothing is left behind in the old plugin's folder." | **Move to Synx** (not while a move is under way), **Open settings**, **Not needed** | The import is pending. |
| "Not signed in to Google Drive" | – | **Open settings** | **Not signed in**. |
| The sign-in message (see [Status messages](#status-messages)) | "Sign in again with a new code; the code is shown in settings." | **Sign in again** (starts a sign-in and opens settings, where the code is shown) | **Sign-in needed**. |
| "This Synx build cannot sign in to Google (OAuth client problem). Update Synx or report it." | "This is not something you can fix in settings." | **Copy debug log** | The build's Google client was refused (**Sync error**). |
| "Sync with the existing folder?" | the question from [Sync with the existing folder?](#sync-with-the-existing-folder) | **Sync with this folder**, **Use a different name** | The first link to an existing folder waits for your confirmation (**Setup needed**). |
| The setup message, or "The vault is not linked to Google Drive yet" | – | **Open settings** | **Setup needed** for another reason. |
| `<N> deletions are on hold` | "Part of the vault looked missing, so deletions were paused to be safe." or "This many deletions at once needs your confirmation." | **Review** | Deletions are on hold. |
| `<path>` | `Failing: <message>. Next try <when>.` | **Retry now** | The file failed three or more times in a row. |
| `<path>` | `Paused: keeps changing after every download. Next try <when>.` | **Retry now** | Three times within an hour, the file changed again within 30 seconds of a download. Synx leaves it alone for an hour. |
| `…and <N> more files that keep failing` | – | **Retry all now** | More than 200 files keep failing. |
| `<N> version from another device recovered` (or `versions`) | "Another device changed these files at the same time, and this device's upload replaced its version on Google Drive. Synx got the other device's version back from Google Drive's version history and saved it next to this device's version. The copy holds the other device's edits: compare the two before you delete it." | **Dismiss all**; per copy: a link and **×** | [Recovered versions](#conflict-copies-and-other-generated-names) were saved since Obsidian started. Listed before ordinary conflicts. |
| `<N> conflict resolved by keeping both versions` (or `conflicts`) | "The version from Google Drive stayed in place; this device's version was saved next to it." | **Dismiss all**; per copy: a link and **×** | Conflict copies were made since Obsidian started. |

**Retry now** and **Retry all now** clear the file's waiting time. A sync follows about a second later, unless sync is paused or the whole sync is waiting after an error.

**Conflict lists**

- There are two lists: recovered versions (another device's version, shown first, because deleting one loses that device's work) and ordinary conflict copies (this device's version).
- Each entry links to the copy and says what it holds and when it was made: `<copy> · another device's version of <path> · HH:MM` or `<copy> · this device's version of <path> · HH:MM`. Selecting the link opens the copy in a new tab.
- **×** removes one entry from its list and **Dismiss all** removes all entries of that list only. Neither deletes any file.
- If a copy was renamed or deleted, selecting it removes the entry and shows `"<path>" no longer exists (renamed or deleted), so it was removed from the list.`
- Together, the lists keep the 50 most recent copies. They are kept in memory only, so they are empty after a restart; the copies stay in the vault.

### Not synced right now

A collapsible section titled `Not synced right now (<N>)`. It stays expanded or collapsed as you left it. Each row shows a path and a reason. Up to 200 rows are shown, then `…and <N> more`.

| Reason | Meaning | What to do |
|---|---|---|
| `Not synced: the name cannot be used on this device (<reason>)` | A file in Drive has a name that cannot be a file name here. The path shown is the raw Drive name. Reasons are listed under [File names](#file-names). | Rename the file on a device where it syncs. |
| `Not synced: "<other path>" differs only in letter case` | Two names differ only in letter case. See [Letter case](#letter-case). | Rename one of them. |
| `Not synced: the Google Drive item is not a regular file` | The Drive item of a tracked file is now a Google Docs file, a shortcut or a file without a checksum. Synx leaves both sides alone. | Nothing; the local file is not changed. |
| `Waiting to be renamed to "<target>", which is taken` | Another device renamed this file, but a file already exists at the new name here. | Move or rename the file at `<target>`. |
| `Larger than the size limit in settings` | Over [Largest file to sync (MB)](#largest-file-to-sync-mb). | Raise the limit, or leave the file unsynced. |
| `Retrying <when>: <message>` | The file failed once or twice, or it waits for an earlier request (`Retrying <when>: Waiting for an earlier request to Google Drive to finish`). It moves to **Needs your attention** after the third failure. | Usually nothing. See [Per-file messages](#per-file-messages). |

The name and size lists are refreshed by every sync that had something to compare. A sync that found nothing new leaves them as they were.

### Recent activity

The last 20 syncs that changed something or failed, newest first. Each row has the time (`HH:MM`) and either a summary or, in red, the error.

Summary parts, in this order: `<N> uploaded`, `<N> downloaded`, `<N> renamed`, `<N> deleted`, `<N> duplicate fixed` / `duplicates fixed`, `<N> conflict` / `conflicts` (recovered versions included). A sync that only recorded files already equal on both sides adds no row; one that only removed records shows "no changes". A run of failures is recorded once, at its first failure.

### Deletion review dialog

Opened by **Review** in the panel or the command **Review held deletions**.

- **Title**: `Review <N> deletions`
- **Explanation**: either "A large part of the vault looked missing on one side, which can happen while files are still loading. Nothing was deleted yet." or "These files were deleted on one side. Because there are many of them, nothing was deleted yet."
- **Groups**, each expanded when it has 20 entries or fewer, listing up to 500 paths:
  - `Deleted on Google Drive or another device – will be moved to trash here (<N>)`
  - `Deleted on this device – will be moved to the Google Drive trash (<N>)`
- **Note**: "Restoring brings every listed file back from the side that still has it."

| Button | Effect |
|---|---|
| **Decide later** (or closing the dialog) | Nothing changes. The deletions stay on hold and can be reviewed later. |
| **Restore files** | Synx forgets that these files were synced. The next sync treats the copy that still exists as new and copies it back to the other side. |
| **Delete `<N>` files** | The next sync carries out the deletions, with the usual last-moment checks. A file changed meanwhile is not deleted. |

A decision covers only the deletions listed in the dialog. Deletions held after the dialog opened stay on hold. Held deletions are recalculated by every sync. Nothing is deleted while they wait, and all other changes keep syncing.

## Move to Synx window

Moves a vault from Google Drive Sync 0.9 in one go. It opens on its own once per start of Obsidian when Synx finds the old plugin enabled, or when the import is pending and Synx has not synced this vault yet (not in a build without a Google sign-in, and not while `data.json` cannot be read). It can also be opened with **Move to Synx** in the Sync panel or in settings, and with the command **Move from Google Drive Sync**.

At the top, an animation shows pages moving from the old plugin to Synx while a step works. During the import and the first sync, a ring around the Synx logo fills up with the progress. The animation rests while the window waits for you, and a check appears on the Synx logo at the end. With reduced motion turned on in the system, nothing moves: the pages are hidden and the ring and spinners stand still.

**Steps**, ticked off in order:

| Step | What Synx does | Asks you | Result |
|---|---|---|---|
| Turn off Google Drive Sync | Turns the old plugin off and saves that, through Obsidian's plugin manager. | If Obsidian offers no way to: "Synx could not turn off Google Drive Sync by itself. Turn it off in Settings → Community plugins; the move goes on by itself once it is off." (**Open community plugins**). The move checks every second. | done |
| Sign in to Google | Starts a sign-in, as in [Google account](#google-account). Skipped while signed in. | Shows the code, with **Copy code** and **Open Google page**, and how long the code works. | done |
| Find this vault on Google Drive | Looks for `Synx/<folder name>` without linking it. If Google Drive cannot tell yet whether a folder holds files, it looks again when Google Drive can confirm the listing, at most a minute later. | If the folder holds files: `Synx/<name> already exists on Google Drive (created <date>) and holds <N> files. Another device has probably moved this vault already.` (**Not now**, **Sync with this folder**). | done |
| Bring over the old plugin's files | Runs the [import](#bring-over-files-from-the-old-plugin) with the stored old sign-in. Skipped after **Sync with this folder** (the import is marked not needed), and when an earlier import was complete or marked not needed. | If this vault has synced with Synx before: "This vault already syncs with Synx. …" (**Skip the import**, **Import**). If no old sign-in is stored, or the old sign-in server or Google Drive refused it: a password field "Old sign-in token" (**Skip the import**, **Open old sign-in page**, **Continue**), with the reason of the last failure. Other failures stop the move. | done; warning when files were left behind, or when you select **Skip the import** at the token question; skipped otherwise |
| Remove lastSync and the old plugin's logs | Only with **Also remove the old plugin's traces** on. Removes the `lastSync` line as in [Remove lastSync properties](#remove-lastsync-properties), then moves the old plugin's files to the trash as in [Remove old plugin files](#remove-old-plugin-files). | Never | done; warning when notes open in an editor were skipped or something failed; skipped with the switch off |
| Sync with Synx | Links the folder found, or creates it, and runs one sync. If another device created the folder in the meantime, asks as above. Gives up after 5 changes of the folder in a row. | as above | done; warning when the sync did not finish ("Synx keeps trying; the Sync panel shows how it goes.") |

**Screens**

| Title | Shows | Buttons |
|---|---|---|
| Move to Synx | What the move does, the steps, the switch **Also remove the old plugin's traces** (on; turning it off strikes out its step) and "Nothing is overwritten or deleted: …" | **Later**, **Move to Synx** |
| Moving to Synx | The step at work, its progress, or its question | **Hide**: "You can close this window: the move goes on, and the Synx panel brings it back." |
| The move stopped | What went wrong, and "The finished steps stay done: Try again goes on from the step that stopped." | **Close**, **Open settings**, **Try again** |
| Your vault is in Synx | One line per step done, for example `Brought over 12 files from the old plugin (840 already here, 3 kept next to yours as conflict copies).` | **Uninstall Google Drive Sync** (while the old plugin is installed), **Done** |

**Uninstall Google Drive Sync** removes the old plugin through Obsidian's plugin manager, only while it is disabled. If Obsidian offers no way to, the window says "Obsidian did not let Synx uninstall it. Uninstall Google Drive Sync in Settings → Community plugins."

The move belongs to Synx, not to the window: closing the window does not stop it, and opening the window again shows where it is. Disabling or reloading Synx ends it. Start it again from the panel, settings or the command: steps already done finish at once.

## When Synx syncs

Only one sync runs at a time. Requests that arrive during a sync are remembered and handled when it ends.

| Trigger | When the sync runs | With **Sync automatically** off | While paused |
|---|---|---|---|
| Obsidian starts | 1.5 s after the workspace is ready | yes | no |
| You create, edit, delete or rename a file | 3 s after the last change; during continuous editing at least every 30 s; not before an error wait ends, except after a server error, see [Automatic waits](#phases) | no | no |
| Timer | after the check interval (±10%) following the previous sync | no | no |
| You return to Obsidian (the window becomes visible) | at once, but not before an error wait ends; when **Offline**, at once | no | no |
| You open a file | at once, at most once every 15 s, not before an error wait ends | no | no |
| The network comes back | at once, only after an **Offline** failure | yes, once | no |
| Follow-up after a sync that left work | 1 s; doubles while follow-ups achieve nothing (1, 2, 4, … s) up to the check interval. While you are typing, a follow-up waits for the 3-second pause like the edit. | yes, until one achieves nothing | no |
| Deletions from other devices wait for Google Drive to confirm its listing (after a start, a reset or a folder switch) | once, when a confirming listing is possible (about 20 s after the first listing), whatever the follow-up wait; once per sync started by a trigger above | yes | no |
| Settings change, sign-in, deletion decision, **Retry now**, end of an import, reset or folder creation | about 1 s later | yes | no |
| **Sync now**, **Resume** | at once; clears error waits | yes | **Sync now**: one sync |

Automatic triggers do nothing in **Not signed in**, **Sign-in needed**, **Setup needed** and **Not syncing**.

**Inside a sync**

- Changes in Drive are read from Drive's change feed. The whole folder is listed again every 30 minutes and whenever the feed is unclear.
- On this device, only files whose size or modification time changed are read and checksummed. Without any file events, Synx still rescans the vault at least every 10 minutes.
- Up to four transfers run at once; files over 8 MB are uploaded, downloaded and checksummed one at a time, to bound memory use. Renames come first, then content (uploads, downloads, conflicts), then deletions, so a failed upload never leaves a file deleted on both sides.
- **Files you are working on**: Synx does not replace, rename or delete a file that changed in the last 10 seconds (in the editor or by another app), or a file open in a non-Markdown editor (canvas, Bases, plugin views) in the tab in front or in the focused view, including a sidebar, and for 10 seconds after you leave such an editor. That step waits for a later sync. Uploads are not delayed.
- New files are created on Drive under an ID Synx chose beforehand. If the answer to a create is lost, the next sync looks the file up by that ID instead of uploading it a second time.
- After every upload into an existing Drive file, Synx checks the file's version history for a version from another device that the upload replaced, and saves it as a [recovered version](#conflict-copies-and-other-generated-names). After every move to the Drive trash, Synx looks at the file again and takes it back out of the trash if another device changed or renamed it meanwhile. Both checks are recorded before the request is sent (see [Sync state](#sync-state)); one that cannot run right away runs in later syncs, also after a restart, with growing waits (30 seconds up to an hour). An upload check that still has no answer after a week is given up with a warning in the debug log.
- Network requests time out after 60 seconds (30 seconds for requests to Google's sign-in service). Transfers get 60 seconds plus 1 second per 32 KiB. After a transfer times out, later transfers in the same session get more time, doubling up to eight times as much. The limit for one transfer never drops below 30 minutes or below 60 seconds plus 1 second per 16 KiB, and is never more than 3 hours.
- A request that timed out may still be running at Google and cannot be cancelled. Synx leaves that file alone until the request ends: at most 15 minutes, or the request's own time limit plus 5 minutes if that is longer. Meanwhile the panel shows "Waiting for an earlier request to Google Drive to finish". These waits survive a reload of Synx, but not an Obsidian restart.

### Stopping a sync

**Pause**, sign-out, disabling or reloading Synx, and tasks that need sync to be idle (a reset, folder creation, an import, switching to a new sign-in) stop a running sync at once, also in the middle of a long transfer. Obsidian cannot cancel a request that is already on its way, so Synx stops waiting for it: the transfer keeps running in the background and uses bandwidth until it ends, and Synx leaves its file alone until then (see above). A sync stopped this way is not a failure: the status says "Sync paused", "Not signed in" or "Sync interrupted", nothing is shown in red, and the next sync is not delayed by an error wait.

## How changes are decided

Synx compares three states of each file: this device, Google Drive, and the **base**, the state both sides had at the last sync. Files are compared by content (MD5 checksum). Modification times only tell Synx which files to re-read; a newer time never wins on its own.

**Tracked files** (a base exists)

| This device | Google Drive | Result |
|---|---|---|
| unchanged | unchanged | nothing |
| changed | unchanged | uploaded |
| unchanged | changed | downloaded |
| changed | changed, same content | records updated; nothing transferred |
| changed | changed, different content | conflict: the Drive version stays, this device's version is saved as a [conflict copy](#conflict-copies-and-other-generated-names) |
| changed | changed by another device while this device uploads | the upload replaces the other version in Drive; Synx recovers it from the version history and saves it as a [recovered version](#conflict-copies-and-other-generated-names) |
| deleted | unchanged | moved to the Drive trash, once the deletion is confirmed |
| deleted | changed | the changed version is downloaded again: an edit beats a deletion |
| deleted | renamed on another device | downloaded under its new name |
| unchanged | deleted | moved to the trash on this device, once the deletion is confirmed |
| changed | deleted | uploaded again as a new file: an edit beats a deletion |
| deleted | deleted | records removed |
| renamed or moved | not deleted | renamed in Drive; content differences are then handled as above |
| not renamed | renamed or moved on another device | renamed on this device; content differences are then handled as above |

**Files without a base** (new files, or after a [safe first sync](#safe-first-sync) start)

| This device | Google Drive | Result |
|---|---|---|
| exists | missing | uploaded |
| missing | exists | downloaded |
| exists | exists, same content | linked without any transfer |
| exists | exists, different content | conflict copy, as above |

**Special cases**

- When both sides changed (or neither has a base) and one version is empty (0 bytes) while the other is not, the non-empty version wins without a conflict copy.
- For `.md` files, two versions that differ only by the old plugin's `lastSync:` property count as equal. The Drive version is kept and no copy is made.
- Renaming a folder renames each file in it in Drive, one request per file.
- Letter-case-only renames (`note.md` → `Note.md`) are supported. They pass through a temporary name; if Obsidian closes in between, Synx renames the file back at the next start and the next sync renames it properly.
- When two files swap names on another device, one of them is parked under a temporary name for one sync (see [generated names](#conflict-copies-and-other-generated-names)).
- **Same name twice in Drive** (for example, two devices uploaded a new file with the same name at almost the same moment): the earliest-created file keeps the name. A duplicate with the same content is moved to the Drive trash. A duplicate with different content is renamed to `<name> (conflict <id>).<ext>`, identically on every device. The activity list counts this as "duplicate fixed".

### Deletion safeguards

1. **Confirmed local deletion.** A file missing on this device counts as deleted only if Obsidian reported the deletion while Synx was running, or the file has been missing for at least 60 seconds.
2. **Confirmed Drive deletion.** A file missing from a Drive listing is not yet a deletion. Synx looks the file up by its ID right before acting. After a start, a reset or a folder switch, deletions made on other devices are applied only after a second listing at least 20 seconds later.
3. **Unchanged content.** A deletion is carried out only if the other side has not changed since the last sync. Otherwise the edit wins. In Drive this is checked right before the file goes to the trash and once more right after: if another device changed or renamed the file in between, Synx takes it out of the Drive trash again.
4. **Incomplete view.** If at least 3 tracked files and more than half of all tracked files are missing on one side, all deletions of that sync are held ("Part of the vault looked missing…"). This cannot be turned off.
5. **Many deletions.** See [Review large deletions](#review-large-deletions).
6. **Trash only.** On this device, deleted files go to the system trash, or to the vault's `.trash` folder if the system trash is not available. This happens regardless of Obsidian's **Deleted files** preference. In Drive, files go to the Drive trash, where Google keeps them for 30 days. Synx never deletes permanently.
7. **Folders.** Folders that Synx's own deletions or renames leave empty on this device go to the trash as well: the system trash, or the vault's `.trash` folder if the system trash is not available. A folder is moved only if it is really empty on disk.

### Safe first sync

A sync without any base records. It happens on a new device, after [Reset sync state](#reset-sync-state), after switching [Folder name](#folder-name), after signing in with another Google account, with a build that uses another Google client, and when the sync state is unreadable or belongs to another device.

In a safe first sync nothing is deleted: files on one side only are copied to the other, equal files are linked by checksum without a transfer, and different files are kept twice.

The sync state records the device (a random ID stored outside the vault), the Google account and the Google client it belongs to. If you copy a vault together with its `.obsidian` folder to another computer, Synx there notices that the state is not its own, drops it, and does a safe first sync.

## Exclusion rules

Rules are entered in [Do not sync](#do-not-sync), one per line. They are compared with vault paths: relative to the vault root, with `/` between folders and no leading slash, for example `Daily/2026-12-05.md`.

### Syntax

| Form | Meaning |
|---|---|
| `name` (no `/` inside) | Any file or folder named `name`, at any depth. For the file name it also matches the name without its last extension, so `Templates` also excludes `Templates.md`. |
| `folder/name` (a `/` inside) | Anchored at the vault root: that path and everything below it. |
| `/name` or `./name` | Anchored at the vault root, even for a single name. |
| `*` | Any characters within one name (does not cross `/`). |
| `**` | Any characters, across folders. `**/` matches zero or more folders. |
| `?` | Exactly one character, not `/`. |
| `contains:text` | Any path that contains `text` anywhere, as plain text. |
| `# comment` | Ignored. A line is a comment when it starts with `#`. |
| empty line | Ignored (and removed when you select **Apply**). |

**Matching rules**

- All rules ignore letter case, including the `contains:` prefix itself (`Contains:` works).
- Spaces at both ends of a line are removed.
- Backslashes are treated as `/`: `Daily\Archive` equals `Daily/Archive`.
- A trailing `/` is removed. Unlike `.gitignore`, `Templates/` therefore also matches a file named `Templates.md`.
- Repeated slashes are collapsed, Unicode is normalised (NFC) and non-breaking spaces count as spaces, so names typed on different systems match.
- Brackets, `!` and other characters are literal. There are no character classes (`[abc]`) and no negation: a rule cannot re-include what another rule excludes.
- A `contains:` rule keeps slashes at either end: `contains:Archive/` matches `Archive/x.md` but not `Archived ideas.md`. An empty `contains:` is ignored.

### Examples

| Rule | Excludes | Does not exclude |
|---|---|---|
| `Templates` | `Templates/Daily.md`, `Notes/Templates/x.md`, `Templates.md`, `notes/templates.md` | `My Templates/x.md`, `Templates2.md` |
| `Daily/Archive` | `Daily/Archive/2024.md`, `daily/archive/photo.png` | `Notes/Daily/Archive/x.md`, `Daily/Archive.md`, `Daily/Archived/x.md` |
| `/Templates` | `Templates/x.md` | `Notes/Templates/x.md`, `Templates.md` |
| `*.mp4` | `clip.mp4`, `Media/Clip.MP4`, `clip.mp4.txt` | `clip.mp4a` |
| `Daily/*.md` | `Daily/2026-12-05.md` | `Daily/2026/12-05.md` |
| `Daily/**/*.png` | `Daily/a.png`, `Daily/2026/12/a.png` | `Notes/a.png` |
| `**/drafts` | `drafts/x.md`, `a/b/drafts/x.md` | `drafts.md`, `my drafts/x.md` |
| `?ote.md` | `Note.md`, `vote.md` | `Notes.md` |
| `contains:draft` | `Drafts/x.md`, `notes/my-draft.md`, `Overdraft.md` | `Notes/final.md` |
| `contains:Archive/` | `Archive/x.md`, `Old Archive/x.md` | `Archived ideas.md` |
| `contains:/` | every file inside any folder | files at the vault root |
| `*` or `**` | every file | – |

**Edge cases**

- `*.mp4` also excludes `clip.mp4.txt`, because a rule without `/` is also tested against the file name minus its last extension (`clip.mp4`).
- Anchored rules (with `/`, or a leading `/`) are not tested without the extension: `Daily/Template` does not exclude `Daily/Template.md`. Write `Daily/Template.md` or `Daily/Template*`.
- A file whose name starts with `#` cannot be matched by a plain rule, because the line would be a comment. Use `?tag.md` or `contains:#tag`.
- `contains:` matches anywhere in the path, so short texts catch more than you may expect (`contains:art` matches `Party.md`).

### What exclusion does

- An excluded file is never uploaded, downloaded or renamed, and Synx never deletes it on this device. Excluding a file that was already synced deletes nothing. Synx just stops syncing it. The only deletion that still travels is one you make yourself (see below).
- Exclusion rules are per device. Other devices sync the file as usual unless they have the same rule.
- Moving a synced file into an excluded folder in Obsidian leaves the Drive copy under its old name, so other devices keep the file at its old place. If you move it while Obsidian is not running (for example with a file manager), Synx only sees that the file disappeared and treats it as deleted: the Drive copy goes to the Drive trash, and other devices delete theirs.
- Deleting, on this device, a synced file that is now excluded: if its Drive copy is unchanged and still has the name of the last sync, the deletion reaches the Drive trash, as for any synced file. If another device renamed or edited it, Synx only forgets it, and it comes back here as a new file.
- If another device moves a synced file into a folder that this device excludes, the file is moved to the trash here, like a deletion. If you edited it here, your version is uploaded again as a new file instead.
- Removing a rule: the next sync includes the files again. Files that still have a sync record continue as usual. The others are compared as in a [safe first sync](#safe-first-sync): files on one side only are copied, equal files are linked, and different files are kept twice.

### Built-in exclusions

These apply always and cannot be changed:

- Hidden files and folders: any path with a part that starts with `.`. This includes the configuration folder (`.obsidian` by default), `.trash`, `.git` and files such as `.DS_Store`.
- Files the old Google Drive Sync plugin kept at the vault root, matched exactly: `pendingSync-gdrive-plugin`, `error-log-gdrive-plugin.md`, `verbose-log-gdrive-plugin.md`, and the folder `.attachment-tracking-obsidian-gdrive-sync/`.

In addition, while [Sync attachments](#sync-attachments) is off, every file that is not `.md`, `.canvas` or `.base` is excluded.

Files over the [size limit](#largest-file-to-sync-mb) are not excluded but skipped, and listed in the panel.

## Conflict copies and other generated names

Synx never merges file contents. When two versions must both be kept, it saves one under a new name next to the original. These names can appear:

| Name | Created when | Contains | Synced |
|---|---|---|---|
| `<name> (conflict YYYY-MM-DD abcdef).<ext>` | a file changed differently on both sides | this device's version; the Drive version stays under the original name | yes |
| `<name> (conflict YYYY-MM-DD abcdef).<ext>` (a **recovered version**) | this device's upload replaced a version that another device had uploaded moments before | the other device's version, downloaded from the file's version history in Drive; this device's version stays under the original name. At most the three newest replaced versions per upload are recovered; a warning in the debug log names any more. | yes |
| `<name> (conflict YYYY-MM-DD abcdef).<ext>` | the [import](#bring-over-files-from-the-old-plugin) found a different version | the old plugin's version; your file stays under the original name | yes |
| `<name> (conflict ABCD1234).<ext>` | two files in Drive had the same name (ignoring case) and different content | the later-created file, renamed in Drive | yes |
| `<name> (conflict).<ext>`, `<name> (conflict 2).<ext>`, … | a file renamed on another device needs a name that an unsynced local file has | the local file, moved aside | yes, as a new file |
| `<name> (sync-rename abcd1234).<ext>` | two files swapped names on another device | temporary; renamed again by the next sync | – |
| `<name>.sync-rename-<suffix>` | during a letter-case-only rename | temporary; renamed back at the next start if interrupted | – |

**The dated form in detail**

- `YYYY-MM-DD` is the modification date of the saved version, in this device's time zone. For recovered versions it is the date that version was saved in Drive; for import copies, the date the old file was last modified in Drive.
- `abcdef` is the first six hexadecimal characters of the saved version's MD5 checksum.
- If that name is taken by other content, a number is added inside the parentheses: `Idea (conflict 2026-12-04 1a2b3c 2).md`.
- The same version always gets the same name. If a sync is interrupted and repeated, it reuses the copy instead of making a second one.
- `<ext>` is the part after the last dot: `archive.tar.gz` becomes `archive.tar (conflict 2026-12-04 1a2b3c).gz`. A file without an extension gets no extension: `README (conflict 2026-12-04 1a2b3c)`.
- The copy is in the same folder as the original.

**The Drive duplicate form**: `ABCD1234` is the first eight letters and digits of the duplicate's Google Drive file ID. Every device computes the same name, so the rename happens once.

**No copy is made** when both versions are equal, when one version is empty (the non-empty one wins), or when two `.md` versions differ only by the old `lastSync:` line.

**Example**: you edit `Projects/Plan.md` on a laptop and on a phone while both are offline. The phone syncs first, so Drive has the phone's version. When the laptop syncs, `Projects/Plan.md` gets the phone's version and the laptop's version is saved as `Projects/Plan (conflict 2026-12-05 9f86d0).md`. The copy is uploaded, and the phone downloads it with its next sync.

**Resolving**: compare the two files, keep what you need, and delete the copy. The deletion syncs like any other. A recovered version holds the other device's edits, which are not in the original file: compare before you delete it. The Sync panel lists copies made since Obsidian started, recovered versions separately (see [Needs your attention](#needs-your-attention)).

## What is stored where

| What | Where | Notes |
|---|---|---|
| Settings | `<config folder>/plugins/synx/data.json` | per device; never synced by Synx; never holds a token |
| Copy of an unreadable settings file | `<config folder>/plugins/synx/data.corrupt-<date and time>.json` | made when `data.json` cannot be read; see [Settings file problems](#settings-file-problems) |
| Synx sign-in token | Obsidian's secure storage (Obsidian 1.11.4+); otherwise Obsidian's local storage on this device; never `data.json` | see [Secure storage](#secure-storage) |
| Old plugin's token (import only) | same as above | deleted after a complete import or **Not needed** |
| Device ID | Obsidian's local app storage on this device, outside the vault | a random ID for this device and vault |
| Sync state | `<config folder>/plugins/synx/sync-state.a.json` and `sync-state.b.json` | see [Sync state](#sync-state) |
| Requests in flight | `<config folder>/plugins/synx/sync-state.flight.a.json` and `sync-state.flight.b.json` | see [Sync state](#sync-state) |
| Debug log | memory only (last 1,000 debug and info entries, plus the last 250 warnings and errors) | copied only when you ask |
| Short-lived access token | memory only | |
| Panel lists: conflicts, activity, failing files, held deletions | memory only | empty after a restart; failures and held deletions are found again by the next syncs |
| Pause | memory only | cleared by a restart |
| Your files | Google Drive, `Synx/<folder name>/` | see [Google Drive layout](#google-drive-layout) |
| Files deleted by sync | system trash or the vault's `.trash`; Drive trash | |
| Conflict copies | next to the original, in the vault and in Drive | |

`<config folder>` is `.obsidian` unless you changed it in Obsidian. `plugins/synx` is Synx's plugin folder.

### data.json

Synx's settings file. It is read and validated at start: out-of-range numbers are clamped into range, values of the wrong type are replaced by defaults. When the file is changed while Synx runs (by Obsidian Sync from another device, or by hand), Synx reads it again and uses the new settings without a restart. A file that cannot be read at all is never written over (see [Settings file problems](#settings-file-problems)). It never holds a sign-in token: a token found in it at start, for example from an earlier build, is moved to [secure storage](#secure-storage) and the file is saved without it.

| Key | Type | Default | Meaning |
|---|---|---|---|
| `schemaVersion` | number | `2` | Format version. |
| `autoSync` | boolean | `true` | [Sync automatically](#sync-automatically). |
| `pollIntervalSec` | number | `30` | [Check Google Drive every (seconds)](#check-google-drive-every-seconds), 10–3600. |
| `syncAttachments` | boolean | `true` | [Sync attachments](#sync-attachments). |
| `maxFileSizeMB` | number | `50` desktop, `20` mobile | [Largest file to sync (MB)](#largest-file-to-sync-mb), 1–1024. |
| `excludedPaths` | string array | `[]` | [Do not sync](#do-not-sync) rules. |
| `remoteVaultName` | string | `""` | [Folder name](#folder-name); empty means the linked folder, or the vault name before the first link. Filled in with the linked folder's name after the first link. |
| `joinApprovedFolderId` | string or `null` | `null` | Drive ID of the existing folder you agreed to sync with ([Sync with the existing folder?](#sync-with-the-existing-folder)), or of the folder this device is linked to. |
| `joinApprovedBy` | string or `null` | `null` | The device ID the approval above belongs to. An approval with another device's ID (a `data.json` copied from elsewhere) does not count. |
| `confirmMassDeletion` | boolean | `true` | [Review large deletions](#review-large-deletions). |
| `debugLogging` | boolean | `false` | [Debug logging](#debug-logging). |
| `legacyRefreshUrl` | string or `null` | `null` | The old plugin's token server, exactly as it was set there; `null` when it used its default server. Not shown in settings. |
| `legacySignInUrl` | string or `null` | `null` | The old plugin's sign-in page, as above. |
| `legacyVaultFolderId` | string | `""` | Drive ID of the old plugin's vault folder, taken from its settings. |
| `legacyImport` | `"none"`, `"pending"`, `"done"`, `"dismissed"` | `"none"` | Import state; see [Bring over files from the old plugin](#bring-over-files-from-the-old-plugin). |
| `legacyImportSummary` | string | `""` | The last import's summary line. |
| `legacyImportDetails` | string array | `[]` | The last import's per-file lines, up to 500. |

### Settings file problems

If `data.json` exists but cannot be read (it does not parse, is empty or holds no settings), Synx never writes over it: it may hold your exclusion rules and folder name. When it can, Synx saves a copy as `data.corrupt-<date and time>.json` next to it. A **Configuration file** section appears at the top of the settings tab with **Synx's settings could not be read** and the message:

`Synx could not read its settings file (data.json: <error>). A copy of it was saved as data.corrupt-<date and time>.json. <effect> Fix the file and reload it, or reset the settings.`

where `<effect>` is:

- at startup: "Sync waits, so that nothing is synced with default settings." The status is **Not syncing**. The settings of the old plugin are not imported again.
- when the file breaks while Synx runs: "Sync goes on with the settings in use, but changes to the settings cannot be saved until the file is fixed." Changing a setting then fails with `Not saved: The settings file could not be read, so nothing is saved over it. Fix it and reload it, or reset the settings (Settings → Synx).`

Either way the indicator shows the badge, and the Sync panel lists the problem.

| Button | Effect |
|---|---|
| **Reload settings file** | Reads `data.json` again ("Reading…"). If it still cannot be used: `The settings file still cannot be read: <error>`. If the file was deleted, Synx starts from the default settings. |
| **Reset settings** | Asks "Reset Synx's settings?" ("The settings file is replaced with the default settings. The exclusion rules, the folder name and every other setting in it are gone; the copy made of the broken file, if there is one, stays next to it. Sync then runs right away with the default settings and no exclusion rules. If some files must not be uploaded, copy the rules from the broken file into a fixed one and reload it instead."). Confirm with **Reset settings**. |

### Secure storage

Sign-in tokens are never kept in `data.json` or anywhere else in the vault folder. Synx keeps them on this device, in the first of these places that works:

1. Obsidian's secret storage (Obsidian 1.11.4 and later);
2. Obsidian's local storage for this vault (Obsidian 1.8.7 and later);
3. the app's browser storage, under a key of this vault;
4. memory only: the sign-in lasts until Obsidian closes, and settings say so.

Settings show a note when the sign-in is not in secret storage (see [Google account](#google-account)), and the [debug log](#copy-debug-log) header names the place.

There is one entry for Synx's own sign-in and, while an import is possible, one for the old plugin's sign-in. Both entries are named after the random device ID, so a copy of the vault opened on the same computer has its own entries and does not share this vault's sign-in. A token found in `data.json` at start (from an earlier build, or taken over from the old plugin's settings) is moved to this storage, and `data.json` is saved without it.

The old plugin kept its own sign-in in plain text in its `data.json`, inside the vault. Synx blanks it there once the import is complete or not needed and the old plugin is disabled (see [Bring over files from the old plugin](#bring-over-files-from-the-old-plugin)).

### Sync state

Two files, `sync-state.a.json` and `sync-state.b.json`, in Synx's plugin folder. Each write goes to the older of the two, with a generation number and a checksum, so an interrupted write never destroys the previous state. During a sync, changes are saved at most every 15 seconds and once more when the sync ends. If both files are unreadable, or were written by an older format, the next sync is a [safe first sync](#safe-first-sync).

The state contains:

- who it belongs to: the device ID, the Google account's permission ID and the Google client ID of the build;
- the link to Drive: the IDs of the `Synx` folder and the vault folder, and the vault folder's name;
- for each tracked file, keyed by vault path: its Drive file ID, MD5 checksum, size, local modification time and its name in Drive at the last sync;
- deletions that still have to reach Drive after another file was renamed onto the deleted file's path, keyed by Drive file ID;
- requests whose outcome or check is not settled yet: new files whose create may or may not have reached Drive, damaged uploads still to be moved to the Drive trash, uploads whose [version-history check](#when-synx-syncs) has not run, and moves to the Drive trash that have not been looked at again.

Because the state is saved only every few seconds during a sync, the records of requests about to be sent are also written, before each create, upload into an existing file and move to the trash, to two small files of their own: `sync-state.flight.a.json` and `sync-state.flight.b.json`. At the next start, Synx adds their records to the state, unless they are older than the state or belong to another folder. If writing them fails, the request is sent anyway and a warning is logged.

It contains no file contents and no tokens.

### Google Drive layout

```text
My Drive
└── Synx                              one folder for all vaults
    ├── My Vault                      one folder per vault (Folder name)
    │   ├── Welcome.md
    │   ├── Daily/2026-12-05.md       a single file whose name is the vault path
    │   └── Attachments/photo.png
    └── Work Notes
        └── …
```

- Inside a vault folder, files are stored flat. Each file's name in Drive is its full vault path, with `/` between folders. There are no subfolders in Drive.
- Empty folders are not stored.
- Synx sees only files it created itself (the `drive.file` permission). Files you add to this folder through the Drive website or another app are invisible to Synx: they are neither synced nor deleted.
- Synx uploads files with a regular file type derived from the extension and never lets Drive convert them to Google Docs.
- Google Drive's own version history applies to these files as to any other Drive file.

## Limits

### Files

| Area | Limit |
|---|---|
| File size | Up to [Largest file to sync (MB)](#largest-file-to-sync-mb): 1–1024 MB, default 50 MB on desktop and 20 MB on mobile. Larger files are skipped on both sides and listed. |
| File types | Any type. With [Sync attachments](#sync-attachments) off, only `.md`, `.canvas` and `.base`. |
| Google Docs, Sheets, Slides, shortcuts, files without a checksum | Never synced. Synx cannot see such items unless it created them, which it never does. If the Drive item of a tracked file becomes one, both sides are left alone and the panel lists it. |
| Files added to the Drive folder by other means | Invisible to Synx (see [Google Drive layout](#google-drive-layout)). |
| Hidden files and folders, the configuration folder | Never synced. Plugins, themes and Obsidian settings are not synced. |
| Empty folders | Not synced. |
| Folder renames | Each file in the folder is renamed in Drive separately. |
| Unreadable files | A file that cannot be read while Synx scans the vault (locked by another app, changing while read) is skipped for that sync without a panel entry and tried again in the next. The [debug log](#copy-debug-log) records `Skipping <path> this cycle: <reason>`. |

### File names

Names that come from Drive are checked before Synx writes anything. A name that fails is not synced to this device and appears under **Not synced right now** with one of these reasons:

| Reason | Rule |
|---|---|
| `absolute` | The name starts with `/`, `\` or a drive letter such as `C:`. |
| `empty` | The name is empty. |
| `traversal` | A part of the path is `.` or `..`. |
| `hidden` | A part of the path starts with `.`. |
| `config-dir` | The path is inside the configuration folder. |
| `invalid-chars` | A part contains control characters. On Windows also: any of `<` `>` `:` `"` `\|` `?` `*`, a part ending in `.` or a space, or a reserved name: `CON`, `PRN`, `AUX`, `NUL`, `COM0`–`COM9`, `LPT0`–`LPT9`, in any case and with any extension. |
| `too-long` | The path is longer than 1024 characters, or one part is longer than 255 bytes in UTF-8. |

- The Windows rules are applied only on Windows. A note named `aux.md` created on a Mac syncs to Drive and to other Macs, but not to Windows devices, where it is listed.
- On other systems, including Android, Synx does not check system-specific naming rules in advance. If the device's storage refuses a name, the download fails and the file is listed as failing in the panel.

### Letter case

On case-insensitive file systems (Windows and macOS by default), file names that differ only in letter case cannot both exist. Synx treats such names as one name on every system:

- When a file from Drive would land where a file with a different-case name already exists here, it is not synced and the panel shows `Not synced: "<other path>" differs only in letter case`.
- On a case-sensitive file system (for example on Linux), two local files whose names differ only in case can exist. Only one is paired with the Drive file; the other is listed and uploaded as a separate file. Drive then has two names that differ only in case, which Synx resolves like [same-name duplicates](#how-changes-are-decided): an identical copy goes to the Drive trash, a different one is renamed to `<name> (conflict <id>).<ext>`.

### Sync behaviour

- **No text merging.** Edits to the same file on two devices between syncs produce a conflict copy, not a merged file.
- **Not real time.** Changes from other devices arrive with the next check: every 30 seconds by default, every 10 seconds at the fastest, and at once when you return to Obsidian.
- **Mobile apps sync only while Obsidian is open.** iOS and Android do not let plugins run in the background.
- **One Google client for all devices.** Every device must use a Synx build with the same Google OAuth client, as all official releases do. Builds with another client see none of the files.
- **Overwrite window.** Synx checks that the Drive version is unchanged right before uploading, but Drive offers no atomic check-and-write. If another device uploads the same file in between (a long transfer makes this window longer), that version is replaced. Synx then recovers it from the file's version history as a [recovered version](#conflict-copies-and-other-generated-names). Not recovered: a version replaced by an upload that Synx had stopped waiting for (after a timeout or a pause) and that landed only after its check had run. Google Drive still keeps such a version in the file's version history.
- **Large files on slow connections.** A transfer moves the whole file in one request and must finish within its time limit, at most 3 hours (see [When Synx syncs](#when-synx-syncs)). Uploads in resumable parts are not implemented: an interrupted transfer starts again from the beginning, and a file too large to move within 3 hours on the connection never syncs. Synx also holds the whole file in memory while transferring it.
- **Stopped transfers.** A transfer that a pause or reload stopped waiting for keeps running in the background until it ends, because Obsidian cannot cancel it.
- **Other sync tools.** Using Synx together with another sync service (iCloud, Syncthing, Obsidian Sync) on the same vault is not supported. It can create extra conflict copies.
- **The old plugin.** Synx does not sync while Google Drive Sync is enabled in the same vault. Running Google Drive Sync for the same vault on another device is not supported either; move all devices to Synx.

## Messages and remedies

Messages are listed by where they appear. Text in `code` is quoted exactly; placeholders are in angle brackets.

### Status messages

Shown in the panel header under the phase label, in **Recent activity** for failures, and in **Needs your attention** where noted.

| Message | Phase | Meaning | What to do |
|---|---|---|---|
| `Starting…` | Not synced yet | Synx started; the first sync has not finished. | Wait. |
| `Checking the folder on Google Drive…` | Not synced yet | The first link to an existing folder waits for a second listing, about 20 seconds after the first, to tell whether the folder holds files. Nothing is synced meanwhile. | Wait. See [Sync with the existing folder?](#sync-with-the-existing-folder) |
| `Synced` | Synced | Everything is up to date. | Nothing. |
| `Synced, 1 file not synced` / `Synced, <N> files not synced` | Synced (warning colour) | The sync finished, but some files failed or wait for an earlier request or a pause. | See the files under **Not synced right now** or **Needs your attention**. |
| `1 deletion needs review` / `<N> deletions need review` | Synced | Deletions are on hold. | **Review**. |
| `Sync interrupted` | Synced (or Not synced yet) | A sync was stopped so that a task could run: a reset, folder creation, an import, or switching to a new sign-in. Not a failure. | Nothing; the next sync continues. |
| `Syncing…` / `Syncing <done>/<total>` | Syncing | A sync is running. | Nothing. |
| `Sync paused` | Paused | You paused sync. | **Resume**. |
| `Sync paused (last attempt failed: <message>)` | Paused | A sync that ran or ended during the pause failed. | See `<message>` in this table. |
| `Not signed in` | Not signed in | No sign-in on this device. | Settings → **Sign in with Google**. |
| `Offline – will retry` / `Offline` | Offline | Google could not be reached, or a request timed out. "will retry" appears when automatic sync is on. | Check the connection. Synx retries on its own; with automatic sync off, select **Sync now**. |
| `Sign-in expired or was revoked. Sign in again.` | Sign-in needed | Google refused the stored sign-in (expired, revoked, for example by **Disconnect** on another device, or issued to another client). | **Sign in again** in the panel or in settings. |
| `Google Drive access was not granted. Sign in again and allow access to Drive files.` | Sign-in needed | The sign-in lacks Drive access. | **Sign in again** and leave Drive access ticked on Google's consent screen. |
| `Google Drive storage is full` | Sync error | Drive refused an upload because your Google storage is full. Uploads stop for that sync; downloads and deletions continue. | Free space in your Google account (files in the Drive trash count too) or add storage. Uploads resume on their own. |
| `Google Drive asked to slow down – waiting` / `Google Drive asked to slow down` | Sync error | Google rate limit. | Nothing; Synx waits as long as Google asks. |
| `No vault named "<name>" on Google Drive` | Setup needed | No `Synx/<name>` folder was found. | On the first device: **Create and upload this vault**. On other devices: check that **Folder name** matches the first device and that you use the same Google account. |
| `The folder "Synx/<name>" on Google Drive was deleted or moved to the trash` | Setup needed | The linked folder is gone. | Restore it from the Drive trash, or select **Create and upload this vault** to start a new one (a safe first sync follows). |
| `"Synx/<name>" already exists on Google Drive and holds <N> files; confirm that this vault should sync with it` | Setup needed | The first link to an existing folder waits for you. The panel and settings show the question instead of this message. | Answer [Sync with the existing folder?](#sync-with-the-existing-folder) |
| `"Synx/<name>" already exists on Google Drive, and Google Drive cannot tell yet whether it holds files; confirm that this vault should sync with it` | Setup needed | As above, when the folder's listing is still empty and not confirmed (a link you started yourself). | As above. |
| `This Synx build cannot sign in to Google (OAuth client problem). Update Synx or report it.` | Sync error (also in Needs your attention, with the badge) | Google refused the build's sign-in client itself (for example `invalid_client`, `deleted_client`, `invalid_scope`), or the build has no Google client and found a stored sign-in. Retried every 5 minutes. | Install the current official release. If it persists, report it with **Copy debug log**. |
| `Synx could not read its settings file (data.json: <error>). …` | Not syncing at startup (also in Needs your attention) | See [Settings file problems](#settings-file-problems). | **Reload settings file** or **Reset settings**. |
| `The old Google Drive Sync plugin is enabled. Disable or uninstall it: two sync plugins would overwrite each other's changes.` | Not syncing (also in Needs your attention) | Google Drive Sync (`obsidian-gdrive-sync`) is enabled in this vault. | **Open community plugins** and disable or uninstall it. Sync starts within about 3 seconds, without a restart. |
| `Sync could not start: <error>` | Not syncing (also in Needs your attention) | Starting failed. | **Try again**. If it fails again, **Copy debug log** and report it. |
| `<operation> failed: HTTP <status> <reason> – <detail>` | Sync error | Google Drive returned an error for a whole-sync step. `<operation>` is a Drive call such as `listFolder` or `listChanges`. 5xx errors are Google server problems. | Usually nothing; Synx retries. If it persists, copy the debug log and report it. |
| `Drive change feed is inconsistent; will retry` | Sync error | Drive's change feed contradicted itself. | Nothing; Synx retries. |
| `<operation>: Drive returned an incomplete listing` | Sync error | Drive said its listing was incomplete. No deletions are based on it. | Nothing; Synx retries. |
| `<operation>: too many pages`, `about: no permissionId in response`, `getStartPageToken: no token in response`, `listChanges: response has neither page token` | Sync error | Unexpected answers from Drive. | Synx retries. If it persists, report it with the debug log. |
| `Token refresh failed: Google returned no access token`, `Sign-in changed repeatedly while refreshing the access token` | Sync error | Unexpected sign-in answers. | Synx retries. If it persists, sign out and in again. |

After a Google server error (HTTP 5xx) that only one file's request ran into, the sync stops without blaming that file, since Drive itself may be failing. When the same file stops two syncs in a row this way, it is listed as a failing file instead, and the rest of the vault syncs.

### Sign-in messages

Shown under **Google account** in settings.

| Message | Meaning | What to do |
|---|---|---|
| `Getting a code from Google…` | Asking Google for a code. | Wait. |
| `Could not reach Google. Check your connection and try again.` | No connection to Google. | Check the connection, then **Sign in with Google** again. |
| `This build's Google sign-in is not set up correctly. Please report this.` | Google refused the build's client. | Report it; install the current official release. |
| `Access to Google Drive was not allowed.` | You declined on Google's page. | Start again and allow access. |
| `The code expired before it was confirmed. Start again.` | The code timed out. | **Sign in with Google** again. |
| `The code was already used or expired. Start sign-in again.` | Google no longer accepts the code: it was used already, or it expired while an answer from Google was lost. | **Sign in with Google** again. |
| `Sign-in did not include access to Google Drive. Start again and allow it.` | Drive access was unticked on the consent screen. | Start again and leave Drive access ticked. |
| `Could not start sign-in: Google returned no code`, `Sign-in failed: Google returned no token` | Unexpected answer from Google. | Try again later. |
| `Could not start sign-in: HTTP <status> …`, `Sign-in failed: HTTP <status> …` | Google returned an error, for example a rate limit (429). | Try again later. |
| `Signing out…` | Sign-out in progress. | Wait. |
| `Disconnecting…` | **Disconnect** in progress. | Wait. |

### Google Drive folder messages

| Message | Where | Meaning |
|---|---|---|
| `The name cannot contain slashes.` | Folder name | Remove `/` and `\`. |
| `Choose another name.` | Folder name | `.` and `..` are not allowed. |
| `Unchanged: this vault syncs with "Synx/<name>".` | Folder name | Nothing to do. |
| `Saving…`, `Saved. Sync uses "Synx/<name>".` | Folder name | Done. |
| `Agreed. The next sync links this vault to the folder.` | Sync with the existing folder? | Your approval is saved. |
| `Creating…` | Create the folder | In progress. |
| `Could not create the folder: <error>` | Create the folder | See `<error>`; offline errors mean no connection. Try again. |
| `Looking on Google Drive…`, `There is no vault folder in "Synx" on Google Drive yet.` | Show existing folders | In progress; no folder found. |
| `Could not look on Google Drive: <error>` | Show existing folders | See `<error>`. Try again. |

### Per-file messages

Shown in the panel under **Needs your attention** (`Failing: <message>. Next try <when>.`, from the third failure) or **Not synced right now** (`Retrying <when>: <message>`, first and second failure). A failing file is retried after 30 seconds, then 1, 2, 4 minutes and so on, up to once an hour; the rest of the vault keeps syncing. **Retry now** retries at once.

| Message | Meaning | What to do |
|---|---|---|
| `"<path>" is a folder on this device, so the file with this name cannot be placed here` | A file from Drive has the same name as a local folder. | Rename or move the folder (or the file on another device), then **Retry now**. |
| `<path> is a file, not a folder` | A file from Drive needs a folder where a local file has that name. | Rename the local file, then **Retry now**. |
| `Upload of <path> was corrupted in transit` | Drive's checksum did not match the uploaded data. Synx uploads the file again. | Usually nothing. If it persists, check proxies or security software that alter traffic. |
| `Downloaded content of <path> does not match its checksum` | The download was damaged. The local file was not changed. | Usually nothing; it is retried. |
| `No free name for a conflict copy of <path>` | 100 conflict-copy names for this file are taken by other content. | Clean up old conflict copies of this file, then **Retry now**. |
| `Waiting for an earlier request to Google Drive to finish` | A request for this file timed out, or a pause or reload stopped waiting for it, but it may still be running at Google. | Wait. Synx gives up waiting after 15 minutes (or the request's own time limit plus 5 minutes, if longer) and lists the folder again. |
| `Moving the deleted file to the Google Drive trash failed: <message>` | A file you deleted here could not be moved to the Drive trash, after another file took its path. Shown under the old path. | Usually nothing; it is retried. After 5 failed attempts in a row Synx gives up: the deleted file stays on Google Drive, and the debug log says `Gave up moving the deleted <path> to the Google Drive trash after 5 attempts; it stays on Google Drive: <message>`. |
| `Another plugin or app keeps changing this file after each download` (shown as `Paused: keeps changing after every download`) | Something rewrites the file right after Synx downloads it, for example a formatter or a plugin that updates a timestamp. | Find what changes the file and turn it off for this file, or exclude the file. Then **Retry now**. |
| `<operation> failed: HTTP <status> <reason> – <detail>` | Drive refused a request for this one file (for example `createFile`, `updateFile`, `download`, `rename`, `trash`). | See the reason. If it persists, report it with the debug log. |
| A system error, for example `EACCES: permission denied …` or `EBUSY: resource busy or locked …` | The operating system refused to read or write the file. | Close the program that locks the file or fix its permissions, then **Retry now**. |

### Import and cleanup messages

Shown under the settings in **Moving from Google Drive Sync**.

| Message | Meaning | What to do |
|---|---|---|
| `Paste the old sign-in token first.` | No old token is stored or pasted. | **Open old sign-in page**, sign in with the old plugin's account, paste the token. |
| `Disable Google Drive Sync first (Settings → Community plugins), then import. While it is on, it moves the copies the import makes to the trash.` | The old plugin is enabled (also checked again right before the import starts). | Disable or uninstall the old plugin, then import. |
| `The old plugin was set up with the token server address "<address>", which is not a web address. Synx does not send the old sign-in anywhere else.` | The old plugin's token server address cannot be used. | Import on a device whose old plugin was set up with a usable address, or select **Not needed**. |
| `The old plugin was set up with a sign-in page address that is not a web address. Open your own token server's sign-in page instead.` | Shown instead of **Open old sign-in page**. | Get the token from your own token server's sign-in page. |
| `Import into a vault Synx already syncs?` | Confirmation before importing into a vault Synx has synced (see [Bring over files from the old plugin](#bring-over-files-from-the-old-plugin)). | **Import**, or **Cancel**. |
| `Looking for the old folder on Google Drive…`, `Importing… <done> of <total> files` | In progress. | Wait. |
| `No folder "<vault>" from the old plugin was found in that Google account. Was the old plugin signed in with another account, or was the vault renamed?` | The import looks for a folder with the vault's current name inside an `obsidian` folder, and found none. | Use a token from the account the old plugin used. If the vault was renamed since, give it its old name for the import. |
| `The old sign-in no longer works. Get a new token from the old plugin's sign-in page (<host>) and paste it.` | The old plugin's server refused the token itself (an HTTP 401, or an answer naming `invalid_grant`, `invalid_token`, `unauthorized_client` and the like). The stored token was deleted. Without a usable sign-in page address, the text reads `Get a new token and paste it.` | Get a new token from that page and paste it. |
| `Google Drive did not let the old sign-in read files. Get a new token from the old plugin's sign-in page (<host>), allow access to Google Drive there, and paste it.` | Google Drive refused the access the old server handed out, for lack of Drive permission. The stored token is kept. | Get a new token, allowing Drive access, and paste it in the field ("Another old sign-in token (optional)"), or leave the field empty to try the stored one again. |
| `Google Drive did not accept the old sign-in. Try again later, or get a new token from the old plugin's sign-in page (<host>) and paste it.` | Google Drive refused the access for another reason. The stored token is kept. | Try again later, or paste a new token. |
| `Could not reach Google Drive or the old sign-in server (<host>). Try again later.` | Offline, timeout, server error or rate limit, including other refusals by the old server (an HTML error page, other 4xx answers, an answer without a token). The token is kept. | Try again later. |
| `Synx was turned off or reloaded during the import. Run it again to finish.` | The import stopped because Synx was disabled or reloaded. Nothing was saved; the import stays pending. | Run **Import files** again. |
| `Import failed: <error>` | Another error. | See `<error>`; try again, or report it with the debug log. |
| `Last import <date and time>: … It stopped before the end: run it again to finish.` | The import was interrupted. | Run **Import files** again; finished files are recognised. |
| `Last import <date and time>: … Some files are not here yet (see the list). …` | Some files failed or were not brought over. | Fix what the details say and import again, or import on another device. Keep the old Google Drive folder until then. |
| `<path>: failed – <message>` | Details: this file failed. | Run the import again. |
| `<path>: not brought over – <reason>` | Details: this file was not imported, for a reason you can change. Reasons: `excluded by your rules on this device`, `larger than the size limit on this device`, `name not allowed on this system`, `name too long`, `the name is taken here by a folder or a file Obsidian does not list; the old version was not compared or copied`. | Change the rule or the size limit, free the name, or import on another device. |
| `<path>: kept both – the old version is "<copy>"` | Details: a different version was saved as `<copy>`. | Compare and keep what you need. |
| `<path>: skipped – <reason>` | Details: this file is not imported. Reasons: `unsafe name`, `hidden file`, `inside the Obsidian config folder`, `the old plugin's own sync journal`, `Google Docs file or no checksum`. | Nothing. |
| `<path>: added` | Details: this file was added. | Check it, especially if Synx had synced the vault before. |
| `…and <N> more` | Details: the list holds at most 500 lines. | – |
| `Working…`, `Moved <N> items to the trash.`, `Nothing to clean up.` | **Remove old plugin files** result. | – |
| `Updated <N> notes.`, `Skipped <N> open notes; close them and run this again.`, `Could not update <N>: <paths>.` | **Remove lastSync properties** result. | Close open notes and run it again; check the listed notes. |

### Other messages

| Message | Where | Meaning |
|---|---|---|
| `Enter a whole number from <min> to <max>.` | number settings | The value was not saved. |
| `Not saved: <error>` | any setting | The setting could not be saved, so nothing changed (a toggle flips back). Usually `data.json` could not be written: check disk space and permissions. |
| `Not saved: The settings file could not be read, so nothing is saved over it. Fix it and reload it, or reset the settings (Settings → Synx).` | any setting | See [Settings file problems](#settings-file-problems). |
| `Synx was turned off or reloaded, so this was not saved. Open the settings again and retry.` | any setting | Synx was disabled or reloaded while the settings tab was open. |
| `Saving…`, `Saved <N> rules.` | Do not sync | Rules applied. |
| `Not saved: <error>. Sync still uses the previous rules.` | Do not sync | The rules could not be saved; your text stays in the field. |
| `The rules in use changed while you were editing (now: <rules>). …` | Do not sync | See [Do not sync](#do-not-sync). |
| `Reading…`, `The settings file still cannot be read: <error>` | Reload settings file | See [Settings file problems](#settings-file-problems). |
| `Resetting…`, `Done. The next sync compares both sides from scratch.` | Reset sync state | Done. |
| `Debug log copied, with file and folder names replaced by short codes.` / `Debug log copied, with file names. Check it before sharing it.` / `The clipboard is not available.` | panel, after a command | Result of **Copy debug log (file names hidden)** or **Copy debug log with file names**. |
| `Copied ✓` / `Clipboard unavailable` | buttons | Result of a copy button. |
| `Could not save that: <error>` | panel | **Not needed** or **Sync with this folder** could not be saved. |
| `"<path>" no longer exists (renamed or deleted), so it was removed from the list.` | panel | The conflict copy is gone. |
| `Could not open "<path>": <error>` | panel | Obsidian could not open the conflict copy. |

## Privacy

**Network connections**

| Destination | When | What is sent |
|---|---|---|
| `oauth2.googleapis.com` (Google sign-in) | signing in; whenever the short-lived access token runs out; **Disconnect** | the build's OAuth client ID and secret, the sign-in code, and your sign-in token (to get access tokens or to revoke it) |
| `www.googleapis.com` (Google Drive API) | every sync | file contents and names (vault paths), a file type derived from the extension, folder names (`Synx` and the vault folder name), and requests for listings, changes and account information |
| `google.com/device` in your browser | when you sign in | You sign in on Google's page. Synx never sees your password. |
| The old plugin's sign-in server (`red-formula-303406.ue.r.appspot.com`, or the token server set in the old plugin's settings; settings name the host before anything is sent) | only when you run **Import files** or open the old sign-in page | the old plugin's token, to get access for reading the old plugin's files |

Synx makes no other connections. There are no analytics, no telemetry and no crash reports.

**Access**: the `drive.file` permission lets Synx see only the files and folders it created. It cannot see the rest of your Drive.

**Read from Google**: your account's permission ID, stored in the sync state to recognise the account; your display name and email address, not stored (only the email address is shown, in settings and the panel); and metadata of Synx's own files (ID, name, type, checksum, size, times, parent folder, trash state).

**Kept on this device**: settings, tokens (see [Secure storage](#secure-storage), never in `data.json`), the sync state, and the debug log in memory. The log leaves the device only when you copy it, and tokens are removed from it. The default copy replaces file and folder names with short codes; **Copy with file names** keeps them (see [Copy debug log](#copy-debug-log)).

**Withdrawing access**: **Sign out** only removes the sign-in from this device; nothing is revoked, and your other devices keep syncing. [Disconnect Synx from your Google account](#disconnect-synx-from-your-google-account) revokes Synx's access at Google for every device. You can also remove access in your Google account's third-party connections ([myaccount.google.com/permissions](https://myaccount.google.com/permissions)).

## Glossary

| Term | Meaning | Also called |
|---|---|---|
| Base | The state of a file at its last sync, recorded on this device: Drive ID, checksum, size, modification time, Drive name. | last synced state, sync record |
| Tracked file | A file with a base. | synced file |
| Sync | One run: read both sides, decide, act. | cycle |
| Check interval | Time between automatic checks for changes in Drive. | poll interval |
| Follow-up | A sync that runs right after one that left work, such as the second step of a rename. | |
| Safe first sync | A sync without a base, in which nothing is deleted. See [Safe first sync](#safe-first-sync). | |
| Held deletion | A deletion waiting for your review. | deletions on hold |
| Conflict copy | The second version of a file that changed on both sides, saved next to it. | conflict file |
| Recovered version | A conflict copy holding another device's version, which an upload from this device replaced in Drive; Synx got it back from Drive's version history. | |
| Hot file | A file changed in the last 10 seconds, or open in a non-Markdown editor in front or in focus (and for 10 seconds after you leave it); Synx does not overwrite it. | file being edited |
| Exclusion rule | A line in **Do not sync**. | blacklist, ignore list |
| Sign-in token | The long-lived token that lets Synx get access from Google. | refresh token |
| Old plugin | Google Drive Sync 0.9.x (`obsidian-gdrive-sync`), which Synx replaces. | legacy plugin |
| `lastSync` | A property the old plugin added to every note. Synx never adds it. | |
| Phase | The state shown by the indicator, such as **Synced** or **Offline**. | status |
