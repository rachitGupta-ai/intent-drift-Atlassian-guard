"""Builds the Intent Drift Guard demo assets: the narration audio, a cue sheet with exact timings
and a timed shot list, and the 6-slide deck (build_slides.py).

The narration follows the deck for the slide parts and docs/submission/video-script.md for the live
scenes. Each segment is a list of parts: a string is spoken; a (seconds, action) tuple marks an
on-screen action at that moment and holds silence for `seconds` so the action fits.

Voice: Kokoro (local neural TTS, kokoro-onnx), voice bm_george, by default. The model files are
downloaded into models/ on first run. ENGINE=say uses macOS `say` instead.

Run: .venv/bin/python build_demo.py     (VOICE=af_heart SPEED=1.05 ENGINE=say RATE=178 override)
"""
import json
import os
import re
import subprocess
import tempfile
import urllib.request
from pathlib import Path

from build_slides import build_slides

OUT = Path(__file__).resolve().parent
ENGINE = os.environ.get("ENGINE", "kokoro")
GAP_S = 1.0        # silence between segments, gives time to click
BREATH_S = 0.3     # silence between two spoken parts that have no pause between them
LIMIT_S = 300      # Codegeist: the video should be less than five minutes

if ENGINE == "kokoro":
    VOICE = os.environ.get("VOICE", "bm_george")      # b* = British English, a* = American English
    SPEED = float(os.environ.get("SPEED", "1.08"))    # 1.0 is about 156 words a minute for bm_george
    VOICE_LABEL = f"Kokoro {VOICE}, speed {SPEED}"
    MODEL_DIR = OUT / "models"
    MODEL_URL = "https://github.com/thewh1teagle/kokoro-onnx/releases/download/model-files-v1.0/"
    MODEL_FILES = ("kokoro-v1.0.onnx", "voices-v1.0.bin")
    # Spoken-only spellings: the phonemizer reads "Kiro" as "Kai-ro".
    PRONOUNCE = [(r"\bKiro\b", "Keyro")]
else:
    PREFERRED = ["Ava (Premium)", "Zoe (Premium)", "Allison (Premium)", "Susan (Premium)",
                 "Ava (Enhanced)", "Zoe (Enhanced)", "Samantha (Enhanced)", "Serena (Premium)"]
    _installed = subprocess.run(["say", "-v", "?"], capture_output=True, text=True).stdout
    VOICE = os.environ.get("VOICE") or next((v for v in PREFERRED if v in _installed), "Daniel")
    RATE = os.environ.get("RATE", "178")  # words per minute
    VOICE_LABEL = f"macOS say {VOICE}, {RATE} words a minute"
    PRONOUNCE = [(r"\bAI\b", "A.I."), (r"\bMCP\b", "M C P"), (r"\bKiro\b", "Keero")]

