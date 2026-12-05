# 0003. Sync never edits note content

- **Status:** Accepted
- **Date:** 2026-12-05 (decided during the rewrite; recorded with the other records)
- **Related:** [0002](0002-three-way-sync-with-md5-base.md), [0006](0006-conflicts-keep-both-versions.md), [0011](0011-crash-safe-state-and-idempotent-actions.md)
- **Sources:** [AUDIT.md](../AUDIT.md) §1, [PLAN.md](../PLAN.md) D4, D5, §3.4 and §5.4, [SLA.md](../SLA.md) I1 and I12; code: [`src/sync/Executor.ts`](../../src/sync/Executor.ts), [`src/sync/legacy.ts`](../../src/sync/legacy.ts), [`src/obsidian/vaultEvents.ts`](../../src/obsidian/vaultEvents.ts), [`src/vault/VaultPort.ts`](../../src/vault/VaultPort.ts)

## Context

The old plugin stored its sync bookkeeping inside the notes: every upload read
the note, prepended a `lastSync:` frontmatter property and wrote the whole file
back, often while the note was open in the editor. The audit traced the most
visible bug to this ([AUDIT.md](../AUDIT.md) §1):

- Obsidian merged the rewritten file with the unsaved editor buffer, so the
  `---` block could land in the middle of the text and show up as body text.
- Event handlers raced and inserted the block twice. Line endings other than
  LF, or a byte order mark, defeated the detection and added another block.
- The plugin worked around the symptoms by stealing focus back to the editor
  and removing Obsidian's "merged changes" notices from the page by matching
  their English text.
- Copies of notes and templates carried the marker, which the plugin then took
  as "already synced", leading to deletions.

## Decision

**Sync never writes bookkeeping into notes, and never changes a note's text
except by replacing it with a version that came from Google Drive.**

- All sync state lives in the plugin's own folder, separate from the notes and
  from `data.json` ([0011](0011-crash-safe-state-and-idempotent-actions.md)).
- The only changes sync makes to vault files are: writing a version downloaded
  from Drive, creating a conflict copy
  ([0006](0006-conflicts-keep-both-versions.md)), renaming, and moving to the
  trash. A download is a compare-and-swap: it is written only if the local
  file's size and mtime still match what the planner saw.
- **Files in use are not overwritten.** A download or conflict resolution into
  a "hot" file is deferred to a later cycle. A file is hot for 10 seconds after
  an editor keystroke or any save that sync did not cause, and for as long as
  it is the current tab's file in a non-Markdown file editor (canvas, bases,
  plugin views).
- **Leftover `lastSync` lines** from the old plugin do not affect sync: two
  versions of a `.md` note that differ only by that line count as equal. The
  comparison decodes strictly as UTF-8. Versions that are not valid UTF-8, or
  differ by a byte order mark, are never treated as equal.
- Removing the old lines is the user's explicit action: the settings button
  "Remove lastSync properties" (with a confirmation) removes only that line
  from each note's properties, and the whole block when nothing else is left
  in it. It skips notes open in any view.

## Alternatives considered

- **Keep a marker in each note** (the old approach). Rejected for the reasons
  in the Context section.
- **Keep markers in sidecar files inside the vault.** The old plugin did this
  for attachments (`.attachment-tracking-obsidian-gdrive-sync/`). Rejected:
  it clutters the vault, other tools copy or sync those files, and a separate
  base file does the same job ([0002](0002-three-way-sync-with-md5-base.md)).
- **Strip `lastSync` automatically during sync.** Rejected: that would be sync
  editing note content, which is exactly what this record rules out. It is
  offered as an explicit action instead.

## Consequences

### Positive

- No more merge notices, misplaced frontmatter, focus stealing or modify
  loops. The workarounds for them are gone.
- Note text belongs to the user (and to other plugins), never to sync.
  Templates, copies and notes that mention `lastSync` are ordinary files.
- Sync can run while the user types: at worst a download is postponed.

### Negative

- All knowledge of what was synced lives in the base file. If that is lost,
  Synx has to fall back to a safe first sync
  ([0011](0011-crash-safe-state-and-idempotent-actions.md)).
- Old `lastSync` lines stay in notes until the user removes them. Removing them
  changes many notes at once, and those changes then sync to every device.
- Deferring hot files delays downloads while the user keeps editing a note.
- The "equal except for `lastSync`" rule is extra code that applies only to
  `.md` files and only to the old plugin's format.

## Update 2026-12-05

The final review and two rounds of fixes (amendment A24 in
[PLAN.md](../PLAN.md)) widened the hot rule. The decision itself stands.

- A file open in a non-Markdown file editor (canvas, bases, plugin views) is
  hot while that editor is the tab in front or the focused view, also in a
  sidebar, not only while it is the current tab's file.
- Such editors write their last edits a moment after them, also after the
  focus has moved on. A file stays hot for 10 seconds after the user leaves
  such an editor (`EditorFocus` in
  [`src/obsidian/vaultEvents.ts`](../../src/obsidian/vaultEvents.ts), used by
  [`src/main.ts`](../../src/main.ts)).
