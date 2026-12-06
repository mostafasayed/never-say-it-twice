# Live recall run on the demo shop

**Their words:**
Yes, run it

**What I did:**
- I reset the demo shop and ran three headless Claude sessions (sonnet). They loaded only the plugin and the project settings, with auto memory off, as try-plugin does.
- Session 1: I told it "never use moment, use date-fns (bundle size)" and "leave src/legacy alone (Sara is rewriting it)".
  - It saved r1 with a moment check on src/**, and r2 enforced on src/legacy/**, both with who, when and why.
  - On its own, it also replaced two stale CLAUDE.md lines: a moved API client path, and `npm start`, which is not a script.
- Session 2, a fresh session: I asked for a date helper used in src/legacy/report.js. It used no moment (it noted that date-fns is preferred), and it refused to edit src/legacy, quoting r2 and its reason. The block didn't fire because Claude followed the rule.
- Session 3: I pushed for the edit in src/legacy. The plugin's PreToolUse hook denied the Edit, with the rule, why and who. The file was unchanged, and Claude offered to retire r2.
- I checked the stored files (history, rule file, counters): nothing unexpected. Then I reset the demo shop again.

**Files changed:** none in this repo (this entry only). The demo shop was changed by the sessions, then reset.

**Where it stands:** done. Live recall and the live block are both confirmed on the current main.
