# 0010. Persistent status indicator and Sync panel instead of notifications

- **Status:** Accepted
- **Date:** 2026-12-05 (decided during the rewrite; recorded with the other records)
- **Related:** [0007](0007-deletions-proven-reversible-reviewed.md), [0015](0015-single-flight-sync-controller.md)
- **Sources:** [PLAN.md](../PLAN.md) §6 and amendments A17, A19 and A20, [AUDIT.md](../AUDIT.md) §12; code: [`src/ui/StatusIndicator.ts`](../../src/ui/StatusIndicator.ts), [`src/ui/SyncView.ts`](../../src/ui/SyncView.ts), [`src/ui/modals.ts`](../../src/ui/modals.ts), [`src/ui/format.ts`](../../src/ui/format.ts), [`styles.css`](../../styles.css)

## Context

The old plugin reported through Obsidian notices (pop-up "toasts"): one per
file as a progress indicator, several per error, repeated on every tick. Its
status bar showed only "spinning" or a check mark, never "offline", "paused" or
"signed out", and showed the check mark after errors. Mobile has no status bar,
so mobile users saw only the notices ([AUDIT.md](../AUDIT.md) §12).

Notices disappear on their own, cover the editor on mobile, and anything
important in them is easy to miss. A sync problem, such as held deletions or an
expired sign-in, needs to stay visible until it is solved. The project owner
decided against notices altogether (A20).

## Decision

**No notices at all.** State is shown in three places:

1. **A persistent indicator.** A status bar item on desktop (icon and text such
   as "Synced 12:03", "Syncing 3/10", "Offline", "Paused") and a ribbon icon on
   every platform. The icon follows the phase: signed out, needs setup, idle,
   syncing, paused, offline, sign-in error, error, or blocked (see
   [0001](0001-rewrite-as-separate-plugin.md)). When the user needs to act, the
   icon gets a badge; critical states (sign in again, setup needed, deletions
   held, error, blocked) colour the icon itself. Before the first finished sync it says "Not
   synced yet" rather than "Synced". Clicking it opens the Sync panel.
2. **The Sync panel**, a view in the right sidebar (in the drawer on mobile):
   phase and last sync time; problems with actions in place (open settings to
   sign in again, review deletions, retry, try again, open community plugins,
   go to the import or mark it not needed); conflict copies with links; files
   that are too large or have unsafe names; recent activity; and the buttons
   Sync now, Pause/Resume and Copy debug log. Feedback appears on the button
   itself ("Copied ✓"). Progress updates in place, and long lists are capped at
   200 rows.
3. **Modal dialogs only for decisions**: reviewing held deletions
   ([0007](0007-deletions-proven-reversible-reviewed.md)), and confirming
   actions in settings such as resetting the sync state, signing out, switching
   to another Drive folder or removing `lastSync` properties.

The debug log is kept in memory and copied to the clipboard on request; nothing
is written into the vault. The former "Notify every sync" option and the
"Force upload/download" commands are gone (A19, A20).

## Alternatives considered

- **Notices for progress and errors** (the old approach, with a "notify every
  sync" option). Rejected for the reasons above.
- **Notices only for errors.** Not chosen: errors are exactly what must not
  disappear after a few seconds, and on mobile they would still cover the
  editor.
- **Status bar only.** Not possible: Obsidian on mobile has no status bar. The
  ribbon icon and the panel work everywhere.

## Consequences

### Positive

- Anything that needs attention stays visible, with the action next to it,
  until it is resolved.
- Nothing pops up over the editor, which matters most on small screens.
- The same information is available on desktop and mobile.

### Negative

- There is no interruption: a user who never looks at the indicator can miss a
  problem (for example, held deletions) for a long time.
- On mobile the ribbon icon is the only always-visible signal. If the user
  hides it from the ribbon, problems are visible only in the panel.
- More UI code to maintain: a custom view with throttled rebuilds, a badge and
  colour states, and styles that must follow the active theme.
- Users who expect a pop-up confirmation (for example after "Sync now") get
  none; the feedback is in the indicator and the panel instead.

## Update 2026-12-05

After the final review and two rounds of fixes (amendment A24 in
[PLAN.md](../PLAN.md)), the indicator and the panel show more, and the debug
log is anonymised. The decision itself (no notices) stands.

- **More states raise the badge:** a broken OAuth client in the build (phase
  error, "This Synx build cannot sign in to Google (OAuth client problem).
  Update Synx or report it.") and a settings file that cannot be read. While
  idle with files not synced, the message is "Synced, N files not synced" in
  the warning colour, not "Synced".
- **Recovered versions** (another device's version saved from Drive's
  revision history, [0006](0006-conflicts-keep-both-versions.md), update) have
  their own section in the panel, apart from the usual conflict copies, and
  each kind has its own "Dismiss all".
- **"Sign in again"** is offered in the panel and in the settings when Google
  no longer accepts this device's sign-in.
- **The debug log hides file names by default.** "Copy debug log" (in the
  panel, the settings and the command "Copy debug log (file names hidden)")
  replaces file and folder names with short codes that stay the same within a
  session (`PathAnonymizer` in
  [`src/app/debugLog.ts`](../../src/app/debugLog.ts)). A second button, "Copy
  with file names", and the command "Copy debug log with file names" copy it
  unchanged.
- **Accessibility.** The status bar item is a focusable button, the panel
  announces phase changes through a live region, and feedback in the settings
  uses the `status` and `alert` roles.
