**Their words:**
- ok, lets make some stuff:
  here is the starter kit: https://github.com/proxify-hackathons/never-say-it-twice-starter
  [pasted: the challenge brief: what to build, rules, the six core capabilities, what to submit, about 30 lines]
  make sure all things covered, check the starter kit as well

**What I did:**
- I cloned the starter kit and compared it with this repo:
  - The kit's files are unchanged here, apart from the owner name in the marketplace file.
  - `./check` passes, and the repo is public on main.
  - The kit has no practice app: its checklist asks for a video "on a project of your own", so the demo shop works for that.
- I went through the six jobs and the submission checklist against the plugin. All of it was covered except one part of job 5, "keep the files short": nothing warned about long instruction files.
- I added that warning. A CLAUDE.md or rules file over 200 lines is now reported when a session starts and by `nsit check`, and Claude is told how to shorten it. I added a test (32 in all, all passing) and updated the README.
- Of the kit's extension ideas, three are built. "Replay a corrected moment with and without an instruction" is not.

**Files changed:** `solution/lib/checks.mjs`, `solution/lib/hooks.mjs`, `test/nsit.test.mjs`, `README.md`

**Where it stands:** Done and pushed. The replay extension is not built; I offered it. Still the person's part: the video and the submission.
