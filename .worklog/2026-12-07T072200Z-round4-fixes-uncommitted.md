**Their words:**

(no new message; this entry continues the Fable loop)

**What I did:**

- I fixed Fable's round-4 findings in `solution/lib`:
  - **False blocks:** `find . -name X -delete` touches only what it matches, and formatters with `--check`/`--diff`/`-l` are not writes.
  - **Recall:** tool calls that only read (`cat`, `grep`, `git log`) no longer bring up task rules. `-ion`/`-ation` words match their verb (migration ↔ migrate, configuration ↔ configure).
  - **Learning:**
    - `mvn test` → `./mvnw test` and `eslint .` → `pnpm lint` are learned now; before, they never reached the fix check.
    - The lesson keeps the wrapper's `./`.
    - A refusal by the wrong package manager ("configured to use pnpm") followed by the right one is learned.
  - **Secrets:** "Passcode for the kiosk: 4417", "the alarm code is 2580" and a TOTP seed are caught. "Secret santa budget" and templates like `user:{id}:profile` are left alone. Fable's probe still stores 0 of 15.
  - **Expiry:**
    - "X is deleted" ends the rule when the file is gone;
    - "the redesign merges into main" is read as branch-merged;
    - a bare branch name resolves to `feature/redesign`;
    - 1/2/2027 gets a note that it could be read either way;
    - versions come from composer.json, setup.py, mix.exs and pubspec.yaml too.
  - **Scope:** "in docs", "under src", "within packages" scope the rule to that folder.
  - **Command bans:**
    - a variable used as the command (`c="npm install"; $c`);
    - secret injectors (`op run --`, `doppler run --`, `aws-vault exec … --`, `dotenv --`);
    - `parallel … :::`.
  - **Path bans:**
    - brace expansion, `xargs rm`, `$(find …)`, `git reset --hard`;
    - `npm run format`, by following the package script one level;
    - `go fmt ./...`, `jscodeshift`, `fastmod`, `sd`, `codemod`, `comby -i`;
    - `deno eval` writes, and `vim -c "…|wq"`.
  - **Cleanup:** a `just` recipe that is gone is flagged like a missing Make target.
- I added one round-4 test. It failed once on its first run and never again in 7 runs. I gave it a fresh session id per run, and the cause of that one failure is still unknown.
- 179 tests pass on the host and on Node 18 (non-root), and `./check` passes with one WARN (this work log not yet committed).
- I tried to update the README (test count 177 → 179, two Limits lines that are no longer true, the version-file list). The edits were not made: the auto-mode safety check returned no verdict five times in a row, so I stopped.

**Files changed:** solution/lib/shell.mjs, solution/lib/checks.mjs, solution/lib/hooks.mjs, solution/lib/store.mjs, test/nsit.test.mjs, this entry

**Where it stands:** not finished. Nothing from round 4 is committed or pushed yet. Next: the README edits, commit and push, the live runs, then Fable round 5.
