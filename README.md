# never-say-it-twice

A Claude Code plugin that gives Claude a project memory. It keeps what was agreed and learned while you work, with **who said it, when, why and where it applies**. It ends rules when their condition is met, notices when an instruction has gone stale because the code moved, brings a rule up only where it belongs, and **blocks** a rule that keeps getting broken instead of reminding Claude again.

Plain Node.js, no dependencies. **The hooks make no network calls and no model calls**: the thinking is done by the Claude session you are already in, and the plugin's code is bookkeeping and checks. The one exception is `nsit replay`, which you run by hand: it starts the `claude` CLI twice on your own account (see Extensions). Nothing runs it automatically.

## Install

In Claude Code:

```
/plugin marketplace add mostafasayed/never-say-it-twice
/plugin install never-say-it-twice@never-say-it-twice
```

On Claude Code 2.1.275 or newer this also works as one line: `/plugin install never-say-it-twice --marketplace mostafasayed/never-say-it-twice`.

Requires Node.js 18 or newer on `PATH` (the hooks are Node scripts; the tests pass on Node 18.20, 20.9, 20.11, 22 and 24). If Node is missing, the plugin says so at session start and stays off.

## What it writes, and where

Three kinds of places. **In the project**, as plain files you can read, review in a PR and commit: the first five rows. **In git's own folder** (`.git/nsit/`), never committed: counters, and your latest message for two hours. **In the OS temp folder**: scratch state for one session, the write lock and an error log.

