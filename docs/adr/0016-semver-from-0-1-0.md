# 0016. Semantic Versioning from 0.1.0, release tags without a "v" prefix

- **Status:** Accepted
- **Date:** 2026-12-05 (decided during the rewrite; recorded with the other records)
- **Related:** [0001](0001-rewrite-as-separate-plugin.md), [0008](0008-own-oauth-client-device-flow.md)
- **Sources:** [PLAN.md](../PLAN.md) §7 and amendment A21, [AUDIT.md](../AUDIT.md) §15; code and config: [`manifest.json`](../../manifest.json), [`versions.json`](../../versions.json), [`version-bump.mjs`](../../version-bump.mjs), [`.npmrc`](../../.npmrc), [`CHANGELOG.md`](../../CHANGELOG.md), [`.github/workflows/release.yml`](../../.github/workflows/release.yml)

## Context

Synx is a new plugin with its own id
([0001](0001-rewrite-as-separate-plugin.md)), so it needs its own version
line. The old plugin's metadata had come from the sample plugin template, with
a `minAppVersion` that did not match the APIs it used and no `versions.json`
([AUDIT.md](../AUDIT.md) §15).

Obsidian installs a plugin's files from the GitHub release whose tag is
exactly the version in `manifest.json`, and uses `versions.json` to find an
older release that still works with an older Obsidian. BRAT also installs from
GitHub releases. npm, by default, tags versions with a `v` prefix.

The code is new and has not had broad real-world use, so its interfaces
(settings, state format, Drive layout) may still need incompatible changes.

## Decision

- **Semantic Versioning 2.0.0, starting at 0.1.0.** Until 1.0.0, a minor
  version may contain breaking changes; this is stated in the changelog.
- **The release tag equals the version, without a `v`** (`0.1.0`, not
  `v0.1.0`). The tag goes on the release commit after it is merged into the
  protected `master` ([CONTRIBUTING.md](../../CONTRIBUTING.md), "Release
  process"); `.npmrc` sets `tag-version-prefix=""` in case `npm version` makes
  the tag.
- **`npm version <x.y.z>`** runs [`version-bump.mjs`](../../version-bump.mjs),
  which writes the version into `manifest.json` and adds `version →
  minAppVersion` to `versions.json`. `minAppVersion` is 1.5.7, the oldest
  Obsidian whose APIs Synx needs; newer APIs (such as `SecretStorage`) are
  feature-detected.
- **Changes are recorded in [`CHANGELOG.md`](../../CHANGELOG.md)** in the Keep
  a Changelog format.
- **Releases are made by pushing a tag.** The release workflow checks that the
  tag matches `manifest.json`, `package.json` and `versions.json`; runs the
  typecheck, lint and tests; builds with the OAuth client from the secrets of
  the `release` environment, which only version tags can use
  ([0008](0008-own-oauth-client-device-flow.md)); takes the release notes
  from the changelog section of that version; and creates a **draft** GitHub
  release with `main.js`, `manifest.json` and `styles.css`. A maintainer
  reviews and publishes it. Tags with a pre-release suffix
  (`<version>-beta.1`) are marked as pre-releases.

## Alternatives considered

- **Continue the old plugin's version line (0.9.x).** Rejected together with
  keeping its id ([0001](0001-rewrite-as-separate-plugin.md)): different code,
  a different plugin.
- **Start at 1.0.0.** Not chosen: 1.0.0 would promise a stable interface that
  has not been proven in use. Leaving 0.x is a later decision.
- **Tags with a `v` prefix** (npm's default). Rejected: Obsidian looks for a
  release tagged exactly with the manifest version.

## Consequences

### Positive

- The version number tells users that Synx is pre-release.
- Version, tag, manifest and `versions.json` cannot drift apart unnoticed: the
  release workflow refuses mismatches.
- Releases are reproducible and always pass the same checks as CI.

### Negative

- Users must read the changelog: before 1.0.0, a minor update may need action
  on their part.
- Contributors who create tags by hand must remember not to add `v`, and must
  use `npm version` so that `versions.json` is updated.
- Publishing remains a manual step (the draft must be reviewed and published),
  and a release cannot be built without the OAuth client secrets.

## Update 2026-12-19

The release workflow gained a step. The decision above stands.

- **Release files are attested.** Before the draft release is created, the
  same job makes a GitHub
  [artifact attestation](https://docs.github.com/en/actions/concepts/security/artifact-attestations)
  for `main.js`, `manifest.json` and `styles.css`: a signed statement that
  ties their checksums to that workflow run and to the tagged commit. Anyone
  can check a downloaded file with
  `gh attestation verify main.js --repo rascvet/obsidian-synx`, and Obsidian's
  community plugin directory looks for the attestation. The step is in the job
  that creates the release, not in the build job: the build job runs
  dependency code, which could otherwise sign a statement about any file. This
  adds to "creates a **draft** GitHub release with `main.js`, `manifest.json`
  and `styles.css`" above.
