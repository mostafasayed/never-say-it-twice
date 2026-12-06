# Positional secrets in command names

**Their words:**
One privacy edge case in Never Say It Twice before hand-in: the new hook no longer saves raw errors, but commandName() still keeps the first plain-word argument for unknown commands. I traced the code: a positional secret that doesn't match the redactor can still land in state.json. I'd keep only the executable for unknown commands and allowlist known subcommands. Worth adding a regression with a fake positional secret.

**What I did:**
- I reproduced it. Unknown programs already kept only the executable, but for every known tool any plain second word was kept: `node hunter2pass`, `git hunter2pass`, `vercel hunter2pass`, `npm run hunter2pass` and `python -m hunter2pass` all came back whole.
- I rewrote commandName. It now keeps a second word only when that word is:
  - a listed subcommand of that tool;
  - a script file (`node scripts/seed.js`);
  - or, for tools that run scripts by name (`pnpm`, `make`, `rake`, gradle), a script-shaped name: words joined by `:`, `-`, `_` or `.`, the first all letters.
  Anything else keeps only the program. `python -m <module>` uses the same name rule, and a bare `python -m` is never learned.
- I added a regression test: a fake positional secret in failing commands for ten tools, across two sessions and through `| tail`. Then it searches every file the plugin keeps. It fails on the old code and passes now.
- The README's secrets paragraph covers it. Checked: 162 tests pass on Node 22 and Node 18.20, and ./check passes. Committed and pushed as MostafaHanafy22.

**Files changed:** solution/lib/hooks.mjs, test/nsit.test.mjs, README.md

**Where it stands:** done. Known ceiling: an all-letter secret after a by-name tool (`pnpm hunterpass`) still passes the shape rule; it is marked in the code. The live evaluation was not rerun for this change.
