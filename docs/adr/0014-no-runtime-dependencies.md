# 0014. No runtime dependencies; network only through `requestUrl`

- **Status:** Accepted
- **Date:** 2026-12-05 (decided during the rewrite; recorded with the other records)
- **Related:** [0008](0008-own-oauth-client-device-flow.md), [0011](0011-crash-safe-state-and-idempotent-actions.md), [0013](0013-obsidian-free-core-tested-by-simulation.md)
- **Sources:** [PLAN.md](../PLAN.md) goal 5, D10, §7, [AUDIT.md](../AUDIT.md) §8, §10 and §15, [SLA.md](../SLA.md) §2.2 and §4 (S3); code: [`package.json`](../../package.json), [`esbuild.config.mjs`](../../esbuild.config.mjs), [`src/net/obsidianHttp.ts`](../../src/net/obsidianHttp.ts), [`src/net/http.ts`](../../src/net/http.ts), [`src/drive/DriveClient.ts`](../../src/drive/DriveClient.ts), [`src/util/md5.ts`](../../src/util/md5.ts)

## Context

The old plugin used three HTTP stacks (axios 1.1.3, the global `fetch` and
Obsidian's `requestUrl`) plus `short-unique-id`. The two libraries made up
about 41 % of its bundle ([AUDIT.md](../AUDIT.md) §8). It also checked
connectivity by fetching a GitHub profile every 5 seconds, and cast the vault
adapter to `FileSystemAdapter`, which exists only on desktop (§10).

On mobile, `fetch` to third-party domains is subject to CORS, and Node or
Electron modules are not available. A sync plugin that handles users' notes
and Google tokens also benefits from the smallest possible amount of code
that it did not write.

## Decision

- **No runtime dependencies.** `package.json` has only development
  dependencies (TypeScript, esbuild, ESLint and its plugins, vitest, the
  `obsidian` type package). The bundle contains the plugin's own code; the
  `obsidian` module is provided by the app at runtime.
- **Small utilities are written in the project:** MD5 (pure TypeScript,
  incremental, yielding between 1 MiB chunks), the `multipart/related` body
  builder, escaping of Drive query values, the MIME type table, retry with
  exponential backoff and jitter.
- **All HTTP goes through Obsidian's `requestUrl`**, called with
  `throw: false` behind the project's `HttpClient` interface. It is not
  subject to CORS and works the same on desktop and mobile. Every request has
  a timeout; errors are turned into typed errors (network, timeout, auth,
  rate limit, quota, server, and others) that the engine and the controller
  act on.
- **Network destinations** are only Google's Drive API and OAuth endpoints, plus
  the old sign-in server during the user-started import
  ([0009](0009-one-time-import-through-old-server.md)). No telemetry, no
  connectivity checks against other sites.
- No Node or Electron APIs and no desktop-only adapter, so the plugin is not
  marked desktop-only.

## Alternatives considered

- **Keep axios (or another HTTP library).** Rejected: it duplicates what
  `requestUrl` does, adds bundle size and supply-chain exposure, and runs into
  CORS on mobile when it falls back to browser requests.
- **An MD5 or utility package from npm.** Not chosen: each is small to write
  and test, and a dependency would be the only third-party code in the bundle.
- **The global `fetch`.** Rejected: CORS restrictions on mobile, and a second
  HTTP path to maintain.

## Consequences

### Positive

- A small bundle with no third-party runtime code: nothing to audit or update
  for security at runtime, and no dependency can break a release.
- One HTTP path with one error model, the same on every platform.
- The `HttpClient` interface also makes the network layer easy to fake in tests
  ([0013](0013-obsidian-free-core-tested-by-simulation.md)).

### Negative

- The project maintains its own MD5, multipart and retry code, with tests.
- **`requestUrl` cannot be aborted.** A timeout only stops waiting; the request
  may still complete later. Synx therefore locks the affected path until such a
  request settles ([0011](0011-crash-safe-state-and-idempotent-actions.md)), and
  never retries a request that timed out.
- **`requestUrl` has no streaming or progress.** Whole files are held in memory
  during a transfer, so peak memory is a multiple of the largest file. This is
  why the file size limit exists (50 MB by default on desktop, 20 MB on
  mobile, configurable from 1 to 1,024 MB). Files above 5 MB are uploaded with
  resumable uploads, which only splits the request, not the memory use.
- No progress within a single large transfer can be shown.

## Update 2026-12-05

After the final review and two rounds of fixes (amendment A24 in
[PLAN.md](../PLAN.md)), the consequences of `requestUrl` are handled
differently in these points. The decision itself stands.

- **Peak memory.** Files over 8 MiB are transferred one at a time, and hashed
  one at a time, while smaller files still move up to 4 at a time
  (`LargeFileGate` in [`src/sync/LocalScanner.ts`](../../src/sync/LocalScanner.ts)).
  Peak memory is therefore no longer a multiple of the largest file.
- **Transfer time budget.** As no progress is reported, a slow transfer cannot
  be told from a stuck one. A transfer gets 60 seconds plus its size at 32 KiB
  per second; each transfer timeout doubles the size part for the rest of the
  session, up to 8 times. The ceiling is the larger of 30 minutes and 60
  seconds plus the size at 16 KiB per second, but at most 3 hours
  (`transferTimeout` in [`src/drive/DriveClient.ts`](../../src/drive/DriveClient.ts)).
- **No uploads in resumable chunks.** A file that does not fit into 3 hours on
  the current link cannot be uploaded; this is a known limitation.
- **Stopping does not wait.** Because a request cannot be aborted, pause, stop
  and unload stop waiting for it instead (checked every 500 milliseconds) and
  lock its path until it ends ([0011](0011-crash-safe-state-and-idempotent-actions.md),
  update). The abandoned transfer still uses bandwidth until it finishes.
