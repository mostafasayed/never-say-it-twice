**Their words:**

[pasted: judge review of 3281fa2, 99.2/100, about 20 lines. A release lesson ("Before every release, run make release-check") was missed for "Prepare the release for packages/web"; suppress a lesson only when its package scope conflicts with the named package]

[pasted: judge note on the last three reviews all being 99.2, about 15 lines; the one outstanding case is "Prepare the release for packages/web" should surface the project-wide release lesson while billing-only lessons stay quiet]

[pasted: judge acceptance bar, about 15 lines: add `r.scope.paths.length > 0` to the `elsewhere` condition in hooks.mjs, plus a regression test; five fresh-session prompts listed]

**What I did:**

- In `solution/lib/hooks.mjs`, a named package now holds back only lessons that have a path scope (kept with a package). A lesson with no path scope, like one for every release, still comes up.
- Added one test covering all five of the judge's prompts. It failed without the fix (I checked by stashing the change) and passes with it.
- Ran the full suite: 168/168 pass on the host and on Node 18 in Docker as non-root. `./check` passes.
- README: test count 168, a ninth reviewer-found gap listed, and the live-run line now says the plugin changed by one condition after 4c845ed. I did not re-run the live evaluation for this change.

**Files changed:** solution/lib/hooks.mjs, test/nsit.test.mjs, README.md, this entry

**Where it stands:** Done and pushed. A live run of the new case was not done.
