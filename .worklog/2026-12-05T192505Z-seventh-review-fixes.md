# Seventh review fixes

**Their words:**
[pasted: seventh review of main at 3dfa08a, about 15 lines: an unquoted .env value with # and no space before it kept verbatim, a .env symlink not read, replay saving task text after an incomplete .env scan, and an ended "Use pnpm, not npm" rule turned into an enforced one]

**What I did:**
- I wrote three tests and confirmed all three fail on the old code. I had to rewrite the replay test once: its first version passed by luck, because the scan happened to read its .env.
- .env: an unquoted value is now redacted both whole and up to the first `#`, and `.env*` symlinks are read through.
- Replay keeps "not kept" in place of the task text when the scan stopped early. The verdict is still saved.
- Escalation (step 1d) checks the end condition first, so an ended rule is retired, not enforced.
- I updated the README (80 tests, these cases).
- Checked: 80 tests pass on Node 22 and on Node 18.20 in Docker, and ./check passes.
- I committed and pushed 50a1374.

**Files changed:** solution/lib/store.mjs, solution/lib/cli.mjs, solution/lib/hooks.mjs, test/nsit.test.mjs, README.md

**Where it stands:** done. No live Claude session was run after these fixes. Recording the video and submitting are still the person's.
