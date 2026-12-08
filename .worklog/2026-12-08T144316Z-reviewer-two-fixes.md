**Their words:**
[pasted: another reviewer's report scoring main at 05934b0 at 89.5/100 (17 of 19 trials), naming two failures (test:ui saved as the fix for test:api; a version:2.0.0 freeze ending at Python 2.0.0rc1) and the two fixes it says make it 100/100, about 20 lines]

**What I did:**
- I made both fixes the report named:
  - In confirmedFix(), a missing script is fixed by another only when it does the same job or has the same name apart from separators (bareName), not a near spelling. test-unit → test:unit is still learned; test:api → test:ui is not.
  - Version comparison now reads Python prereleases (2.0.0rc1, 2.0.0b1, 2.0.0a1) as 2.0.0-rc.1 and so on, so a freeze until 2.0.0 holds through them.
- I added a regression test for each and checked in a separate worktree that both fail on the old code.
- 202 tests pass, Node 18 is green (one test skipped there by design), and ./check says "All good". Pushed to main.

**Files changed:** solution/lib/hooks.mjs, solution/lib/checks.mjs, test/nsit.test.mjs, README.md

**Where it stands:** done. The reviewer's 19 trials have not been re-run on the new commit.