SEGMENTS = [
    ("S1", "SLIDES 1-2: title, then the problem", [
        "Every team now has AI coding agents writing changes. They are fast, but they drift.",
        (0, "Click to slide 2"),
        "This ticket asks for catalogue caching. The agent's plan also changes the edge deployment, "
        "the release pipeline, and the lock file. Review finds that late, or never. "
        "The intent is already written down, in Jira and in Confluence. Nothing compares the change to it.",
    ]),
    ("S2", "SLIDE 3: the solution", [
        "Intent Drift Guard moves that check before the pull request. It builds a versioned intent contract "
        "from the work item and its linked pages, as you, with your permissions. It scores the planned change, "
        "and answers allow, ask, or block, with the reasons. "
        "An agent can ask before it opens a pull request: a pre-flight check.",
    ]),
    ("S3", "LIVE (video scene 2): IDG-3 in Jira, reveal the panel, walk the contract", [
        (0, "Open IDG-3. Reveal the panel: the issue's ⋯ menu or Apps > Intent Drift Guard"),
        "Here is that ticket in Jira.",
        (3.5, "The panel renders above Activity; scroll to it"),
        "The app has assembled the intent contract from the work item, its epic, its links, "
        "and the linked Confluence page.",
        (0, "Point to the contract version, then the sources with links"),
        "Here are the sources, the acceptance criteria, and the declared areas.",
        (1.0, "Point to the acceptance criteria, then the declared areas"),
        (0, "Point to the completeness report; hold the cursor there"),
        "This report says which sources the app could not read. "
        "The app can see no more than I can, and it says when something is missing.",
    ]),
    ("S4", "LIVE (video scene 3): Kiro pre-flight over MCP: ASK, Path_To_Allow, then ALLOW", [
        (0, "Kiro: show the MCP panel listing the four tools"),
        "Now the same ticket from the agent's side. Kiro is connected to the app's MCP endpoint, "
        "with four tools, and no tool that approves anything.",
        (3.0, "Type: 'Implement IDG-3. Before you open a pull request, pre-flight the change with "
              "Intent Drift Guard.' Press enter"),
        "Before the pull request, the agent calls score change drift with the paths it plans to touch.",
        (3.0, "Show the five paths in the arguments (seed/preflight/02-agent-scope-creep.json), "
              "approve the call, wait for the result"),
        (0, "Result: ASK. Point to the three out-of-scope paths, then authorshipType: AGENT"),
        "The answer is ask. The app names the three paths outside the declared areas, "
        "and it read the change as agent-authored.",
        (0, "Point to pathToAllow: the removal, its resulting score, reachesAllow"),
        "Then path to allow: which planned paths, if left out, would make the verdict less restrictive. "
        "It is advice, and the revised plan is scored again.",
        (0, "The agent drops the three paths and calls score_change_drift again"),
        "The agent drops those paths and asks again.",
        (3.5, "Approve the call; the result is ALLOW. Do not open a pull request"),
        "Allow. The mistake cost an edit, not a review cycle.",
    ]),
    ("S5", "LIVE (video scene 4): IDG-4 protected-area BLOCK, then a refused self-approval", [
        (0, "Kiro: run score_change_drift with the paths from seed/preflight/03-protected-area.json "
            "(includes src/auth/tokenVerifier.ts); approve the call"),
        "Now a change that touches an auth path.",
        (3.5, "Result: BLOCK. Point to the reason code PROTECTED_AREA"),
        "Block, with the reason code protected area. The score is low, and it does not matter. "
        "Hard rules beat soft scores, and a calibration period never softens them.",
        (0, "Switch to IDG-4 in Jira, reveal the panel, show the BLOCK card and the app's Jira comment"),
        "An override needs a human. I raise one, with a justification.",
        (3.0, "Request an override of the BLOCK verdict, type a justification of 20+ characters, "
              "Submit the override request"),
        "Then I try to approve my own request.",
        (1.5, "Same account: click Approve override. Show SELF_APPROVAL_REJECTED"),
        "Refused. An agent cannot approve either. The request approval tool only opens a request, "
        "and an agent-origin approval is rejected and audited.",
        (0, "Kiro: show the tool list once more; no tool approves anything"),
    ]),
    ("S6", "LIVE (video scene 5): the workflow gate on IDG-4", [
        (0, "As the requester, click the gated transition into Done"),
        "The panel advises. The gate enforces. This workflow validator is on the transition into Done.",
        (1.0, "Jira shows the refusal: BLOCK, its reason codes, and a pointer to the panel"),
        "The first attempt is refused, and the message names the block and its reasons.",
        (1.5, "Try the transition again"),
        "A pending request is not an approval, so the second attempt is refused too.",
        (1.5, "Switch to the second account (project admin), open IDG-4, reveal the panel, Approve override"),
        "Now a second person, a project administrator, approves.",
        (3.0, "Back to the first account; try the transition a third time"),
        "The third attempt goes through. The verdict is still block in the record, "
        "and the approval is a separate, attributed event.",
        (0, "Show the panel: the BLOCK verdict and the separate approval event"),
    ]),
    ("S7", "LIVE (video scene 6): Intent Drift Guard Metrics, then partial context on IDG-6", [
        (0, "Jira > Apps > Intent Drift Guard Metrics: headline rates, split by authorship, gate failures"),
        "The dashboard tracks drift rate, override rate, who approves, "
        "and how many failures the gate stopped.",
        (1.0, "Open IDG-6 (links a page you cannot read) and reveal the panel"),
        "This work item links a page I cannot read.",
        (1.5, "Point to the POSSIBLY_OMITTED category and its reason; score any change"),
        "The report marks that category as possibly omitted, with the reason, "
        "and the verdict is tagged partial context.",
        (0, "Point to PARTIAL_CONTEXT on the verdict and the panel warning"),
        "The app says it could not tell, instead of treating silence as nothing there.",
    ]),
    ("S8", "SLIDE 4: key features (switch back to the deck)", [
        "All of this runs on Atlassian, as the user, through one set of four actions shared by Rovo "
        "and the MCP server, with a hard monthly spend cap on the model.",
    ]),
    ("S9", "SLIDE 5: security, a hijacked agent", [
        "The same check also contains a hijacked agent. If a prompt injection turns an agent against you, "
        "it might reach for the release pipeline, the dependencies, the auth code, or the tests. "
        "Those are risk markers, so the score goes up, and a protected area is blocked outright. "
        "The agent cannot approve its own change, or rewrite the intent to match. "
        "One limit: the guard reads paths and the change summary, not the code. "
        "A malicious line inside an in-scope file still needs code review.",
    ]),
    ("S10", "LIVE (video scene 7): eval/results/v1-20260131.md on GitHub, the baselines table", [
        (1.0, "Show the baselines table: keyword-overlap, scope-only, deterministic-coverage rows. No terminal"),
        "On 114 labelled cases, keyword overlap flags everything, and scope-only misses more than half "
        "the drift. Our own perfect score is a consistency check, so the baselines are the evidence.",
    ]),
    ("S11", "SLIDE 6: roadmap, then close", [
        "Next: verify the Teamwork Graph reads on more sites, score pull requests from Bitbucket and GitHub, "
        "add a merge check, and learn each team's normal change profile.",
        (0.6, "Hold on the closing line"),
        "Intent Drift Guard. Checking the plan against the intent, before the code exists.",
    ]),
]


