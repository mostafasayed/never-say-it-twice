# never-say-it-twice

A Claude Code plugin that gives Claude a project memory. It keeps what was agreed and learned while you work, with **who said it, when, why and where it applies**. It ends rules when their condition is met, notices when an instruction has gone stale because the code moved, brings a rule up only where it belongs, and **blocks** a rule that keeps getting broken instead of reminding Claude again.

Plain Node.js, no dependencies, **no network calls and no model calls of its own**. The thinking is done by the Claude session you are already in; the plugin's code is bookkeeping and checks.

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
| **Keep the instructions clean** | A new rule with the same topic or wording replaces the old one instead of sitting next to it. `replaces_line` removes an outdated hand-written line as its replacement is added. A new rule that names the same command or path as an existing one is flagged so Claude can retire or replace it. Duplicate lines across CLAUDE.md files are reported. |
| **Stop a rule being broken again** | Written "never/don't" rules in CLAUDE.md that name a command or path (``Never run `npm install` ``, ``Don't edit `src/generated/` ``) are blocked before the tool runs, with the rule and where it is written. Conditional ones ("…without running the tests first") get one reminder, then a block. Rules recorded with `enforce` are blocked every time, quoting why and who agreed it. |

**Never keeps a secret.** Before anything is stored, values from the project's `.env*` files, API keys and tokens (`sk-…`, `ghp_…`, `AKIA…`, JWTs, bearer tokens), `PASSWORD=…`-style pairs and passwords in URLs are replaced with `[redacted]`. Raw command output is never stored: for a failure, only one redacted error line is kept, for that session only.

## What it writes, and where

All in the project you use it in, as plain files you can read, review in a PR and commit:

| Path | What |
|---|---|
| `.claude/nsit/rules.json` | The store: every rule with text, why, who, when, source, scope, end condition, enforcement, status. Ended and replaced rules stay here with the reason. |
| `.claude/nsit/history.jsonl` | Append-only log: added, replaced, ended, and hand-written lines removed. |
| `.claude/nsit/state.json` | How many times each written rule was broken (for remind-then-block). |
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
  skills/project-memory/      how to record, update, end and review rules
```

| Hook | Does |
|---|---|
| `SessionStart` | Ends rules whose condition holds, marks stale ones, scans the instructions, and tells Claude how to record rules plus what needs cleaning. |
| `UserPromptSubmit` | Notices decisions, corrections and "I told you before"; brings up rules for the task or folder the prompt names. |
| `PreToolUse` (Bash, Edit, Write) | Blocks enforced and written never-rules; brings up rules scoped to this file or command; lets `nsit` through without a prompt. |
| `PostToolUse` / `PostToolUseFailure` (Bash) | Learns from a failure followed by a working command; re-checks end conditions after git commands. |

`nsit` by hand: `nsit list`, `nsit check`, and `nsit add` / `nsit retire` with JSON on stdin (see the skill).

## Try it, test it

```bash
./try-plugin ~/some-project      # Claude in that project with only this plugin
node --test test/*.test.mjs      # 15 tests: each job, secrets, the permission shape, fail-open
```

The tests build throwaway git projects and drive the hooks the way Claude Code does. During the build I also ran real headless sessions on a small demo shop, loaded like `try-plugin`: record a decision, recall it in the next session, block an edit to a frozen folder, end the freeze after `git merge`, replace stale CLAUDE.md lines, and learn from a failing `pnpm`.

## Limits

- Detecting decisions in a prompt uses a word list; Claude makes the call on whether something is worth keeping.
- Written never-rules are read with a simple pattern: a negation and a backticked command or path in the same clause.
- Stale checks cover paths, package scripts, make targets and the package manager, not symbols inside files.
- `branch-merged` relies on git history (merge commits, or the branch being contained in the default branch after it moved).

## Uninstall

`/plugin uninstall never-say-it-twice`. Your rules stay in the project as plain files; delete `.claude/nsit/`, `.claude/rules/nsit-*.md` and the managed block in `CLAUDE.md` to remove them.

## License

MIT
