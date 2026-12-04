**Their words:**
- I got too much notes and comments:
  [pasted: a note that the one-line install command needs Claude Code v2.1.275+ and a suggested two-step fallback, about 8 lines]
  [pasted: a reviewer's report with 22 numbered findings on secrets, breakage, wrong keeps and blocks, and the README, about 50 lines]
  [pasted: a friend's feedback from trying the plugin on two Flutter monorepos: AGENTS.md support, prefix matching, `"enforce": true`, false stale/misplaced findings, worktrees, auto memory, about 110 lines]

**What I did:**
- I read the code behind the most serious claims. Confirmed: error text from failed commands is kept in `state.json` and in a learned rule's "why" (redaction only catches known secret shapes); `.env` files are read only at the project root; plain values without a digit pass the key=value redaction; the instruction files exclude `AGENTS.md`; version comparison reads prerelease tags as 0.
- Half right: a `rules.json` that can't be read is not lost (it is renamed to `.corrupt-…`), but the views are then rewritten from an empty store.
- I sorted all the notes by how much they affect scoring and proposed a phased fix plan. I changed no code.

**Files changed:** none (this log entry only)

**Where it stands:** Waiting for them to approve the plan.
