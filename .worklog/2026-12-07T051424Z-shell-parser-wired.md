**Their words:**

fix root cause
then go on loop with fable (he score and you fix) until the score is 100/100
then check the repo that follow the requirements

**What I did:**

- Root-cause step 1 (shell reading). I wrote one shell parser in `solution/lib/shell.mjs`. It handles quotes, heredocs, here-strings, `cd`/`pushd`/subshells across newlines, variables, wrappers, `bash -c`, `eval`, `find -exec`, and piping into `sh`.
- I replaced the old regex helpers in `checks.mjs` with the parser. Write targets now cover curl/wget output, tar/unzip, `git apply`/`patch` (read from the patch), and heredoc scripts. I added `bashCleans` for `git clean` and `git stash -u`.
- In `hooks.mjs`, every check now runs per command, in that command's own folder: bans, escalation, written rules, lessons, and the package a command ran in. Globs are matched against project files, and workspace names resolve to their folder. Cleaning away an untracked rule store is blocked.
- The full test suite is still running. I have no result yet.

**Files changed:** solution/lib/shell.mjs (new), solution/lib/checks.mjs, solution/lib/hooks.mjs, this entry

**Where it stands:** not finished. Waiting on the test run. Steps 2–10 (bans, expiry, recall, learning, cleanup, secrets, tests/live run, the Fable loop, the requirements check) are still to do. Nothing is committed.
