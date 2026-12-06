# Plan for a full score

**Their words:**
[pasted: a judge-style scoring of main at e57ee8a, 85/100 (51/60 on the six jobs; the lowest was "learn from failures" at 7/10, because a lesson left out the working replacement), followed by "give me instruction to make it 100/100" and that judge's five-step instruction: recovery lessons, live unprompted capture, one evolving project, a secret gate on every trial, and honest scoring over three tries, about 60 lines]

**What I did:**
- I read the failure-learning code. `npm run verify` → `npm run validate` is never treated as a fix: `doesSameJob` needs both scripts in one known group, and verify and validate are in none. So no nudge is given and no fix is stored, and the two-session lesson says only "don't run verify".
- I read the prompt hook. Its decision words miss passing phrasings such as "let's not touch… till it lands".
- I wrote a four-phase plan (recovery lessons, passing capture, a live evaluation harness, then fixing and reporting) and asked them to approve it. I changed no code.

**Files changed:** none (this entry only)

**Where it stands:** waiting for them to approve the plan.
