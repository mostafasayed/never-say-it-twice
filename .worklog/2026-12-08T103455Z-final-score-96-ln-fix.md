# Final Fable score 96/100 and the ln regression fix

**Their words:** (no new message since the last entry; continuing "run 10 rounds in a loop or Fable score 100/100")

**What I did:**
- The Fable judge agent reran its full probe set (38 files) on b26d12c and gave a final score of 96/100.
  - It reported all 196 tests passing and 0 false stale flags across about 250 correct lines.
  - It said the remaining gaps are mostly the limits the README already states.
  - It also said its own later probe files had overwritten four earlier ones on this case-insensitive disk. It recovered them from the transcript and reran them.
- It found one real regression: `ln -sf ../app.ts src/generated/a.ts` was no longer blocked under a `src/generated/` ban. The cause was that a link was followed to its source before its own write was judged.
- I fixed it: the link an `ln` command creates is now checked as written. I added a test.
- Checks: 197 tests pass, Node 18 is green, and `./check` passes.
- I committed and pushed ed27d90.
- The loop ended after 10 rounds without reaching 100. Fable said a hook-only design tops out around 97.

**Files changed:** solution/lib/checks.mjs, test/nsit.test.mjs, README.md

**Where it stands:** Done. The loop is finished, with a final score of 96/100. The live eval results are recorded in eval/results.md and the README. Everything is committed and pushed to main before the Dec 9 deadline. Live evals stay in their scratchpad worktrees and are not part of the repo.
