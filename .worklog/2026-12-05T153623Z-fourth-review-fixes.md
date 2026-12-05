**Their words:**
another reivew:

[pasted: a reviewer's report on main 5bf16b6, about 25 lines: secrets surviving in three cases, Node 18+ broken before 20.19, six scoring scenarios (wrong block for a folder rule, missed block on a dotted filename, expired rule still blocking, a similar rule replacing another, a wrong fix learned, a failed batch deleting a line), replay --retire after failed runs, and README notes]

**What I did:**
- I read the code behind each finding and fixed all of them:
  - .env numeric secrets, field types checked before any write, the whole batch checked first, opaque violation keys (old ones dropped);
  - a new bin/nsit loader that only uses import(), with the CLI moved to lib/cli.mjs;
  - folder-scoped command blocks, backtick-aware clause splitting, rechecking the end condition before a block;
  - similar rules kept with a note, the fix required to do the same job, inconclusive replays when a run fails.
- I added 7 tests, including one that searches every file the plugin wrote for .env secrets. All 7 fail on the old code and pass on the new.
- I ran the full suite: 70 pass on Node 22.19, 20.9.0, 20.11.1 and 24.22. Node 18 is not installed and has no local image, so I did not run it. With module detection off, the old entry point fails as the reviewer saw and the new one works.
- ./check and plugin validate pass, and hook speed is unchanged.
- I ran a real headless session on the demo shop through the new entry point. Rules were saved, and the .env password was in no plugin file. I reset the demo shop afterwards.
- I updated the README: the storage table moved under Install with a sentence on the three kinds of places, the secrets heading is reworded, and it now covers the folder scope, ended rules, similar rules, inconclusive replays, the tested Node versions and the test count.

**Files changed:** solution/bin/nsit, solution/lib/cli.mjs (new), solution/lib/store.mjs, solution/lib/checks.mjs, solution/lib/hooks.mjs, solution/lib/replay.mjs, test/nsit.test.mjs, test/fixtures/fake-claude.mjs, README.md

**Where it stands:** Done and pushed. Node 18 itself is untested; that needs a download, which I asked them about.
