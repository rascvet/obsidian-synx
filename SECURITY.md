# Security policy

## Supported versions

Synx is pre-release software (0.x). Only the latest release gets fixes; there
are no backports to older versions.

| Version | Supported |
| --- | --- |
| Latest 0.x release | Yes |
| Older releases | No, please update first |

## Reporting a vulnerability

Please do not report security problems in public issues, discussions or pull
requests. Use GitHub's private vulnerability reporting instead:

**[Report a vulnerability](https://github.com/rascvet/obsidian-synx/security/advisories/new)**

Helpful details:

- Synx version, Obsidian version and platform.
- What the problem allows, and under which conditions.
- Steps to reproduce, or a proof of concept.
- A debug log, if it helps (Settings → Synx → Advanced → **Copy debug log**).
  Tokens are redacted from the log automatically, and this copy replaces file
  and folder names with short codes. **Copy with file names** keeps the names;
  use it only if the names matter, and check the log before you send it.

Never send your refresh token, your own OAuth client secret or private files.
If you cannot use the form, open an ordinary issue that only asks for a private
way to get in touch, without any details of the problem.

## What counts as a security problem

In scope:

- **Tokens**: a refresh or access token (Synx's own or the old plugin's) that
  ends up somewhere it should not: in the log, in Synx's `data.json` or
  anywhere else in the vault, in a note, on Drive, or in a request to a host
  other than the ones listed below.
- **Sign-in**: flaws in the device flow, token refresh, sign-out (which
  forgets the sign-in on this device) or **Disconnect Synx from your Google
  account** (which revokes Synx's access at Google).
- **Google Drive access**: Synx asking for more than the `drive.file` scope, or
  reaching files outside its own folder.
- **Paths**: a name coming from Drive that makes Synx write outside the synced
  area, for example into the config folder, a hidden folder or outside the
  vault.
- **Data loss**: a sync that overwrites or deletes a file without keeping a
  copy or a trash entry, or deletions that skip confirmation or review. These
  count even when no attacker is involved. If the details expose nothing
  private, a public bug report is fine too; when in doubt, report privately.

Out of scope:

- The OAuth client id and secret compiled into `main.js`. For applications
  installed on the user's device, Google does not treat the client secret as
  confidential. Anyone can read it, but it gives no access to your files
  without your refresh token, which stays on your devices.
- Problems in Obsidian, in Google's services, in other plugins, or in the token
  server of the old Google Drive Sync plugin, which is run by that plugin's
  author. Please report those to their owners. If Synx's handling of such a
  problem makes it worse, that is in scope.
- Attacks that already need control of your device or of Obsidian's app data.

## What Synx stores, and where

| Data | Where | Notes |
| --- | --- | --- |
| Refresh token for Synx's Google sign-in | On this device, outside the vault, under an id specific to this device and vault: Obsidian's secure storage (`SecretStorage`, Obsidian 1.11.4 and later); otherwise Obsidian's local storage for this vault (`saveLocalStorage`), or the app's `localStorage`; if none of them works, memory only until Obsidian closes. Never in `data.json`. The settings say when it is not in secure storage. | Removed from this device when you sign out. **Disconnect Synx from your Google account** also revokes it at Google, for every device. A token found in `data.json` at start (from the old plugin's settings or an earlier build) is moved to this storage and removed from the file. |
| Access token | Memory only. | Short-lived; refreshed when needed. |
| Refresh token of the old Google Drive Sync plugin | Stored like Synx's own token, in a separate entry. | Taken over from the old plugin's settings on first start, or pasted by you. Used only to import the old plugin's files. Deleted after a complete import, or when you choose **Not needed**. |
| Install id | Obsidian's app storage, outside the vault. | A random id that lets Synx tell a copied vault from the original. |
| Sync state | `sync-state.a.json` and `sync-state.b.json` in the plugin folder, plus `sync-state.flight.a.json` and `sync-state.flight.b.json` for requests in flight. | File paths, Drive file and folder ids, MD5 hashes, sizes and modification times, plus the Google account's permission id and the OAuth client id. No file contents and no tokens. |
| Settings | `data.json` in the plugin folder. | No secrets. If it cannot be read, Synx keeps a copy as `data.corrupt-<date and time>.json` next to it and never writes over it. |
| Debug log | Memory only (the most recent entries). | Tokens are redacted. The default copy replaces file and folder names with short codes; the copy with file names contains file paths. It leaves the device only if you copy it and paste it somewhere. |

Synx never uploads the vault's config folder or other hidden folders to Drive.
If you also sync the vault with another tool (iCloud, Syncthing, git and so
on), the plugin folder travels with it, but it holds no Synx tokens.

The old Google Drive Sync plugin kept its refresh token in plain text in its
own `data.json` (`<vault>/.obsidian/plugins/obsidian-gdrive-sync/`). Synx
blanks that token (and the access token next to it) once the import is
complete or you choose **Not needed**, but only while the old plugin is
disabled, since a running old plugin would write it back. Until then, and on
devices where Synx is not installed, the old plugin's file still holds it.

## Network access

Synx has no server of its own and sends no telemetry. All requests go through
Obsidian's `requestUrl`, to Google only:

- `oauth2.googleapis.com` for sign-in (device code, token, revocation);
- `www.googleapis.com` for the Google Drive API.

You open google.com/device yourself, in a browser, to enter the sign-in code.

The one exception is the import from Google Drive Sync. Files that plugin
uploaded are visible only to its own OAuth client, so while you run the import,
Synx sends the old plugin's refresh token to that plugin's token server (by
default `red-formula-303406.ue.r.appspot.com`, or the server set in the old
plugin's settings, exactly as it was set there) to get access tokens. The
settings show the server's host before anything is sent, and warn when the
connection is not encrypted (`http://`). If the configured address is not a web
address, Synx refuses to send the token instead of falling back to the default
server. The import is started only by you, and the token is deleted once the
import is complete or you choose **Not needed**. The **Open old sign-in page**
button, also part of the import, opens the sign-in page the old plugin was set
up with in your browser.

## Google Drive access

- Synx asks only for the `drive.file` scope. It sees only files and folders
  created with its own OAuth client, which live in `Synx/<vault name>`. It
  cannot read the rest of your Drive, including files you upload there through
  the Drive website.
- You sign in with a code on Google's own page. Synx never asks for your Google
  password.
- **Sign out** forgets the sign-in on this device only; nothing is revoked,
  because all your devices share one grant and would all be signed out.
  **Disconnect Synx from your Google account** revokes the access at Google
  for every device, as a best effort. You can also remove Synx's access at any
  time at
  [myaccount.google.com/permissions](https://myaccount.google.com/permissions).

## What to expect after reporting

Synx is a small project with no security team and no bug bounty. Reports are
handled on a best-effort basis: you will get an acknowledgement, the problem
will be confirmed or explained, and a fix will ship in a new release as soon as
practical. The advisory is published once a fixed release is available, and
you are credited in it if you wish. Please allow reasonable time for a fix
before disclosing details publicly.
