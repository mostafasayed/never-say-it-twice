# Keyword lessons out of the root file; corrected live counts

**Their words:**
- [pasted: the judge's 98.3/100 review of 86bbabe, about 25 lines: a lesson with keyword "release" and fix `make release-check` was written into the root CLAUDE.md; and the README's 98/99 and 26/26 should be 86/87 and 29/29]

**What I did:**
- I confirmed the miscount from `eval/results.md`: I had added the job rows wrong. My earlier work log entries also say 98/99 and 26/26. Those entries are not changed, so this entry is the correction.
- I changed `alwaysLoaded` in `solution/lib/store.mjs`: a lesson with keywords is no longer always loaded. It comes up when the prompt is about that task. I added a test, for 165 in all. They pass on the host and on Node 18, and `./check` passes.
- I added a `release` trial to `eval/live.mjs`: a seeded release lesson, a docs-only session that must stay quiet, then a release session that must get the lesson and run `make release-check` first. It passed 6/6.
- I ran the full live suite on the final code (a857b3f, 67 sessions): 93/93, no fake password stored.
- I corrected the README counts using the rows of results.md, and added the release trial and the reviewer-found gap. I pushed everything as MostafaHanafy22.

**Files changed:** solution/lib/store.mjs, test/nsit.test.mjs, eval/live.mjs, eval/results.md, README.md

**Where it stands:** Done and pushed (aac395e).
