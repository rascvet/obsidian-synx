# 0018. Sign out on this device, disconnect for every device; sign-ins never in `data.json`

- **Status:** Accepted
- **Date:** 2026-12-05
- **Related:** refines [0008](0008-own-oauth-client-device-flow.md) (replaces its "signing out revokes the token" and the `data.json` fallback for the refresh token); the old plugin's token in [0009](0009-one-time-import-through-old-server.md) follows the same storage rules; the session switch runs as an exclusive task of [0015](0015-single-flight-sync-controller.md)
- **Sources:** [PLAN.md](../PLAN.md) D11 and amendments A22 and A24 (section 10.2), [SLA.md](../SLA.md) §4; code: [`src/app/SignInFlow.ts`](../../src/app/SignInFlow.ts), [`src/app/AccountSession.ts`](../../src/app/AccountSession.ts), [`src/obsidian/secrets.ts`](../../src/obsidian/secrets.ts) (`RefreshTokenStore`), [`src/auth/google.ts`](../../src/auth/google.ts) (`revoke`), [`src/ui/SettingsTab.ts`](../../src/ui/SettingsTab.ts), [`src/obsidian/legacyPlugin.ts`](../../src/obsidian/legacyPlugin.ts) (`clearLegacyPluginToken`)

## Context

[0008](0008-own-oauth-client-device-flow.md) decided that signing out
revokes the refresh token at Google. Every device signed in to Synx with the
same Google account shares one grant, so revoking it on one device signed out
all of the user's other devices too, without saying so.

The same record let the refresh token fall back to the plugin's `data.json`
on Obsidian versions without `SecretStorage` (before 1.11.4). `data.json`
lies inside the vault's config folder, where vault backups and sync tools
copy it. The old plugin kept its own sign-in there in plain text as well.

A sign-in change could also be undone: when it was applied only between sync
cycles, quitting or reloading Obsidian while a long cycle ran lost it.

## Decision

**Two separate actions in the settings.**

- **Sign out** forgets the sign-in on this device only. The token is removed
  from this device's storage, the running cycle loses its access at once, and
  nothing is revoked at Google. The confirmation says: "Sync stops on this
  device. Your other devices stay signed in and keep syncing. Your files stay
  where they are, here and on Google Drive."
- **Disconnect Synx from your Google account** is a secondary, destructive
  action with its own confirmation. It revokes the refresh token at Google,
  which withdraws Synx's access for every device of the account, and then
  forgets the sign-in here. The confirmation says that every device that syncs
  with this account stops syncing until it signs in again, and that the files
  stay where they are.

**Sign-ins are stored at once and never in `data.json`.**

- A new sign-in or a sign-out is stored right away, also while a cycle runs.
  A running cycle finishes with the previous sign-in (a token of another
  account would make the old account's files look deleted to it); signed out,
  it loses its access at once. Only the sync session switches between cycles
  (`AccountSession`).
- The refresh token goes to the first place on this device that accepts it
  and gives it back: Obsidian's `SecretStorage` (1.11.4 and later, id
  `synx-<installId>`), else Obsidian's per-vault local storage (1.8.7 and
  later, key `synx-token:<id>`), else the webview's `localStorage` under the
  same key. If none accepts it, it is kept in memory for the session only.
  Storing it removes every other copy, so it is found in the same place after
  a restart. When it is not in `SecretStorage`, the settings say where it is.
- A token found when the settings are read (in Synx's `data.json`, written by
  an earlier build, or in the old plugin's settings taken over at the first
  start) is moved into the best place, and Synx's `data.json` is saved
  without it.
- The old plugin's token for the import uses the same places under
  `synx-<installId>-legacy`. When the import is complete or not needed, it is
  deleted, and `refreshToken` and `accessToken` are blanked in the old
  plugin's own `data.json`, only while that plugin is disabled
  ([0009](0009-one-time-import-through-old-server.md), update).

## Alternatives considered

- **Keep revoking on sign-out.** Rejected: it signs out every other device of
  the account, which a user who wants to stop syncing one device does not
  expect.
- **Offer only a local sign-out.** Not chosen: a user who wants to withdraw
  Synx's access would have to find the permission page of their Google
  account. Disconnect does it from the settings, with a clear warning.
- **Keep the `data.json` fallback on older Obsidian versions.** Rejected:
  `data.json` is copied with the vault by backups and sync tools, which is the
  problem the old plugin had. Obsidian's local storage is on the device and
  outside the vault folder.

## Consequences

### Positive

- Signing out one device leaves the others syncing.
- Withdrawing access for every device is one explicit, confirmed action.
- No sign-in, of Synx or of the old plugin, stays in a file that is copied
  with the vault.
- A sign-in or sign-out survives a reload or a quit during a long cycle.

### Negative

- After Sign out the grant stays valid at Google. A token copied off the
  device before then keeps working until the user disconnects or removes Synx
  in their Google account.
- Outside `SecretStorage` the token is stored in Obsidian's local storage
  without encryption, on the device. Where no place accepts it, the sign-in
  lasts only until Obsidian closes.
- Disconnect needs Google to be reachable. `GoogleOAuth.revoke` never throws
  but reports whether the access is known to be gone (Google confirmed it, or
  no longer knows the token). When it is not, Disconnect keeps the sign-in on
  this device and says "Google did not confirm that Synx's access was
  withdrawn. Try again, or remove Synx at myaccount.google.com/permissions.",
  so the user is never told that access was withdrawn when it was not.
- Two actions with similar names need clear texts, so that users pick the one
  they mean.
