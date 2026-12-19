# 0001. Rewrite from scratch as a separate plugin

- **Status:** Accepted
- **Date:** 2026-12-05 (decided during the rewrite; recorded with the other records)
- **Related:** [0008](0008-own-oauth-client-device-flow.md), [0009](0009-one-time-import-through-old-server.md), [0016](0016-semver-from-0-1-0.md)
- **Sources:** [AUDIT.md](../AUDIT.md) (all sections, §15 in particular), [PLAN.md](../PLAN.md) §5.6 and amendment A21, [SLA.md](../SLA.md) §5; code: [`src/obsidian/legacyPlugin.ts`](../../src/obsidian/legacyPlugin.ts), [`src/settings/migrate.ts`](../../src/settings/migrate.ts), [`src/main.ts`](../../src/main.ts)

## Context

This repository started as a fork of Google Drive Sync (`obsidian-gdrive-sync`
0.9.x by stravo1). An audit of that code ([AUDIT.md](../AUDIT.md)), about
2,200 lines in one `main.ts`, recorded 249 findings. The most serious ones
were data loss, and their causes were structural rather than local:

- There was no record of what had last been synced. "Synced" was inferred
  from a `lastSync` property written into each note, so a truncated Drive
  listing (only the first 1,000 files were ever read) made the plugin move
  notes to the trash.
- Changes were detected by comparing timestamps from different clocks. There
  was no conflict detection, so concurrent edits overwrote each other with no
  copy.
- Concurrency was managed with boolean flags and one shared timer. The upload
  queue could hang until restart.
- One class mixed HTTP, sync logic, storage, logging and UI. There were no
  tests.

Fixing any of these needs a persisted base state, a different change-detection
model and a different control flow: in effect, a new program. The fork also
still carried the original plugin's id and author, so installs, updates and
bug reports would have gone to someone else's project.

## Decision

Write the plugin from scratch and give it its own identity:

- Plugin id `synx`, name Synx, author and repository `rascvet/obsidian-synx`.
  The id `obsidian-gdrive-sync` appears only as a reference to the plugin Synx
  replaces.
- Obsidian therefore treats Synx as a different plugin, installed next to the
  old one. On first start, when Synx has no settings yet, it imports the old
  plugin's settings from its `data.json` (poll interval, exclusions, debug
  flag, and the old sign-in token for the file import only).
- While the old plugin is active, Synx does not sync. It counts as active when
  it is loaded, or when it is enabled and installed. Synx then shows the
  `blocked` phase (red indicator with a badge) and the Sync panel explains why
  and offers "Open community plugins". Synx checks again every 3 seconds and
  starts by itself once the old plugin is disabled, without a reload.
- Users sign in to Synx again ([0008](0008-own-oauth-client-device-flow.md)).
  The old plugin's files on Drive are brought over by a one-time import
  ([0009](0009-one-time-import-through-old-server.md)).

## Alternatives considered

- **Fix the old plugin in place, in small changes.** Not chosen: the root
  causes (no base state, timestamps, flag-based concurrency, a single class
  doing everything) touch every part of the code. Each fix would have
  required the others first.
- **Rewrite, but keep the id `obsidian-gdrive-sync` and its version line.**
  This was the first plan (PLAN.md §7 before A21): users would get the new code
  as an ordinary update. Not chosen: the update would reach users through a
  listing and a repository owned by someone else, and after
  [0008](0008-own-oauth-client-device-flow.md) the new code is not a drop-in
  update anyway (new sign-in, new Drive folder). Silently replacing a sync
  engine under users is also not something an update should do.

## Consequences

### Positive

- The architecture could be designed around explicit guarantees
  ([SLA.md](../SLA.md), I1-I12) instead of patching symptoms.
- Moving to Synx is an explicit choice. The two plugins can be installed side
  by side, and the old settings carry over.
- The project has its own issues, releases and version history.

### Negative

- Users have to install a new plugin, disable the old one, sign in again and
  run the import on one device. Mixed setups (old plugin on one device, Synx on
  another) are not supported, because the old plugin edits notes and deletes
  files by its own rules ([SLA.md](../SLA.md) §6.4).
- Synx is not in the Obsidian community plugin directory yet. It has to be
  installed with BRAT or by hand, and nobody receives it as an update.
- New code has not had broad real-world use. Confidence rests on automated
  tests ([0013](0013-obsidian-free-core-tested-by-simulation.md)), not on years
  of users.
- Detecting the old plugin uses Obsidian's internal plugin registry
  (`app.plugins`), which is not public API. Every member is feature-detected,
  with `community-plugins.json` and the old plugin's manifest as fallbacks,
  but a future Obsidian version could change it.

## Update 2026-12-19

Synx is listed in Obsidian's community plugin directory
(<https://community.obsidian.md/plugins/synx>), as of version 0.1.2. It can be
installed from Community plugins, and Obsidian offers its updates; BRAT and
manual installation still work. The decision itself stands. The second negative
consequence above no longer applies.
