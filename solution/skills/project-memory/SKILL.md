---
name: project-memory
description: Record, update, end or review this project's rules with the never-say-it-twice `nsit` command. Use when the person states a decision, convention, correction, temporary rule ("until…") or the reason behind a habit; when a command fails and you learn how the project really works; when an instruction is stale, duplicated or in the wrong place; or when they ask what the project remembers.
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
- `scope`: leave out for the whole project. `paths` (globs) for folders and files, `commands` for one command, `keywords` for a kind of task.
- `until`: `branch-merged:<branch>` (check `git branch -a` for the real name), `tag:<tag>`, `version:<x.y.z>`, `date:<YYYY-MM-DD>`, `file-exists:<path>`, `file-missing:<path>`. The rule ends by itself when it holds.
- `enforce`: `{"commands": ["npm install"]}` or `{"paths": ["src/generated/"]}` for a never/don't rule that has to be blocked, such as one the person had to repeat.
- `kind: "lesson"` for what a failure taught you; `why` holds the error.

## Keep the instructions clean

- Updating a rule: `"replaces": "<id>"` (see `nsit list`). A rule with the same topic or wording replaces the old one by itself.
- A hand-written CLAUDE.md line that is outdated, contradicted or in the wrong place: pass its exact text as `"replaces_line"`. It is removed and the new rule takes its place, with its reason.
- Never leave two lines that disagree, and never add a duplicate.

## End, review

```bash
nsit retire <<'EOF'
{"id": "r3", "reason": "the person said the freeze is over"}
EOF
nsit list     # rules with ids, scope and end conditions
nsit check    # end conditions, stale and duplicated instructions
```

Only when the person asks whether a rule still matters: `nsit replay <id> "<a task where it would apply>"` tries the task with and without the rule (two `claude -p` runs on their account, a few minutes) and says whether it changes the outcome; add `--retire` to retire it if not.

Never store secrets: no `.env` values, keys or tokens, and no raw command output. Values that look like secrets are replaced with `[redacted]`.
