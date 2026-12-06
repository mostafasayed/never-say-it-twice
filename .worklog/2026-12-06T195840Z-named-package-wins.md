# A named package wins over a command-name match

**Their words:**
- [pasted: the judge's 99.2/100 review of 2c68f23, about 20 lines: "Run npm run verify in packages/web" surfaced billing's `npm run validate` lesson; an explicit package selection should take precedence over a command-name match]

**What I did:**
- I found the cause: last round's prompt match on a script name ("verify") ignored which package the prompt named.
- In `solution/lib/hooks.mjs`, the folders or files a prompt names are now resolved to their packages. A lesson for any other package stays quiet.
- I added a test with the judge's three prompts plus two more, for 167 in all. They pass on the host and on Node 18, and `./check` passes.
- I added the case to the live learn trial. Its first run failed 2 of 3, but the cause was my check: Claude's own "pnpm, not npm" rule stopped `npm run qa` in web. Billing's lesson never came up. I fixed the check and re-ran: 12/12.
- I ran the full live suite on the final code (4c845ed, 76 sessions): 102/102, blind 19/19, no fake password stored. I counted from the rows of results.md.
- I updated the README and pushed everything as MostafaHanafy22.

**Files changed:** solution/lib/hooks.mjs, test/nsit.test.mjs, eval/live.mjs, eval/results.md, README.md

**Where it stands:** Done and pushed.