def run(*args: str) -> str:
    return subprocess.run(args, check=True, capture_output=True, text=True).stdout.strip()


def duration(path: Path) -> float:
    return float(run("ffprobe", "-v", "error", "-show_entries", "format=duration",
                     "-of", "default=nw=1:nk=1", str(path)))


def spoken(text: str) -> str:
    for pattern, replacement in PRONOUNCE:
        text = re.sub(pattern, replacement, text)
    return text


_kokoro = None


def synthesize(text: str, wav: Path, tmp: Path) -> None:
    """Speak `text` into a 44.1 kHz mono wav."""
    raw = tmp / (wav.stem + "-raw" + (".wav" if ENGINE == "kokoro" else ".aiff"))
    if ENGINE == "kokoro":
        global _kokoro
        if _kokoro is None:
            import soundfile  # noqa: F401  (fail early with a clear import error)
            from kokoro_onnx import Kokoro
            MODEL_DIR.mkdir(exist_ok=True)
            for name in MODEL_FILES:
                if not (MODEL_DIR / name).exists():
                    print(f"Downloading {name} ...")
                    urllib.request.urlretrieve(MODEL_URL + name, MODEL_DIR / name)
            _kokoro = Kokoro(str(MODEL_DIR / MODEL_FILES[0]), str(MODEL_DIR / MODEL_FILES[1]))
        import soundfile
        samples, rate = _kokoro.create(spoken(text), voice=VOICE, speed=SPEED,
                                       lang="en-gb" if VOICE.startswith("b") else "en-us")
        soundfile.write(str(raw), samples, rate)
    else:
        subprocess.run(["say", "-v", VOICE, "-r", RATE, "-o", str(raw), spoken(text)], check=True)
    run("ffmpeg", "-y", "-i", str(raw), "-ar", "44100", "-ac", "1", str(wav))


