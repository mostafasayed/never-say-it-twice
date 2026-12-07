---
name: project-memory
description: Record, update, end or review this project's rules with the never-say-it-twice `nsit` command. Use when the person states a decision, convention, correction, temporary rule ("until…") or the reason behind a habit, even in passing next to another request; when a command fails and you learn how the project really works; when an instruction is stale, duplicated or in the wrong place; or when they ask what the project remembers.
---

# Project memory with nsit

The never-say-it-twice plugin keeps rules in `.claude/nsit/rules.json` and writes them where Claude Code reads them:
project-wide rules into a managed block in `CLAUDE.md`, folder rules into `.claude/rules/nsit-*.md` (loaded only for matching files).
Command and task rules stay in the store and are brought up at the moment they apply. Breaking an enforced rule is blocked.

## Record

```bash
nsit add <<'EOF'
{"text": "Leave the checkout page alone", "why": "the redesign rewrites it; changes now cause merge conflicts",
 "source": "the person, while planning the sprint", "scope": {"paths": ["src/pages/checkout/**"]},
 "until": "branch-merged:redesign"}
EOF
```

- `text`: the instruction, short and positive where possible. One rule per entry (pass a JSON array for several).
- `why`: the reason that was given. If none was given and it matters, ask once; otherwise "not stated".
- `source`: who said it and the moment. Who (git user) and the date are added for you; set `who` only when it was someone else ("Sara, in code review").
- `scope`: leave out for the whole project. `paths` (globs) for folders and files, `commands` for one command, `keywords` for a kind of task: 4–8 words or short phrases for the ways people ask for it (`release`, `ship`, `cut a version`, `tag`), since the rule is brought up only when one of them is said.
- `until`: `branch-merged:<branch>` (check `git branch -a` for the real name), `tag:<tag>`, `version:<x.y.z>`, `date:<YYYY-MM-DD>`, `file-exists:<path>`, `file-missing:<path>`. The rule ends by itself when it holds.
- `enforce`: `{"commands": ["npm install"]}` or `{"paths": ["src/generated/"]}` for a never/don't rule that has to be blocked, such as one the person had to repeat. A command matches with any arguments; `"flutter test$"` means exactly that command; `"unless": ["pnpm e2e --grep"]` keeps some forms allowed; `"enforce": true` blocks what `scope` names.
- `check`: `{"forbid": ["from 'moment'", "require('moment')"], "paths": ["src/**"], "exclude": ["docs/**"]}` when the rule is about text in code.
- `kind: "lesson"` for what a failure taught you; `why` says what went wrong in your own words. Add `"fix": "<the command that works>"` and phrase it "Run `npm run validate`, not `npm run verify`": a lesson with a fix goes into CLAUDE.md, so the next session runs the right command first. Never paste raw error output: it can hold keys and tokens.

## Keep the instructions clean

- Updating a rule: `"replaces": "<id>"` (see `nsit list`). A rule with the same topic or wording replaces the old one by itself.
- A hand-written CLAUDE.md line that is outdated, contradicted or in the wrong place: pass its exact text as `"replaces_line"`. It is removed and the new rule takes its place, with its reason.
- Never leave two lines that disagree, and never add a duplicate. `nsit add` says when a new rule CONTRADICTS or may say the same as a rule or a hand-written line: settle it right away.
- Project rules belong here, not in Claude Code's auto memory (that is for personal notes): don't save the same lesson in both.
- If the repo keeps its rules in `AGENTS.md` and `CLAUDE.md` imports it (`@AGENTS.md`), the managed block goes into `AGENTS.md`, so other agents (Codex, Cursor) see the rules too.

## End, review

```bash
nsit retire <<'EOF'
{"id": "r3", "reason": "the person said the freeze is over", "said": "the checkout freeze is over"}
EOF
# An enforced rule needs "said": the person's exact words from their latest message (shown back to them).
nsit list     # rules with ids, scope and end conditions
nsit check    # end conditions, stale and duplicated instructions
```

Only when the person asks whether a rule still matters: `nsit replay <id> "<a task where it would apply>"` tries the task with and without the rule (two `claude -p` runs on their account, a few minutes) and says whether it changes the outcome; add `--retire` to retire it if not.

Never store secrets: no `.env` values, keys or tokens, and no raw command output. Values that look like secrets are replaced with `[redacted]`.
