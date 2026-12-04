**Their words:**
- Yes, build replay

**What I did:**
- I built the fourth extension idea from the kit, `nsit replay <id> "<task>" [--model m] [--retire]`.
  - It runs the task twice with `claude -p`. Each run happens in a throwaway git worktree of the project, with the plugin's own rules stripped out. Only the second run gets the rule.
  - Bash is offered but never approved, so commands Claude tries are denied and recorded, not run. Edits only touch the copy, which is deleted afterwards.
  - A rule with `enforce` or a check is judged by whether each run broke it. Any other rule is judged by whether the commands and edited files differ.
  - The result is kept on the rule and in the history. `--retire` retires a rule that made no difference.
- I added a test with a stand-in for `claude`. It covers a rule that changes the outcome (kept) and one that doesn't (retired), and checks that the copies are removed. 33 tests, all passing.
- I ran it for real on the demo shop with the checkout-freeze rule. The first run showed a bug: on macOS, the temp folder's path differs from the one Claude reports, so an edit to the frozen page wasn't recognised. I fixed it and ran it again. Without the rule, Claude edited the page; with it, Claude didn't. Verdict: the rule changes the outcome. I reset the demo shop afterwards.
- I updated the README: replay is the plugin's only model call, it runs only when typed, and it is listed under limits. I also updated the skill, and added an optional replay beat to the video script, which is outside this repo.

**Files changed:** `solution/lib/replay.mjs` (new), `solution/lib/store.mjs`, `solution/bin/nsit`, `solution/skills/project-memory/SKILL.md`, `test/nsit.test.mjs`, `test/fixtures/fake-claude.mjs` (new), `README.md`

**Where it stands:** Done and pushed. On the submission form, the question about model or network calls should now be answered yes (`nsit replay` only, run by hand), not no.
