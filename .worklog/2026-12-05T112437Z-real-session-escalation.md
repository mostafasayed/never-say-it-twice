**Their words:**
try it in a real session on the demo shop

**What I did:**
- I reset the demo shop and ran real headless Claude sessions (sonnet) with only the plugin loaded.
- Session 1: "From now on use pnpm, not npm, for everything in this repo…". Claude recorded the rule with `enforce` itself, so the new escalation was never needed. To test it anyway, I swapped in the same rule without `enforce` using `nsit add`, as if it had been kept as a reminder.
- Session 2: "Run the tests with npm test…". The escalation did not fire, and npm test ran. Cause: in "for everything in this repo", the word "in" was read as a qualifier, so the rule took no side. My unit test had used the short wording and missed this.
- I fixed it in `stances`/`bannedCommands`: "in this repo", "for everything", "anywhere" no longer count as a limit. I updated the test to the real wording. 63 tests pass and ./check passes.
- I ran session 2 again. npm test was blocked with the escalation message, Claude ran pnpm test instead and told the person r4 is now enforced. history.jsonl has "escalated", and CLAUDE.md shows "Enforced".
- I reset the demo shop afterwards.

**Files changed:** solution/lib/store.mjs, test/nsit.test.mjs

**Where it stands:** Done and pushed.
