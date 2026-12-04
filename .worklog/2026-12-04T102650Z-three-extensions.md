**Their words:**
- Yes, build extras

**What I did:**
- I built three extensions from the brief's list:
  - Repeated failures become a lesson by themselves: the same command failing the same way in two sessions is recorded as a lesson, with the working command if one was seen. A lesson about a command stops its first try in a session.
  - Retire rules that never matter: the plugin counts how often each scoped rule is brought up or blocks something, and offers rules unused for 20 sessions for retirement.
  - Back a rule with a check: an optional plain-text `check` blocks edits that would add the forbidden text, and a new `nsit verify` command lists existing breaks and exits 1.
- `nsit list` now shows usage counts and `nsit check` shows unused rules.
- I added 3 tests (18 in all, all passing). I fixed two things they found: failures were compared by the whole shell line instead of the main command, and the tests reused session ids across runs.
- I ran one real headless session on my demo shop. Claude recorded "use date-fns, never moment" with a check and ran `nsit verify`. The pnpm lesson from earlier stopped the failing `pnpm add`, and Claude used the working command straight away.
- I documented the extensions in the README.

**Files changed:** `solution/lib/store.mjs`, `solution/lib/hooks.mjs`, `solution/bin/nsit`, `test/nsit.test.mjs`, `README.md`

**Where it stands:** Done and pushed. Still open for the person: the demo video and the submission form.