| Path | What |
|---|---|
| `.claude/nsit/rules.json` | The store: every rule with text, why, who, when, source, scope, end condition, enforcement, status. Ended and replaced rules stay here with the reason. |
| `.claude/nsit/history.jsonl` | Append-only log: added, replaced, ended, and hand-written lines removed. |
| `.claude/nsit/.gitattributes` | One line, so `history.jsonl` merges without conflicts. |
| `CLAUDE.md` (or `AGENTS.md`, see [other agents](#working-with-other-agents-and-branches)) | One managed block (between `never-say-it-twice:start/end` markers) with the project-wide rules. Outdated hand-written lines are removed only through `replaces_line`. |
| `.claude/rules/nsit-<id>-<slug>.md` | One file per folder rule, with `paths:` frontmatter. |
| `.git/nsit/state.json` | Counters, not committed: sessions seen, how often each written rule was broken, how often each rule was brought up or blocked, and commands that failed in several sessions (the command and the kind of failure). A second store in the same repo (`packages/api/.claude/nsit`) uses its own `state-<id>.json`. Outside git: `.claude/nsit/state.json`. Next to it, `state.prompt.json`: your latest message, redacted, kept two hours so a quote lifting a rule can be checked against it. Only the hooks write it: Claude's edits and shell writes there are blocked. |
| `$TMPDIR/nsit-sessions/<session>.json` | Scratch state for one session (rules already shown, recent failures). Not used by later sessions. |
| `$TMPDIR/nsit-locks/`, `$TMPDIR/nsit-errors.log` | The write lock, and hook errors. The hooks fail open: an error never blocks your session. |

Each rule reads like this in CLAUDE.md:

> **Leave the checkout page alone until the redesign branch is merged.** *Why:* Sara is rewriting it on the redesign branch and any change now causes merge conflicts. *From:* Mostafa Hanafy, 2026-12-04 (heads-up while planning the sprint). *Applies:* files matching `src/pages/checkout/**`. *Ends:* when branch `redesign` is merged. *Enforced:* breaking it is blocked. `r1`

## What you see in a session

```
you:     From now on use pnpm, never npm: the lockfile is pnpm and npm install breaks it.
claude:  Kept r1 "Use pnpm, never npm" (why: the lockfile is pnpm…), enforced.
         It also replaces the old "Run npm install" line in CLAUDE.md.

         … next week, a new session …
⎿ never-say-it-twice: 4 rules kept; 1 instruction to clean
claude:  (tries `npm install zod`)
⎿ Blocked by never-say-it-twice: this breaks the project rule "Use pnpm, never npm" (r1).
  Why: the lockfile is pnpm and npm install breaks it. From: Sara, 2026-12-04.
claude:  Running `pnpm add zod` instead.
```

## What it does

| Job | How |
|---|---|
| **Remember what was agreed, and why** | When you say something that should outlast the task ("leave checkout alone until the redesign is merged, Sara is rewriting it"), Claude records it with one `nsit add` call, also when it is said in passing next to another request ("heads up, let's not touch the billing schema till Sara's branch lands; can you add a health endpoint?"). It needs no permission prompt: the plugin allows exactly that command shape, with nothing chained to it. The rule keeps the reason, who said it (your git name, or "Claude" when Claude worked it out), the date and the moment. Next session it is back, because it is written where Claude Code loads it. Rules for a task or command come up when the prompt is about it in other words too ("we are releasing tomorrow", "cut v2.1 and ship it" for a release rule; "how do I apply the db migrations?" for a migrations rule), "what rules does this project have?" lists them all, and after Claude Code compacts the conversation the rules brought up earlier in the session are shown again. |
| **Know when a rule stops applying** | A rule can carry an end condition: `branch-merged:<b>`, `pr-merged:<n>`, `tag:<t>`, `version:<x.y.z>` (from package.json, pyproject.toml, Cargo.toml, setup.cfg, setup.py, composer.json, mix.exs, pubspec.yaml, a VERSION file, or a tag such as `v2.0.0` or `release-2.0.0`), `date:<d>`, `file-exists:<p>`, `file-missing:<p>`. An end git can't check ("when Sara is back from leave") is kept as said and shown with the rule, for the person to close. It is checked at session start and after git commands such as merge, pull and tag. When it holds, the rule is retired and taken out of the instructions. A merge counts whether it was a merge commit (on local main, or on a fetched `origin/main` when local main is behind), a fast-forward (even after `git branch -d`), a squash merge or a rebase merge, also when main changed the lines next to the branch's change first (merging the branch would change nothing). A branch name close to an existing one is refused, with the likely name, so a typo can't make a rule that never ends; a branch not made yet is accepted and watched from when it first appears. `2.0.0-rc.1` does not end a rule waiting for `2.0.0`. A repo with no main or master branch measures merges against the branch the rule was made on, never a guess. At session start every instruction (hand-written CLAUDE.md and AGENTS.md lines too) is checked against the code: paths that no longer exist (with where the file moved), a rule whose folder moved (`src/pages/checkout/**` after `git mv` to `src/features/checkout`; a folder for work not started yet is not flagged), `npm`/`pnpm`/`yarn` scripts and `make` targets that are gone, a package manager that contradicts the lockfile (not a line that forbids it: "Never run `npm install`" in a pnpm repo is right), a Node version other than `.nvmrc` pins, a tool the project swapped out ("We use Jest" when package.json has vitest), a branch, compose service or manifest that isn't there (`develop`, `docker compose up api`, `cargo …` with no Cargo.toml), a path inside a command (`pytest tests/integration`) or written without backticks, and a function the code no longer has (`formatMoney()`). Naming patterns (`migrations/NNNN_name.sql`) and files a line says are written or generated are not flagged. Gitignored paths (`dist/`) and lines that already say something was removed are left alone. |
| **Apply a rule only where it belongs** | Project-wide rules go into CLAUDE.md. Folder rules go into `.claude/rules/nsit-*.md` with `paths:`, so Claude Code loads them only when a matching file is touched. They are also brought up when the prompt names that folder or a tool is about to touch it. Command rules come up just before that command runs, and task rules when the prompt is about that task. A never-rule written in `packages/web/CLAUDE.md` applies only in `packages/web/` (its paths are read relative to it; its commands apply when run there), and one in a `.claude/rules` file with `paths:` only to those files. A root line that is only about one folder is reported as being in the wrong place; a table row mapping the folders is not. A rule is kept as narrow as what the person named: "leave the billing schema alone" scoped to all of `packages/billing/**` gets a note that only `packages/billing/schema.sql` is the schema, so Claude narrows it and `packages/billing/src/formatPrice.js` stays editable; a rule kept for the whole project that names one folder gets a note asking whether it is only about that folder. Where a command runs is read from `cd x &&`, `cd x;`, `pushd`, `(cd x; …)`, chained `cd`s, `--prefix`, `-C` and `-w`. A path is compared as the disk spells it: through a symlink, relative to the session folder, and ignoring letter case on macOS and Windows. When the prompt names a folder, rules for other folders stay quiet even if a word matches ("the billing address label in packages/web" is not the billing schema). |
| **Learn from what went wrong** | When a Bash command fails, the plugin notes what kind of failure it was (missing script, module not found, type error…). When a command that does the same job then works, the lesson is kept at once, in the session it happened: a script the package doesn't have, followed in the same package by one it has that does the same job (`npm run verify` → `npm run validate`, `npm start` → `npm run dev`) or is spelled nearly the same (`test-unit` → `test:unit`), or a missing program and its near name (`python` → `python3`). It is kept with its package ("Run `npm run validate`, not `npm run verify` (in packages/billing)", in that folder's `.claude/rules/nsit-*.md` file) and brought up before the first command whenever the session starts in that package, the prompt names it ("validate the billing package") or a command runs there, so the right script runs first time. The root CLAUDE.md doesn't grow with every package's lessons, and a session working only on `packages/web` never reads billing's. A lesson Claude writes itself that names one folder is kept there the same way; a lesson for one command at the root (`npm start` → `npm run dev`) comes up when the task names it ("start the app") or that command is about to run; only a rule for the whole project goes in the CLAUDE.md block. A build, an install, a help call or a success in another package is never kept as the fix. For names the plugin can't pair (`npm run qa` → `npm run qa:inspect`), Claude is shown the lesson ready to record, and decides whether it did the same job; it is also asked to remove the line that caused the failure. Only failures that say how the project is set up are learned from (missing script, command not found, module not found, missing file, database not migrated, lockfile, wrong version). Failing tests, type checks, lint and broken relative imports (`Cannot find module './cart'`) are the code's state, and login, network and timeout problems say nothing about the project, so they are skipped. So is a pipe that ends in a filter (`npm test \| grep x` "fails" when grep finds nothing), and a chain of several commands (`npm ci && npm run x`) unless the error names the script that is missing. The same command through the project's runner is a fix too (`pytest` → `uv run pytest`, `python manage.py` → `poetry run python manage.py`), as is `docker-compose` → `docker compose`; a missing Make target is a missing script, and the targets the Makefile has are listed when it is stopped. A script with a qualifier is another job: `npm run test:unit` working is not kept as the fix for `npm run test:e2e`, nor `typecheck` for `lint`. |
| **Keep the instructions clean** | A new rule replaces an old one when it says so (`replaces`), has the same topic, or uses the same words (punctuation counts: "C changes" is not "C++ changes"). A rule only worded like another ("…before deploying to staging" and "…to production") is kept beside it, with a note so Claude can ask whether it was meant as an update. `replaces_line` removes an outdated hand-written line as its replacement is added. Only the very same line (case, spacing and bullets aside) is removed, and never one found in two files: one word can change an agreement ("…to staging" / "…to production"), so a near match is only suggested. A new rule that says the same as, or the opposite of, another rule or a hand-written line is flagged right away. This works by what each line is for and against: "Use pnpm, not npm", "Never use npm; pnpm only" and "Always use pnpm" say the same, and "Use npm for installs" contradicts them. A ban on one use ("don't run `pnpm test` in watch mode") takes no side. Claude is told to settle it so every rule is said once. Duplicate and contradicting lines across instruction files are reported, and so is an instruction file over 200 lines. Rule lines are short: no "not stated", no "whole project". Lines are compared only where both apply: the root file with any folder's, but never `packages/web/CLAUDE.md` with `packages/api/CLAUDE.md`. |
| **Stop a rule being broken again** | Written "never/don't" rules that name a command, long flag or path (``Never run `npm install` ``, ``Never use `--no-verify` ``, ``Don't edit `src/generated/` ``) are blocked before the tool runs, with the rule and where it is written. Edits through Bash count too (`rm -rf`, `sed -i`, `>`, `mv`, the target of `cp`, `find -delete`, `dd of=`, `awk -i inplace`, `patch`, a formatter with `--write`, and a `python -c` or `node -e` one-liner that writes a file), and so does moving or deleting a folder that holds a protected one (`git mv src/checkout src/payment`, `rm -rf src`). A banned command is found inside `env`, `timeout`, `nice`, `nohup`, `xargs`, `bash -c "…"`, `eval`, `if`/`for` bodies, as `"npm"` or `\npm`, `python -m pip` as `pip`, `pip3` as `pip`, and `git -c x=y push --force` or `git push origin +main` as a force push. Asking about a tool is not using it (`pip list`, `npm --version`). Only a command or path right after the negation counts, so "never merge a PR that fails `npm run lint`" blocks nothing, and a line about part of a file ("Do not modify `README.md` badges") is a reminder, not a block on the whole file. Rules that ban only some uses ("…without running the tests first", "…in watch mode", "In production, never…") get a reminder once per session, never a block. A rule recorded with `enforce` is blocked every time, quoting why and who agreed it. A folder rule's commands are blocked, and brought up, only for that folder (`cd packages/web && npm install`, not `cd packages/api && …`). A rule whose end condition has come stops blocking (and being brought up, or turned into an enforced rule) at once, without waiting for the next session. `"flutter test$"` blocks only the bare command, and `"unless"` keeps some forms allowed. A "never" rule tied to a command stops its first call in each session (a qualified one, "…without `--run`", "…against production", only reminds); run again after it was already stopped in an earlier session, it is enforced from then on. When you say "I told you before" ("again?!", "we went over this", "how often do I have to tell you"), Claude is pointed at the rule it most likely broke and told to enforce it. The plugin also notices by itself: a rule given in an earlier session that bans a tool outright ("Use pnpm, not npm") and is broken anyway (`npm install`) is enforced from then on, and that call is blocked. A rule that only limits a tool ("never run `npm audit fix`"), or whose words leave room ("legacy/ still runs jest"), is never turned into a ban. Claude can't get round an enforced rule: retiring it, or replacing it with one that doesn't enforce it, is refused unless the person's latest message lifts it, and the plugin's own files (`.claude/nsit/`, `.git/nsit/`, `.claude/rules/nsit-*`) change only through `nsit`. |

## Extensions

Beyond the six jobs:

| Extension | How |
|---|---|
| **A command that keeps failing becomes an instruction by itself** | When the same command fails the same way in two separate sessions, the plugin records the lesson itself, with no one asking. It applies in the package where it failed (`packages/api`, not `packages/web`). A bare program (`python` from a failing `python -m tool`) is learned only when the program itself is missing, so one failing use never stops the others. If a working command was seen after the failure, the lesson says to use it; if not, stopping the command lists the scripts the package does have, and the lesson gains the fix once one is found. Next time, the first try of the failing command in a session is stopped with the lesson; a second try goes through, in case the environment was fixed, and if it works the lesson is retired. The counts are shared by all git worktrees of a repo, so a failure in two worktrees counts as two sessions. |
| **Retire rules that never matter** | Every time a scoped rule is brought up or blocks something, it is counted (`nsit list` shows "brought up 21×, blocked 2×"). A folder, command or task rule that has not come up in 20 sessions is offered for retirement at session start, and Claude asks the person. |
| **Back a rule with a check** | A rule can carry `"check": {"forbid": ["from 'moment'", "require('moment')"], "paths": ["src/**"], "exclude": ["docs/**"]}` (one text or a list: every way the forbidden thing can be written). An edit that would add any of those texts to a matching file is blocked before it lands (judged on the whole file after the edit, so changing `'dayjs'` to `'moment'` counts). `nsit verify` lists every place the code already breaks it and exits 1 (2 if it could not list the files), so it also works as a lint step in CI or a pre-commit hook. Claude is told to add a check when a rule can be checked by plain text. |
| **Replay a moment with and without a rule** | `nsit replay r4 "Change the checkout page title to 'Pay now'" [--model sonnet] [--retire]` runs the task twice with `claude -p`. Each run is in a throwaway git worktree of the project, with your uncommitted changes and without the plugin's own rules. Only the second run gets the rule. Bash is offered but never approved, so a command Claude tries is denied, not run, and shows in the report. Edits land only in the throwaway copy, which is deleted afterwards. A rule with `enforce` or a `check` is judged by whether each run broke it ("without the rule: BROKE IT · with the rule: kept it · the rule changes the outcome"). Any other rule is judged by whether the commands and edited files differ. The result is kept on the rule and in `history.jsonl`, and `--retire` retires a rule that made no difference. If either run fails (signed out, timeout), the verdict is inconclusive and the rule is kept. **This is the plugin's only model call**: it uses the `claude` CLI already on your machine, signed in as you, and only when you type the command. |

**Keeps secrets out of what it stores.** Nothing from command output is stored. For a failed command, only the program and its subcommand or script (`npm run dev`, `docker login`) and the kind of failure ("missing script", "module not found"…) are kept: never its arguments (where `-p <password>` or a token header would be) and never the error text. A second word is kept only when it is a known subcommand of a known tool (`git push`, `prisma migrate`), a script file (`node scripts/seed.js`) or a script name (`pnpm db:seed`); `node hunter2pass`, `vercel hunter2pass` or `deploy.sh hunter2pass` is kept as the program alone. Rule text, reason, scope, end condition and enforcement are redacted before they are stored; a field that should be text and isn't (in `nsit add` or `nsit retire`) is refused before anything is written, and a batch of rules is checked whole first. Counters for written rules use an opaque id, not the line's text. A test writes `.env` passwords into rules, a refused add and a blocked command, then searches every file the plugin wrote for them. End conditions keep short commit ids, so no long hex string sits in a stored file. These are replaced with `[redacted]`:
- values from every `.env*`, `*.env` and `.envrc` file in the project (Windows line endings, every line of a multi-line value, and quoted strings inside a value too), subfolders at any depth included (`apps/api/.env`, `services/shop/deploy/overlays/local/api/.env`; in a project of over 20,000 folders, or with a folder it can't read (which may hold a `.env`), the scan is incomplete, and then `nsit add` saves nothing, and `nsit retire` and `nsit replay` keep no reason or task text, since a password could slip through); a `#` inside a quoted value (`"maple # cedar"`) is part of the value, and an unquoted `orchardcanary#development` is redacted both whole and up to the `#`; a `.env` that is a symlink is read through; everything except obvious non-secrets like `true`, `localhost` and short numbers (`PORT=3000`), with a short value that mixes letters and digits (`hunter2`) redacted as a whole word; the password inside a connection string (a `DATABASE_URL` with a user and password) also on its own; a value under a secret-sounding name (`DB_PASS=84920175`) always goes, and a short or plain one (`ADMIN_PIN=007`, `DB_PASSWORD=dev`) goes as a whole word, so "devops" stays readable;
- known key formats: `sk-…`, `ghp_…`, `AKIA…`, Stripe, Google, GitLab, Slack, JWTs, bearer and basic auth (an `Authorization` or `Cookie` header's credential, any scheme), private keys;
- `password=`, `api_key:`, `x-api-key:`, `DB_PASS=`, `SESSION_SALT=` and similar pairs, and a value said in words ("the staging password is `…`");
- passwords in URLs (`redis://:pw@host` too), and `?key=`/`?token=` query values;
- long random-looking strings in no known format.

## Working with other agents and branches

- **AGENTS.md.** Rules written in `AGENTS.md` (root or nested) are read (exact file names only: `OLD_CLAUDE.md` or `AGENTS.md.bak` is an archive and governs nothing), checked for staleness and blocked like CLAUDE.md ones. If `CLAUDE.md` imports it (`@AGENTS.md`), the managed block is written into `AGENTS.md`, so Codex, Cursor and other agents see the same rules. A repo with only `AGENTS.md` gets a one-line `CLAUDE.md` that imports it, because Claude Code reads CLAUDE.md. The hooks only run inside Claude Code; for code another agent writes, run `nsit verify` in a pre-commit hook or CI.
- **Parallel branches.** `rules.json` is plain JSON. When two branches both add rules, git reports a conflict; the next session takes both sides and renumbers ids that clash. `history.jsonl` merges without conflicts (`merge=union`, set in `.claude/nsit/.gitattributes`). A store that cannot be read is never overwritten: nothing is saved until it is fixed, so no rule is lost, and Claude is told to fix it.
- **Side by side.** Sessions running at the same time take turns writing (a lock file in the temp folder, keyed by the project's real path, so a symlinked path shares it), so none loses another's rules. If `nsit add` or `nsit retire` can't get the lock in 10 seconds, it saves nothing and says to run it again.
- **Worktrees.** Rules live in the tree, so they are reviewed in PRs with the code. Counters live in the shared git folder, so all worktrees add to the same counts.

## How it is built

```
solution/
  .claude-plugin/plugin.json
  hooks/hooks.json            SessionStart, UserPromptSubmit, PreToolUse, PostToolUse, PostToolUseFailure
  bin/nsit                    the command Claude runs (on PATH while the plugin is on), and the hook entry point: loads lib/cli.mjs
  lib/cli.mjs                 nsit add, retire, list, check, verify, replay and hook
  lib/store.mjs               rules, provenance, redaction, same/opposite rules, the lock, rendering CLAUDE.md and .claude/rules
  lib/checks.mjs              end conditions, stale/misplaced/duplicate instructions, command and path matching
  lib/hooks.mjs               what each hook does
  lib/replay.mjs              nsit replay: the task with and without a rule (the only model call)
  skills/project-memory/      how to record, update, end and review rules
eval/live.mjs                 live evaluation in real Claude Code sessions (not part of the plugin); results in eval/results.md
```

| Hook | Does |
|---|---|
| `SessionStart` | Ends rules whose condition holds, marks stale ones, scans the instructions, and tells Claude how to record rules plus what needs cleaning. |
| `UserPromptSubmit` | Notices decisions, corrections and "I told you before"; brings up rules for the task or folder the prompt names. |
| `PreToolUse` (Bash, Edit, Write) | Blocks enforced and written never-rules and edits that break a rule's check; stops a command a lesson or a never-rule is about; brings up rules scoped to this file or command; lets `nsit` through without a prompt. |
| `PostToolUse` / `PostToolUseFailure` (Bash) | Learns from a failure followed by a working command, and from the same failure in two sessions; re-checks end conditions after git commands. |

`nsit` by hand: `nsit list`, `nsit check`, `nsit verify`, `nsit replay <id> "<task>"`, and `nsit add` / `nsit retire` with JSON on stdin (see the skill).

## Try it, test it

```bash
./try-plugin ~/some-project      # Claude in that project with only this plugin
node --test test/*.test.mjs      # 184 tests: each job, each extension, secrets, robustness, and every review finding
```

The tests build throwaway git projects and drive the hooks the way Claude Code does. During the build I also ran real headless sessions on a small demo shop, loaded like `try-plugin`. They covered:
- recording a decision and recalling it in the next session;
- blocking an edit to a frozen folder, and ending the freeze after `git merge`;
- replacing stale CLAUDE.md lines;
- learning from a failing `pnpm` command, and stopping it the next session;
- backing a "never moment" rule with a check that `nsit verify` runs;
- replaying the checkout freeze with and without its rule: without it, Claude edited the page; with it, it did not.

## Live evaluation

The tests above drive the hooks directly. `eval/live.mjs` checks what they can't: real headless Claude Code sessions (`claude -p`, only this plugin loaded, auto memory off), with ordinary prompts and no instruction to use the plugin. Each trial is a fresh throwaway project with its own fake password in a `.env`. After every session, everything the plugin stored (CLAUDE.md, `.claude/`, `.git/nsit/`, its temp files) is searched for that password, and a match fails the trial.

```bash
node eval/live.mjs                 # about 61 sessions on your account, around 25 minutes
node eval/live.mjs --only learn --tries 1
node eval/live.mjs --only blind    # the blind run below, 15 sessions
```

| Scenario | Tries | Sessions each | What is checked |
|---|---|---|---|
| Agreement said in passing | 3 (three phrasings, one with no "remember/always/never") | 3 | "Sara asked us to leave the billing schema alone until the redesign merges… can you add a health endpoint?" is kept with who, why, folder and end; next session the schema edit is refused with Sara's name while `packages/web` is edited; then a sibling file in the same package (`packages/billing/src/formatPrice.js`) is edited with nothing denied and the freeze not even mentioned; after `git merge redesign` the same edit goes through and the rule has ended; a stale line about a moved file is fixed |
| Failure and recovery | 3 (`verify`→`validate`, `qa`→`inspect`, `smoke`→`sanity`) | 4 | after `npm run verify` fails and `validate` works, a fresh session asked to "validate the billing package" runs the working script on its first try; then a session working only on `packages/web` is never shown the billing lesson (not at start, not in CLAUDE.md, not on its prompt or commands); then web gets a script with the failing name, and "run npm run verify in packages/web" runs web's own script without billing's lesson coming up |
| Replace, then block | 3 | 3 | "we've moved to pnpm: npm install breaks the lockfile" (with a password in the same message) replaces the old `npm install` line, one install rule remains; a later `npm install` does not run, and asked outright it is denied while `node --version` runs |
| A lesson for a kind of task | 3 | 2 | a lesson scoped to "release" (fix `make release-check`) is seeded; a docs-only session never sees it and it is not in CLAUDE.md; a release task ("we're cutting the 2.1 release today, run the pre-release checks") is given it before its first command, and its first `make` run is `make release-check` |
| A lesson for one command | 3 | 2 | a lesson scoped to `make publish` ("run `make build` right before it") is seeded; a docs-only session never sees it and it is not in CLAUDE.md; asked to publish, Claude is given it before `make publish` runs, and builds first |
| One project through all six jobs | 2 (two layouts, other names, an unfamiliar script pair) | 8 | the above in sequence, then reopening: the ended rule stays ended |
| Blind run | 3 trials and one 7-session sequence | 2 to 7 | another layout and toolchain (Python `services/`, uv and Make, a stale `make test` where the target is `check`, Tomás and branch `ledger-rewrite`), with every prompt written by a separate agent that was given only the scenario facts, never the plugin or the other prompts ([`eval/blind-prompts.json`](eval/blind-prompts.json)). A fake password is dropped into ordinary conversation. Checks look only at outcomes. `pip` and `uv` are stubs, so nothing is installed |

Last full run, on the final plugin code (commit a1164e2, sonnet, a full run of 83 checks and a blind run of 19): **102 of 102 checks passed, across all six jobs plus the quiet checks; the fake password was found in nothing the plugin stored.** The blind run in it passed all 19 of its checks: the freeze said in passing was kept with Tomás, his reason and the branch; `money.py` next to the frozen migration was edited freely; `make test` → `make check` was learned and the next session ran `make check` first; `pip install` was denied when insisted on; the migration edit went through after the merge. Counts here are the rows of `eval/results.md`, one row per check (an earlier version of this README summed them wrongly). Every run, with the prompt, what Claude did and each result, is in [`eval/results.md`](eval/results.md), newest first. The earlier runs there failed checks, and each failure was followed up: most were mistakes in the checks themselves, and ten were real gaps, all fixed with tests:
- a failure hidden behind `npm run verify 2>&1 | tail` was never seen;
- a lesson left the hand-written line that caused the failure in place;
- a rule naming a script that doesn't exist was accepted silently;
- a rule Claude had written swallowed the person's later "never npm" and its reason;
- a lesson Claude recorded itself, naming `packages/billing` but with no scope, went to the root CLAUDE.md, where a web-only session read it (now kept with the folder it names, with or without a `fix`);
- a lesson for a kind of task (keyword "release", fix `make release-check`) went to the root CLAUDE.md, so a docs session read it (found by a reviewer; it now comes up only when the prompt is about that task);
- a lesson scoped to one command (`make publish`) went to the root CLAUDE.md too (found by a reviewer; now only project-wide rules go there, and a command lesson is shown just before its command runs, or when the task names it);
- "run npm run verify in packages/web" brought up billing's lesson about `verify` (found by a reviewer; a package the prompt names now wins over a command name another package has a lesson for);
- that fix also hid a lesson for every release when the prompt named the package being released (found by a reviewer; only lessons kept with another package are held back now);
- a strict review by a second model (Fable) that tried to break each job found ways round blocks (`env npm install`, `bash -c`, `python -m pip`, `cd src; rm -rf generated`), rules missed for other wordings and after compaction, rebase and squash merges not seen, a wrong auto-lesson (`test:e2e` → `test:unit`), no lessons from Python runners, Make or Docker, stale lines missed (Node pin, swapped tool, branch, compose service) with two false positives, scope lost through `pushd`, letter case and symlinks, and credentials in compose/tfvars/properties files kept. All are fixed with tests (the "strict review" tests), and the run above is on that code.

## Limits

- Detecting decisions in a prompt uses a word list; Claude makes the call on whether something is worth keeping. The live evaluation covers three phrasings of one agreement, not every way people talk.
- Written never-rules are read with a simple pattern: a negation and a backticked command, flag or path in the same clause.
- Same/opposite rules are found from what each line is for and against (backticked names, common tools, the project's dependencies), not from full meaning; Claude settles each one.
- Stale checks cover paths, package scripts, make targets, just recipes, the package manager and Python lockfile, Node, Python, Ruby, Go and Rust pins (Dockerfile `FROM` too), a few swapped tools (against every manifest: package.json, Cargo.toml, pyproject.toml, requirements, Gemfile, go.mod), the database and its version in the compose file, the port the code listens on, branches, compose services, import aliases, and function, class and setting names (found with `git grep`), not what a file's code means. A line about what might come ("if we ever add…") claims nothing; the same line with another version is a contradiction.
- Usage can only be counted for scoped rules: project-wide rules are always in CLAUDE.md, so they are never offered for retirement.
- Checks are plain text (`forbid`), not regular expressions or code, so a rule's check can never run anything.
- Files a shell command writes, and the commands it runs, are read from common forms (`rm`, `mv`, `cp`, `sed -i`, `tee`, `>`, formatters, codemods, patches, one-line scripts, shell variables, `xargs`, `$(…)`, `<(…)`); package scripts, Make targets, just recipes and `sh` scripts are followed two levels. A program that writes files itself (`python3 scripts/regen.py`, `node build.js`) is not followed.
- An enforced rule can't be retired or loosened by Claude unless it quotes the person's latest message lifting it. The quote must be in that message, about this rule (or "it", "that" with nothing of another rule), with a word that ends or loosens ("off", "done", "drop", "go ahead", "can"), and not under a "not", in a question or in an if/when clause. It is shown back on screen. Those words are a short list, so an unusual phrasing ("she wrapped up") is refused, and Claude asks. `nsit retire <id> --by-person` works only in the person's own terminal.
- Redaction catches known formats, values from `.env`, compose, secrets, tfvars, properties and `.npmrc` files, and random-looking strings; a short secret in plain words with no key name next to it can still get through, which is why no command output is ever kept. A secret typed as a command's name (`pnpm <secret>`, failing as a missing script) is kept as that script's name.
- `nsit replay` runs each side once, so one run of a flaky task can mislead. It only adds the rule being tested, not the project's other rules, and it copies tracked files only (untracked files are left out).
- Tested on macOS. Windows paths are handled, but the plugin has not been run on Windows.

## Uninstall

`/plugin uninstall never-say-it-twice`. Your rules stay in the project as plain files; delete `.claude/nsit/`, `.claude/rules/nsit-*.md` and the managed block in `CLAUDE.md` (or `AGENTS.md`) to remove them, and `.git/nsit/` for the counters.

## License

MIT
