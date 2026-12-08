**Their words:**
where we are now ? at which step ?

**What I did:**
- The VHS and ttyd install finished (vhs 2.0.0, ttyd 1.7.7).
- I ran three short test recordings of the Claude screen. They turned up four problems, which I fixed:
  - the folder-trust prompt;
  - your personal CLAUDE.md being picked up from the home folder when the demo project sits under it;
  - my own session's environment leaking into the recording;
  - auto mode blocking the plugin's CLAUDE.md fix.
- The demo now runs from a neutral copy at /tmp/nsit-demo (demo-shop plus a link to the plugin repo), with a clean environment and `--permission-mode acceptEdits --allowedTools "Bash Edit Write"`.
- I wrote a VHS tape covering these beats:
  - teach the freeze rule (stale CLAUDE.md lines fixed at startup);
  - a new session recalls it and the edit is blocked;
  - `npm install dayjs` blocked;
  - the db:seed lesson;
  - merging redesign ends the rule;
  - showing the files.
- The recorder skips the waiting while Claude works.
- I reset demo-shop and started the recording in the background.

**Files changed:**
none in the repo (this log entry only). Scratch files: the tape and test recordings in the session scratchpad; the demo copy in /tmp/nsit-demo.

**Where it stands:**
Not finished. The recording is running; next I review it and send you the MP4.
