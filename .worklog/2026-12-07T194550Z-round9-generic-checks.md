**Their words:**

One more round

**What I did:**

- I did Fable's general suggestions from round 9 in `solution/lib/checks.mjs`:
  - Ruby pins are checked against `.ruby-version`, the Gemfile `ruby` line and `.tool-versions`.
  - A Dockerfile `FROM ruby:/python:/node:` tag counts as a pin when nothing else pins the version.
  - A line about what might come ("if we ever add `src/workers/`") no longer claims that a path exists.
  - Two lines that are the same except for a version number are now reported as a contradiction, not a duplicate.
  - A rule about a file in a shared folder (`config/`, `scripts/`, `docs/`, `.github/`) is no longer told to move into that folder.
  - The tool-swap message now says "the project's manifests have", because it reads every manifest, not only package.json.
- I added a round-9 test and updated one test's expected message and the README. All 184 tests pass here, and 183 pass with 1 skipped on Node 18. `./check` reports "All good".
- I then committed, pushed, and asked Fable for the round-10 score.

**Files changed:** solution/lib/checks.mjs, test/nsit.test.mjs, README.md, this entry

**Where it stands:** not finished. Waiting for Fable's round-10 score.