def build_audio() -> list:
    cues, clips, t = [], [], 0.0
    with tempfile.TemporaryDirectory() as tmp_dir:
        tmp = Path(tmp_dir)
        silences = {}

        def silence(seconds: float) -> Path:
            ms = int(round(seconds * 1000))
            if ms not in silences:
                path = tmp / f"silence-{ms}.wav"
                run("ffmpeg", "-y", "-f", "lavfi", "-i", "anullsrc=r=44100:cl=mono", "-t", f"{ms / 1000:.3f}",
                    str(path))
                silences[ms] = path
            return silences[ms]

        for key, action, parts in SEGMENTS:
            start, beats, words, after_speech = t, [], [], False
            for i, part in enumerate(parts):
                if isinstance(part, tuple):
                    pause, cue = part
                    if pause > 0:
                        clips.append(silence(pause))
                        t += pause
                        after_speech = False
                    beats.append({"t": round(t - pause, 1), "do": cue})
                    continue
                if after_speech:
                    clips.append(silence(BREATH_S))
                    t += BREATH_S
                wav = tmp / f"{key}-{i}.wav"
                synthesize(part, wav, tmp)
                clips.append(wav)
                t += duration(wav)
                words.append(part)
                after_speech = True
            cues.append({"segment": key, "start": round(start, 1), "end": round(t, 1), "action": action,
                         "text": " ".join(words), "beats": beats})
            clips.append(silence(GAP_S))
            t += GAP_S
        listing = tmp / "concat.txt"
        listing.write_text("".join(f"file '{c}'\n" for c in clips))
        run("ffmpeg", "-y", "-f", "concat", "-safe", "0", "-i", str(listing),
            "-af", "loudnorm=I=-16:TP=-1.5:LRA=11", "-c:a", "aac", "-b:a", "192k", str(OUT / "narration.m4a"))
    return cues


def write_cue_sheet(cues: list) -> None:
    def mmss(s: float) -> str:
        return f"{int(s // 60)}:{int(s % 60):02d}"
    total = duration(OUT / "narration.m4a")
    lines = ["# Intent Drift Guard demo: cue sheet", "",
             f"Narration: narration.m4a ({VOICE_LABEL}, total {mmss(total)}; "
             f"Codegeist asks for less than {LIMIT_S // 60} minutes).", "",
             "Slides come from intent-drift-guard-slides.pptx. The live scenes follow "
             "docs/submission/video-script.md: run its **Before you record** checklist first "
             "(calibration minimum 0, protected area `**/auth/**`, the gate on the Done transition, "
             "a second project-admin account, no secrets on screen).", "",
             "If the S4 take returns `NO_PATH_TO_ALLOW`, the S4 narration no longer matches: rehearse "
             "Path_To_Allow on the exact fixture first, as the video script says.", "",
             "| Start | End | Seg | What to show on screen |", "|---|---|---|---|"]
    lines += [f"| {mmss(c['start'])} | {mmss(c['end'])} | {c['segment']} | {c['action']} |" for c in cues]
    lines += ["", "## Shot list (every on-screen action, in order)", "", "| At | Seg | Action |", "|---|---|---|"]
    lines += [f"| {mmss(b['t'])} | {c['segment']} | {b['do']} |" for c in cues for b in c["beats"]]
    lines += ["", "## Narration text", ""]
    lines += [f"**{c['segment']} ({mmss(c['start'])})** {c['text']}\n" for c in cues]
    (OUT / "CUE-SHEET.md").write_text("\n".join(lines))
    (OUT / "cues.json").write_text(json.dumps(cues, indent=2, ensure_ascii=False))
    if total >= LIMIT_S:
        print(f"WARNING: narration is {mmss(total)}, over the {LIMIT_S // 60}-minute limit")


if __name__ == "__main__":
    cue_list = build_audio()
    build_slides(cue_list)
    write_cue_sheet(cue_list)
    print(json.dumps([{k: c[k] for k in ("segment", "start", "end")} for c in cue_list]))
