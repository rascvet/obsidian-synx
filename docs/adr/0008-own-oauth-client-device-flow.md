# 0008. Own OAuth client, device-code sign-in, `drive.file` scope, no token server

- **Status:** Accepted
- **Date:** 2026-12-05 (decided during the rewrite; recorded with the other records)
- **Related:** [0004](0004-flat-layout-in-synx-folder.md), [0009](0009-one-time-import-through-old-server.md), [0012](0012-state-bound-to-device-account-client-folder.md), [0014](0014-no-runtime-dependencies.md), [0016](0016-semver-from-0-1-0.md)
- **Sources:** [PLAN.md](../PLAN.md) D11 and amendments A14 and A22, [AUDIT.md](../AUDIT.md) §9, [SLA.md](../SLA.md) §4 (S1-S6), [GOOGLE_CLOUD.md](../GOOGLE_CLOUD.md) (maintainer setup, Russian); code: [`src/auth/google.ts`](../../src/auth/google.ts), [`src/auth/client.ts`](../../src/auth/client.ts), [`src/auth/TokenProvider.ts`](../../src/auth/TokenProvider.ts), [`src/obsidian/secrets.ts`](../../src/obsidian/secrets.ts), [`esbuild.config.mjs`](../../esbuild.config.mjs)

## Context

The old plugin signed in through a server run by its original author. The user
opened a web page, signed in to Google there, and copied a refresh token into
the plugin settings by hand. To get an access token, the plugin sent that
refresh token to the server at every start and about every half hour. As a
result ([AUDIT.md](../AUDIT.md) §9, PLAN.md A22):

- a third-party server received every user's refresh token, repeatedly;
- if the server went away, sync stopped for everyone;
- the user handled a long-lived secret by hand, and it was stored in plain text
  in `data.json` inside the vault (where backups and git can pick it up).

## Decision

- **Synx has its own Google OAuth client** of the type "TVs and Limited Input
  devices", with only the `https://www.googleapis.com/auth/drive.file` scope.
  The client id and secret are injected at build time through esbuild `define`,
  from the environment variables `SYNX_GOOGLE_CLIENT_ID` and
  `SYNX_GOOGLE_CLIENT_SECRET` or from an untracked `google-oauth.local.json`.
  They are not committed. A build without them compiles, and the settings
  explain that sign-in is unavailable in it. The release workflow refuses to
  build without them. Maintainer setup is in [GOOGLE_CLOUD.md](../GOOGLE_CLOUD.md).
- **Sign-in uses the OAuth 2.0 device flow.** Synx asks Google for a code, the
  user enters it at google.com/device in any browser on any device, and Synx
  polls Google's token endpoint at the interval Google sets (`slow_down` and
  HTTP 429 add 5 seconds; network errors while waiting do not abort the
  sign-in). A grant that lacks `drive.file` is revoked and refused.
- **No server in between.** Access tokens are refreshed directly at
  `oauth2.googleapis.com`. Signing out revokes the token at Google. Sync talks
  only to `www.googleapis.com` and `oauth2.googleapis.com`; the one exception is
  the user-started import ([0009](0009-one-time-import-through-old-server.md)).
- **Token storage.** The access token is kept in memory only. The refresh token
  is kept in Obsidian's `SecretStorage` (Obsidian 1.11.4 and later) under an id
  derived from the install id (`synx-<installId>`), outside the vault. On older
  Obsidian versions it falls back to the plugin's `data.json`, and the settings
  say so. Tokens are removed from the debug log.
- **Errors are classified** (A14): a rejected refresh token puts sync into the
  "sign in again" state, where it retries on its own only every 15 to 60
  minutes, as a safety net in case the error was misclassified; a missing scope
  asks the user to sign in again and allow access to Drive files; Google being
  unreachable is treated as offline, not as a sign-in problem.

## Alternatives considered

- **Keep using the old token server.** Rejected for the trust, availability and
  manual-token problems above.
