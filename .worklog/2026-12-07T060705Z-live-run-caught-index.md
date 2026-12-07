**Their words:**

(no new message; this entry continues the root-cause round and the Fable loop)

**What I did:**

- The full live run and the blind run on 0040f67 finished:
  - full run: remember 8/8, expire 15/15, scope 14/14, clean 5/5, block 13/13, quiet 11/18, learn 9/10;
  - blind run: every check passed.
- The quiet failures came from the session-start index of scoped rules I added this round. It named every package's lessons in unrelated sessions. I removed it and committed.
- The one learn failure (evolving-B-1): the session fixed a stale CLAUDE.md line first, then ran the right script. I judged it model behaviour and did not change code for it.
- I discarded the uncommitted results table of that run instead of committing it, because the code changed right after. I started the full and blind runs again on the new commit.
- I told the Fable agent the index is gone, so it judges recall without it. Fable has not sent its score yet.

**Files changed:** solution/lib/hooks.mjs, this entry

**Where it stands:** not finished. Waiting for the new live runs and Fable's round-3 score.
