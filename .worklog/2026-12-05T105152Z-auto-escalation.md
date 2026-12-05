**Their words:**
Yes, build it

**What I did:**
- I built the missing half of review item 14. If a recorded rule bans a tool outright ("Use pnpm, not npm") and is broken in a later session than the one it was given in, the pre-tool hook now blocks that call, makes the rule enforced, writes "escalated" to history.jsonl and updates CLAUDE.md.
- I added `bannedCommands` in store.mjs. It counts a tool as banned only when it ends a clause, so "never run npm audit fix" and "not npm for installs" never become a ban on npm.
- I added a test. 63 tests pass, ./check and plugin validate pass, and the pre-tool hook is as fast as before (I measured both versions side by side).
- I updated the README blocking row and the test count.

**Files changed:** solution/lib/store.mjs, solution/lib/hooks.mjs, test/nsit.test.mjs, README.md

**Where it stands:** Done and pushed. Hand-written CLAUDE.md lines are not escalated, because they have no stored rule to enforce.
