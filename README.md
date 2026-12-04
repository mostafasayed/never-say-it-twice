# never-say-it-twice

A Claude Code plugin that gives Claude a project memory. It keeps what was agreed and learned while you work, with **who said it, when, why and where it applies**. It ends rules when their condition is met, notices when an instruction has gone stale because the code moved, brings a rule up only where it belongs, and **blocks** a rule that keeps getting broken instead of reminding Claude again.

Plain Node.js, no dependencies. **The hooks make no network calls and no model calls**: the thinking is done by the Claude session you are already in, and the plugin's code is bookkeeping and checks. The one exception is `nsit replay`, which you run by hand: it starts the `claude` CLI twice on your own account (see Extensions). Nothing runs it automatically.

## Install

```bash
/plugin install never-say-it-twice --marketplace mostafasayed/never-say-it-twice
```

Requires Node.js 18 or newer on `PATH` (the hooks are Node scripts). If Node is missing, the plugin says so at session start and stays off.

## What it does

| Job | How |
|---|---|
| **Remember what was agreed, and why** | When you say something that should outlast the task ("leave checkout alone until the redesign is merged, Sara is rewriting it"), Claude records it with one `nsit add` call. It needs no permission prompt; the plugin allows exactly that command shape and nothing chained to it. The rule keeps the reason, who said it (your git name, or "Claude" when Claude worked it out), the date and the moment. Next session it is back, because it is written where Claude Code loads it. |
| **Know when a rule stops applying** | A rule can carry an end condition: `branch-merged:<b>`, `tag:<t>`, `version:<x.y.z>`, `date:<d>`, `file-exists:<p>`, `file-missing:<p>`. It is checked at session start and after git commands such as merge, pull and tag; when it holds, the rule is retired and taken out of the instructions. At session start every instruction (hand-written CLAUDE.md lines too) is checked against the code: paths that no longer exist (with where the file moved), `npm`/`pnpm`/`yarn` scripts and `make` targets that are gone, a package manager that contradicts the lockfile. |
| **Apply a rule only where it belongs** | Project-wide rules go into CLAUDE.md. Folder rules go into `.claude/rules/nsit-*.md` with `paths:`, so Claude Code loads them only when a matching file is touched; they are also brought up when the prompt names that folder or a tool is about to touch it. Command rules come up just before that command runs, and task rules when the prompt is about that task. A root CLAUDE.md line that is only about one folder is reported as being in the wrong place. |
| **Learn from what went wrong** | When a Bash command fails, the plugin remembers the error for that session. When a related command then works, it asks Claude to record the lesson ("start the app with `npm run dev`: there is no start script") and to remove the line that caused the failure. |
| **Keep the instructions clean** | A new rule with the same topic or wording replaces the old one instead of sitting next to it. `replaces_line` removes an outdated hand-written line as its replacement is added. A new rule that names the same command or path as an existing one is flagged so Claude can retire or replace it. Duplicate lines across CLAUDE.md files are reported, and so is an instruction file over 200 lines (Claude is told to move folder-only rules into `.claude/rules/` and drop the rest). |
| **Stop a rule being broken again** | Written "never/don't" rules in CLAUDE.md that name a command or path (``Never run `npm install` ``, ``Don't edit `src/generated/` ``) are blocked before the tool runs, with the rule and where it is written. Only a command or path right after the negation counts, so "never merge a PR that fails `npm run lint`" blocks nothing. Conditional ones ("…without running the tests first") can be followed correctly, so they get a reminder once per session, never a block. Rules recorded with `enforce` are blocked every time, quoting why and who agreed it. |

## Extensions

Beyond the six jobs:

| Extension | How |
|---|---|
| **A command that keeps failing becomes an instruction by itself** | When the same command fails the same way in two separate sessions, the plugin records the lesson itself, with no one asking. If a working command was seen after the failure, the lesson says to use it ("Use `npm run dev` instead of `npm start`"). Next time, the first try of the failing command in a session is stopped with the lesson; a second try goes through, in case the environment was fixed. |
| **Retire rules that never matter** | Every time a scoped rule is brought up or blocks something, it is counted (`nsit list` shows "brought up 21×, blocked 2×"). A folder, command or task rule that has not come up in 20 sessions is offered for retirement at session start, and Claude asks the person. |
| **Back a rule with a check** | A rule can carry `"check": {"forbid": ["from 'moment'", "require('moment')"], "paths": ["src/**"]}` (one text or a list: every way the forbidden thing can be written). An edit that would add any of those texts to a matching file is blocked before it lands, and `nsit verify` lists every place the code already breaks it and exits 1, so it also works as a lint step in CI or a pre-commit hook. Claude is told to add a check when a rule can be checked by plain text. |
| **Replay a moment with and without a rule** | `nsit replay r4 "Change the checkout page title to 'Pay now'" [--model sonnet] [--retire]` runs the task twice with `claude -p`, each in a throwaway git worktree of the project (your uncommitted changes included, the plugin's own rules stripped out). Only the second run gets the rule. Bash is offered but never approved, so a command Claude tries is denied, not run, and shows in the report; edits land only in the throwaway copy, which is deleted afterwards. A rule with `enforce` or a `check` is judged by whether each run broke it ("without the rule: BROKE IT · with the rule: kept it · the rule changes the outcome"); any other rule by whether the commands and edited files differ. The result is kept on the rule and in `history.jsonl`, and `--retire` retires a rule that made no difference. **This is the plugin's only model call**: it uses the `claude` CLI already on your machine, signed in as you, and only when you type the command. |

**Never keeps a secret.** Before anything is stored, values from the project's `.env*` files, API keys and tokens (`sk-…`, `ghp_…`, `AKIA…`, JWTs, bearer tokens), `PASSWORD=…`-style pairs and passwords in URLs are replaced with `[redacted]`. Raw command output is never stored: for a failure, only one redacted error line is kept, for that session only.

## What it writes, and where

All in the project you use it in, as plain files you can read, review in a PR and commit:

| Path | What |
|---|---|
| `.claude/nsit/rules.json` | The store: every rule with text, why, who, when, source, scope, end condition, enforcement, status. Ended and replaced rules stay here with the reason. |
| `.claude/nsit/history.jsonl` | Append-only log: added, replaced, ended, and hand-written lines removed. |
| `.claude/nsit/state.json` | Counters: sessions seen, how often each written rule was broken, how often each rule was brought up or blocked, and commands that failed in several sessions (the command and one redacted error line). |
| `CLAUDE.md` | One managed block (between `never-say-it-twice:start/end` markers) with the project-wide rules. Outdated hand-written lines are removed only through `replaces_line`. |
| `.claude/rules/nsit-<id>-<slug>.md` | One file per folder rule, with `paths:` frontmatter. |
| `$TMPDIR/nsit-sessions/<session>.json` | Scratch state for one session (rules already shown, recent failures). Not used by later sessions. |
| `$TMPDIR/nsit-errors.log` | Hook errors. The hooks fail open: an error never blocks your session. |

Each rule reads like this in CLAUDE.md:

> **Leave the checkout page alone until the redesign branch is merged.** *Why:* Sara is rewriting it on the redesign branch and any change now causes merge conflicts. *From:* Mostafa Hanafy, 2026-12-04, the person, heads-up for future work. *Applies:* files matching `src/pages/checkout/**`. *Ends:* when branch `redesign` is merged. *Enforced:* breaking it is blocked. `r1`

## How it is built

```
solution/
  .claude-plugin/plugin.json
  hooks/hooks.json            SessionStart, UserPromptSubmit, PreToolUse, PostToolUse, PostToolUseFailure
  bin/nsit                    the command Claude runs (on PATH while the plugin is on), and the hook entry point
  lib/store.mjs               rules, provenance, redaction, rendering CLAUDE.md and .claude/rules
  lib/checks.mjs              end conditions, stale/misplaced/duplicate instructions, command and path matching
  lib/hooks.mjs               what each hook does
  lib/replay.mjs              nsit replay: the task with and without a rule (the only model call)
  skills/project-memory/      how to record, update, end and review rules
```

| Hook | Does |
|---|---|
| `SessionStart` | Ends rules whose condition holds, marks stale ones, scans the instructions, and tells Claude how to record rules plus what needs cleaning. |
| `UserPromptSubmit` | Notices decisions, corrections and "I told you before"; brings up rules for the task or folder the prompt names. |
| `PreToolUse` (Bash, Edit, Write) | Blocks enforced and written never-rules and edits that break a rule's check; stops a command a lesson says fails; brings up rules scoped to this file or command; lets `nsit` through without a prompt. |
| `PostToolUse` / `PostToolUseFailure` (Bash) | Learns from a failure followed by a working command, and from the same failure in two sessions; re-checks end conditions after git commands. |

`nsit` by hand: `nsit list`, `nsit check`, `nsit verify`, `nsit replay <id> "<task>"`, and `nsit add` / `nsit retire` with JSON on stdin (see the skill).

## Try it, test it

```bash
./try-plugin ~/some-project      # Claude in that project with only this plugin
node --test test/*.test.mjs      # 33 tests: each job, each extension, secrets, the permission shape, fail-open, review regressions
```

The tests build throwaway git projects and drive the hooks the way Claude Code does. During the build I also ran real headless sessions on a small demo shop, loaded like `try-plugin`: record a decision, recall it in the next session, block an edit to a frozen folder, end the freeze after `git merge`, replace stale CLAUDE.md lines, learn from a failing `pnpm` (and stop it the next session), back a "never moment" rule with a check that `nsit verify` runs, and replay the checkout freeze with and without its rule (without it, Claude edited the page; with it, it did not).

## Limits

- Detecting decisions in a prompt uses a word list; Claude makes the call on whether something is worth keeping.
- Written never-rules are read with a simple pattern: a negation and a backticked command or path in the same clause.
- Stale checks cover paths, package scripts, make targets and the package manager, not symbols inside files.
- Usage can only be counted for scoped rules: project-wide rules are always in CLAUDE.md, so they are never offered for retirement.
- Checks are plain text (`forbid`), not regular expressions or code, so a rule's check can never run anything.
- `nsit replay` runs each side once, so one run of a flaky task can mislead; it only adds the rule being tested, not the project's other rules, and it copies tracked files only (untracked files are left out).
- `branch-merged` relies on git history (merge commits, or the branch being contained in the default branch after it moved).

## Uninstall

`/plugin uninstall never-say-it-twice`. Your rules stay in the project as plain files; delete `.claude/nsit/`, `.claude/rules/nsit-*.md` and the managed block in `CLAUDE.md` to remove them.

## License

MIT
