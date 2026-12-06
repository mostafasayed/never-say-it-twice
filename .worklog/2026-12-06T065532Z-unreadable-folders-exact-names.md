# Unreadable folders, exact instruction file names

**Their words:**
[pasted: review of main at f8c1892, about 10 lines: a .env in a folder the plugin could not read let nsit add store a password, a rule in OLD_CLAUDE.md still blocked npm test, and the earlier concurrency failure did not recur in five runs]

**What I did:**
- I wrote two tests and confirmed both fail on the old code. I renamed them "f8c1892 review", because the merged branch already uses "eighth review".
- The .env scan now marks itself incomplete when it can't read a folder, so `nsit add` refuses (the same path as a huge tree).
- Instruction discovery accepts only exact names: CLAUDE.md, CLAUDE.local.md, AGENTS.md (any folder) and .claude/rules/*.md.
- I updated the README (152 tests, both behaviours).
- Checked: 152 tests pass on Node 22, and on Node 18.20 in Docker as a non-root user, so the permission tests really ran. ./check passes.
- I did not touch the concurrency code: the reviewer could not reproduce that failure.
- I committed and pushed with MostafaHanafy22's token.

**Files changed:** solution/lib/store.mjs, test/nsit.test.mjs, README.md

**Where it stands:** done. No live Claude session was run after these fixes.
