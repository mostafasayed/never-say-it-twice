**Their words:**
You can ELEVENLABS_API_KEY in ~/.zshrc file
you can use it, and write script if that will help and make extra credit for the demo

**What I did:**
- I found when each step starts in the video from screen-change times and frame strips.
- I wrote a 13-line voice-over script, each line timed to its step and short enough to fit before the next one.
- I read the ElevenLabs key from ~/.zshrc without printing it, and generated the lines with ElevenLabs (voice "Eric", model eleven_multilingual_v2). In the spoken text only, CLAUDE.md is read as "Claude dot M D" and npm as "N P M".
- I mixed the lines into the video with ffmpeg at their start times, and held the last frame 2.5 s longer so the closing line finishes.
- Result: 2:26, peak -3.4 dB. I saved it as demo-voiceover.mp4 in the repo folder and in Downloads, with the script text next to it.
- Nothing is committed or uploaded. The script text was sent to ElevenLabs, as you asked.

**Files changed:**
demo-voiceover.mp4, demo-voiceover-script.txt (new, untracked); a copy in Downloads.

**Where it stands:**
Done, waiting for them to watch it. Not committed.
