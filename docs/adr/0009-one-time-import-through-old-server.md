# 0009. One-time import of the old plugin's files through its sign-in server

- **Status:** Accepted
- **Date:** 2026-12-05 (decided during the rewrite; recorded with the other records)
- **Related:** [0001](0001-rewrite-as-separate-plugin.md), [0004](0004-flat-layout-in-synx-folder.md), [0006](0006-conflicts-keep-both-versions.md), [0008](0008-own-oauth-client-device-flow.md)
- **Sources:** [PLAN.md](../PLAN.md) amendment A22 (import part) and the deferred items at the end of §10, [SLA.md](../SLA.md) §4 (S3, S4) and §5; code: [`src/sync/LegacyImport.ts`](../../src/sync/LegacyImport.ts), [`src/auth/legacyServer.ts`](../../src/auth/legacyServer.ts), [`src/main.ts`](../../src/main.ts) (import wiring)

## Context

With its own OAuth client and the `drive.file` scope
([0008](0008-own-oauth-client-device-flow.md)), Synx cannot see anything the old
plugin uploaded: those files belong to the old plugin's OAuth client, and only
that client's tokens can read them. Without a bridge, data that exists only on
Drive (for example notes from a device that is lost or not yet switched over)
would be stranded in `obsidian/<vault name>/`.

The old plugin's refresh token is still in its settings, and its sign-in server
still exchanges such a token for an access token of the old client.

## Decision

Offer a **one-time, user-started import** that copies the old plugin's Drive
files into the vault, after which normal sync uploads them to `Synx/<vault>/`.

- **Token.** On Synx's first start the old plugin's refresh token is taken
  from its settings into a separate secret (`synx-<installId>-legacy`, or
  `data.json` where `SecretStorage` is unavailable). The user can also paste one
  from the old sign-in page. The token is used only for the import and is
  deleted after a fully successful import.
- **Access.** Through the old server's refresh endpoint Synx gets an access
  token of the old client. This is the only time Synx contacts a server other
  than Google's, and only on the user's command.
- **What is read.** Every folder named after the vault in every `obsidian`
  folder the old client can see (the old plugin sometimes created duplicates),
  starting with the folder id the old plugin recorded.
- **Per file**, conservatively:
  - the name is validated as a vault path like any remote name ([SLA.md](../SLA.md) I10);
    exclusions and the size limit apply;
  - a file missing here is created (with a "must not exist" check);
  - a file with the same MD5, or differing only by the old `lastSync` line, is
    skipped;
  - a different version is saved next to the local file as a conflict copy
    named with the old version's date and MD5, so a repeated import recognises
    it ([0006](0006-conflicts-keep-both-versions.md));
  - when one path has several versions, the newest becomes the file and older
    ones become conflict copies; a name already taken in a different letter
    case is skipped.
- **Nothing is overwritten or deleted**, in the vault or on Drive.
- The import runs between sync cycles, never during one. Network, timeout,
  sign-in and rate-limit errors stop the whole import; running it again
  continues safely. Other per-file problems are listed in the result.
- Until the import is done or dismissed ("Not needed", for example because it
  was done on another device), the Sync panel shows a reminder. One device is
  enough. The old `obsidian` folder can be deleted by hand afterwards.

## Alternatives considered

- **No import.** Rejected (A22): data uploaded by the old plugin would become
  inaccessible to Synx.
- **Read the old folder with a broader scope.** Rejected: it would require
  access to the user's whole Drive ([0008](0008-own-oauth-client-device-flow.md)).
- **Keep syncing through the old server.** Rejected in
  [0008](0008-own-oauth-client-device-flow.md); the import limits the old
  server to a single, explicit use.
- **Also carry over the old plugin's unfinished offline queue**
  (`pendingSync-gdrive-plugin`). Deferred (PLAN.md §10): the three-way sync
  finds the differences on its first cycle anyway, and differing versions
  become conflict copies.

## Consequences

### Positive

- Nothing the old plugin uploaded is lost when switching.
- The import is conservative and repeatable: running it twice adds nothing new.
- After it, the old server and the old token are no longer needed.

### Negative

- The import depends on the old author's server. If that server is gone, the
  import cannot run, and the files must come from a device that still has
  them.
- During the import the old server sees the old refresh token, as it did with
  the old plugin. It is an exception to "only Google endpoints"
  ([SLA.md](../SLA.md) S3).
- Differing versions produce conflict copies that the user has to sort out.
- The import adds UI, settings, a second token store and a code path that will
  matter only for users of the old plugin.

## Update 2026-12-05

After the final review and two rounds of fixes (amendment A24 in
[PLAN.md](../PLAN.md)), the code differs from the decision above in these
points. The one-time, user-started, conservative import stands.

- **Token storage.** The old token is never kept in `data.json`. It lives in
  the same places as Synx's own sign-in
  ([0008](0008-own-oauth-client-device-flow.md), update), under
  `synx-<installId>-legacy`.
- **The old plugin must be disabled.** The import is refused while it is
  enabled (checked again when the import starts): its sync would move the
  copies the import makes to the trash.
- **When the import counts as done.** Not after any run without errors, but
  only when nothing failed, it was not stopped, and no skip remains that the
  user can fix (a file over the size limit or excluded on this device, a name
  not allowed or too long here, a name taken by a folder). Until then it stays
  pending, keeps the old token for the next run, and lists the files left
  behind.
- **The old sign-in is removed everywhere.** After a complete import, or when
  the user says it is not needed, the old token is deleted from this device,
  and `refreshToken` and `accessToken` in the old plugin's own `data.json` are
  blanked, only while that plugin is disabled (it would write them back). The
  old plugin then needs a new sign-in if it is turned on again.
- **Server address.** The old plugin's token server address is kept as it was
  configured; Synx does not substitute another one, refuses an address that is
  not a web address, and shows which host receives the old token before it is
  sent.
- **Several versions of one name** are handled one after another, also when
  their names differ only in letter case: versions with content before empty
  or `lastSync`-only stubs, then newest first. The same content is counted
  once. A stub next to a file with content is ignored. A version whose name
  differs from a file here only in letter case is compared with that file and
  saved next to it as a conflict copy, instead of being skipped. A name taken
  on disk by a folder or by a file Obsidian does not list is skipped as "name
  taken".
- **Errors.** `config` errors stop the import too, like network, timeout,
  sign-in and rate-limit errors. When Synx is turned off or reloaded during the
  import, nothing is saved, and the import says "Synx was turned off or
  reloaded during the import. Run it again to finish."
- **A late import asks first.** If Synx has already synced the vault, files
  deleted or renamed in Synx since the switch are still in the old folder and
  come back with the import (renamed ones under their old name). The settings
  ask for confirmation, and the result lists every added file.

Code: [`src/app/LegacyMigration.ts`](../../src/app/LegacyMigration.ts),
[`src/sync/LegacyImport.ts`](../../src/sync/LegacyImport.ts),
`clearLegacyPluginToken` in [`src/obsidian/legacyPlugin.ts`](../../src/obsidian/legacyPlugin.ts),
`legacyServer` in [`src/settings/values.ts`](../../src/settings/values.ts).
