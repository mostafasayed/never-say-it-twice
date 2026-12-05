**Their words:**
did you fix all note sent ?

**What I did:**
- Pulled the three feedback sets from the earlier chat: the install note, the 22-item review and the friend's 7 points plus the double period.
- Checked each one against the code, the README and the 62 tests. I ran the tests (62 pass) and ./check ("All good").
- Found two places where my fix differs from what was suggested:
  - Review item 14, second half: escalating on its own when a rule is broken after being shown in an earlier session. Not built; only the first half (the phrases, and naming the likely rule) is.
  - Review item 5: ids from two branches are renumbered when they clash, instead of using ids that can never clash.

**Files changed:** none (this entry only)

**Where it stands:** Done, all notes covered except those two partial items. Waiting for them to decide whether to build the auto-escalation.
