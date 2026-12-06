# Precision, quiet lessons, blind run

**Their words:**
- [pasted: the judge's 95/100 review of d7db1ef, about 40 lines] "Check this also:" [pasted: three pieces of advice: freezing the schema must not touch sibling billing files; package lessons out of the root CLAUDE.md; a blind run on a repo I didn't design, with prompts by someone else, three trials, one longer sequence and a fake secret, about 15 lines]
- "Try again"

**What I did:**
- I moved lessons for one package out of the root CLAUDE.md into that folder's `.claude/rules/nsit-*.md` file. They now come up only when the session starts in that package, the prompt names it, or a command runs there.
- I added a NARROW note: a rule scoped to a whole folder whose text names a few files there ("the billing schema") is pointed at those files. The add instructions now ask for the file the person named, not its folder.
- I updated two tests and added two (precision; quiet), 164 in all. They pass on the host, on Node 18 in Docker as non-root, and `./check` passes.
- I extended `eval/live.mjs`:
  - a sibling-file edit under the freeze, which must not be denied or even mention it;
  - a web-only session, which must never be shown the billing lesson;
  - `--only blind`: a Python/uv/Make repo, with stubs for pip and uv so nothing is installed.
- A helper agent I started wrote the blind prompts from the scenario facts alone; it read no files. I saved its prompts unchanged in `eval/blind-prompts.json`.
- Live runs found two real gaps, both fixed with tests: a lesson Claude wrote with no scope went to the root CLAUDE.md, first with a `fix` field, then without one. A later run showed Claude asking about a flagged stale line instead of fixing it, so I tightened the note.
- Final full run on 64e272e: 98/99, blind 19/19, quiet 3/3, no fake password stored. The re-run on 0e39528 (evolving and learn) passed 26/26. README updated. Everything was pushed as MostafaHanafy22.

**Files changed:** solution/lib/store.mjs, solution/lib/hooks.mjs, test/nsit.test.mjs, eval/live.mjs, eval/blind-prompts.json, eval/results.md, README.md

**Where it stands:** Done and pushed (81e4cf3). The full run was not repeated after the final note change; only the affected scenarios were re-run.
