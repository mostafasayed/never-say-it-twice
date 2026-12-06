# Recovery lessons, passing capture, live evaluation

**Their words:**
Yes, go ahead

**What I did:**
- **Phase 1, learning from failures.** A missing script followed in the same package by one that does the same job, or is spelled nearly the same, is now kept as a lesson in that same session. The lesson includes the fix, goes into the CLAUDE.md block so the next session reads it first, and replaces the hand-written line that named the failing command.
  - For other same-tool successes, Claude is shown the lesson ready to record. Builds, installs, help calls and other packages are never kept as the fix.
  - A lesson without a fix lists the package's scripts when it stops the command.
  - Tests for each case, each confirmed to fail on the old code.
- **Phase 2, capture said in passing.** The prompt hook now catches casual agreements (let's not, till, heads up, asked us to, off-limits). It also lists existing rules that half say the decision, so Claude updates one instead of skipping.
- **Phase 3, live evaluation.** I wrote eval/live.mjs: real headless sonnet sessions in throwaway projects, a unique fake password in each, and a scan of everything the plugin stored after every session. The scenarios:
  - an agreement said in passing (3 phrasings), then recall, scope, and the end after a merge;
  - failure and recovery with three script pairs;
  - replace an instruction, then block;
  - two evolving projects with 8 sessions each.
- **Phase 4.** I ran it six times on successive commits, about 230 sessions in all. Every failed check was investigated. Most were mistakes in my checks. Four were real plugin gaps, which I fixed with tests:
  - a failure hidden behind `| tail` was never seen;
  - a lesson left the stale line in place;
  - a rule naming a missing script was accepted silently;
  - a Claude-written rule swallowed the person's "never npm".
- The final run on 1041599: 59 of 59 checks, 40 sessions, and the password was found in nothing the plugin stored. I added a README section and eval/results.md.
- Checked: 161 tests pass on Node 22 and Node 18.20, and ./check passes. Everything is pushed as MostafaHanafy22.

**Files changed:** solution/lib/hooks.mjs, solution/lib/store.mjs, solution/lib/checks.mjs, solution/lib/cli.mjs, solution/skills/project-memory/SKILL.md, test/nsit.test.mjs, eval/live.mjs (new), eval/results.md (new), README.md

**Where it stands:** done. The live evaluation used sonnet; the judges' model is unknown. The fixture folders of failed trials were left in the OS temp folder.
