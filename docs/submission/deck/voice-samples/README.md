# Voice samples (Kokoro neural TTS)

Chosen for voice-overs: **`bm_george.wav`** (British male) and **`af_heart.wav`** (American female).
`af_bella.wav` and `am_michael.wav` are the alternatives that were not picked.

All four are Kokoro v1.0 voices, generated locally (no API key, nothing sent off the machine).

| Voice | Kokoro voice id | Language code | Natural pace at speed 1.0 |
|---|---|---|---|
| British male | `bm_george` | `en-gb` | about 156 words a minute |
| American female | `af_heart` | `en-us` | about 162 words a minute |

## Reusing a voice in another project

The model files (about 350 MB, `kokoro-v1.0.onnx` and `voices-v1.0.bin`) are not in the repository.
`../build_demo.py` downloads them into `../models/` on its first run, or get them from
<https://github.com/thewh1teagle/kokoro-onnx/releases/tag/model-files-v1.0>. Install the Python
packages with `pip install kokoro-onnx soundfile`.

```python
import soundfile as sf
from kokoro_onnx import Kokoro

k = Kokoro("models/kokoro-v1.0.onnx", "models/voices-v1.0.bin")
samples, rate = k.create("Your script here.", voice="bm_george", speed=1.0, lang="en-gb")
sf.write("voice-over.wav", samples, rate)
```

Tips from the Intent Drift Guard build (`../build_demo.py`):
- Synthesize whole sentences. A clip that ends on a comma ends with a falling, final-sounding tone.
- Put about 0.3 s of silence between clips, and longer pauses where something happens on screen.
- The phonemizer guesses names: "Kiro" comes out as "Kai-ro", so the script speaks "Keyro" instead.
  Check a name with `from kokoro_onnx.tokenizer import Tokenizer; Tokenizer().phonemize("Kiro", "en-gb")`.
- `speed=1.08` keeps the same voice and fits more words into a time limit without sounding rushed.
