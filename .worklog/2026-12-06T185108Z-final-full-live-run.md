# Final full live run

**Their words:**
- "fix all"

**What I did:**
- The one open item was that the full live run had not been repeated on the final plugin code. I ran it on 86bbabe (61 sessions): 98/99, blind 19/19, no fake password stored.
- I looked into the one miss. Claude had rewritten the billing lesson as a plain rule, and my check looked only for `kind: 'lesson'`. The session itself was quiet: the rule was not in CLAUDE.md, it was never shown (its shown count stayed 0), and its text was nowhere in the session log.
- I fixed the check in `eval/live.mjs` to accept whichever active rule carries the working command for that package. I re-ran the learn trials: 9/9.
- I updated the README results paragraph to say what happened. I pushed everything as MostafaHanafy22.

**Files changed:** eval/live.mjs, eval/results.md, README.md

**Where it stands:** Done and pushed (c50e745). No plugin code changed in this step.
