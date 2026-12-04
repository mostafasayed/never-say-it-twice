**Their words:**
- [pasted: Proxify kick-off announcement, challenges are live, starter kit and dashboard links, about 25 lines]
- [pasted: the "Never say it twice" challenge page with the six core capabilities, scoring and submission questions, about 70 lines]
- Yes, create repo
- mostafasayed
- I gave you full permission to finish the task

**What I did:**
- I cloned the starter kit, read the spec, check and try-plugin, and wrote a build plan from it (in a prep folder outside this repo).
- I created the public repo mostafasayed/never-say-it-twice from the kit, kept its history, and pushed it. I set this repo to push as that account.
- I set the marketplace owner, then built the plugin in `solution/`: a rule store with provenance (who, when, why, source, scope, end condition), rendering into a managed CLAUDE.md block and path-scoped `.claude/rules/nsit-*.md` files, end-condition checks (branch merged, tag, version, date, file), a stale/misplaced/duplicate scan of instructions, secret redaction, and hooks for SessionStart, UserPromptSubmit, PreToolUse (block enforced and written never-rules, scoped recall, auto-allow of our own command), PostToolUse and PostToolUseFailure (learning from failures, ending rules after git commands). Plus a skill and the `nsit` command.
- I wrote 15 tests that build throwaway git projects and drive the hooks. All pass.
- I made a small demo shop of my own and ran six real headless Claude sessions on it with the try-plugin settings. They showed: a decision recorded with its reason and scope; the rule recalled next session; an edit blocked by the hook; the rule ending by itself after `git merge redesign`; stale CLAUDE.md lines replaced; a lesson recorded from a real pnpm failure.
- From those runs I fixed: Claude stopping to ask before cleaning stale lines, rules not coming up when the prompt names their folder, rules Claude found itself being credited to the person, a false "misplaced" report for `src/`, substring keyword matches, and contradicting rules not being pointed out.
- I wrote the README (what it does, install, what it writes where, no network or model calls) and added an MIT license.

**Files changed:** `.claude-plugin/marketplace.json`, `solution/.claude-plugin/plugin.json`, `solution/hooks/hooks.json`, `solution/bin/nsit`, `solution/lib/store.mjs`, `solution/lib/checks.mjs`, `solution/lib/hooks.mjs`, `solution/skills/project-memory/SKILL.md`, `test/nsit.test.mjs`, `README.md`, `LICENSE`

**Where it stands:** The six jobs work and are tested; pushing now. Not done: the demo video (needs the person to record it), extensions, and the submission form in the hackathons app.
