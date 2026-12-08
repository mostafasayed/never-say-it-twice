# Round-19 fixes and the live eval with a control (loop round 8)

**Their words:** (no new message since the last entry; continuing "run 10 rounds in a loop or Fable score 100/100")

**What I did:**
- The Fable judge agent scored round 19 at 94.5/100. It asked for a control arm before it would count the title-list eval case as evidence.
- My cleanup fixes:
  - Deploys count as an ops job.
  - Lowercase, package-shaped names (dart_frog, mysql1) are read as tools.
  - "database client" counts as a tool's job.
  - Dart is pinned from pubspec. A regex bug made the first attempt miss "Dart 2.19."; I fixed it.
  - More tools were added to the list of tools by job.
- Results: Fable's qB went from 7/11 stale caught with 1 false flag to 10/11 with none. 194 tests pass, Node 18 is green, and `./check` passes.
- The live eval:
  - The full run on ae90e31 passed 86 of 89 checks. The blind run passed 19 of 19.
  - The 3 misses were one release "quiet" check that failed because the release title is in the session-start list, which is by design. I changed the check to allow the title line and re-ran it on the final code: 6/6.
  - The first title-list case (a helper function) passed 3/3, but its control also found the helper 3/3 by reading the repo, so it proved nothing.
  - I replaced it with a UTC-label convention that the code can't reveal. With the plugin Claude followed it 3/3; the control followed it 0/3. One strict sub-check failed, because the full rule also came up at the edit.
  - No fake password was stored in any run.
- I recorded every run in eval/results.md, the failed ones included. I rewrote the README's "Last full run" line to say what each run showed.
- I committed and pushed c0d15a9, 9068a35 and 46ead0c, then sent round 20 to Fable.

**Files changed:** solution/lib/checks.mjs, test/nsit.test.mjs, README.md, eval/live.mjs, eval/results.md

**Where it stands:** Not finished. I'm waiting for Fable's round-20 score. Eight of 10 loop rounds are done. The live eval for the hand-in is done and recorded.
