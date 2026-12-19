## What and why

<!-- What does this change, and which problem does it solve? Link the issue if there is one. -->

## How it was checked

- [ ] `npm run check` passes (typecheck, lint, tests, build)
- [ ] Tests added or updated for the change
- [ ] Tried in Obsidian (say which platforms)

## Sync safety

<!-- Changes to the sync engine, planner, executor or state need this section. -->

- [ ] Cannot overwrite a file without a common base, delete a file that was not deleted on the other side, or lose a version in a conflict (see docs/SLA.md, invariants I1–I12)
- [ ] Notes on behaviour changes are in `CHANGELOG.md` under `[Unreleased]`

## Privacy

- [ ] If this changes what data Synx accesses, stores or sends, `docs/site/privacy.html` is updated (Google requires the policy to match the app)
