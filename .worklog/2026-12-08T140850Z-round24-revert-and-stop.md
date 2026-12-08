**Their words:**
(no new message since the last entry)

**What I did:**
- Fable (the judge agent) re-scored 74bd0bf at 95.5/100, down from 96. The fixes worked on the cases it had reported, but the new paths misfired on fresh input:
  - bare-folder scoping narrowed rules like "Server components are a React feature we do not use" and "Docs: see Notion for the product specs";
  - single-keyword recall for rules left off the list fired on 10 of 30 unrelated prompts;
  - cleanup flagged "no static typing in the scripts/ folder" and "the dev server is Vite when you run Storybook".
  Its advice was to stop adding heuristics, revert, and hand in at 96.
- I reverted bare-folder scoping and the single-keyword recall for off-list rules, and removed their tests. Kept: the title list rotation, the kind1/kind15 fix and the Angular/Ktor/Flask cleanup.
- I made cleanup skip claims limited to a folder or a condition, and added a test for it.
- On Fable's probes: server lines are 4 of 4 stale with 0 false positives, the three stacks flag every stale line, and the folder and off-list probes are back to the round-22 baseline (misses only).
- 200 tests pass, Node 18 is green (one test skipped there by design), and ./check says "All good". Pushed as 4a66e0a.
- I stopped after round 2 instead of running a third: the plan was to stop when a round does not raise the score, and Fable put the ceiling for this design at about 96–97.

**Files changed:** solution/lib/hooks.mjs, solution/lib/checks.mjs, solution/lib/store.mjs (back to 17d9016), test/nsit.test.mjs

**Where it stands:** done. The score after the revert was not re-measured by Fable; I expect it to be back at about 96.
