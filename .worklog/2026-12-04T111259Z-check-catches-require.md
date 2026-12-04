**Their words:**
- fix the moment check to catch require too

**What I did:**
- I made a rule's check accept a list of forbidden texts, not just one. Rules kept earlier with a single text still work. The edit block, `nsit verify` and the rule text in CLAUDE.md all use the full list.
- I changed the instructions the plugin gives Claude: the example now lists import and require in both quote styles, and Claude is told to list every way the forbidden thing can be written.
- I added a test where `require('moment')` is blocked and found by `nsit verify` (31 tests, all passing). I also updated the README.
- I re-ran beat 6 of the video script as a fresh headless session on the demo shop. On its own, Claude kept six forms: import, require and dynamic import, each with both quote styles. Then I reset the demo shop.

**Files changed:** `solution/lib/store.mjs`, `solution/lib/hooks.mjs`, `solution/bin/nsit`, `test/nsit.test.mjs`, `README.md`

**Where it stands:** Done. Tests, plugin validation and ./check pass. Committed and pushed. The demo shop is clean.
