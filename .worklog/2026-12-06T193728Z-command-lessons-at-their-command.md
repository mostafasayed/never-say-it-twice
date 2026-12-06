# Command lessons appear at their command

**Their words:**
- [pasted: the judge's 99.2/100 review of 347073b, about 20 lines: a lesson scoped to `make publish` was kept in its scope but also written into the root CLAUDE.md, where a docs session would read it]

**What I did:**
- I changed `alwaysLoaded` in `solution/lib/store.mjs` so only project-wide rules go in the root CLAUDE.md.
- A lesson for one command is now shown just before that command runs. A lesson whose scoped command is its own working command (`make publish`) is shown, not stopped.
- A lesson about a command also comes up when the prompt names what it runs ("start the app" for `npm start`, "publish"). This keeps root-level learned lessons reaching the next session before its first command.
- I updated one test that expected a root `npm start` lesson in CLAUDE.md, and added one, for 166 in all. They pass on the host and on Node 18, and `./check` passes.
- I added a live `command` trial (a docs session stays quiet; a publish task gets the lesson before `make publish` and builds first): 6/6.
- I ran the full live suite on the final code (ae353d2, 73 sessions): 99/99, blind 19/19, no fake password stored. I counted from the rows of results.md.
- I updated the README and pushed everything as MostafaHanafy22.

**Files changed:** solution/lib/store.mjs, solution/lib/hooks.mjs, test/nsit.test.mjs, eval/live.mjs, eval/results.md, README.md

**Where it stands:** Done and pushed.
