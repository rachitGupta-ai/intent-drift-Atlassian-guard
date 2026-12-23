# Demo deck and narration

A narrated recording of the demo: six slides plus the live scenes from
[`../video-script.md`](../video-script.md), with a synthetic voice-over that plays while you screen-record.
Total length 4:49 (Codegeist asks for less than five minutes).

| File | What it is |
|---|---|
| `intent-drift-guard-slides.pptx` | The 6-slide deck. Speaker notes carry each slide's narration and timing |
| `narration.m4a` | The voice-over (macOS `say`), timed to the cue sheet |
| `CUE-SHEET.md`, `cues.json` | Segment timings, a shot list of every on-screen action, and the narration text |
| `play_narration.py` | Plays the narration and prompts each on-screen action two seconds early |
| `add_narration.py` | Puts the clean narration onto a screen recording, aligned automatically |
| `build_demo.py` | The narration script. Regenerates the audio, the cue sheet, and the deck |
| `build_slides.py` | Generates the deck (python-pptx) |

## Recording

1. Run the **Before you record** checklist in [`../video-script.md`](../video-script.md).
2. Press Cmd+Shift+5, choose **Record Entire Screen**, and under **Options** pick the built-in
   **Microphone**. macOS does not record sound the Mac plays itself; the mic picks up the narration
   from the speakers, which is what `add_narration.py` aligns against.
3. Start the recording, then run `python3 play_narration.py` in a terminal that is not on the captured
   screen, and press Enter. Follow the `DO:` prompts. `--from S4` rehearses from a segment.
4. Stop the recording when the player says the narration has finished.
5. `python3 add_narration.py ~/Desktop/<recording>.mov` writes `<recording>-narrated.mp4` with the clean
   narration in place of the mic track. Without a mic track, pass `--offset <seconds>` instead.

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
pip install python-pptx lxml
python3 build_slides.py   # slides only
python3 build_demo.py     # narration, cue sheet and slides (macOS, needs ffmpeg and ffprobe)
```

`build_demo.py` picks the first installed voice from its preferred list (Ava, Zoe, Allison and other
Premium or Enhanced voices) and falls back to Daniel. `VOICE=... RATE=...` override both.
