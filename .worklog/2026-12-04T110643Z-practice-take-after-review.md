**Their words:**
- Yes, practice take

**What I did:**
- I ran each beat of the video script again after the review fixes. Each beat was a fresh headless Claude session on my demo shop, loaded like try-plugin. There were 8 sessions, and I read each transcript.
- Every plugin behaviour worked:
  - the rule was kept and the stale CLAUDE.md lines were fixed;
  - the rule was recalled in a new session;
  - the "do it anyway" edit was blocked by the hook;
  - `npm install dayjs` was blocked by the written rule;
  - the lesson was kept, and a later session found it;
  - the merge ended the rule;
  - the "never moment" rule was kept with a check.
- One change to the video script: with "Seed the database." Claude read the seed script first and migrated before seeding, so no failure showed on camera. I changed the beat 4 prompt to "Run pnpm db:seed." and re-ran it. The seed failed, Claude migrated, the seed worked, and the lesson was kept.
- Seen, not changed: in beat 6, Claude picked `from 'moment'` as the check text, which a `require('moment')` would get past. Claude said so itself.
- I reset the demo shop afterwards.

**Files changed:** none in this repo (the video script in the prep folder outside this repo)

**Where it stands:** Done. The demo shop is clean. Waiting for the person to record and submit.
