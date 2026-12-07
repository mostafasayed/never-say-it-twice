**Their words:**

Try the bigger fixes

**What I did:**

I made Fable's three general fixes from round 10. Its fixtures live in the scratchpad, and I checked each fix against them.

- **Cleanup (`solution/lib/checks.mjs`):**
  - A line that says the code uses a tool is now checked against everything the project declares: every manifest and lockfile, the compose file, Dockerfiles, CI workflows and the file names. Examples are "Tests are written with PHPUnit", "Jobs run on Resque" and "Logging uses logrus". The check runs only on lines about a part of the code that a library does.
  - "We do not use X" is flagged while a manifest still lists X.
  - New stale checks:
    - any `.tool-versions` pin, and mix.exs `elixir:`;
    - Dockerfile `image:tag` mentions;
    - Taskfile tasks and composer scripts;
    - the database driver in a manifest, when there is no compose file;
    - `name/1`, `Class#method` and snake_case names, checked against the file the line names;
    - a file the line places "at the repo root".
  - "Should we…" lines claim nothing.
  - A line pointing at a function in a file, and a hypothetical line, are no longer told to move into a folder.
  - Results on Fable's unseen stacks: Go 9/9, Rails 9/9, Laravel 8/8, Elixir 5/5, up from 9 of 31 in total. Rust, Django and n4 are still all caught, with no new false flags.
- **Recall (`solution/lib/hooks.mjs`):**
  - A one-word keyword hit in another sense now needs a second word of the rule. Examples are "release the lock in the mutex helper" and "the table in the docs page".
  - A rule kept for one file needs that file's own word and another. A schema or migration file comes up for database work.
  - Common deploy phrasings ("push this live", "promote to prod") and schema-change phrasings ("add a column") now bring up the rule.
  - The protocol asks Claude for verb-phrase keywords.
  - Results on Fable's probes:
    - billing prompts 8/8, up from 1/8;
    - deploy rule 12/12, up from 7/12;
    - schema rule 8/8, up from 3/8;
    - unrelated prompts wrongly recalled: 1 of 10, down from 9 of 10.
- **Learning:**
  - A failed test or build run, followed straight away by the same program run another way that works, now gets a nudge to record a lesson. An example is `cargo test` → `cargo nextest run`. It never saves a lesson by itself.
  - Only the program's name and a hash of the command are kept.
  - A file edit in between cancels the nudge. For that, the PostToolUse hook now also runs on Edit, Write, MultiEdit and NotebookEdit.
- **Checks:**
  - I added a round-10 test and updated the README.
  - 185 of 185 tests pass here; on Node 18, 184 pass and 1 is skipped.
  - `./check` has no FAIL. Its one warning was this uncommitted log entry.
- I committed, pushed, and asked Fable for the round-11 score.
- I did not redo the live run; the last one is still on a1164e2.

**Files changed:** solution/lib/checks.mjs, solution/lib/hooks.mjs, solution/lib/store.mjs, solution/hooks/hooks.json, test/nsit.test.mjs, README.md, this entry

**Where it stands:** not finished. Waiting for Fable's round-11 score. A live run on the new commit is still needed before hand-in.
