**Their words:**

Verify and fix

**What I did:**

- I re-ran the Fable judge's probe scripts from the scratchpad (all except the slow speed one). Its findings reproduced.
- I fixed them in `solution/lib`:
  - **Bans:** they hold through wrappers and shells (`env`, `timeout`, `nohup`, `xargs`, `bash -c`, `eval`, `if`/`for` bodies, `"npm"`, `python -m pip`, `pip3`, `git -c`, `+main`).
  - **Writes through Bash:** more forms count (`cd x;`, `pushd`, inline python/node writes, formatters with `--write`, `find -delete`, `dd`, `awk inplace`, `patch`).
  - **Over-blocking:** a line about part of a file is now a reminder.
  - **Lifting rules:** Claude can't retire or unenforce an enforced rule, or edit the store, unless the person's latest message lifts it.
  - **Recall:** other word forms and common task names match. "What rules" lists them all. Compaction re-shows rules brought up earlier. A folder named elsewhere keeps a folder rule quiet. More decision and "told you before" phrasings are noticed.
  - **Expiry:** rebase and squash merges are detected with merge-tree and git cherry. `pr-merged:<n>` is supported, and free-text end conditions are kept. Versions are read from pyproject.toml, Cargo.toml and VERSION, and from tags with any prefix.
  - **Learning:** `test:e2e` is no longer paired with `test:unit`. Runner fixes (uv, poetry), `docker compose`, make targets and the chain command the error names are learned. A regex bug that read ModuleNotFoundError as a network error is fixed.
  - **Cleanup:** more kinds of stale line are found (Node pins, swapped tools, branches, compose services, paths inside commands, missing manifests, unbackticked paths, missing functions). Naming patterns and output files are no longer flagged.
  - **Scope:** `-w`, letter case, symlinks and relative paths. A SCOPE note when a rule names one folder.
  - **Redaction:** reads compose, secrets, tfvars, properties and .npmrc files, short hex tokens, "admin / password" and `--pass`.
- I fixed four regressions the full suite caught. I updated one old test, because a chain whose error names the script is now learned.
- I added 9 tests: 177 pass on the host and on Node 18. `./check` passes.
- I committed a8c8326 (not pushed yet), updated the README, and started the full live run and the blind run in the background.

**Files changed:** solution/lib/checks.mjs, solution/lib/hooks.mjs, solution/lib/store.mjs, test/nsit.test.mjs, README.md, this entry

**Where it stands:** not finished. Waiting for the live runs. Then the README totals, a commit and a push.
