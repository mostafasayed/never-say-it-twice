# Round-18 fixes and the live eval started (loop round 7)

**Their words:** (no new message since the last entry; continuing "run 10 rounds in a loop or Fable score 100/100")

**What I did:**
- The Fable judge agent scored round 18 at 94/100, unchanged. On a new fixture it found these problems:
  - Hosted services ("Identity is Auth0", "The cache is Redis") were flagged as stale.
  - A word after "with" was read as a tool.
  - A few tools were missed (mysql2, tasty, ormolu, yazap, a missing Makefile).
- My fixes:
  - Lines about a job a hosted service often does now claim nothing, unless the tool is a known library.
  - Once a line's own tool is found, later plain words are not read as tools.
  - A Makefile or similar file that a line names must exist.
  - Zig versions are checked against build.zig.zon.
  - More tools were added to the list of tools by job.
- My first attempt crashed `nsit check` on any hosted-job line with an unknown tool. The tests did not catch it; Fable's fixtures did (flutter dropped to 0/8). I fixed the crash and added a round-18 test that covers it.
- Fable's new fixture went from 9 of 15 stale lines caught with 4 false flags to 14 of 15 with none. All earlier fixtures are unchanged.
- Checks: 193 tests pass, Node 18 is green, and `./check` passes.
- I added a live eval case, `titles`. It checks whether Claude follows a task rule that only the session-start title list names, on a prompt with none of the rule's keywords.
- I dry-ran the hooks for that case: the rule is listed at session start and the prompts don't bring it up by keyword.
- I committed and pushed ae90e31.
- I started the full and blind live evals from a detached worktree of ae90e31, in the background.
- I sent round 19 to Fable.

**Files changed:** solution/lib/checks.mjs, test/nsit.test.mjs, README.md, eval/live.mjs

**Where it stands:** Not finished. The live eval is running, and Fable's round-19 score has not come back yet. Seven of 10 loop rounds are done. eval/results.md and the README's "Last full run" line are to be updated when the eval finishes.
