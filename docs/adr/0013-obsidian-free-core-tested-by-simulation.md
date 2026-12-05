# 0013. Sync core independent of Obsidian, tested with fakes and a seeded simulation

- **Status:** Accepted
- **Date:** 2026-12-05 (decided during the rewrite; recorded with the other records)
- **Related:** [0002](0002-three-way-sync-with-md5-base.md), [0005](0005-changes-api-with-confirmed-listings.md), [0011](0011-crash-safe-state-and-idempotent-actions.md), [0014](0014-no-runtime-dependencies.md)
- **Sources:** [PLAN.md](../PLAN.md) goal 7, D13, §7 and §8, [AUDIT.md](../AUDIT.md) §15, [SLA.md](../SLA.md) §7 (verification matrix); code: [`src/vault/VaultPort.ts`](../../src/vault/VaultPort.ts), [`src/net/http.ts`](../../src/net/http.ts), [`tests/`](../../tests/), [`tests/sync.random.test.ts`](../../tests/sync.random.test.ts), [`tests/fakes/`](../../tests/fakes/), [`vitest.config.ts`](../../vitest.config.ts), [`.github/workflows/ci.yml`](../../.github/workflows/ci.yml)

## Context

The old plugin had no tests and no CI. Its sync logic, HTTP calls, storage and
UI lived in one class tied to the Obsidian API ([AUDIT.md](../AUDIT.md) §15), so
the only way to check a change was to run it against a real vault and a real
Drive.

The failures that matter for a sync plugin are rare interleavings: two devices
editing the same file, an edit during a cycle, a crash between an upload and
saving the state, a Drive listing that lags behind. Manual testing almost never
hits them. The guarantees in [SLA.md](../SLA.md) (I1-I12) need to be checked by
something that can.

## Decision

- **Layers with one-way dependencies:** `util` → `net` → `drive` / `auth` →
  `sync` (planner, executor, engine, controller) → `obsidian` adapters and
  `ui` → `main.ts`.
- **The sync core does not import `obsidian`.** It reaches the vault through
  the `VaultPort` and `StoragePort` interfaces and the network through
  `HttpClient`. Production implementations wrap the Obsidian API
  (`ObsidianVault`, `ObsidianHttpClient`); tests use in-memory fakes
  (`FakeVault`, `FakeDrive`, a fake clock) and a small stub of `obsidian`.
- **Three kinds of tests** (vitest, run in Node):
  - unit tests per module, including table tests of the planner's decisions;
  - scenario tests (`tests/sync.scenarios.test.ts`): scripted multi-device
    stories with expected outcomes;
  - a **seeded randomized simulation** (`tests/sync.random.test.ts`): 2-3
    devices and one fake Drive; random user actions, also in the middle of
    cycles; partial, failing and crashing cycles; lost responses; search lag;
    hostile remote names. After each run the devices are left alone until
    nothing changes, and the invariants are checked: I1 (content only ever
    comes from a user), I2 (no version lost), I3 (proven deletions), I6
    (convergence), I9 (exclusions) and I10 (safe paths).
- The simulation is controlled by environment variables: `SIM_RUNS` (default
  200) and `SIM_STEPS` (default 30) set its size, `SIM_SEED` replays one run,
  `SIM_STRICT=1` also fails on known limitations, and `SIM_COVERAGE=1` prints
  which actions were exercised.
- **CI** runs the typecheck, lint, all tests and the build on pushes to
  `master` and on every pull request. Releases run the same checks before building.

## Alternatives considered

- **Manual testing in Obsidian only** (the old approach). Rejected: it cannot
  reach the interleavings that cause data loss, and it cannot be repeated.
- **Unit tests that mock the `obsidian` module throughout.** Not chosen as the
  main approach: mocks of Obsidian's classes would have to imitate its event
  and file behaviour in every test. Ports with small fakes keep the core
  testable without that. A minimal stub of `obsidian` (aliased in
  `vitest.config.ts`) covers the few helpers that modules outside the core
  import.

## Consequences

### Positive

- Planner decisions, retries, crashes and multi-device races are tested
  deterministically; any failure is reproducible from its seed.
- Large or long runs can be done locally (for example `SIM_RUNS=2000
  SIM_STEPS=100`) when touching the core.
- The core can be reasoned about and reviewed without the Obsidian runtime.

### Negative

- **Fakes are models.** `FakeDrive` implements Drive behaviour as the project
  understands it (eventual consistency of search, change feed, trash,
  checksums). Where real Google Drive behaves differently, the tests cannot
  notice. The plugin has extensive automated tests but has not had broad
  real-world use.
- The Obsidian adapters and the UI are much less covered than the core.
- Ports and fakes add indirection and code to keep in sync with the real
  interfaces.
- The simulation recognises a small set of known planner limitations that lose
  no data and lists them instead of failing; `SIM_STRICT=1` turns them into
  failures. They are documented, not fixed.
