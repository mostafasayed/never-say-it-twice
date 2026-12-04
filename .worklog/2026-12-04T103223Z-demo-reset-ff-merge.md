**Their words:**
- Yes, reset it

**What I did:**
- I rebuilt my demo shop (a separate project outside this repo) from scratch. It has two stale CLAUDE.md lines for the cold-start beat, a written "never run `npm install`" rule, and a `redesign` branch that already has a commit. I pinned pnpm 9.15.0 so it runs on this machine, and added a "migrate before seed" gotcha for the learn-from-failure beat. Its tests pass and its git tree is clean.
- While preparing the merge beat, I found that a fast-forward merge of a branch that already had commits was not recognised as "merged". I fixed it: a rule now records where the default branch stood when it was made, and "merged" means the branch is in the default branch now but was not then. I added a test (19 in all, all passing).
- I wrote a beat-by-beat video script with exact prompts, in the prep folder outside this repo.

**Files changed:** `solution/lib/store.mjs`, `solution/lib/checks.mjs`, `test/nsit.test.mjs` (demo shop and the video script are outside this repo)

**Where it stands:** Done and pushed. Waiting for the person to record the video and submit.
