# Demo deck and narration

A narrated recording of the demo: six slides plus the live scenes from
[`../video-script.md`](../video-script.md), with a synthetic voice-over that plays while you screen-record.
Total length 4:54 (Codegeist asks for less than five minutes). The voice is Kokoro `bm_george`, a
neural text-to-speech model that runs locally.

| File | What it is |
|---|---|
| `intent-drift-guard-slides.pptx` | The 6-slide deck. Speaker notes carry each slide's narration and timing |
| `narration.m4a` | The voice-over (Kokoro `bm_george`, speed 1.08), timed to the cue sheet |
| `CUE-SHEET.md`, `cues.json` | Segment timings, a shot list of every on-screen action, and the narration text |
| `play_narration.py` | Plays the narration and prompts each on-screen action two seconds early |
| `add_narration.py` | Puts the clean narration onto a screen recording, aligned automatically, and trims the dead air |
| `build_demo.py` | The narration script. Regenerates the audio, the cue sheet, and the deck |
| `build_slides.py` | Generates the deck (python-pptx) |
| `voice-samples/` | The same 40-second opening in four Kokoro voices; `bm_george` and `af_heart` are kept for reuse ([notes](./voice-samples/README.md)) |

## Recording

1. Run the **Before you record** checklist in [`../video-script.md`](../video-script.md).
2. Press Cmd+Shift+5, choose **Record Entire Screen**, and under **Options** pick the built-in
   **Microphone**. macOS does not record sound the Mac plays itself; the mic picks up the narration
   from the speakers, which is what `add_narration.py` aligns against.
3. Start the recording, then run `python3 play_narration.py` in a terminal that is not on the captured
   screen, and press Enter. Follow the `DO:` prompts. `--from S4` rehearses from a segment.
4. Stop the recording when the player says the narration has finished.
5. `python3 add_narration.py ~/Desktop/<recording>.mov` writes `<recording>-narrated.mp4` with the clean
   narration in place of the mic track. It cuts the video to start 0.5 s before the narration and end
   1.5 s after it (about 4:56), so the lead-in before you pressed Enter does not count towards the
   limit; this re-encodes the video. `--no-trim` keeps the whole recording. Without a mic track, pass
   `--offset <seconds>` instead.

| Segment | Shows |
|---|---|
| S1 | Slides 1 and 2 |
| S2 | Slide 3 |
| S3 to S7 | Live: video-script scenes 2 to 6 |
| S8, S9 | Slides 4 and 5 |
| S10 | Live: video-script scene 7, the eval report |
| S11 | Slide 6 |

## Rebuilding

```bash
python3 -m venv .venv
.venv/bin/pip install python-pptx lxml kokoro-onnx soundfile
.venv/bin/python build_slides.py   # slides only
.venv/bin/python build_demo.py     # narration, cue sheet and slides (needs ffmpeg and ffprobe)
```

The first `build_demo.py` run downloads the Kokoro model files (about 350 MB) into `models/`, which is
git-ignored. `VOICE=af_heart` switches to the American female voice (`a*` voices are American English,
`b*` British), and `SPEED=1.0` is the voice's natural pace. Any change of voice or speed changes the
length, and the build warns when the narration reaches five minutes. `ENGINE=say` uses macOS `say`
instead.

Every spoken part in `build_demo.py` is a whole sentence: a clip that ends on a comma sounds final.
Names the phonemizer gets wrong are respelled for speech only (`Kiro` is spoken as `Keyro`).
