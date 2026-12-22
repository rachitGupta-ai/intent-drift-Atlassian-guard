# Demo deck and narration

| File | What it is |
|---|---|
| `intent-drift-guard-slides.pptx` | The 5-slide deck shown around the live demo. Speaker notes carry each slide's narration and timing |
| `narration.m4a` | The recorded voice-over (3:18), timed to the cue sheet |
| `CUE-SHEET.md`, `cues.json` | When to switch slides or click in the live Jira site, with the exact narration text |
| `build_slides.py` | Generates the deck (python-pptx). Speaker notes come from `cues.json` |
| `build_demo.py` | Regenerates the narration (macOS `say` + ffmpeg), the cue sheet, and the deck |

Rebuild only the slides:

```bash
pip install python-pptx lxml
python3 build_slides.py
```

Rebuild everything, including the audio (macOS only, needs `ffmpeg` and `ffprobe` on the path):

```bash
python3 build_demo.py
```

Slide order is tied to the narration: segment S1 covers slides 1 and 2, S2 is slide 3, S3 to S7 are the
live demo, S8 is slide 4, and S9 is slide 5.
