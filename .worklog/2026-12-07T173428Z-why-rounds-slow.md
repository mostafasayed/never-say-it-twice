**Their words:**

the round of score and fix took too much time, is it becaue of eval ?

**What I did:**

- I explained where the time goes in a round:
  - Fable's scoring took about 22 minutes;
  - my fixes covered 14 groups of findings;
  - each full test run takes about 3 minutes, plus the Node 18 run;
  - a full live run takes about an hour.
- The live run doesn't hold up Fable, but it loads the plugin from the working folder. That stopped me editing while it ran, and I had to stop one rerun.
- I suggested three changes:
  - run the live checks from a separate git worktree;
  - run them only on the final commit;
  - send Fable a commit as soon as it is pushed.

**Files changed:** this entry

**Where it stands:** waiting on the test run and on their answer about the suggested change.
