# Synx architecture

This is the technical guide to how Synx works inside. It is written for people who change the code, review it for sync safety, or maintain releases. It describes version 0.1.0.

Synx is pre-release software (0.x). It has a large automated test suite, including a seeded multi-device simulation, but it has not yet had broad real-world use. Where this document and the code disagree, the code is right; please open an issue or a pull request so the document can be fixed.

The design history lives in three Russian documents: [PLAN.md](PLAN.md) (design decisions D1-D13 and the amendments A1-A25 in section 10, which override the earlier sections), [SLA.md](SLA.md) (the invariants I1-I12 the code must keep) and [AUDIT.md](AUDIT.md) (what went wrong in the plugin Synx replaces). This guide cites them where a rule comes from there. The decisions themselves are summarised in English in the [architecture decision records](adr/README.md).

## Contents

1. [Executive summary](#1-executive-summary)
2. [Reading paths](#2-reading-paths)
3. [System context](#3-system-context)
4. [Design decisions](#4-design-decisions)
5. [Module map](#5-module-map)
6. [Plugin lifecycle](#6-plugin-lifecycle)
7. [The sync cycle](#7-the-sync-cycle)
8. [The planner's decision rules](#8-the-planners-decision-rules)
9. [State model and crash safety](#9-state-model-and-crash-safety)
10. [Scheduling](#10-scheduling)
11. [Error model](#11-error-model)
12. [Safety mechanisms](#12-safety-mechanisms)
13. [Authentication and secrets](#13-authentication-and-secrets)
14. [Moving from Google Drive Sync 0.9.x](#14-moving-from-google-drive-sync-09x)
15. [Performance characteristics](#15-performance-characteristics)
16. [Testing strategy](#16-testing-strategy)
17. [Known gaps and things out of scope](#17-known-gaps-and-things-out-of-scope)
18. [Glossary](#18-glossary)

---

## 1. Executive summary

Synx keeps an Obsidian vault and a folder in the user's own Google Drive in step, in both directions, on desktop and mobile. Everything runs inside the plugin: there is no server of ours. The user signs in with a code at google.com/device (OAuth 2.0 device flow), and the plugin talks to Google's OAuth and Drive v3 endpoints directly through Obsidian's `requestUrl`. The OAuth scope is `drive.file`, so Synx sees only the files and folders its own OAuth client created.

The sync is **state-based**, not event-based (PLAN D1). Vault events and timers only wake the sync up. What to do is decided by comparing three snapshots:

- **local**: the files in the vault now (path, size, mtime, MD5);
- **remote**: the files in the Drive folder now (Drive id, name, `md5Checksum`, size, times), kept current with the Drive Changes API;
- **base**: what both sides held at the last successful sync of each path (Drive id, MD5, size, mtime, Drive name).

A pure function, the planner, turns the three snapshots into a list of actions. The engine guards the plan (deletions need proof, large or suspicious batches wait for the user), the executor runs the actions with compare-and-swap checks and MD5 verification, and every successful action records its result in the base right away. An interrupted cycle is therefore always safe to repeat: the next plan recognises what was already done.

The most important properties, each enforced in code and checked by tests (see [SLA.md](SLA.md) section 1):

- Sync never edits note content for its own bookkeeping; there is no `lastSync` property. A file on disk only changes by writing a version downloaded from Drive, and only if the local file has not changed since planning.
- When both sides changed, both versions are kept: the Drive version stays at the path, this device's version is saved next to it as `name (conflict YYYY-MM-DD abcdef).ext` and synced like any file. Drive has no conditional write, so another device's upload can still land between this device's check and its upload; that version is then recovered from Drive's revision history and saved next to the file in the same way (a *recovered version*).
- Requests whose outcome is unknown (a timeout, a lost answer, the app killed) are recorded before they are sent, in the sync state and a small in-flight journal, and settled in a later cycle, also after a restart: creates are looked up by their client-generated id, uploads get their lost-update check, trashes their re-check.
- A deletion reaches the other side only when it is proven. Large batches and deletions seen while a snapshot looks incomplete are held for the user's review. Deletions go to the system trash (or the vault's `.trash` folder) and to Drive's trash, never permanently.
- Status lives in a status-bar indicator (desktop), a ribbon icon (all platforms) and a Sync panel. There are no pop-up notifications.

## 2. Reading paths

**New contributor.** Read sections [1](#1-executive-summary), [5](#5-module-map), [6](#6-plugin-lifecycle) and [7](#7-the-sync-cycle), then [16](#16-testing-strategy). Then open [src/sync/SyncEngine.ts](../src/sync/SyncEngine.ts) (`runCycle`) and follow one cycle through the code, with [tests/sync.scenarios.test.ts](../tests/sync.scenarios.test.ts) open next to it: each scenario is a small, readable story of two devices.

**Reviewer of sync safety.** Read [8](#8-the-planners-decision-rules), [9](#9-state-model-and-crash-safety), [12](#12-safety-mechanisms) and [11](#11-error-model), with [SLA.md](SLA.md) for the invariants. The code to read is [src/sync/planner.ts](../src/sync/planner.ts), [src/sync/Executor.ts](../src/sync/Executor.ts), the guard section of `SyncEngine.runCycle`, [src/sync/RemoteIndex.ts](../src/sync/RemoteIndex.ts) and [src/sync/StateStore.ts](../src/sync/StateStore.ts). The simulation in [tests/sync.random.test.ts](../tests/sync.random.test.ts) states how each invariant is checked.

**Maintainer.** Read [13](#13-authentication-and-secrets) (the OAuth client is injected at build time; see also [GOOGLE_CLOUD.md](GOOGLE_CLOUD.md)), [10](#10-scheduling), [14](#14-moving-from-google-drive-sync-09x), [15](#15-performance-characteristics) and [16](#16-testing-strategy). The CI and release workflows are in [.github/workflows](../.github/workflows).

## 3. System context

```mermaid
flowchart LR
    user(["User"])
    subgraph device["One device"]
        app["Obsidian: vault, editor, workspace events"]
        synx["Synx plugin"]
        secrets[("Obsidian secret storage, else local storage: refresh token, install id")]
        statefiles[("Plugin folder: data.json, sync-state.a.json and .b.json, sync-state.flight.a.json and .b.json")]
    end
    browser["Any browser: google.com/device"]
    oauth["Google OAuth: oauth2.googleapis.com"]
    driveapi["Google Drive API v3: files, changes, uploads"]
    folder[("Drive folder Synx/vault name")]
    others["Other devices running Synx"]
    legacy["Token server of Google Drive Sync 0.9.x"]

    user --> app
    user -->|"enters the sign-in code"| browser
    browser --> oauth
    app -->|"vault and workspace events"| synx
    synx -->|"Vault API reads and writes"| app
    synx --> secrets
    synx --> statefiles
    synx -->|"device code, token refresh, revoke"| oauth
    synx -->|"HTTPS via requestUrl"| driveapi
    driveapi --- folder
    others -->|"same folder, same OAuth client"| driveapi
    synx -.->|"only for the one-time import, on request"| legacy
```

### External interfaces

| Interface | Used for | Code |
|---|---|---|
| Obsidian Vault API (`getFiles`, `readBinary`, `createBinary`, `modifyBinary`, `rename`, `trash`, adapter `stat`/`exists`/`list`) | Local snapshot, writes with compare-and-swap, trash | [src/obsidian/ObsidianVault.ts](../src/obsidian/ObsidianVault.ts) |
| Obsidian events (`create`, `modify`, `delete`, `rename`, `editor-change`, `active-leaf-change`, `file-open`, `visibilitychange`, `online`) | Waking the scheduler, confirming deletions, recording renames, hot files | [src/main.ts](../src/main.ts) (`registerVaultEvents`) |
| Obsidian `requestUrl` | Every HTTP request (no CORS limits, works on mobile) | [src/net/obsidianHttp.ts](../src/net/obsidianHttp.ts) |
| Obsidian `SecretStorage` (1.11.4+), `loadLocalStorage`/`saveLocalStorage` (1.8.7+), the webview's `localStorage` | Refresh tokens outside the vault, in the best place available; per-device install id | [src/obsidian/secrets.ts](../src/obsidian/secrets.ts) |
| Obsidian `loadData`/`saveData`, `onExternalSettingsChange` | Settings in the plugin's `data.json` (never a token), changes made elsewhere applied live | [src/main.ts](../src/main.ts), [src/app/settingsFile.ts](../src/app/settingsFile.ts) |
| Google OAuth: `/device/code`, `/token`, `/revoke` on `oauth2.googleapis.com` | Sign-in, token refresh, Disconnect (revoking the grant) | [src/auth/google.ts](../src/auth/google.ts) |
| Drive v3 `files` (get, list, create with a client-generated id, update, PATCH for renames, trash and untrash), `files/generateIds`, `revisions` (list, download), `changes`, `changes/startPageToken`, `about`; upload endpoint (multipart and resumable) | Remote index, transfers, renames, trash, the lost-update check | [src/drive/DriveClient.ts](../src/drive/DriveClient.ts) |
| Token server of the old plugin | Only the one-time import of files the old plugin uploaded | [src/auth/legacyServer.ts](../src/auth/legacyServer.ts) |

### Drive layout

```text
My Drive/
  Synx/                       root folder, found by exact name (ROOT_FOLDER_NAME)
    <vault name>/             vault folder; the name can be changed in settings
      Daily/2026-12-04.md     one Drive file per vault file, flat:
      notes/idea.md           the Drive *name* is the full vault path
      img/pic.png
```

Files are stored flat inside the vault folder: a vault file `notes/idea.md` is a Drive file named `notes/idea.md` directly in `Synx/<vault name>/`. There are no Drive subfolders per vault folder (PLAN section 1 lists a real folder hierarchy as a non-goal, kept for compatibility with the old plugin's layout). Consequences: a folder rename becomes one rename request per file, and empty folders are not synced.

`drive.file` visibility is per OAuth client. Every device must use a build with the same OAuth client; files uploaded through the Drive web interface or by another app are invisible to Synx.

## 4. Design decisions

The table summarises the decisions that shape the code; the reasoning is in [PLAN.md](PLAN.md) sections 2 and 10.

| Decision | Why | Where |
|---|---|---|
| State-based sync with a three-way comparison (D1, D2) | An event log gets lost, duplicated and out of step with reality. Comparing snapshots repairs missed events, edits made while Obsidian was closed, crashes and offline periods. Only a base can tell "deleted here" from "created there". | [planner.ts](../src/sync/planner.ts) |
| MD5 as content identity (D3) | Drive returns `md5Checksum` with metadata, so equality is checked without downloading. MD5 also verifies every transfer. WebCrypto has no MD5, so Synx ships its own. | [src/util/md5.ts](../src/util/md5.ts) |
| No `lastSync` in notes (D4) | The old plugin's frontmatter stamp caused focus loss, merge prompts and edit loops ([AUDIT.md](AUDIT.md)). | state lives in the plugin folder |
| State in two checksummed slots (D5, A9) | `rename` in Obsidian's adapter cannot overwrite a file, so "write tmp, rename" is not atomic there. Two slots with a generation counter survive a torn write. | [StateStore.ts](../src/sync/StateStore.ts) |
| Changes API plus periodic full listings (D6, A1) | One small request per poll when idle. Listings come from search, which lags, so they are cross-checked (section 7.2). | [RemoteIndex.ts](../src/sync/RemoteIndex.ts) |
| One cycle at a time, explicit scheduler (D7) | Removes overlapping cycles and lost wake-ups. | [SyncController.ts](../src/sync/SyncController.ts) |
| Deletions are reversible and guarded (D8, A7) | Trash on both sides, proof before deleting, review for mass deletions. | [Executor.ts](../src/sync/Executor.ts), `SyncEngine.runCycle` |
| Conflicts keep both versions; the remote version stays in place (A6) | No silent overwrite; no dependency on device clocks; the text under the cursor is never replaced. | `Executor.conflict` |
| Durable re-checks of uploads and trashes, with an in-flight journal ([ADR 0017](adr/0017-durable-rechecks-with-in-flight-journal.md)) | Drive has no conditional write, and a request can land without its answer. Recording each create, update and trash before it is sent lets a later cycle finish the check, even after a restart. | [Executor.ts](../src/sync/Executor.ts), `SyncEngine.settle*`, [StateStore.ts](../src/sync/StateStore.ts) |
| Deterministic duplicate resolution on Drive (A5) | Two files with one name (concurrent creates, a create whose answer was lost before client-generated ids) are resolved identically on every device: oldest `createdTime` keeps the name. | planner, `resolve-duplicate` |
| Ask before the first link joins an existing folder ([ADR 0019](adr/0019-ask-before-joining-existing-folder.md)) | Another vault may already use the folder name; merging two sets of files is the user's decision. | `SyncEngine.bind`, `confirmJoin` |
| The move from the old plugin in one step ([ADR 0020](adr/0020-one-step-move-from-google-drive-sync.md)) | Six manual steps, some unsafe in the wrong order, become one button and a sign-in code; only the user's decisions are asked. | [MoveFlow.ts](../src/app/MoveFlow.ts), [MoveModal.ts](../src/ui/MoveModal.ts), `SyncEngine.inspect` |
| Sync core without `obsidian` imports (D13) | The core runs in Node under vitest against fakes. | [src/vault/VaultPort.ts](../src/vault/VaultPort.ts) |
| Own OAuth client, device flow, no server (A22); sign-out per device, Disconnect for all ([ADR 0018](adr/0018-sign-out-this-device-disconnect-all-devices.md)) | No third party sees tokens; nothing to keep running. All devices of an account share one grant, so only Disconnect revokes it. | [src/auth/google.ts](../src/auth/google.ts), [src/app/SignInFlow.ts](../src/app/SignInFlow.ts) |
| No toasts (A20) | Notices disappear, cover the editor on mobile and get missed. Anything that needs the user stays visible until solved. | [src/ui](../src/ui) |

## 5. Module map

```mermaid
flowchart TD
    main["src/main.ts: composition root"]
    ui["src/ui: indicator, panel, settings, modals"]
    app["src/app: sign-in, import, settings file, debug log"]
    settings["src/settings: settings schema and migration"]
    obs["src/obsidian: adapters to the Obsidian API"]
    sync["src/sync: sync core"]
    auth["src/auth: OAuth and tokens"]
    drive["src/drive: Drive v3 client"]
    net["src/net: HTTP and typed errors"]
    vault["src/vault: ports"]
    util["src/util: md5, paths, async, logger"]
    api[["obsidian package"]]

    main --> ui & app & settings & obs & sync & auth & drive & net & util
    main --> api
    ui --> app & sync & settings & obs & drive & net
    ui --> api
    app --> sync & settings & auth & drive & net & util
    settings --> sync & auth & util
    obs --> sync & vault & net & util
    obs --> api
    sync --> settings & drive & vault & net & util
    drive --> net & util
    auth --> net & util
    net --> util
    net --> api
```

The edges are the real `import` statements, grouped by folder (type-only imports included). The rules they follow:

- Only `src/main.ts`, `src/ui`, `src/obsidian` and one file in `src/net` ([obsidianHttp.ts](../src/net/obsidianHttp.ts)) import the `obsidian` package. `src/app`, `src/sync`, `src/drive`, `src/auth`, `src/settings`, `src/vault` and `src/util` do not, which is what lets the tests run the whole sync core, and the sign-in and import flows, in Node.
- `src/sync` reaches the vault only through [VaultPort and StoragePort](../src/vault/VaultPort.ts) and the network only through [DriveClient](../src/drive/DriveClient.ts).
- `src/util` and `src/vault` import nothing from the project.
- Three edges are small by design: `settings -> auth` is the old servers' default URLs, `settings -> sync` is the conversion of old blacklist entries into exclusion rules, and `sync -> settings` is `effectiveRemoteName` (which folder name a vault syncs with).

| Folder | Responsibility | Key files |
|---|---|---|
| `src/main.ts` | Builds every service, registers events, commands, views and the settings tab, owns the plugin lifecycle and implements the host interface the UI uses (settings changes, folder creation, reset, debug log). | [main.ts](../src/main.ts) |
| `src/app` | Application flows wired by `main.ts`: signing in, signing out and Disconnect (`SignInFlow`); the sign-in the running sync uses (`AccountSession`); the import from the old plugin end to end (`LegacyMigration`); the move from the old plugin in one step (`MoveFlow`); reading `data.json` without ever overwriting a broken one (`settingsFile`); the anonymised debug log (`PathAnonymizer`); the per-vault shutdown registry. | [SignInFlow.ts](../src/app/SignInFlow.ts), [AccountSession.ts](../src/app/AccountSession.ts), [LegacyMigration.ts](../src/app/LegacyMigration.ts), [MoveFlow.ts](../src/app/MoveFlow.ts), [settingsFile.ts](../src/app/settingsFile.ts), [debugLog.ts](../src/app/debugLog.ts), [shutdown.ts](../src/app/shutdown.ts) |
| `src/sync` | The sync core: data types, planner, engine, executor, remote index, local scanner, state store, scheduler, exclusions, conflict names and copies, shared Drive-file rules, import of the old plugin's files. | [types.ts](../src/sync/types.ts), [planner.ts](../src/sync/planner.ts), [SyncEngine.ts](../src/sync/SyncEngine.ts), [Executor.ts](../src/sync/Executor.ts), [RemoteIndex.ts](../src/sync/RemoteIndex.ts), [LocalScanner.ts](../src/sync/LocalScanner.ts), [StateStore.ts](../src/sync/StateStore.ts), [SyncController.ts](../src/sync/SyncController.ts), [exclusions.ts](../src/sync/exclusions.ts), [conflict.ts](../src/sync/conflict.ts), [remote.ts](../src/sync/remote.ts), [legacy.ts](../src/sync/legacy.ts), [LegacyImport.ts](../src/sync/LegacyImport.ts) |
| `src/drive` | Typed, retrying client for the subset of Drive v3 in use (revisions and generated ids included); query escaping, multipart bodies, MIME types. | [DriveClient.ts](../src/drive/DriveClient.ts), [query.ts](../src/drive/query.ts), [multipart.ts](../src/drive/multipart.ts), [mime.ts](../src/drive/mime.ts) |
| `src/auth` | Device-flow sign-in, refresh and revocation against Google, the access-token cache, the build's OAuth client, the old token server protocol (import only). | [google.ts](../src/auth/google.ts), [TokenProvider.ts](../src/auth/TokenProvider.ts), [client.ts](../src/auth/client.ts), [legacyServer.ts](../src/auth/legacyServer.ts) |
| `src/net` | `HttpClient` interface, the `requestUrl` implementation with timeouts, `SyncError` and the mapping of HTTP and Google error bodies to error kinds. | [http.ts](../src/net/http.ts), [obsidianHttp.ts](../src/net/obsidianHttp.ts), [errors.ts](../src/net/errors.ts) |
| `src/obsidian` | Adapters: `VaultPort` over the Vault API, plugin-folder storage, token storage and install id, vault event bookkeeping (expected events, hot files, editor focus), detection of the old plugin and removal of its sign-in from its settings file, legacy clean-up commands. | [ObsidianVault.ts](../src/obsidian/ObsidianVault.ts), [secrets.ts](../src/obsidian/secrets.ts), [vaultEvents.ts](../src/obsidian/vaultEvents.ts), [legacyPlugin.ts](../src/obsidian/legacyPlugin.ts), [legacyCleanup.ts](../src/obsidian/legacyCleanup.ts) |
| `src/settings` | `PluginSettings` (schema version 2), defaults and bounds, a pure migration from any stored shape (including the old plugin's), small field rules. | [types.ts](../src/settings/types.ts), [migrate.ts](../src/settings/migrate.ts), [values.ts](../src/settings/values.ts) |
| `src/ui` | Status indicator (status bar and ribbon), the Sync panel (`ItemView`), the settings tab, the deletion review and confirm modals, the Move to Synx window, formatting. | [StatusIndicator.ts](../src/ui/StatusIndicator.ts), [SyncView.ts](../src/ui/SyncView.ts), [SettingsTab.ts](../src/ui/SettingsTab.ts), [modals.ts](../src/ui/modals.ts), [MoveModal.ts](../src/ui/MoveModal.ts), [format.ts](../src/ui/format.ts), [host.ts](../src/ui/host.ts) |
| `src/vault` | `VaultPort` (vault access with compare-and-swap semantics) and `StoragePort` (plugin-private files). | [VaultPort.ts](../src/vault/VaultPort.ts) |
| `src/util` | Incremental MD5 with event-loop yields, path normalisation and remote-name validation (memoised), `mapPool`/backoff/timeout helpers, an in-memory logger with secret redaction. | [md5.ts](../src/util/md5.ts), [paths.ts](../src/util/paths.ts), [async.ts](../src/util/async.ts), [logger.ts](../src/util/logger.ts) |

Inside `src/sync` the runtime layering is: `SyncController` (when) calls `SyncEngine` (one cycle), which uses `RemoteIndex`, `LocalScanner`, `planner`, `Executor` and `StateStore`. The planner imports only types and path helpers; it does no I/O. Rules about Drive files that several of them apply (which errors abort a cycle, a file's MD5, "live in the vault folder", Drive times, the pool of generated ids) live once in [remote.ts](../src/sync/remote.ts); placing a conflict copy (`placeConflictCopy`) lives in [conflict.ts](../src/sync/conflict.ts) and is shared by conflicts, the lost-update check and the import.

## 6. Plugin lifecycle

`onload` ([main.ts](../src/main.ts)) does no network or vault scanning:

1. Adds the ribbon icon and, on desktop, the status-bar item first, so that a failure in the following steps shows as "Not syncing" with the reason in the indicator ("Synx could not start: ...") instead of only in the console.
2. Reads the install id (`getInstallId`) and `data.json` through `readSettingsFile` ([settingsFile.ts](../src/app/settingsFile.ts)), which tells a missing file from one that cannot be read. Missing: a first start, which reads the old plugin's `data.json` and migrates it (section 14). Unreadable: the defaults are used in memory only, the file is never written over, a copy of it is saved as `data.corrupt-<timestamp>.json` next to it (when it has content and the copy can be written), and sync will wait (below).
3. Builds the services: one `ObsidianHttpClient`, the token stores, `GoogleOAuth`, `AccountSession`, `TokenProvider`, the sync `DriveClient`, `ObsidianVault`, `StateStore`, `SyncEngine` (with a `RemoteIndex` and a `LocalScanner`), `SyncController`, `SignInFlow` and `LegacyMigration`.
4. Moves sign-in tokens found in `data.json` (the old plugin's, or one an earlier Synx kept there) into this device's token storage (section 13.3), registers them with the logger for redaction, and saves `data.json` without them (not while the file cannot be read).
5. Registers the Sync panel view, the settings tab and the commands (Sync now, Pause or resume sync, Open sync panel, Review held deletions, Copy debug log (file names hidden), Copy debug log with file names).
6. Waits for `workspace.onLayoutReady`, then calls `launch()`.

`launch()` runs `startSync()`; a failure there shows as the `blocked` phase with the message "Sync could not start: ..." and a Try again button in the panel. `startSync()` checks after every `await` whether the plugin was unloaded meanwhile, and stops if so:

1. If `data.json` could not be read, blocks with that message ("... Sync waits, so that nothing is synced with default settings. ...") until the user reloads the fixed file or resets the settings.
2. Waits for a previous instance of the plugin (a reload) to finish stopping. A promise per vault name is kept in a window-global registry (`__synxShutdown`, [shutdown.ts](../src/app/shutdown.ts)); an instance that stopped at once never hides one still stopping.
3. Loads the sync state from the plugin folder, with the in-flight journal (section 9.2).
4. If the old plugin (Google Drive Sync, id `obsidian-gdrive-sync`) is enabled, blocks (section 14) and re-checks every 3 s until it is disabled.
5. Once the import is complete or not needed, removes the old plugin's sign-in from that plugin's own `data.json` (section 14).
6. Renames back any file left under a case-only rename's temporary name (`ObsidianVault.recoverInterruptedRenames`).
7. Registers the vault and workspace events and calls `controller.start()`. The first cycle starts 1.5 s later.

`onExternalSettingsChange` applies a `data.json` changed elsewhere (another device through Obsidian Sync, a hand edit) without a restart. If the changed file cannot be read, sync goes on with the settings in use, but no change to the settings can be saved until the file is fixed ("Sync goes on with the settings in use, but changes to the settings cannot be saved until the file is fixed."); the indicator's attention badge stays on meanwhile. Every settings change is saved before it takes effect: when the save fails, nothing changes.

Vault events are filtered through `ExpectedEvents` ([vaultEvents.ts](../src/obsidian/vaultEvents.ts)): before the executor writes, trashes or renames, it announces the path; the first matching event consumes the expectation, which lapses after 5 s. A consumed event still marks the vault dirty (the next cycle scans, and a self-caused change is a no-op there), but it does not count as a user change. A real edit right after a download is therefore never mistaken for the download.

| Event | Effect |
|---|---|
| `create` | `noteLocalChange`: vault dirty, schedule a `local` cycle. |
| `modify` | As `create`, and the path becomes hot for 10 s. |
| `delete` | `noteLocalDelete(path)`: the deletion is confirmed at once (section 12), and a create of that file whose outcome is still unknown is marked deleted. For folders, the tracked paths under each outermost deleted folder, looked up once per burst of delete events. |
| `rename` | `noteLocalRename`: the base entry moves to the new path right away, keeping its Drive name, so the planner sees a pending remote rename. Works offline and survives restarts (PLAN 3.5). Pending creates follow the rename too. |
| `editor-change` | The file becomes hot for 10 s. |
| `active-leaf-change`, `file-open` | Editor focus: the file of a canvas, base or plugin editor the user just left stays hot for 10 s (such views write their last edits a moment later). |
| `file-open` | Also `request("open")`, at most once per 15 s. |
| `visibilitychange` to visible | `request("visible")`. |
| `online` | `request("online")`. |

`onunload` cancels a pending sign-in, calls `controller.stop()` and then `state.dispose()` (a final flush, after which the store refuses to write), and registers that promise in the shutdown registry for the next instance to wait on. `stop()` asks the engine to stop between actions; a request in flight is abandoned within about half a second instead of being waited for (section 10.5), so stopping does not wait for a transfer. `stop()` is final: `start()` and every request afterwards do nothing, so a startup that resumes after the unload cannot bring the instance back to life next to its successor.

## 7. The sync cycle

```mermaid
sequenceDiagram
    autonumber
    participant C as SyncController
    participant E as SyncEngine
    participant S as StateStore
    participant RI as RemoteIndex
    participant D as Drive API
    participant LS as LocalScanner
    participant P as planner
    participant X as Executor

    C->>E: runCycle(config)
    E->>D: about, once per session
    E->>S: checkIdentity(installId, permissionId, clientId)
    E->>D: bind - check the vault folder by id, rediscover when due, ask before a first link joins a folder with files
    E->>RI: refresh(vaultFolderId)
    alt full listing due
        RI->>D: getStartPageToken, then listFolder
        RI->>D: replay listChanges from the previous token, getFile for known items the listing lacks
    else normal poll
        RI->>D: listChanges(pageToken)
    end
    RI-->>E: changed count, fullScan flag
    E->>D: settle requests left in flight - trash re-checks, creates looked up by id, lost-update checks
    opt nothing changed anywhere and nothing pending
        E-->>C: idle result, no scan and no plan
    end
    E->>S: beginCycle, snapshot of base
    E->>LS: scan(base)
    LS-->>E: local files with hashes, frozen paths
    E->>P: plan(local, remote, base, frozen, exclusions)
    P-->>E: actions and warnings
    Note over E: defer delete-local until the index is confirmed, then the snapshot guard and the mass-deletion hold
    E->>D: trash pending deletions, each re-checked by id
    E->>X: execute(actions)
    loop names in order, then content 4 at a time, then deletions 4 at a time
        X->>D: re-check, transfer, verify MD5
        X->>S: commit or forget the base entry
    end
    X-->>E: counts, conflicts, failures, abortedBy
    E->>S: flush
    E-->>C: CycleResult
```

The cycle is `SyncEngine.runCycle` in [SyncEngine.ts](../src/sync/SyncEngine.ts). Step by step:

### 7.1 Identity and binding

- **Identity.** Once per session the engine calls `about` to get the account's `permissionId` and asks `StateStore.checkIdentity` whether the stored base belongs to this install id, account and OAuth client id. If not, the base is dropped: the next cycle is a safe first sync (section 9).
- **Binding.** `bind()` finds the vault folder `Synx/<name>`, where the name is the "Folder name" setting, else the name of the folder this device is already linked to, else the vault name (`effectiveRemoteName`: renaming the vault never moves a linked device to another folder). A bound folder is checked by id (search may lag or still show a trashed folder). Discovery (search for every root named exactly `Synx` and every child folder named exactly like the vault) runs at session start, every 30 min (`REDISCOVER_MS`), after a name change and when the change feed shows a live folder with the vault folder's name. The canonical folder is the oldest live one by `createdTime`, then id, the bound one included, so devices that created twins converge on one folder and never move to a newer one. Moving to another folder id resets the base (a safe first sync); a new name that leads to the same folder keeps it.
- If no folder exists, the cycle fails with `SyncError("config", reason "remote-vault-missing")`, which the controller shows as `needs-setup`. Creating the folder is a user action ("Create and upload this vault" in settings), run as an exclusive task with `bind(config, true)`. `createOnce` creates the folder, then yields only to an *older* twin created concurrently by another device.
- **First link to an existing folder** ([ADR 0019](adr/0019-ask-before-joining-existing-folder.md)). When this device has no binding yet, did not create the folder in this call, and the folder is not the one approved in `EngineConfig.joinApprovedFolderId`, `confirmJoin` decides. A vault without non-excluded files links at once. Otherwise the folder is listed through the remote index: if it holds files, the cycle fails with `SyncError("config", reason "confirm-join")` and details (`folderId`, `name`, `createdTime`, `files`), shown as `needs-setup` with the question "Sync with the existing folder?" in the panel and in settings. An empty first listing proves nothing while the index is unconfirmed (search lags), so an automatic cycle then links nothing and returns `joinPending` with `confirmDueAt`, and the status says "Checking the folder on Google Drive…"; the cycle at that time (about 20 s later, `CONFIRM_LISTING_MS`) links an empty folder or asks. A link the user started ("Create and upload this vault" finding the folder after all) asks at once instead of waiting. The approval only counts for the install that gave it (`joinApprovedBy` in the settings, compared with the install id), so a `data.json` copied with the vault does not carry it over. Once linked, `main.ts` records the folder's id as approved for this install, and its name in "Folder name" when that was empty, so a device that loses its link (Reset sync state, an unreadable state file) rejoins the same folder without asking.

### 7.2 Remote index

[RemoteIndex](../src/sync/RemoteIndex.ts) holds every live item in the vault folder by Drive id, in memory. Items that exist but cannot be synced (Google Docs types, shortcuts, blobs without a checksum) are kept with `md5: null`, so they never look like deletions (A2). Drive may omit `md5Checksum` for empty files; size 0 then means the MD5 of zero bytes.

- **Normal poll:** `changes.list` from the stored page token. Changes for files whose `parents` include the vault folder update the index; files moved out are removed; a change to the vault folder itself that trashes or removes it raises `remote-vault-gone`, upon which the engine rediscovers. A change without `parents` is ambiguous and triggers a full listing.
- **Full listing:** on the first refresh, every 30 min (`FULL_RESCAN_INTERVAL_MS`), when requested (an action found the snapshot stale, a lock expired) or when the page token is rejected (HTTP 400, 404 or 410). Order: check the folder by id, take a new start token, then list. Listings come from search, which is eventually consistent (A1), so a listing never stands alone:
  - changes are replayed from the previous token (older than the listing), which restores anything created since the index was last current that the listing missed;
  - known items the listing lacks, and that no replayed change explains, are looked up by id (strongly consistent), up to 25 (`MAX_LISTING_CHECKS`);
  - ambiguous changes in the replay (files without parents) are looked up by id too, the first 25 of them; for the rest the listing decides (a file without parents counts as outside the folder unless the listing shows it there), and the index stays unconfirmed until a later listing.
- **Confirmation.** The index is *confirmed* when its latest listing extends a previous view (previous index present, replay succeeded, nothing left unchecked) and the time since the last blind spot started is at least 20 s (`CONFIRM_LISTING_MS`), or the previous view was already confirmed. The first listing after a start, a reset or a rebind is blind. Until the index is confirmed, the engine does not apply remote deletions locally. A refresh at least 20 s after the blind listing lists again (`confirmableAt`); the engine passes that time on as `CycleResult.confirmDueAt`, and the controller runs a cycle then, with automatic sync on or off (section 10.2). In practice a device that just started applies other devices' deletions about 20 to 30 s later. Other actions are not delayed.
- `DriveClient.listAll` rejects any page with `incompleteSearch: true`; a partial listing is never taken for the whole folder.

### 7.3 Settling requests left in flight, idle fast path

Before anything is planned, the engine settles the requests whose outcome or follow-up check is still open ([ADR 0017](adr/0017-durable-rechecks-with-in-flight-journal.md)); each may change what the plan must be:

- `settleTrashes`: every trash whose look afterwards did not complete (section 7.8) is looked at now; a file that went to the trash holding another device's edit or rename is restored (untrashed) and a full listing follows.
- `settleUnknownUploads`: every create whose outcome was unknown is looked up by its client-generated id. Not there, trashed, or with other content: the record is dropped and the planner decides. There with the uploaded content: it becomes the base entry of the local file wherever it lives now (under the Drive name it was created with, so a rename on another device is seen as a rename), or, if the local file was deleted meanwhile (or another file was renamed onto its path), it becomes a pending deletion. Damaged uploads the executor could not trash (`cleanup` records) are trashed through the same checked path as any trash.
- `settlePendingUpdates`: every upload into an existing file whose lost-update check did not complete runs it now (section 7.8). A version recovered here is a new local file that this cycle uploads.

A record whose request may still land (its id is locked, section 12) waits. A look that fails is retried in later cycles with its own backoff (30 s doubling to 1 h) and given up after 7 days with a warning in the log (`UPDATE_CHECK_MAX_MS`). Ids still unsettled are hidden from the planner and their local paths frozen this cycle.

Then, if no vault event arrived, the last local scan is less than 10 min old (`LOCAL_RESCAN_MS`), the refresh was not a full listing, no remote change touched the folder, no create is unsettled, no version was recovered and nothing is pending (held deletions, failures in backoff, deferred work, unconfirmed deletions), the cycle ends here without scanning or planning (A15).

### 7.4 Local scan

[LocalScanner](../src/sync/LocalScanner.ts) lists the files Obsidian indexes (hidden files are not in the index) and builds `LocalFile` records:

- excluded paths are skipped (they still count as present for collision and deletion checks);
- files over the size limit are frozen and reported as too large;
- a file whose size and mtime match its base entry or the scanner's in-memory hash cache is not read;
- an untracked file is hashed only if it could equal something: a remote file with the same case-folded path and size, or a tracked file missing from the scan with the same size (a rename made while Synx was not watching). Otherwise its hash stays `null` and is computed at upload;
- changed files are read and hashed four at a time in 1 MiB chunks with yields to the event loop, but files over 8 MiB (`LARGE_FILE_BYTES`) one at a time (`LargeFileGate`). A file that changes while being read is frozen for this cycle;
- after a download, a conflict or an upload the executor hands the scanner the hash of the bytes it wrote or read (`remember`), so the next scan does not read those files back.

**Racy mtime.** On file systems with coarse timestamps, a file rewritten within the same tick keeps its mtime. A size and mtime match is only trusted for files last modified at least 3 s (`RACY_MS`) before the hash was recorded. Otherwise the base stores mtime `-1`, and a cached hash is marked racy: while the mtime is still that recent the file is frozen and counted in `ScanResult.settling` (reading it then could not rule out a same-tick rewrite), afterwards it is read once. While files are settling the engine asks for a follow-up, so a change waiting for them arrives within seconds.

### 7.5 Deletion confirmation, frozen paths

- A tracked path missing locally counts as deleted only after a `delete` event in this session, or after it has been missing for 60 s (`MISSING_CONFIRM_MS`) across scans (A7). Until then the planner emits no `delete-remote` for it.
- Frozen paths and ids, which nobody may touch this cycle: local files over the size limit, unreadable or still settling, remote files over the size limit (by path and by id), paths in a failure backoff or loop quarantine, paths and ids locked by an abandoned request (section 12), and the paths and ids of requests not settled yet (section 7.3).

### 7.6 Plan

`plan()` is pure: same inputs, same output, on every device (section 8).

### 7.7 Guards

In order, in `runCycle`:

1. **Index confirmation.** While `RemoteIndex.confirmed` is false, `delete-local` actions are removed from the plan (except those for files moved out of scope on another device) and a follow-up is requested.
2. **Snapshot guard (I4).** If at least 3 tracked files and more than 50 % of the base are missing on either side (`SNAPSHOT_GUARD`), every deletion of this cycle is held with reason `incomplete-snapshot`. Missing is counted against the base itself, so excluded or frozen files that still exist count as present.
3. **Mass deletion (I5).** Otherwise, if "Review large deletions" is on and a cycle would delete at least 50 files on one side, or at least 10 files and at least 10 % of the tracked files (`MASS_DELETE`), the deletions are held with reason `mass-deletion`.
4. Held deletions are removed from the plan and returned to the controller, which shows them for review. A deletion the user approved is identified by `deletionKey` (`local:<path>:<hash>` or `remote:<id>:<md5>`) and passes the guards once, in the next cycle. Restoring forgets the base entries, so the surviving side is copied back as a new file.

### 7.8 Execute

First, **pending deletions** (section 9) are trashed on Drive through `Executor.trashPending`, with the same checks as a planned `delete-remote` (by id, live in the folder, same MD5 and name, looked at again after the trash). One edited or renamed on another device meanwhile is dropped: that change wins. A pending deletion of an excluded path is dropped, never trashed (I9). Failures back off per Drive id (30 s doubling to 1 h), are shown in the panel under the deleted file's path, and after 5 failed trashes in a row (errors that do not stop the cycle; `DELETION_MAX_ATTEMPTS`) the deletion is given up with the warning "Gave up moving the deleted … to the Google Drive trash after 5 attempts; it stays on Google Drive". Upload or rename actions that would land on a name still held by a pending deletion that could not be trashed are postponed, so two files never share one name on Drive.

Then the [Executor](../src/sync/Executor.ts) runs the plan in three phases:

1. **Names and bookkeeping, sequentially, in plan order:** `resolve-duplicate`, `forget`, `move-local`, `rename-remote`, `rename-local`. Renames can depend on each other.
2. **Content, four at a time:** `adopt`, `upload-new`, `upload`, `download`, `conflict`. A `LargeFileGate` admits only one task at a time that holds more than 8 MiB of file bytes (a conflict counts the larger of its two versions, a recovered revision its own size); smaller files are not held back.
3. **Deletions last, four at a time:** `delete-local`, `delete-remote`. A failed upload can therefore never leave a file deleted on both sides.

Every action re-verifies its preconditions right before it acts, and commits its result to the base as soon as it succeeds. Content actions carry `baseId` when the path's base entry had another Drive id at planning; before reading or writing, and again at commit, the executor checks that the entry at the path (followed through renames) is still none, the one bound to the action's file, or the one with `baseId` (`pathHeldBy`). Anything else came with a file the user renamed onto the path meanwhile: the action defers instead of recording over it.

| Action | Checks before acting | On success |
|---|---|---|
| `upload-new` | With `baseId`: the old Drive id is really gone (`getFile`); otherwise defer and request a full listing. File read with a stable stat. | Takes a client-generated id (`IdPool`, filled by `files.generateIds` 20 at a time), records a pending create (id, path, MD5, the name it is created under, `baseId`) and writes the in-flight journal, then `createFile` with that id. Such a create is idempotent, so 5xx and network failures are retried; Drive's 409 for a repeat ("id-exists") means an earlier attempt landed, and a file under that id with the uploaded content is the result. An unknown outcome keeps the pending create for the next cycle (section 7.3). The returned `md5Checksum` must equal the uploaded bytes' MD5, else the new file goes to the trash through the checked path (section 7.8, `trashIfUnchanged`) and an integrity error is raised; if that trash fails, the damaged MD5 is recorded as base with mtime `-1` (the next plan uploads over it) or, when the path is not held any more, the id is kept as a `cleanup` record for a later cycle. Commit. |
| `upload` | Remote still live in the folder with the planned MD5 (the check notes Drive's `headRevisionId` and `modifiedTime`). | Records a pending update (Drive id, path, the revision and MD5 checked, the MD5 sent, time) and writes the in-flight journal, then `updateFile` (untrash if trashed meanwhile: the edit wins). MD5 verified; on mismatch the damaged MD5 is recorded as base with mtime `-1` so the next cycle uploads again. Commit. Then the lost-update check (below). |
| `download` | Not hot (before and after the transfer). Download MD5 equals `md5Checksum`. | `writeBinary` with compare-and-swap on the planned local stat (or "must not exist"). A new file follows a folder renamed during the cycle (rename journal). Commit. |
| `conflict` | Not hot, not renamed meanwhile. Local MD5 recomputed: equal means adopt. | Save the local version as a conflict copy first (`placeConflictCopy`, kind `local-copy`), then write the remote version over the path with compare-and-swap. For `.md` files that differ only by the old plugin's `lastSync` line, the remote version is written without a copy. |
| `adopt` | none | Record base (the sides are already equal). |
| `delete-local` | Not hot. Remote id really gone (`getFile`; a file without parents counts as gone), or, for a file moved out of scope, renamed away. | `vault.trash` with compare-and-swap: system trash, else the vault's `.trash`. Forget base. |
| `delete-remote` | Nothing exists on disk at the path (also an iCloud placeholder `.name.icloud`). | `trashIfUnchanged`: trash only while the file is live in the folder with the MD5 and name of planning, looked at again afterwards. Forget base. |
| `rename-remote` | none (idempotent PATCH) | Base keeps the path, Drive name updated. |
| `rename-local`, `move-local` | Not hot, source still there, target free. | Vault rename; base follows the file. |
| `resolve-duplicate` | Trash mode: both files still live and still equal. | Trash the duplicate through `trashIfUnchanged`, or rename it to its deterministic conflict name. |
| `forget` | With `verifyGoneId`: the id is really gone. | Drop the base entry. |

**Trash with a look afterwards (K3).** Drive has no conditional write, so another device's upload or rename can land between the check and the trash. Every trash on Drive (`delete-remote`, `resolve-duplicate`, pending deletions, clean-ups of damaged or orphaned creates) goes through `trashIfUnchanged`: it records the trash (id, MD5, name, time) and writes the in-flight journal before sending, then reads the file again. If the file no longer holds the content or name it was trashed with, it is untrashed and the action defers: the edit or rename wins. If the trash or the look never completes (timeout, lost answer, the app killed), the record stays and a later cycle looks (section 7.3). An upload that lands after the trash finds the file trashed and restores it itself.

**Lost-update check (K2).** After every upload into an existing file the executor lists the file's revisions (`revisions.list`) and walks back from the revision its upload made to the one it checked before uploading (found by `headRevisionId`; if Drive pruned it, by its MD5 or a time before the check). Versions in between whose content is neither the one knowingly replaced nor its own were lost: each is downloaded (`downloadRevision`), its MD5 verified, and saved next to the file as a conflict copy of kind `recovered`, the 3 newest at most (a warning in the log names how many there were). The copies are uploaded as new files next cycle. The check never fails the upload: if it cannot run now (an error, a stop, an answer that never came), the record stays and the engine runs it in a later cycle (section 7.3).

When the world changed since planning (file edited, renamed, remote changed) the action is **deferred**, not failed: nothing is charged to the file and a follow-up cycle re-plans within seconds. After the phases, folders emptied by deletions and renames are moved to the trash, like the files, if they are really empty on disk; each folder above them is looked at after the folders inside it.

### 7.9 Persist and report

The state store is flushed, damaged creates the executor could not trash are recorded for later, per-file failures are recorded with their backoff (a lone 5xx on the same file that stopped 2 cycles in a row is charged to that file, section 11.3), failure records for paths the plan no longer touches expire once their backoff is over, loop detection is updated, and a `CycleResult` ([SyncEngine.ts](../src/sync/SyncEngine.ts)) goes back to the controller:

| Field | Meaning |
|---|---|
| `idle` | Nothing changed anywhere: scan and plan were skipped. |
| `counts` | Executed actions by type (pending deletions count as `delete-remote`). |
| `conflicts` | Conflict copies made this cycle, each `{ path, copy, kind }`; versions recovered before the plan come first. |
| `warnings` | The plan's warnings. |
| `heldDeletions`, `holdReason` | Deletions held for review, and why (`mass-deletion` or `incomplete-snapshot`). |
| `tooLarge` | Files over the size limit, on either side. |
| `followUp` | Run another cycle soon. |
| `confirmDueAt` | Remote deletions (or a first link, with `joinPending`) wait for a listing that confirms the index: a cycle from this time can apply them. Null when nothing waits. |
| `joinPending` | Optional. Nothing was synced: a first link waits for that confirming listing (section 7.1). |

A follow-up is wanted when the cycle executed anything other than `adopt`, made or recovered conflict copies, deferred work, deferred local deletions, has files still settling, needs a full listing, was asked to stop, or produced a `rename-target-taken` or `*-deferred` warning. Executed actions often have a second step (a pending rename after a download, a path vacated this cycle), so this keeps such chains within seconds instead of the next poll.

## 8. The planner's decision rules

Everything here is in [src/sync/planner.ts](../src/sync/planner.ts); the exhaustive table tests are in [tests/planner.test.ts](../tests/planner.test.ts). Notation: **L** local file, **R** remote file, **B** base entry; *lc* means `L.hash != B.hash`, *rc* means `R.md5 != B.hash`. Ordering is by UTF-16 code unit, never by locale, so every device decides the same way.

### 8.1 Before comparing

1. **Remote names.** Each Drive name is validated and normalised into a vault path by `checkRemotePath` ([paths.ts](../src/util/paths.ts)): no absolute paths, no `.` or `..` segments, no hidden segments, nothing inside the config folder, no control characters, no segment over 255 bytes, and on Windows no reserved names or characters. Unusable names produce an `unsafe-remote-name` warning and are never written (I10).
2. **Duplicates on Drive (A5).** Syncable remote files are grouped by case-folded NFC path. In each group the keeper is the oldest by `createdTime`, then id. A duplicate with the keeper's content is trashed (`resolve-duplicate`, mode `trash`) and its base claims move to the keeper; one with other content is renamed on Drive to `name (conflict <first 8 alphanumerics of its id>).ext` (mode `rename`), the same PATCH on every device, and is left alone until the rename shows up.
3. **Base integrity.** At most one base entry per Drive id. If several paths claim one id, the one matching the remote name and present locally is kept, the others are forgotten (`duplicate-base-id` warning).
4. **Unclaimed remote files** are syncable files no base entry claims; they can be paired by path.

### 8.2 Tracked paths: names first

For each base entry (path P, Drive name at the last sync `lastName`):

- Frozen path or id: untouched this cycle.
- **Excluded path.** If the file still exists locally, the entry stays, so the remote file stays claimed and is not downloaded as a "new" file (A8). If it is gone locally, the deletion reaches Drive only while the remote file is untouched (same content, still under the name of the last sync, not moved into an excluded path) and the local deletion is confirmed; otherwise the entry is forgotten and the remote file is kept.
- The bound remote file is being renamed as a duplicate: wait a cycle. The bound remote file is unsyncable: `unsyncable-remote` warning, frozen.
- **Bound id missing from the snapshot.** It was deleted, re-created or merged into a same-name keeper elsewhere.
  - An unclaimed remote file at the same path is rebound only with evidence it is the same file: the local file exists, the path is still its last Drive name, and the candidate has the base content or the current local content. Without that evidence the pair is decided as if never synced: adopt or a conflict copy when the local file exists (never an overwrite), a download when it does not (the old entry is forgotten after its id is confirmed gone). A missing local file therefore never makes a replacement id a deletion target.
  - With a pending local rename, an unclaimed keeper at `lastName` holding the base content becomes the bound file, so the rename goes to the keeper.
  - A local file equal to base while Drive still holds a live file with its last name and content (claimed elsewhere or untouchable this cycle) is uploaded again (`upload-new` with `baseId`) instead of being deleted.
  - Otherwise the content rules below apply with R absent.

Then the names, with `rPath` the remote file's current path:

| Remote name | Situation | Action |
|---|---|---|
| `rPath == P`, `lastName == P` | Names in sync | Content rules only |
| `rPath == P`, `lastName != P` | Interrupted cycle: Drive already has the new name | `rename-remote` (idempotent) to record it, then content rules |
| `rPath != P` and (`rPath == lastName` or `lastName != P`) | Renamed here (and maybe also elsewhere): the local name wins | `rename-remote` to P, then content rules |
| `rPath != P`, `lastName == P`, `rPath` excluded | Moved out of scope on another device | L missing: `forget`. L unchanged: `delete-local` (moved out). L edited: `forget` + `upload-new` (the edit lives on as a new file) |
| `rPath != P`, `lastName == P`, L missing | Deleted here, renamed there | `forget`, and `download` at `rPath` if free (the rename wins over the deletion) |
| `rPath != P`, `lastName == P`, target free | Renamed on another device | `rename-local` P to `rPath`; content next cycle |
| target held by a file moving to P | Two files swapped names | Park this file under `name (sync-rename <8 id chars>).ext`; follow next cycle |
| target held by a tracked file that moves elsewhere this cycle | A rename chain | `rename-deferred` warning; follow next cycle |
| target held by an untracked local file | Something new sits where the file must go | `move-local` that file aside to `name (conflict).ext` (or `(conflict 2)`, ...); `rename-target-taken` warning; follow next cycle |
| target held by a tracked file that stays | A same-name duplicate on Drive, resolved by 8.1 | `rename-target-taken` warning |

The planner never undoes another device's rename (A11).

### 8.3 Content rules

The core three-way table (`decide()`), applied after the names:

| L | R | B | Condition | Action |
|---|---|---|---|---|
| yes | yes | any | `L.hash == R.md5` | `adopt` if B is missing or stale (id, hash, size or mtime differ), else nothing |
| yes | yes | yes | lc and not rc | `upload` (replace the content of R's id) |
| yes | yes | yes | rc and not lc | `download` |
| yes | yes | yes | lc and rc, contents differ | `conflict` (see the empty-side rule) |
| yes | yes | no | contents differ | `conflict` (see the empty-side rule) |
| yes | no | yes | not lc | `delete-local` (verified by id first; waits for a confirmed index) |
| yes | no | yes | lc | `upload-new` with `baseId` (the local edit wins over the remote deletion) |
| yes | no | no | | `upload-new` |
| no | yes | yes | not rc | `delete-remote` if the local deletion is confirmed; else nothing yet (`deletion-unconfirmed` warning) |
| no | yes | yes | rc | `download` (the remote edit wins over the local deletion) |
| no | yes | no | | `download`, unless something already occupies the path (another letter case, an excluded or frozen file, a path taken this cycle): `case-collision` warning |
| no | no | yes | | `forget` (after confirming by id that the remote file is gone) |

**Empty-side rule (A6).** An empty side has nothing to lose: if R is empty and L is not, `upload`; if L is empty and R is not, `download`. Only then `conflict`. This also repairs the empty placeholder files the old plugin sometimes left.

### 8.4 Untracked files and renames made while not watching

- **Untracked local files** are grouped by case-folded path. In each group the variant with the unclaimed remote file's exact name (else the first in code-unit order) is paired with it and decided as a never-synced pair (adopt or conflict). On a case-sensitive disk the other variants get a `case-collision` warning and are uploaded as new files, which the duplicate rule then resolves on Drive.
- **Untracked remote files** that nothing claimed are downloaded. If their path is being vacated or taken by a rename this cycle, a `rename-deferred` warning postpones them to the next cycle.
- **Rename detection by content (PLAN 3.3).** A tracked file that vanished locally (its `delete-remote` candidate) and exactly one new untracked local file with the same MD5 and size become one `rename-remote` instead of a deletion plus an upload. Only unambiguous one-to-one matches qualify, and never for empty files.

### 8.5 Warnings

`PlanWarning` ([types.ts](../src/sync/types.ts)) never changes anything; four kinds are shown in the panel (`unsafe-remote-name`, `case-collision`, `unsyncable-remote`, `rename-target-taken`), the rest go to the debug log and drive follow-ups (`rename-deferred`, `deletion-unconfirmed`) or document repairs (`duplicate-remote`, `duplicate-base-id`).

## 9. State model and crash safety

### 9.1 What is stored

[StateStore](../src/sync/StateStore.ts) persists, in the plugin folder (never in `data.json`, never in the vault index):

| Part | Content |
|---|---|
| `identity` | `{ installId, permissionId, clientId }`: the device and vault, the Google account, the build's OAuth client. |
| `binding` | `{ rootFolderId, vaultFolderId, vaultFolderName }` |
| `entries` | Base entries by local path: `{ id, hash, size, mtime, remoteName }`. Invariant: one path per Drive id. |
| `deleted` | Pending deletions by Drive id: `{ path, hash, remoteName }`. |
| `creating` | Pending creates: `{ id, path, hash, createdName, baseId?, deleted? }`, creates sent with a client-generated id whose outcome is unknown. `path` follows local renames; `deleted` is set when the local file was deleted since. |
| `cleanup` | Damaged creates this device could not trash yet: `{ id, hash, name }`. |
| `updating` | Uploads into existing files whose lost-update check has not completed: `{ key, id, path, seenRevisionId?, seenModifiedTime, baseMd5, hash, revisionId?, createdAt }`. |
| `trashing` | Trashes on Drive whose look afterwards has not completed: `{ id, hash, remoteName, createdAt }`. |

A Drive id has one role: tracked by an entry, a pending deletion, a pending create or a clean-up, never two of them. Pending updates and trashes in flight are about files that may be tracked as well. The last four parts are omitted while empty.

A **pending deletion** arises when the user deletes a tracked file and then renames another file onto its path before the deletion synced. The rename takes the path's entry; the deleted file's entry is kept by Drive id instead, so its deletion still reaches Drive (otherwise every device would see two files with that name and bring the deleted one back). It is trashed at the start of the next execution, after a re-check by id and MD5, or dropped if the file was edited or renamed elsewhere, if its path is excluded now, or after 5 failed trashes in a row (section 7.8).

The **install id** is a random UUID per device and vault, stored outside the vault (`app.saveLocalStorage` on Obsidian 1.8.7+, else `localStorage`). Copying a vault together with its plugin folder to another device does not copy it, so the copied state is recognised as foreign.

### 9.2 Durability: two slots and an in-flight journal

The state is written to `sync-state.a.json` or `sync-state.b.json`, alternately. Each slot (format version 3, `STATE_VERSION`) is one JSON header line `{ version, generation, checksum }` followed by the data JSON, where `checksum` is the MD5 of exactly the bytes of that data. A write always replaces the older slot; loading takes the valid slot with the highest generation. A torn or corrupt write therefore leaves the previous state intact. If both slots are unreadable, sync starts from an empty base, which is safe (below). Slots of another format version (version 2 from earlier builds) are ignored, so the first start after the upgrade runs a safe first sync.

Writes are debounced (1 s), skipped when nothing changed, and retried on failure from 2 s doubling up to 5 min. While a cycle runs, every action commits, so changes are saved at most every 15 s (`CYCLE_SAVE_MS`), and the engine flushes when the cycle ends. Losing in-cycle progress in a crash is safe: the next cycle recognises what was done (section 9.5). After `dispose()` (plugin unload) the store refuses to write.

**In-flight journal.** Those coalesced saves could lose the record of a request that was just sent when the app is killed. So before every create, upload into an existing file and trash on Drive, `persistInFlight()` writes the in-flight records alone (pending creates, pending updates, trashes in flight) to `sync-state.flight.a.json` or `sync-state.flight.b.json`, alternately, in the same header-plus-data format: a few hundred bytes instead of the whole state. Concurrent callers share one write. A failed journal write is logged and the request goes out anyway (the state itself still saves the record). On load a journal is used only when it is at least as new as the state slot (it records the generation of the state it was written after) and belongs to the same vault folder; its records are added to the state's. A stale journal is ignored.

On load, invalid entries and second claims of one Drive id are dropped (they re-sync as untracked files). An identity without all three parts (install id, account, OAuth client id) counts as no identity: the next identity check drops the base, and the cycle is a safe first sync.

### 9.3 Identity check

`checkIdentity` returns `same`, `new` (nothing to compare with) or `reset`. On any mismatch every base entry and every record bound to Drive ids (pending deletions, creates, clean-ups, updates, trashes) is dropped; the binding is dropped too when the account or OAuth client changed, because `drive.file` visibility may differ. With no base the planner can never produce a deletion: equal files are adopted by MD5, different ones become conflict copies, the rest are copied to the side that lacks them (I11).

### 9.4 Commit by planned path, the rename journal

The executor commits results under the path it planned with, but the user may rename the file or a parent folder while the cycle runs. `noteRename` records each rename (and `noteLocalDelete` each deletion) in a per-cycle journal, kept only while a cycle runs, and `commit` and `forget` resolve the planned path through it, so a commit never resurrects an old path (A3). Executor checks like "renamed meanwhile" use the same resolution. A commit never records over an entry that a file renamed onto the path brought with it (`pathHeldBy`, section 7.8).

### 9.5 Why an interrupted cycle is safe to repeat

Every action is idempotent with respect to the next plan (I7). The base is updated in memory after each successful action and persisted soon after; a crash can lose the last few commits but never the files. On the next cycle:

| Interrupted after | Next plan sees | Result |
|---|---|---|
| `upload` or `download` done, base not saved | L and R equal | `adopt` |
| `upload-new` created the Drive file, base not saved | The pending create (in the state or the in-flight journal), or else untracked L and unclaimed R with the same name and MD5 | Looked up by id and recorded (section 7.3), or `adopt` |
| `createFile` sent but the response was lost | The pending create with its client-generated id | Looked up by id at the next cycle: recorded as the file's base entry, a pending deletion if the local file was deleted meanwhile, or dropped if nothing was created. No second upload |
| `updateFile` sent, its answer or the lost-update check missing | The pending update | The check runs at the next cycle (section 7.3) |
| Trash sent on Drive, the look afterwards missing | The trash in flight | The look runs at the next cycle; a file changed meanwhile is restored |
| `rename-remote` done, base not saved | `rPath == P`, `lastName != P` | Idempotent `rename-remote` records it |
| Conflict copy written, remote version not yet | Same content gives the same copy name | The copy is reused, not duplicated |
| Trash done on either side, base not saved | Both sides missing, or the remaining side unchanged | `forget` after verification by id, or the deletion completes |
| A case-only local rename between its two steps | File under `<name>.sync-rename-<time>` | Renamed back at startup, planned again |

`createFolder` is the only write not retried on an unknown outcome (a retry could create a second folder); folder discovery by name, oldest first, makes the outcome converge instead. Files are created with a client-generated id, so a repeat cannot make a second file (Drive answers 409), and the duplicate rule (section 8.1) remains as the safety net for same-name files, for example from two devices creating the same path at once. A crash within the save interval right after a failed journal write can still lose an in-flight record; the duplicate rule and the full listings then make the outcome converge.

## 10. Scheduling

[SyncController](../src/sync/SyncController.ts) decides *when* to run a cycle. It never runs two at once, remembers requests that arrive during a cycle and replays them afterwards, backs off on errors and recovers by itself, and reports everything through one `SyncStatus` object that the indicator and the panel render.

### 10.1 Phases

```mermaid
stateDiagram-v2
    state "idle" as Idle
    state "syncing" as Syncing
    state "paused" as Paused
    state "offline" as Offline
    state "error" as Failed
    state "auth-error" as AuthError
    state "needs-setup" as NeedsSetup
    state "logged-out" as LoggedOut
    state "blocked" as Blocked

    [*] --> Blocked: old plugin enabled, settings file unreadable, or startup failed
    [*] --> Idle: start, signed in
    [*] --> LoggedOut: start, no refresh token
    [*] --> Paused: start while paused
    Blocked --> Idle: start once the cause is gone
    Idle --> Syncing: a scheduled cycle starts
    Syncing --> Idle: cycle succeeded, or stopped as asked
    Syncing --> Offline: network or timeout
    Syncing --> Failed: quota, rate limit, server, OAuth client, other
    Syncing --> AuthError: auth
    Syncing --> NeedsSetup: config, e.g. vault folder missing, join to approve
    Syncing --> LoggedOut: signed out meanwhile
    Syncing --> Paused: cycle ends while paused
    Offline --> Syncing: backoff, online, visible, Sync now
    Failed --> Syncing: backoff or Sync now
    AuthError --> Syncing: sign-in, Sync now, slow retry
    NeedsSetup --> Syncing: folder created, setting changed, retry
    LoggedOut --> Syncing: sign-in
    Idle --> Paused: pause
    Paused --> Idle: resume
    Paused --> Syncing: Sync now
    Idle --> LoggedOut: sign-out
```

Notes on the diagram:

- `pause()` works from every phase except `blocked`; the diagram shows it only from `idle`. Pausing stops a running cycle at once (section 10.5). While paused, a Sync now runs one cycle and the phase returns to `paused`; a failure of that cycle shows as "Sync paused (last attempt failed: …)".
- `status.reason` and `status.details` carry the `SyncError.reason` and its facts (folder name, file count) only in the phases `auth-error`, `needs-setup` and `error`, so the UI can offer the matching action (sign in again, create the folder, approve the join); they are null in every other phase.
- A cycle the controller asked to stop (pause, sign-out, an exclusive task) is no failure: no backoff, no activity row, and the status says "Sync paused", "Not signed in" or "Sync interrupted". After "Sync interrupted" a follow-up finishes the work, no sooner than a backoff that was already running.
- Signing out moves any phase except `paused` and `blocked` to `logged-out`.
- `blocked` can only be entered before `start()`. The controller is stopped then, so nothing is scheduled, but exclusive tasks (import, folder creation) still run.
- Before the first cycle finishes the phase is `idle` but `lastSyncAt` is null, and the UI says "Not synced yet" instead of "Synced". While a first link waits for the listing that tells whether an existing folder holds files (section 7.1), the phase is `idle` with the message "Checking the folder on Google Drive…", and Last sync is not updated.
- After a successful cycle with files not synced the message is "Synced, N files not synced" (in the warning colour), not "Synced".
- "Needs attention" (a badge on the indicator) is set for `auth-error`, `needs-setup`, `blocked`, `error` with reason `oauth-client` ("This Synx build cannot sign in to Google (OAuth client problem). Update Synx or report it."), held deletions, conflict copies not yet dismissed, a quarantined file or a file that failed at least 3 times. The UI adds an unreadable settings file, which is not part of the status.

### 10.2 Triggers

| Reason | Source | Gates | When it runs |
|---|---|---|---|
| `manual` | Sync now, Resume | none (also while paused) | at once; resets every backoff and streak |
| `settings` | Settings change, sign-in, deletion review decisions, "Retry now" on a problem, end of an exclusive task | not while paused; runs with automatic sync off | 1 s later (bursts coalesce), and not before the error backoff unless the phase waits for the user (`logged-out`, `auth-error`, `needs-setup`, `blocked`) |
| `startup` | `start()` | automatic, but runs with automatic sync off too | 1.5 s later, not before the backoff |
| `local` | create, modify, delete, rename | automatic | after 3 s without further events, at most 30 s after the first, not before the backoff; after a `server` failure not before 10 s after it (the larger of that and the debounce), however far the backoff has grown |
| `poll` | after a successful cycle | automatic | poll interval (default 30 s, 10 to 3600 s) with plus or minus 10 % jitter |
| `follow-up` | the engine asked for one; `confirmDueAt`; a stopped cycle | automatic (see below) | 1 s, doubling while follow-ups do nothing, capped at the poll interval; the confirmation cycle at `confirmDueAt` |
| `visible` | returning to the app | automatic | at once while offline; otherwise not before the backoff |
| `open` | opening a file (throttled to once per 15 s in `main.ts`) | automatic | at once, not before the backoff |
| `online` | the browser reports a connection | only in the `offline` phase, also with automatic sync off | at once; resets the backoff |

"Automatic" triggers are dropped while paused, while signed out or waiting for the user, and when "Sync automatically" is off. With automatic sync off, only Sync now, settings changes, user decisions, the end of an exclusive task and the startup cycle start syncs, follow-ups stop at the first one that does nothing, and failures are not retried on their own (except one retry on `online` after an offline failure).

Rules for follow-ups:

- A cycle counts as progress when it executed an action other than `adopt` or made a conflict copy (`madeProgress`). Progress resets the follow-up backoff and earns a row in Recent activity; an adopt-only cycle (often just a fresh mtime after a racy write) does neither.
- A local edit does not reset the follow-up backoff: an edit while a deferral persists (typing in the very file whose download waits) must not bring back a cycle every second. The cycle after the edit resets it if it achieves something.
- A bare follow-up does not take a local edit along: the edit's debounce replaces it, so typing does not mean a cycle every couple of seconds. Any other request due by then (Sync now, settings, a poll, the error retry) takes the edit along.
- When deletions wait for a confirming listing, or a first link waits to see whether an existing folder holds files (section 7.1), `CycleResult.confirmDueAt` says when such a listing can run. The controller then runs one cycle at that time, with automatic sync off too and whatever the follow-up backoff, once per chain started by a request (startup, Sync now, an edit…). If even that cycle could not confirm the listing, the usual follow-ups and polls go on.

Requests that arrive during a cycle or an exclusive task are kept in a set and replayed afterwards in the order manual, settings, online, visible, open, local. `syncNow()` resolves only after a cycle that started after the call.

### 10.3 Error backoff between cycles

| Error kind | Phase | Delay before the automatic retry |
|---|---|---|
| `network`, `timeout` | `offline` | 5 s doubling to 5 min |
| `auth` | `auth-error` | 15 min doubling to 60 min |
| `config` | `needs-setup` (vault folder missing, join to approve); `error` for reason `oauth-client`, which only an update of Synx fixes | 5 min |
| `rate-limit` | `error` | the larger of Retry-After and 30 s doubling to 10 min |
| `quota` | `error` | the larger of 60 s and the poll interval (uploads stop, downloads and deletions continue) |
| anything else | `error` | 10 s doubling to 10 min |

Every doubling delay is randomised between half and all of its ceiling (`backoffDelay` in [async.ts](../src/util/async.ts)). Automatic retries need "Sync automatically" on and the controller not paused. After a `server` failure, local edits wait at most 10 s after the failure instead of the whole backoff (section 10.2): a lone 5xx is often one file's own problem, and only a cycle in which another request reaches Drive can charge it to that file (A23).

### 10.4 Exclusive tasks

`runExclusive(task)` runs a task while no cycle runs and none starts: switching the sync session to a new sign-in or to signed out, reset of the sync state, folder creation, applying a different folder name, the import of the old plugin's files, removing `lastSync` properties. A sign-in or sign-out itself is stored at once, before the task ([AccountSession.ts](../src/app/AccountSession.ts)): quitting or reloading while a long cycle runs must not undo it. Signed out, the running cycle loses its access at once; signed in again, possibly to another account, it finishes with the previous sign-in, and only the session switches between cycles. Tasks run one after another in call order; a running cycle is asked to stop first. After the last task a `settings` request follows. After `stop()` new and queued tasks are refused with `SyncError("local", "Sync has stopped")`.

### 10.5 Stopping

`engine.requestStop()` sets a flag that the executor checks before every action, so a cycle stops between actions. The sync `DriveClient` is built with `isCancelled = unloaded || (controller.isRunning() && engine.stopRequested)`, so a stopped cycle also gives up its retries. A request already in flight cannot be aborted (`requestUrl` has no abort), so the client stops waiting for it instead: `unlessCancelled` checks `isCancelled` every 500 ms and then throws a `timeout` error with reason `cancelled` at once, carrying `settled` and `budgetMs` like any timeout. Pause, stop and unload therefore return right away, even during a large transfer. The abandoned request goes on and keeps using bandwidth until it ends; its path and Drive id stay locked until it settles (section 12), and the controller reads the error as "stopped as asked", not as a failure (section 10.1). `stop()` is final: afterwards `start()` and every request are ignored.

## 11. Error model

### 11.1 Error kinds

All failures become a [SyncError](../src/net/errors.ts) with a `kind`:

| Kind | Meaning | Transient |
|---|---|---|
| `network` | No response (offline, DNS, TLS, reset) | yes |
| `timeout` | No response in time; the request may still be running. Reason `cancelled`: the caller stopped waiting (pause, stop, unload, an exclusive task) | yes |
| `rate-limit` | HTTP 429, or 403 with `rateLimitExceeded`, `userRateLimitExceeded`, `dailyLimitExceeded`, `RESOURCE_EXHAUSTED` | yes |
| `server` | HTTP 5xx, and responses missing a required part (an incomplete listing, no page token, no `permissionId`) | yes |
| `auth` | HTTP 401, revoked or expired refresh token, missing Drive scope (reported with reason `insufficientScopes`) | no |
| `quota` | 403 `storageQuotaExceeded` or `quotaExceeded` | no |
| `not-found` | HTTP 404 | no |
| `client` | Any other 4xx | no |
| `integrity` | Transferred bytes do not match the checksum | no |
| `local` | Vault or file-system failure; reason `changed` means "changed since planning" and is a deferral | no |
| `config` | Something only the user or an update can fix, never one file's problem: vault folder missing (`remote-vault-missing`) or gone (`remote-vault-gone`), a first link to an existing folder to approve (`confirm-join`), the build's OAuth client missing or refused (`oauth-client`) | no |

### 11.2 Inside one request: DriveClient

`DriveClient.call` ([DriveClient.ts](../src/drive/DriveClient.ts)) adds the bearer token and handles retries:

- **401 or another auth error:** invalidate the access token and retry once at once with a fresh one.
- **Retried:** rate limits always (a rejected request never ran, so even a create is safe), other transient errors only for idempotent calls. `createFolder` is not idempotent. `createFile` is when it carries a client-generated id (from `generateIds`): Drive answers a repeat with 409, which the client reports with reason `id-exists`. Without an id the one-request `createFile` is not retried; a resumable upload is (a retried request to the same session cannot create a second file).
- **Backoff:** Retry-After when given (capped at 5 min when parsed), else 1 s doubling to 32 s with jitter; at most 5 retries and at most 60 s of waiting per call. When the next wait would not fit, the error is thrown at once; for a rate limit it carries `retryAfterMs`, and the controller waits instead (it can show the wait and be paused).
- **Timeouts are never retried.** The abandoned request cannot be aborted and may still land, so a retry could be overtaken by it (A10). The timeout error carries `settled`, a promise that resolves when the abandoned request really finishes; the executor locks the path and id until then (section 12). A 408 response is a finished request and is retried like a 5xx.
- **Transfer timeouts** grow with the size: 60 s plus 1 s per 32 KiB. Each transfer timeout doubles the size part for the rest of the session, up to eight-fold. The ceiling is the larger of 30 min and 60 s plus 1 s per 16 KiB, but never more than 3 h (`transferTimeout`). Obsidian's `requestUrl` reports no progress, so a slow transfer cannot be told from a stuck one; uploads in resumable chunks are not implemented, so a file too large for 3 h on the current link cannot be moved. Metadata requests use the HTTP default of 60 s.
- **Cancellation:** `isCancelled` is checked before every backoff wait and the retry after it; the wait runs in 500 ms slices. A request in flight is watched in the same 500 ms rhythm and abandoned when the caller stops (section 10.5).
- Up to 5 MiB, a new file is one multipart request and an update one `uploadType=media` request (an empty update is multipart, PLAN section 9). Larger files use a resumable session (two requests).

### 11.3 Inside one cycle: Executor and engine

| Error | Effect |
|---|---|
| `local` with reason `changed`, or a precondition that no longer holds | Deferred: no charge, a follow-up re-plans |
| `network`, `timeout`, `auth`, `rate-limit`, `config` (`ABORT_KINDS` in [remote.ts](../src/sync/remote.ts)) | The cycle aborts after the actions in flight; no file is charged. A `config` error is never one file's problem (the OAuth client refused while the access token was refreshed, the vault folder is gone); the old plugin's import stops on it too |
| `quota` | Uploads stop for the rest of the cycle; downloads, renames and deletions continue; the cycle then reports the quota error |
| `server` (after DriveClient's retries) | Two different paths failing means Drive is failing: abort without charge. One path failing while others reached Drive is that file's problem: per-file failure. One failure with nothing else to compare: abort without charge, reported as `loneServerFailure`; when the same file stops 2 cycles in a row that way, the second time it is charged and the cycle completes, so one bad file cannot hold the whole sync in error backoff |
| anything else (`integrity`, `client`, `not-found`, a folder where a file should go, ...) | Per-file failure |

A per-file failure freezes that path with its own backoff: 30 s doubling to 1 h. Until its third failure the file is listed under "Not synced right now" with its next retry time. From the third failure it moves to "Needs your attention" with a "Retry now" button ("Retry all now" when the list is too long to show in full) and raises the attention badge (A12).

**Loop detection (A13).** An upload within 30 s after a download of the same path counts as one round; three rounds within an hour quarantine the path for an hour. This catches other plugins that rewrite a file right after every download.

## 12. Safety mechanisms

| Mechanism | What it prevents | Where | SLA |
|---|---|---|---|
| No service data in notes; state in plugin files | Sync editing note text | [StateStore.ts](../src/sync/StateStore.ts) | I1 |
| Compare-and-swap writes | Overwriting a local change made after planning. `writeBinary` checks size and mtime in the vault index and on disk; "must not exist" also checks the disk (which catches the same name in another letter case on a case-insensitive disk) and iCloud placeholders | [ObsidianVault.ts](../src/obsidian/ObsidianVault.ts) | I1 |
| Conflict copies with content-derived names | Losing either version; duplicate copies after a retry | [conflict.ts](../src/sync/conflict.ts), `Executor.conflict` | I2 |
| Lost-update check after every upload into an existing file (K2) | Another device's version silently replaced by ours in the window between listing and upload. The upload is recorded before it is sent; Drive's revision history is then checked, and a replaced version from another device is saved next to ours as a recovered version (conflict kind `recovered`). The check re-runs in later cycles and after restarts until it has run (section 7.8) | `Executor.recoverLost`, `SyncEngine.settlePendingUpdates` | I2 |
| Trash only, never delete | Permanent loss. Sync deletions, and the folders they leave empty, go to the system trash, else the vault `.trash`, regardless of the "Deleted files" preference; Drive files are set `trashed` | `ObsidianVault.trash`, `ObsidianVault.pruneEmptyFolders`, `DriveClient.trash` | I2 |
| Trash re-check (K3) | Trashing an edit another device made meanwhile. Every Drive trash is recorded before it is sent and re-read afterwards; a file that changed meanwhile is restored from the Drive trash (the edit wins) | `Executor.trashIfUnchanged`, `SyncEngine.settleTrashes` | I3 |
| Proven deletions | Deleting on a hunch. Local side: an event or 60 s missing. Remote side: `getFile` by id right before `delete-local`, `forget` and `upload-new` with `baseId`. `delete-remote` re-checks the disk (including iCloud placeholders) and that the remote file kept its MD5 and name | `SyncEngine.runCycle`, `Executor` | I3 |
| Index confirmation | Taking a file missing from a lagging search listing for a deleted one. `delete-local` waits until a listing started 20 s after the blind one extends the earlier view | [RemoteIndex.ts](../src/sync/RemoteIndex.ts) | I3, I4 |
| Snapshot guard and `incompleteSearch` check | Mass deletions from an incomplete snapshot (index not loaded, files evicted, truncated listing) | `SNAPSHOT_GUARD`, `DriveClient.listAll` | I4 |
| Deletion review | Large deletion batches without consent; restore brings files back from the other side | `MASS_DELETE`, [modals.ts](../src/ui/modals.ts) | I5 |
| Deterministic planner | Devices deciding differently (keeper by `createdTime`, code-unit ordering, deterministic names) | [planner.ts](../src/sync/planner.ts) | I6 |
| Idempotent actions, per-action commit, two-slot state, in-flight journal | Data loss or duplicates after a crash; creates, uploads and trashes whose outcome is unknown are settled in later cycles, also after a restart | section 9 | I7 |
| MD5 verification of every transfer | Corrupt uploads or downloads becoming a version | `Executor.uploadNew`, `upload`, `fetchVerified` | I8 |
| Exclusions in both directions; excluded tracked entries stay claimed | Syncing or deleting excluded files; zombie downloads | [exclusions.ts](../src/sync/exclusions.ts), planner pass 1 | I9 |
| Remote name validation | Writing outside the synced scope (config folder, hidden files, path traversal) | `checkRemotePath` | I10 |
| State identity | Using a base copied from another device, account or OAuth client | `StateStore.checkIdentity` | I11 |
| Hot files | Replacing a file under the user's hands. A path is hot for 10 s after an editor keystroke or a save the sync did not cause; while it is open in a non-Markdown file view (canvas, bases, plugin views) in the tab in front or in the focused view; and for 10 s after the focus leaves such a view, whose last edits may still be on their way to disk (`EditorFocus`). Downloads are checked before and after the transfer; renames and deletions before acting | [vaultEvents.ts](../src/obsidian/vaultEvents.ts), `main.ts` `isHot` | I12 |
| Path locks for abandoned requests | A request that timed out or was abandoned on a stop landing later and rolling a file back (A10). Its path and Drive id are frozen until it settles, at most 15 min (`LOCK_MAX_MS`) or its time budget plus 5 min when that is longer; then a full listing follows. The locks live in a registry per install id on the window (`__synxLocks`), so a reloaded plugin still waits for requests the previous instance gave up on; a restart of Obsidian ends them. The panel shows "Waiting for an earlier request to Google Drive to finish" | `SyncEngine.lock`, `expireLocks`, `LockRegistry` | I7 |
| First link to an existing folder asks first | Merging this vault into another vault's files without consent. A device with files that links to an existing folder for the first time waits for a listing that proves the folder empty, or asks (reason `confirm-join`); the approval counts only on the device that gave it (section 7.1) | `SyncEngine.bind`, [main.ts](../src/main.ts) | I11 |
| Old plugin must be disabled | Two sync plugins overwriting each other, `lastSync` stamps | [legacyPlugin.ts](../src/obsidian/legacyPlugin.ts) | |

## 13. Authentication and secrets

### 13.1 Sign-in with a code

```mermaid
sequenceDiagram
    actor U as User
    participant T as Settings tab
    participant M as SynxPlugin
    participant G as GoogleOAuth
    participant O as oauth2.googleapis.com
    participant B as Browser at google.com/device

    U->>T: Sign in
    T->>M: startSignIn
    M->>G: startDeviceSignIn
    G->>O: POST /device/code with client_id and scope drive.file
    O-->>G: device_code, user_code, verification_url, interval, expires_in
    G-->>M: device code
    M-->>T: code and page to show
    M->>G: waitForDeviceSignIn
    U->>B: open the page, enter the code, allow Drive access
    loop at the interval Google asks for, until granted, denied or expired
        G->>O: POST /token with grant_type device_code
        O-->>G: authorization_pending, slow_down, or tokens
    end
    G->>G: the granted scope must include drive.file
    G-->>M: refresh token
    M->>M: store the refresh token at once, close the code screen
    M->>M: runExclusive - switch the session - invalidate access token, reset engine session
    M->>M: controller.settingsChanged - the first cycle follows
```

Details from [google.ts](../src/auth/google.ts):

- `slow_down` and HTTP 429 add 5 s to the polling interval; transient network errors and 5xx answers while waiting are retried until the code expires; `access_denied` ends with an auth error; `invalid_grant` (a code already exchanged) ends with "The code was already used or expired. Start sign-in again."; `expired_token` ends with "The code expired before it was confirmed. Start again.", or with the "already used" message when a poll lost its reply (the user may have confirmed in time, and that poll collected the tokens).
- A grant without `drive.file` (the user unticked Drive access) is revoked and reported. A grant that arrives just after the user cancelled is revoked too.
- `invalid_client`, `deleted_client`, `disabled_client`, `restricted_client` and `invalid_scope` are build problems (`config`, reason `oauth-client`). During sign-in `unauthorized_client` is too; on refresh it means the refresh token belongs to another OAuth client, which a new sign-in fixes, so it is `auth`. A build without a client throws the same `config` error before any request.
- The new sign-in is stored at once and the code screen closes; a running cycle finishes with the previous sign-in, and the session switches between cycles (section 10.4, [SignInFlow.ts](../src/app/SignInFlow.ts)).
- **Sign out** forgets the sign-in on this device only: the token is removed from this device's storage, the running cycle loses its access at once, and nothing is revoked at Google, because every device signed in to the account shares one grant ([ADR 0018](adr/0018-sign-out-this-device-disconnect-all-devices.md)).
- **Disconnect Synx from your Google account** (a secondary action with a confirmation) revokes the refresh token at Google, which ends the grant for every device, and then forgets the sign-in here. `GoogleOAuth.revoke` never throws; it resolves true when the access is known to be gone (HTTP 200, or 400 `invalid_token` for a token Google no longer knows) and false otherwise. On false, `SignInFlow.disconnect` keeps the sign-in here and shows that Google did not confirm the withdrawal.

### 13.2 Access tokens

[TokenProvider](../src/auth/TokenProvider.ts) keeps the access token in memory only and shares one refresh among concurrent callers. A token is refreshed at the earlier of 5 min before expiry and half its lifetime. Expiry times outside (now + 1 min, now + 24 h] are replaced by 50 min. `invalidate()` starts a new generation: a refresh that began before it is neither cached nor handed out, because it may belong to the previous account; callers retry with the current credentials.

### 13.3 Where secrets live

- The refresh token is kept by `RefreshTokenStore` ([secrets.ts](../src/obsidian/secrets.ts)) on this device, outside the vault folder, in the first of these places that accepts it: Obsidian's SecretStorage (1.11.4+) under the id `synx-<installId>`; Obsidian's per-vault local storage (`saveLocalStorage`, 1.8.7+) under the key `synx-token:<id>`; the webview's `localStorage` under the same key; else memory only, for this session. It is never written to `data.json`, which vault backups and sync tools copy. Storing it removes every other copy, so it is found in the same place after a restart. Tokens found when the settings are read (in Synx's `data.json` from an earlier build, or in the old plugin's settings taken over at the first start) or in a worse place are moved into the best one, and Synx's `data.json` is saved without them. When the token is not in SecretStorage, the settings tab says where it is.
- The old plugin's token, kept only for the import, uses `synx-<installId>-legacy` in the same way and is deleted after a complete import or when the user says the import is not needed (section 14).
- The logger ([logger.ts](../src/util/logger.ts)) keeps entries in memory only: up to 1000 of level debug and info, and a separate ring of 250 warnings and errors, so a burst of debug lines cannot push out what a bug report needs most. It redacts registered secrets, the last 4 access tokens, Google access and refresh token patterns and bearer headers before storing or printing. Nothing is written to the vault. "Copy debug log" puts the buffer on the clipboard with file and folder names replaced by short pseudonyms (`PathAnonymizer` in [debugLog.ts](../src/app/debugLog.ts): one 6-character hash per path segment, the same within a session, extensions and conflict suffixes kept); a second button and command copy it with file names.

### 13.4 The OAuth client is injected at build time

The client id and secret of a Google OAuth client of type "TVs and Limited Input devices" are compiled into `main.js` by esbuild `define` ([esbuild.config.mjs](../esbuild.config.mjs), [client.ts](../src/auth/client.ts)), from the environment variables `SYNX_GOOGLE_CLIENT_ID` and `SYNX_GOOGLE_CLIENT_SECRET` or from an untracked `google-oauth.local.json`. They are not committed. Google treats the secret of installed-app clients as public. Without a client the plugin still builds, but sign-in explains that the build is not set up; CI builds this way. Release builds take the client from the secrets of the `release` environment, which only version tags can use ([release.yml](../.github/workflows/release.yml)). How to create the client is described in [GOOGLE_CLOUD.md](GOOGLE_CLOUD.md) (Russian).

Because `drive.file` visibility is per OAuth client, the client is part of the state identity (section 9.3): a build with another client starts from a safe first sync.

## 14. Moving from Google Drive Sync 0.9.x

Synx is a separate plugin (id `synx`) that replaces Google Drive Sync 0.9.x (id `obsidian-gdrive-sync`). Obsidian installs them side by side, so the move has three parts, and a fourth puts them together.

**1. Settings.** On the first start, when Synx has no `data.json`, it reads the old plugin's `data.json` and migrates it ([migrate.ts](../src/settings/migrate.ts)): the poll interval (values under 30 s become 30 s), blacklist entries as `contains:` exclusion rules with the same substring meaning, debug logging, the old vault folder id as a hint for the import, and the old refresh token. That token belongs to the old plugin's OAuth client, so it is never used as Synx's own sign-in; it is stored for the import only, and the import is marked pending.

**2. The old plugin must be disabled.** While it is enabled, Synx does not start syncing (phase `blocked`, red indicator, a reason and a button in the panel). "Enabled" means loaded at runtime, or on Obsidian's enabled list and actually installed (a manifest exists), so a stale entry for a deleted plugin folder does not block forever. The check repeats every 3 s; sync starts by itself once the old plugin is off.

**3. Import of files (on request).** The old plugin's files on Drive belong to its OAuth client and are invisible to Synx. The import ([LegacyImport.ts](../src/sync/LegacyImport.ts), driven by [LegacyMigration.ts](../src/app/LegacyMigration.ts)) reads them through the old plugin's token server, once, as an exclusive task. It is refused while the old plugin is enabled (checked again when the task starts), because the old plugin's sync would move the copies the import makes to the trash:

1. Get access tokens for the old client from the old token server (`legacyServerRefresher`), using the stored or pasted old token, with a separate `DriveClient`. The server address is the one the old plugin was configured with (stored as null when it is the default); Synx does not substitute another one, refuses an address that is not a web address, and shows the host that will receive the old token before it is sent.
2. Find the old vault folders: the folder id recorded by the old plugin, plus every folder named like the vault under every folder named `obsidian` (the old plugin sometimes created duplicates).
3. List their files. Skip unsafe names (same validation as sync), the old plugin's own journal and log files, excluded paths, unsyncable items and files over the size limit; report each skip with its reason.
4. Group versions by case-folded path, so names that differ only in letter case are handled one after another. Small notes (up to 512 bytes) are read first to recognise stubs: empty files and notes holding only the old plugin's `lastSync` block. Within a group, versions with content come before stubs, then newest first. Four groups run at a time.
5. For each version:
   - the same content as a version of this group handled before (duplicate folders, re-uploads): count it as identical, once;
   - no file here under that name or under a name that differs only in letter case: if anything exists on disk under that name (an iCloud placeholder, a file not indexed yet, a folder) skip it as "name taken"; otherwise download, verify the MD5 and create the file with "must not exist" compare-and-swap;
   - a file here (also in another letter case) with the same MD5, or a note that differs only by the `lastSync` line: count it as identical;
   - a stub next to a file with content: ignore it;
   - otherwise save the old version next to the file here, under that file's name, as a conflict copy named from the old version's modification date and MD5. A repeated import recognises copies it made before.
6. Network, timeout, auth, rate-limit and `config` errors abort the whole import after the work in flight; running it again continues safely. When Synx is turned off or reloaded during the import, nothing is saved, and the import says "Synx was turned off or reloaded during the import. Run it again to finish."

The import never overwrites or deletes anything here. It counts as complete only when nothing failed, it was not stopped, and no skip remains that the user can fix (a file over the size limit, excluded on this device, with a name not allowed here or taken by a folder). Until then it stays pending, the old token is kept for the next run, and the result lists the files left behind. After a complete run, or when the user says the import is not needed, the import is marked done or dismissed, the old token is deleted from this device, and `refreshToken` and `accessToken` in the old plugin's own `data.json` are blanked, but only while that plugin is disabled (it would otherwise write them back). The normal sync then uploads the new files into `Synx/<vault name>`. One device is enough.

The old token server can refuse the old token itself; then it is deleted and the user is asked for a new one. When Google Drive refuses the access the server handed out, the token is kept (it may be the only copy) and a new one can be pasted in its place. If Synx has already synced this vault, the import asks first: files deleted or renamed in Synx since the switch are still in the old folder and come back (renamed ones under their old name); the result lists every added file.

Two related actions in the settings tab: "Remove old plugin files" (the old plugin's journal and log files, which are always excluded from sync, via the user's trash preference) and "Remove lastSync properties" (strips the old frontmatter line, skipping notes open in any view).

**4. The move in one step** ([ADR 0020](adr/0020-one-step-move-from-google-drive-sync.md)). `MoveFlow` ([MoveFlow.ts](../src/app/MoveFlow.ts)) puts parts 2 and 3, the sign-in and the first link in one safe order, and `MoveModal` ([MoveModal.ts](../src/ui/MoveModal.ts)) shows it. `main.ts` opens the window once per start when the old plugin is enabled, or the import is pending and the device has never synced (not without an OAuth client or while `data.json` cannot be read); the panel, the settings and the command `move-from-google-drive-sync` open it too. The steps:

1. Turn the old plugin off through Obsidian's plugin manager (`disableLegacyPlugin`, feature-detected); otherwise ask the user and poll every second.
2. Sign in with a code, unless signed in.
3. `SyncEngine.inspect`: find the folder by name as `bind` does, but link nothing. `linked`, `missing`, `exists` with the file count, or `checking` while an empty listing cannot be confirmed yet (wait until `RemoteIndex.confirmableAt`, at most a minute per look). A folder with files is joined only after "Sync with this folder" (`approveJoin`).
4. Import, unless the device joined a folder (the import is then dismissed: importing again would bring back what was deleted on the first device) or the import is done or dismissed. If the device has synced before, ask first. A missing or refused old token becomes a question (paste, retry the stored one, or skip); other failures stop the move. An incomplete import is a warning.
5. With the clean-up switch on (the default): remove `lastSync` and move the old plugin's files to the trash. Problems are warnings.
6. `bind` as an exclusive task (creating the folder when it was missing), mapped back to the inspection kinds so a folder created meanwhile by another device is asked about too, at most five tries; then one sync through the controller. A sync that does not finish is a warning.

Each step finishes at once when its work is already done, so "Try again" continues from the failed step. The flow lives in the plugin: closing the window does not stop it, the panel shows "The move from Google Drive Sync is not finished" meanwhile, and an unload ends it silently. The last screen offers `uninstallLegacyPlugin`, which refuses while the old plugin is enabled.

## 15. Performance characteristics

There are no published benchmarks for Synx. The costs below follow from the code.

| Work | Cost | Notes |
|---|---|---|
| Idle poll | 1 `changes.list` request (more pages only if many changes) | No local scan and no plan when nothing is dirty (section 7.3) |
| Token refresh | 1 request roughly per access-token lifetime | |
| Full remote listing | O(remote files): pages of 1000, plus a replay of the change feed and up to 25 lookups by id | At start, once more about 20 s later to confirm the first, every 30 min, after feed problems |
| Folder rediscovery | A few search and lookup requests | At session start and every 30 min |
| Local scan | O(vault) metadata reads from Obsidian's index, no disk I/O for unchanged files | At least every 10 min, and after any vault event |
| Hashing | O(bytes of changed files) | Untracked files are hashed only when a same-name, same-size remote file or a same-size missing tracked file exists |
| Planning | O(L + R + B) map operations plus small sorts | Pure, in memory |
| Execution | O(actions) requests | New file: 1 (2 above 5 MiB), plus 1 `generateIds` request per 20 new files. Update: 1 check + 1 upload (+1 above 5 MiB) + 1 revision listing for the lost-update check (+1 download per recovered version). Download: 1. Rename: 1. Remote deletion: 1 check + 1 trash + 1 look afterwards. Local deletion: 1 check. Adopt: 0. Before every create, update and trash, a small in-flight journal file is written (section 9.2) |
| Folder rename | O(files in the folder) rename requests | Flat Drive layout |
| State write | O(tracked files) per write | Only when changed: debounced 1 s between cycles, at most every 15 s during a cycle, flushed at cycle end. The in-flight journal written before each create, update and trash holds only the records of requests in flight (a few hundred bytes) |
| Memory | Remote index O(R), base O(B), hash cache for recently hashed files | Each transfer holds the whole file in memory; up to 4 at a time, but files over 8 MiB one at a time in transfers and one at a time in hashing (`LargeFileGate`); a conflict holds both versions. Size limit default 50 MB desktop, 20 MB mobile (1 to 1024 MB) |

So a cycle with nothing to do costs one request and no disk reads; a cycle with changes costs O(changed files) requests and O(changed bytes) hashing plus an O(vault) metadata pass. O(vault) network work happens only in the periodic full listing.

Mobile constraints shape these choices: `requestUrl` reports no progress and cannot be aborted (hence size-based timeouts, requests abandoned on a stop, and path locks), no Node APIs are available (hence the own MD5), and hashing yields to the event loop every 1 MiB to keep the UI responsive.

## 16. Testing strategy

Tests use vitest ([vitest.config.ts](../vitest.config.ts)). The `obsidian` package is aliased to a stub ([tests/stubs/obsidian.ts](../tests/stubs/obsidian.ts)), and [tests/setup.ts](../tests/setup.ts) makes `window` the Node global, so the core runs unchanged in Node. `npm run check` runs typecheck (first `src` on its own, without Node types, then the tests), lint (with `--max-warnings=0`), tests and the build; CI ([ci.yml](../.github/workflows/ci.yml)) runs the same steps on pushes to `master` and on every pull request.

### 16.1 Unit tests

One file per module, for example [planner.test.ts](../tests/planner.test.ts) (the decision tables), [StateStore.test.ts](../tests/StateStore.test.ts), [RemoteIndex.test.ts](../tests/RemoteIndex.test.ts), [executor.test.ts](../tests/executor.test.ts), [SyncController.test.ts](../tests/SyncController.test.ts) (fake timers and clock, a scripted engine), [DriveClient.test.ts](../tests/DriveClient.test.ts) (a fake HTTP client), [google.test.ts](../tests/google.test.ts), [TokenProvider.test.ts](../tests/TokenProvider.test.ts), [SignInFlow.test.ts](../tests/SignInFlow.test.ts), [AccountSession.test.ts](../tests/AccountSession.test.ts), [secrets.test.ts](../tests/secrets.test.ts), [settingsFile.test.ts](../tests/settingsFile.test.ts), [debugLog.test.ts](../tests/debugLog.test.ts), [logger.test.ts](../tests/logger.test.ts), [errors.test.ts](../tests/errors.test.ts), [exclusions.test.ts](../tests/exclusions.test.ts), [migrate.test.ts](../tests/migrate.test.ts), [LegacyImport.test.ts](../tests/LegacyImport.test.ts), [LegacyMigration.test.ts](../tests/LegacyMigration.test.ts), [MoveFlow.test.ts](../tests/MoveFlow.test.ts), [legacyPlugin.test.ts](../tests/legacyPlugin.test.ts), [md5.test.ts](../tests/md5.test.ts) and [paths.test.ts](../tests/paths.test.ts). [perf.test.ts](../tests/perf.test.ts) times what a cycle does synchronously in a large converged vault after a one-file edit, with generous bounds.

### 16.2 Scenario tests

[tests/sync.scenarios.test.ts](../tests/sync.scenarios.test.ts) runs named stories with two or three devices against one Drive: edits and renames both ways, concurrent edits, edit versus deletion, offline periods, crashes between an action and the state write, truncated listings, duplicates from lost create responses, unsafe names, copied state, size limits, exclusions, hot files, case-insensitive disks, mass deletions, the vault folder lifecycle, and a regression test for the old plugin's main bug (typing into a new note while cycles run).

[tests/races.scenarios.test.ts](../tests/races.scenarios.test.ts) puts another device's whole sync cycle inside one device's request, the window Drive cannot close: an upload racing another upload (K2, also with a lost answer, a timeout, a killed app and a check that keeps failing), a trash racing an edit or a rename (K3), files renamed onto a path while a transfer or a create with a lost answer runs (K4), and a pending deletion Drive keeps refusing. Each checks that no version a user kept is lost and that every device ends with the same files.

The fakes in [tests/fakes](../tests/fakes):

- `Device` wires `SyncEngine`, `StateStore`, `RemoteIndex` and `LocalScanner` exactly like `main.ts` does, minus Obsidian. User actions go through helpers that inform the engine the way vault events would.
- `FakeDrive` is an in-memory Drive with MD5 checksums, server-side times, a change feed and fault injection: offline, failures before the request reaches the server, lost responses after it was applied, search lag for new files (`listingLag`, at most 10 s), explicit hiding from listings, case-insensitive folder search. Each device gets its own connection with its own faults.
- `FakeVault` is an in-memory vault that can be case-insensitive and recognises iCloud placeholder names; `Clock` and `MemoryStorage` complete the set.

The scheduler is not part of `Device`; it has its own tests.

### 16.3 Simulation

[tests/sync.random.test.ts](../tests/sync.random.test.ts) runs seeded random schedules: two or three devices (some with case-insensitive disks), random user actions (also in the middle of cycles), partial, failing and crashing cycles, lost responses, search lag and hostile remote names. After each run the devices are left alone until nothing changes, then it checks I1 (every file holds only versions a user wrote), I2 (no version lost without a copy or a trash), I3 (the sync never trashed a file whose Drive file was live), I6 (convergence), I9 (exclusions) and I10 (safe paths). Known planner limitations that lose no data are recognised precisely and listed instead of failing the run; anything else fails with the seed, the step log and the devices' logs.

Environment variables:

| Variable | Default | Meaning |
|---|---|---|
| `SIM_RUNS` | 200 | Number of seeds; seeds are 1000, 1001, ... |
| `SIM_STEPS` | 30 | Steps per run |
| `SIM_SEED` | unset | Run exactly this seed |
| `SIM_STRICT` | unset | Also fail on the known limitations (prints the full log) |
| `SIM_COVERAGE` | unset | Print which action types were exercised |

Reproducing a failure (keep `SIM_STEPS` as in the failing run):

```sh
SIM_SEED=1234 SIM_STEPS=30 npx vitest run tests/sync.random.test.ts
```

```powershell
$env:SIM_SEED = "1234"; $env:SIM_STEPS = "30"; npx vitest run tests/sync.random.test.ts
```

A larger soak run: `SIM_RUNS=2000 SIM_STEPS=100 npx vitest run tests/sync.random.test.ts`.

### 16.4 What the tests do not cover

The tests run against fakes. They do not exercise the real Google APIs, real Obsidian file systems on each platform, iCloud or Android storage behaviour, or real network conditions. Manual checks on real devices are listed in [SLA.md](SLA.md) section 7.

## 17. Known gaps and things out of scope

[PLAN.md](PLAN.md) and [SLA.md](SLA.md) were aligned with the code in amendments A23 (PLAN section 10.1), for example the 10 s hot-file window and the rare automatic retry in `auth-error`, and A24 (PLAN section 10.2), for example durable re-checks, sign-out on this device only and the join confirmation. If you find a place where they still differ, the code is right.

Known limitations (see also [SLA.md](SLA.md) section 6):

- **Race window, narrowed but not closed.** Drive v3 has no conditional write for content, so another device's upload can land between the remote re-check and ours and be replaced. The lost-update check (K2, section 7.8) recovers such a version from Drive's revision history as a conflict copy, also after a restart. Not detected: an abandoned upload of ours that lands after its lock expired and after its check already ran; the replaced version then remains only in Drive's revision history. A check that cannot run for 7 days is given up with a log warning.
- **In-flight records can be lost in a narrow case.** A crash within the save interval (about 15 s) right after a failed journal write can lose the record of a request in flight (section 9.5); the duplicate rule and full listings then make the outcome converge.
- **Abandoned requests keep running.** `requestUrl` cannot be aborted: after a pause, stop or unload an abandoned transfer still uses bandwidth until it ends, and its path stays locked until then (at most 15 min or its time budget plus 5 min). A restart of Obsidian drops the locks.
- **No uploads in resumable chunks.** A transfer gets at most 3 h; a very large file on a very slow link may not finish (section 11.2).
- A cycle that aborts (offline, quota and so on) discards the conflict and activity records it collected before the abort; the files themselves are not affected.
- While a newly entered folder name has not resolved yet, the settings still show the old binding.
- With the seeded simulation in strict mode, one planner case is still reported in long runs ("keeper still claimed by"): a device trashes a local copy bound to a Drive file that another device renamed and then merged into a same-content keeper. The content survives in the keeper, locally and on Drive, and the final state matches the other devices.
- Mobile platforms sync only while Obsidian is open.

Out of scope, per [PLAN.md](PLAN.md):

- Not planned: merging the text of concurrent edits (conflicts keep both versions; PLAN notes the architecture would allow adding a merge later), a real folder hierarchy on Drive, syncing empty folders and hidden files.
- Deferred (PLAN section 10): carrying over the old plugin's unfinished offline queue. Checking `revisions.list` after an upload and asking before the first link to an existing folder, deferred earlier, are implemented (A24; [ADR 0017](adr/0017-durable-rechecks-with-in-flight-journal.md), [ADR 0019](adr/0019-ask-before-joining-existing-folder.md)).

## 18. Glossary

| Term | Meaning |
|---|---|
| Action | One step the planner emits: `upload-new`, `upload`, `download`, `conflict`, `adopt`, `delete-local`, `delete-remote`, `rename-remote`, `rename-local`, `move-local`, `forget`, `resolve-duplicate` ([types.ts](../src/sync/types.ts)). |
| Adopt | Record a base entry for a path whose two sides are already equal; no transfer. |
| Base, base entry | What a path held on both sides at its last successful sync: Drive id, MD5, size, mtime, Drive name. |
| Binding | The Drive root and vault folder this vault syncs with. |
| Blind listing | A full listing with no earlier view to check it against; the index stays unconfirmed after it. |
| Claimed | A remote file whose id some base entry records. |
| Collision key | Case-folded NFC path; files with equal keys cannot coexist on case-insensitive disks. |
| Confirmed index | A remote index whose listing has been cross-checked enough that a missing file is really gone (section 7.2). |
| Conflict copy | `name (conflict YYYY-MM-DD abcdef).ext`: a version kept next to the file instead of being lost. Usually this device's version kept next to the Drive version (conflict kind `local-copy`); see also recovered version. The date is the saved version's modification date, the suffix the first six hex digits of its MD5. |
| Confirm-join | The question asked before the first link of a vault with files to an existing Synx folder on Drive (reason `confirm-join`, section 7.1); the approval is stored per install. |
| Deferred | An action skipped because something changed since planning; re-planned in a follow-up, never charged as a failure. |
| Deletion key | `local:<path>:<hash>` or `remote:<id>:<md5>`: identifies a held deletion across cycles. |
| Exclusive task | Work that must not overlap a cycle (`SyncController.runExclusive`). |
| Expected event | A vault event the sync announced it would cause itself. |
| Follow-up | A cycle scheduled soon after one that did something or left work. |
| Frozen | A path or Drive id nobody may touch this cycle. |
| Held deletion | A deletion waiting for the user's review (mass deletion or incomplete snapshot). |
| Hot file | A file the user is working on right now; never overwritten, renamed or deleted by sync. |
| In-flight journal | `sync-state.flight.a.json` and `.b.json`: the records of creates, uploads and trashes in flight, written before each request goes out (section 9.2). |
| Install id | Random id per device and vault, stored outside the vault. |
| Keeper | The oldest Drive file in a same-name group; it keeps the name. |
| Lock | Freeze of a path and Drive id while an abandoned request (timed out, or given up on a stop) may still land. |
| Pending create | A create with a client-generated Drive id whose outcome is unknown; looked up by that id in a later cycle (section 9.1). |
| Pending deletion | A confirmed local deletion kept by Drive id because a renamed file took its path. |
| Pending update | The record of an upload into an existing file whose lost-update check has not run yet (section 7.8). |
| Phase | The controller's state shown to the user (section 10.1). |
| Racy mtime | A modification time too recent to trust for change detection; recorded as -1. |
| Recovered version | A conflict copy holding another device's version that this device's upload replaced on Drive, saved from Drive's revision history (conflict kind `recovered`). |
| `remoteName` | The Drive name at the last sync; differs from the path while a local rename is pending. |
| Snapshot guard | The hold on all deletions when a side lacks more than half of the tracked files. |
| Status indicator | The status-bar item (desktop) and the ribbon icon that show the phase, with a badge when attention is needed. |
| Sync panel | The side view with status, Needs your attention, conflict copies, recovered versions and recent activity. |
| Synx folder | The vault folder on Drive, `Synx/<vault name>`. |
| Unclaimed | A syncable remote file no base entry records. |