- **Run a token server for Synx.** Rejected: the same trust and availability
  concerns, now with someone to operate and pay for it. The device flow makes a
  server unnecessary.
- **A redirect-based sign-in** (authorization code sent back to a redirect
  URI). Not chosen: receiving the redirect needs either a web page with a
  server behind it or a local HTTP listener, and Obsidian on mobile offers no
  listener. The device flow works the same on desktop and mobile.
- **A broader Drive scope.** Rejected: it would give Synx access to the user's
  whole Drive. Google classifies broad Drive scopes as restricted, which
  requires app verification; `drive.file` is non-sensitive and needs none.

## Consequences

### Positive

- No third party sees users' tokens, and no server can take sync down.
- Sign-in needs no copying of secrets and works the same on every platform.
- With `drive.file`, Synx can see only files and folders it created, not the
  rest of the user's Drive.

### Negative

- **`drive.file` visibility is per OAuth client.** Files uploaded through the
  Drive web interface or by other apps are invisible to Synx, and builds made
  with a different client (forks, local builds) cannot see each other's files.
  All devices must use builds with the same client. If the maintainer ever
  replaced the client, users would have to upload or import their data again.
- The old plugin's files are invisible too, which is why the import in
  [0009](0009-one-time-import-through-old-server.md) exists.
- The client secret ships inside `main.js`. Google treats the secret of
  installed-app clients as not confidential, but anyone can reuse the client id
  in their own program. They cannot reach a user's files without that user's
  refresh token, which stays on the user's devices ([SLA.md](../SLA.md) §4).
- Every user has to sign in again when moving from the old plugin.
- Builds without the client (for example the CI check build) cannot sign in,
  which can confuse contributors testing their own builds.
- On Obsidian versions before 1.11.4 the refresh token is still stored in
  `data.json`.

## Update 2026-12-05

After the final review and two rounds of fixes (amendment A24 in
[PLAN.md](../PLAN.md)), the code differs from the decision above in these
points. The client, the device flow, the scope and "no server in between"
stand.

- **Signing out no longer revokes.** Every device signed in to the account
  shares one grant, so revoking it on sign-out signed out the user's other
  devices too. Sign out now forgets the sign-in on this device only; a separate
  action, "Disconnect Synx from your Google account", revokes the grant for
  every device. See [0018](0018-sign-out-this-device-disconnect-all-devices.md),
  which replaces "Signing out revokes the token at Google" above.
- **The refresh token is never stored in `data.json`.** Without
  `SecretStorage` it goes to Obsidian's per-vault local storage (Obsidian
  1.8.7 and later), else to the webview's `localStorage`, both on this device
  and outside the vault folder; if no place accepts it, it lasts only for the
  session. A token found when the settings are read (in `data.json` from an
  earlier build, or in the old plugin's settings) is moved out at startup. This replaces the `data.json` fallback above
  and the last negative consequence. Code: `RefreshTokenStore` in
  [`src/obsidian/secrets.ts`](../../src/obsidian/secrets.ts).
- **Sign-in changes are stored at once.** A new sign-in or a sign-out is
  stored right away, also during a sync; a running cycle finishes with the
  previous sign-in (or, signed out, loses its access at once), and the sync
  session switches between cycles ([`src/app/AccountSession.ts`](../../src/app/AccountSession.ts)).
- **A broken OAuth client is its own error.** `invalid_client`,
  `deleted_client`, `disabled_client`, `restricted_client` and `invalid_scope`
  (and `unauthorized_client` during sign-in) are `config` errors with the
  reason `oauth-client`. Sync shows "This Synx build cannot sign in to Google
  (OAuth client problem). Update Synx or report it.", raises the attention
  badge and retries every 5 minutes; a new sign-in cannot fix it, so none is
  offered.
- A device code that was already exchanged, or a poll whose reply was lost
  before the code expired, ends with "The code was already used or expired.
  Start sign-in again."; a code that simply expired ends with "The code expired
  before it was confirmed. Start again."
