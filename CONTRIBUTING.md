# Contributing to Synx

Thanks for your interest in Synx. It syncs people's notes, so a change that
loses or overwrites a file is worse than a missing feature. Most of this guide
is about keeping it that way.

Synx is pre-release (0.x). It has an extensive automated test suite, but it has
not seen broad real-world use yet. Bug reports from real vaults are as useful
as code.

- Bugs: open an issue with the **Bug report** template. Include the debug log
  (Settings → Synx → Advanced → **Copy debug log**); it replaces file and
  folder names with short codes.
- Ideas: open a **Feature request** first, before writing code for anything
  bigger than a small fix. Some behaviour, such as how conflicts and deletions
  are handled, is deliberate and will not change.
- Security problems: report them privately, see [SECURITY.md](SECURITY.md).
- Everyone taking part follows the [Code of Conduct](CODE_OF_CONDUCT.md).

## Contents

- [Prerequisites](#prerequisites)
- [Setup](#setup)
- [Scripts](#scripts)
- [Running the plugin in a test vault](#running-the-plugin-in-a-test-vault)
- [Building with a Google OAuth client](#building-with-a-google-oauth-client)
- [Code layout](#code-layout)
- [Sync safety rules](#sync-safety-rules)
- [Tests](#tests)
- [Code style](#code-style)
- [Commits and pull requests](#commits-and-pull-requests)
- [Release process](#release-process)

## Prerequisites

- Node.js 24 (the version CI uses) and the npm that comes with it.
- Git.
- Obsidian on desktop for trying changes out, and a vault you do not mind
  losing. A separate Google account for testing is a good idea.

## Setup

```sh
git clone https://github.com/rascvet/obsidian-synx.git
cd obsidian-synx
npm ci
```

`npm ci` installs exactly what `package-lock.json` lists. Every package is a
dev dependency: the plugin itself has no runtime dependencies.

## Scripts

| Command | What it does |
| --- | --- |
| `npm run dev` | Builds `main.js` and rebuilds it on every change in `src/`. Not minified, with inline source maps. Does not type-check. |
| `npm run build` | Type-checks, then makes a production `main.js` (minified, no source maps). |
| `npm run typecheck` | `tsc --noEmit` twice: `src/` with [src/tsconfig.json](src/tsconfig.json) (no Node types, the ES2021 library of the build target), then `tests/` and `vitest.config.ts` with the root `tsconfig.json` (Node). |
| `npm run lint` | ESLint with the recommended rules of `eslint-plugin-obsidianmd`. Warnings fail it too (`--max-warnings=0`). |
| `npm test` | Runs all tests once (`vitest run`): unit, scenario and simulation tests. |
| `npm run test:watch` | Vitest in watch mode. |
| `npm run check` | Typecheck, lint, tests and build in a row. CI runs the same steps; run it before opening a pull request. |

`npm version` also runs the `preversion` and `version` scripts; run it as
[Release process](#release-process) shows.

## Running the plugin in a test vault

1. Build: keep `npm run dev` running, or run `npm run build` once.
2. Create the plugin folder `<vault>/.obsidian/plugins/synx/`. (`.obsidian` is
   the vault's config folder; it has another name if you changed it in
   Obsidian.)
3. Put `main.js`, `manifest.json` and `styles.css` from the repository root
   into that folder, either as copies or as symlinks:

   ```sh
   # macOS / Linux
   for f in main.js manifest.json styles.css; do
   	ln -s "$PWD/$f" "<vault>/.obsidian/plugins/synx/$f"
   done
   ```

   ```powershell
   # Windows (needs Developer Mode or an elevated shell)
   foreach ($f in "main.js", "manifest.json", "styles.css") {
   	New-Item -ItemType SymbolicLink -Path "<vault>\.obsidian\plugins\synx\$f" -Target "$PWD\$f"
   }
   ```

   Link the three files, not the whole repository folder: the plugin writes
   `data.json`, `sync-state.a.json` / `sync-state.b.json` and
   `sync-state.flight.a.json` / `sync-state.flight.b.json` into its folder
   (and `data.corrupt-<date and time>.json` if `data.json` cannot be read).
4. In Obsidian, open Settings → Community plugins, turn community plugins on
   and enable **Synx**.
5. After a rebuild, reload the plugin: turn it off and on again, or run
   **Reload app without saving** from the command palette.

Things to know while testing:

- If the old **Google Drive Sync** plugin is enabled in the vault, Synx does
  not sync until it is disabled.
- Synx keeps the vault in `Synx/<vault name>` in the Google account you sign in
  with, unless another folder name is set in its settings. A test vault with
  its own name keeps test files apart from real ones; a separate Google
  account is safer still.
- **Debug logging** (Settings → Synx → Advanced) also prints the log to the
  developer console (Ctrl+Shift+I, or Cmd+Option+I on macOS).
- To try a build on a phone or tablet, the same three files have to reach
  `.obsidian/plugins/synx/` in the vault on that device.

## Building with a Google OAuth client

Synx signs in directly with Google using the OAuth device flow (a code entered
at google.com/device). That needs an OAuth client of the type **TVs and Limited
Input devices**. Its id and secret are compiled into `main.js` at build time
and are never committed.

Without a client, everything still builds and every test passes, but sign-in
is unavailable: the settings explain that the build is not set up. CI builds
this way. To sign in with your own build, create a client once:

1. In the [Google Cloud console](https://console.cloud.google.com), create a
   project and enable the **Google Drive API** (APIs & Services → Library).
2. Open **Google Auth Platform**:
   - **Branding**: app name, support and developer contact. Do not upload a
     logo; with a logo Google requires brand verification.
   - **Audience**: External.
   - **Data Access**: add only `https://www.googleapis.com/auth/drive.file`.
   - For a personal development client, the **Testing** status is enough: add
     your account as a test user. Refresh tokens of a client in Testing expire
     after 7 days, so expect to sign in again weekly. Release builds need a
     client that is **In production**.
3. **Clients → Create client**, type **TVs and Limited Input devices**. Copy
   the client ID and the client secret.

Give the client to the build in either of two ways:

- a file `google-oauth.local.json` in the repository root (it is in
  `.gitignore`):

  ```json
  { "clientId": "1234567890-abc.apps.googleusercontent.com", "clientSecret": "GOCSPX-..." }
  ```

- or the environment variables `SYNX_GOOGLE_CLIENT_ID` and
  `SYNX_GOOGLE_CLIENT_SECRET`. They take precedence; the file fills in a value
  that is not set.

The client is read when the build starts, so restart `npm run dev` after
changing it. Without one, the build prints a warning.

The `drive.file` scope only shows a client the files that the same client
created. A build with your client does not see files uploaded by release
builds, and the other way round. Synx also ties its sync state to the client
id, so switching clients resets the state and runs a safe first sync. Do not
point a development build at a vault that other devices sync with a release
build.

The full maintainer guide, in Russian, is [docs/GOOGLE_CLOUD.md](docs/GOOGLE_CLOUD.md).

## Code layout

| Path | Contents |
| --- | --- |
| `src/main.ts` | Plugin entry point: wires the services, vault events, commands, settings and the move from the old plugin. |
| `src/app/` | Plugin logic that needs no Obsidian import: this device's sign-in session, the sign-in flow, the move from the old plugin, reading `data.json` (and keeping a copy of an unreadable one), the anonymised debug log, and the registry of plugin instances that are still stopping. |
| `src/util/` | Logger with token redaction, MD5, path helpers, small async helpers. |
| `src/net/` | The `HttpClient` interface, its implementation over Obsidian's `requestUrl`, and error classification (`SyncError`). |
| `src/auth/` | OAuth device flow, token refresh, the build's OAuth client, and the old plugin's token server (used only by the import). |
| `src/drive/` | Google Drive v3 client: listings, change feed, uploads and downloads, retries and timeouts. |
| `src/sync/` | The sync core: local scanner, remote index, three-way planner, executor, engine (one cycle), controller (when cycles run), state store, conflicts, exclusions, import from the old plugin. |
| `src/settings/` | Settings types and defaults, validation, migration (including from the old plugin). |
| `src/vault/` | `VaultPort` and `StoragePort`: what the sync core needs from the vault and the plugin folder. |
| `src/obsidian/` | Obsidian implementations: vault adapter, plugin storage, secure token storage, vault events, old-plugin detection and cleanup. |
| `src/ui/` | Settings tab, status indicator (status bar and ribbon icon), Sync panel, modals. |
| `tests/` | Vitest tests, fakes in `tests/fakes/`, an Obsidian stub in `tests/stubs/`. |

Only `src/main.ts`, `src/obsidian/`, `src/ui/` and `src/net/obsidianHttp.ts`
import `obsidian`. Keep it that way: the rest is plain TypeScript that the
tests run in Node against fakes.

How a sync cycle works, and why, is described in
[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md). The design documents
[docs/PLAN.md](docs/PLAN.md) and [docs/SLA.md](docs/SLA.md) are in Russian. In
PLAN.md, the amendments in section 10 (A1–A24) override the earlier sections;
A23 (section 10.1) records the behaviour after the post-implementation review,
and A24 (section 10.2) the refinements after the final review.
Code comments refer to them (for example "PLAN A22").

## Sync safety rules

Changes to `src/sync/`, `src/drive/` or the vault adapter must keep the
invariants of [docs/SLA.md](docs/SLA.md), section 1. In short:

| | Invariant |
| --- | --- |
| I1 | Synx never changes the text of a note. A local file is only written with a version downloaded from Drive, and only if it has not changed since planning. |
| I2 | No version is lost without a copy. When both sides changed, the Drive version stays in place and this device's version is saved next to it as a conflict copy. Deletions go to a trash, never permanently. |
| I3 | A deletion reaches the other side only when it is proven: the file was synced before, its absence is confirmed, and the other side has not changed it since. |
| I4 | Incomplete data never leads to deletions (partial listings, an unconfirmed index, a snapshot missing most files). |
| I5 | Large batches of deletions wait for the user's review. |
| I6 | Once devices are online and files stop changing, every synced file is the same everywhere (by MD5). |
| I7 | An interruption at any point loses no data and creates no duplicates; the next cycle recognises what was already done. |
| I8 | Every upload and download is checked against Drive's MD5 and size. |
| I9 | Excluded paths are never uploaded, downloaded, deleted or overwritten. |
| I10 | Nothing is written outside the synced area (config folder, hidden folders, outside the vault), whatever name comes from Drive. |
| I11 | Another device's or account's sync state is never used; a mismatch means a safe first sync, in which nothing is deleted. |
| I12 | A file that is being edited is not overwritten; the download waits. |

In practice:

- Never delete permanently. Drive files are moved to the Drive trash; local
  files go through `VaultPort.trash` (the system trash, or the vault's `.trash`
  folder).
- Local writes are compare-and-swap: `VaultPort.writeBinary` takes the file
  state that was planned against. Renames never overwrite.
- Planner decisions must come out the same on every device: no randomness, no
  locale-aware sorting, nothing device-specific in names or in the choice of
  a keeper.
- Every action must be safe to repeat after a crash between doing it and
  recording it.
- A new way to delete something needs the same proof and hold checks as the
  existing ones.
- Status goes to the status indicator, the Sync panel or the settings tab.
  Synx shows no pop-up notifications.

The pull request template ([.github/pull_request_template.md](.github/pull_request_template.md))
has a sync-safety checklist. If a change alters a guarantee in SLA.md or a rule
in PLAN.md, say so in the pull request; English is fine.

## Tests

| File | Covers |
| --- | --- |
| `tests/<module>.test.ts` | Unit tests of one module (planner, executor, DriveClient, StateStore, and so on). |
| `tests/sync.scenarios.test.ts` | Scenario tests: two devices running the real sync core against one fake Drive. |
| `tests/races.scenarios.test.ts` | Races Drive cannot prevent: another device's whole sync cycle runs inside one device's request, and no version a user kept may be lost. |
| `tests/perf.test.ts` | Benchmarks: a one-file change in a large converged vault must not recompute the whole vault for long. |
| `tests/sync.random.test.ts` | Seeded simulation: two or three devices, random user actions, faults and crashes, then a check of the invariants. |

The fakes in `tests/fakes/`:

- `Clock`: a simulated clock shared by every fake.
- `FakeDrive`: an in-memory Google Drive with folders, trash, MD5 checksums, a
  change feed and fault injection. `connect()` gives each device its own
  connection with its own faults.
- `FakeVault`: an in-memory `VaultPort` that behaves like `ObsidianVault`
  (compare-and-swap writes, trash instead of delete, hidden files).
- `MemoryStorage`: in-memory plugin storage for the sync state.
- `Device`: one device wired like `main.ts` does it, minus Obsidian. User
  actions (`write`, `remove`, `rename`, `renameFolder`) tell the engine about
  the change the way Obsidian's vault events would.

Run a single file or test:

```sh
npx vitest run tests/planner.test.ts
npx vitest run -t "conflict copy"
```

### Adding a scenario test

Add an `it(...)` to the `describe` block in `tests/sync.scenarios.test.ts`. The
file has helpers: `setup()` creates devices `A` and `B` on one fake Drive,
`syncAll()` syncs devices in order, `expectConverged()` checks that every
device matches Drive, and `conflictCopies()`, `syncTrash()` and `driveTrash()`
show what was kept or removed. For example:

```ts
it("turns concurrent edits into exactly one conflict copy and keeps both versions", async () => {
	const { server, A, B } = await setup();
	A.write("c.md", "base");
	await syncAll(A, B);

	A.write("c.md", "edited on A");
	B.write("c.md", "edited on B");
	await A.sync();
	const onB = await B.sync();
	expect(onB.flatMap((r) => r.conflicts)).toHaveLength(1);
	await quiesce([A, B]);

	const copies = conflictCopies(A);
	expect(copies).toHaveLength(1);
	expect(conflictCopies(B)).toEqual(copies);
	// The Drive version (A's, uploaded first) stays in place; B's version lives on as the copy.
	expect(A.read("c.md")).toBe("edited on A");
	expect(A.read(copies[0] ?? "")).toBe("edited on B");
	expectConverged(server, A, B);
});
```

Other tools for scenarios:

- `device.sync()` runs cycles while the engine asks for a follow-up and throws
  on errors; `device.trySync()` returns the error instead.
- `quiesce([A, B])` lets all devices sync until nothing changes, and approves
  held deletions as a user would.
- `clock.advance(ms)` moves simulated time, for example past a confirmation
  window.
- Faults, per device (`A.drive.faults`) or for everybody (`server.faults`):
  `offline = true`, `failNext(method, error, times)`, `dropNext(method)` (the
  server applies the request but the response is lost), and `onCall` to act in
  the middle of a request.
- Drive search lag: `server.hideFromListing(id, listings)`,
  `server.hideFromSearch(id)` and `server.listingLag`.
- `setup({ a: { ... }, b: { ... } })` passes `Device` options such as
  `caseInsensitive`, `exclusions`, `maxFileSize`, `confirmMassDeletion` or
  `isHot`.

A test for a bug fix should fail without the fix. If you add a test for a bug
you are not fixing, mark it `it.fails` with a comment, so the suite stays green
and the test flips when the bug is fixed.

### Simulation seeds

By default `tests/sync.random.test.ts` runs 200 seeds (1000 to 1199) of 30 steps
each. After each run it lets the devices settle and checks the invariants. A
failure names its seed (`Simulation failed for SIM_SEED=<seed>`) and prints the
steps and the end of each device's log.

| Variable | Effect |
| --- | --- |
| `SIM_SEED` | Runs only this seed. |
| `SIM_STEPS` | Steps per run (default 30). The same seed with another step count is a different run, so pass the value the failing run used. |
| `SIM_RUNS` | Number of seeds (default 200), starting at 1000. |
| `SIM_STRICT` | Also fails on known planner limitations that lose no data, which are otherwise listed but tolerated. Any value turns it on. |
| `SIM_COVERAGE` | Prints which actions the runs exercised. |

Reproduce a seed:

```sh
SIM_SEED=1234 SIM_STEPS=100 npx vitest run tests/sync.random.test.ts
```

```powershell
$env:SIM_SEED = "1234"; $env:SIM_STEPS = "100"
npx vitest run tests/sync.random.test.ts
Remove-Item Env:SIM_SEED, Env:SIM_STEPS
```

For changes to the sync core, also run a larger sweep before opening a pull
request, for example `SIM_RUNS=2000 SIM_STEPS=100`. The simulation test has a
120 s timeout.

## Code style

- Formatting follows [.editorconfig](.editorconfig): tabs, LF line endings,
  UTF-8, a final newline; YAML uses two spaces. There is no formatter; match
  the surrounding code (double quotes, semicolons, trailing commas in
  multi-line lists). `npm run lint` must pass.
- TypeScript is strict, with `noUncheckedIndexedAccess`,
  `noImplicitOverride`, `noImplicitReturns` and `useUnknownInCatchVariables`.
  Handle `undefined` instead of asserting it away.
- Comments explain why: the constraint, the Drive behaviour, the invariant or
  the PLAN amendment behind the code. They do not repeat what the code says.
  Exported functions, classes and constants get a doc comment.
- No pop-up notifications (`Notice`). Status goes to the status-bar indicator,
  the ribbon icon, the Sync panel or the settings tab. Modals are for decisions
  the user has to make, such as signing out or reviewing deletions.
- No runtime dependencies. `obsidian`, `electron` and CodeMirror stay
  external; everything else in `main.js` is our own code.
- Synx runs on mobile: no Node or Electron modules. The tools enforce it:
  `src/tsconfig.json` has no Node types, so `Buffer`, `process` or a `node:*`
  import does not compile, and Node built-ins are not external, so esbuild
  fails on an import of one. Its library is ES2021, the build target: esbuild
  adds no polyfills, so ES2022+ APIs such as `Array.prototype.at` would break
  older iOS versions. The minimum Obsidian version is in `manifest.json`
  (`minAppVersion`); check for newer APIs at runtime, as
  `src/obsidian/secrets.ts` does for secure storage.
- Network requests go through `HttpClient` ([src/net/http.ts](src/net/http.ts)),
  which uses Obsidian's `requestUrl`. Synx talks only to Google; see
  [SECURITY.md](SECURITY.md). No telemetry.
- Use `window.setTimeout` and `window.clearTimeout`, or timers passed in, so
  code works in pop-out windows and tests can control time.
- Log through `Logger` ([src/util/logger.ts](src/util/logger.ts)), not
  `console.log`. Never log tokens or file contents; file paths are fine. The
  default **Copy debug log** replaces every path it knows (vault files, the
  sync state, the paths in the Sync panel) with codes, but only where the path
  stands on its own: write it unchanged, set off by a space, quote, bracket,
  colon or comma, not glued to other text.
- User-facing text uses sentence case and plain words, and says what happens
  and what the user can do.

## Commits and pull requests

- Branch from `master` and keep a pull request to one topic.
- Commit messages follow the Conventional Commits style used in the history:
  `fix: ...`, `feat(settings): ...`, `test: ...`, `docs: ...`, `build: ...`,
  `ci: ...`, `refactor: ...`, `chore: ...`. Write the summary in the imperative
  mood; use the body to explain why.
- Fill in the pull request template: what and why, how it was checked, and the
  sync-safety checklist for changes to the sync core.
- Add user-visible changes to [CHANGELOG.md](CHANGELOG.md) under
  `[Unreleased]`, in the Keep a Changelog sections (Added, Changed, Fixed,
  Removed).
- CI runs typecheck, lint, tests and build on every pull request.
- Do not commit `main.js`, `data.json`, `data.corrupt-*.json`, the
  `sync-state.*.json` files or `google-oauth.local.json`; they are in
  `.gitignore`.
- By contributing, you agree that your contribution is licensed under the
  [MIT License](LICENSE).

## Release process

For the maintainer. `master` is protected: changes reach it only through a
pull request with a passing CI check, so the version change goes through a
pull request too, and the tag is added after the merge. Tags have no `v`
prefix (`0.2.0`, not `v0.2.0`).

1. Start a branch from an up-to-date `master`, for example
   `git switch -c release-x.y.z`.
2. In `CHANGELOG.md`, move the entries under `[Unreleased]` to a new section
   `## [x.y.z]` (a pre-release gets its own, such as `## [0.2.0-beta.1]`), and
   update the link references at the bottom. The release workflow takes the
   release notes from this section.
3. If the minimum Obsidian version changes, update `minAppVersion` in
   `manifest.json`.
4. Run `npm version patch --no-git-tag-version --ignore-scripts=false` (or
   `minor`, `major`; for a pre-release, for example
   `npm version prerelease --preid beta --no-git-tag-version --ignore-scripts=false`).
   Its `preversion` step (`version-bump.mjs --check`) stops before anything
   changes when `CHANGELOG.md` has no section for the new version. Then it
   updates `package.json` and `package-lock.json` and runs `version-bump.mjs`,
   which writes the version into `manifest-beta.json` (which BRAT reads for
   beta testers) and, for a stable version only, into `manifest.json` and
   `versions.json` (mapped to `minAppVersion`). A pre-release leaves those two
   at the last stable version: Obsidian's community updater offers whatever
   version `manifest.json` on `master` names, pre-release or not.
   - `--no-git-tag-version`: npm changes the files but does not commit or
     tag. The tag belongs on the commit that lands on `master` (step 6).
   - `--ignore-scripts=false`: npm set up to skip scripts (`ignore-scripts=true`,
     a common defence against malicious install scripts in dependencies) skips
     `preversion` and `version` as well, and the manifests keep the old
     version. `npm version` installs nothing, so the flag runs only these two
     scripts of this project.
5. Commit everything, for example `git commit -am "Release x.y.z"`, push the
   branch, open a pull request, and merge it when CI passes.
6. Tag the merge commit and push the tag:
   `git switch master`, `git pull`, `git tag x.y.z`, `git push origin x.y.z`.
   The protection covers `master` only, so the tag is pushed directly.
7. The tag starts [.github/workflows/release.yml](.github/workflows/release.yml).
   It checks that `CHANGELOG.md` has the section, that the tag matches
   `package.json` and `manifest.json` (`manifest-beta.json` for a pre-release)
   and, for a stable version, `versions.json`. It runs typecheck, lint and
   tests, and builds with the `SYNX_GOOGLE_CLIENT_ID` and
   `SYNX_GOOGLE_CLIENT_SECRET` secrets of the `release` environment (it fails
   if they are missing). Only version tags can use that environment, so a
   workflow run from a branch never gets the client. The build job has a read-only token and installs with
   `--ignore-scripts`; a separate job, which runs no project code, attests
   `main.js`, `manifest.json` (from `manifest-beta.json` for a pre-release)
   and `styles.css`, and creates a draft GitHub release with them. A tag with
   a hyphen, such as `0.2.0-beta.1`, is marked as a pre-release.
8. Review the draft and publish it. BRAT installs published releases; drafts
   are not visible to it.

The [attestation](https://docs.github.com/en/actions/concepts/security/artifact-attestations)
is GitHub's signed record of where a file was built: it ties the checksum of
each release file to that run of the release workflow and to the tagged
commit. Anyone can check a downloaded file with
`gh attestation verify main.js --repo rascvet/obsidian-synx`. A build of the
same tag without the OAuth client differs from the released `main.js` only in
the client id and secret, so a rebuild cannot confirm a release byte for byte
(the community plugin directory's build verification reports that
difference); the attestation can.

Keep the same OAuth client for every release. Users' files on Drive are
visible only to the client that created them, so a new client would make them
invisible to Synx.

**Website and privacy policy.** `docs/site/` holds the home page and the
privacy policy, published at <https://rascvet.github.io/obsidian-synx/> by
[.github/workflows/pages.yml](.github/workflows/pages.yml) whenever
`docs/site/` changes on `master`. Google's consent screen links to both pages,
so keep them online. Before releasing a change in what data Synx accesses,
stores or sends, update `docs/site/privacy.html` and its date. The site lives
under `docs/` because the community plugin directory's review skips that
folder; anywhere else it checks the site's stylesheet as if it were the
plugin's.
