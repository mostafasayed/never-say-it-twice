# Sixth review fixes

**Their words:**
[pasted: sixth review of main at b3f2050, about 15 lines: two .env secret leaks (a # inside a quoted value treated as a comment; nsit add still saving when the .env scan stopped early) and an ended "never run the release job" rule still blocking the first try]

**What I did:**
- I wrote three tests, one per finding, and confirmed all three fail on the old code.
- .env parsing: a quoted value now ends at its closing quote, so `"maple # cedar"` is redacted whole.
- When the .env scan stops early (over 20,000 folders), `nsit add` now refuses before writing anything, and `nsit retire` keeps no reason.
- The first-try block (step 1c) now checks the end condition first, and reminders skip a rule that just ended.
- I updated the README (77 tests, the scan behaviour, quoted values, ended rules).
- Checked: 77 tests pass on Node 22 and on Node 18.20 in Docker, ./check passes, the pre-tool hook median is 149 ms, and the demo shop stayed clean.
- I committed and pushed d7eb043.

**Files changed:** solution/lib/store.mjs, solution/lib/hooks.mjs, test/nsit.test.mjs, README.md

**Where it stands:** done. No live Claude session was run after these fixes. Recording the video and submitting are still the person's.
