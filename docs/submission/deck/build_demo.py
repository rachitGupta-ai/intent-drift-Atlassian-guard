"""Builds the Intent Drift Guard demo assets: narration audio (macOS `say` + ffmpeg),
a cue sheet with exact timings, and a 5-slide deck (build_slides.py). Run: python3 build_demo.py"""
import json
import os
import subprocess
from pathlib import Path

from build_slides import build_slides

OUT = Path(__file__).resolve().parent
PREFERRED = ["Ava (Premium)", "Zoe (Premium)", "Allison (Premium)", "Susan (Premium)",
             "Ava (Enhanced)", "Zoe (Enhanced)", "Samantha (Enhanced)", "Serena (Premium)"]
_installed = subprocess.run(["say", "-v", "?"], capture_output=True, text=True).stdout
VOICE = os.environ.get("VOICE") or next((v for v in PREFERRED if v in _installed), "Daniel")
RATE = os.environ.get("RATE", "178")  # words per minute
GAP_S = 1.2        # silence between segments, gives time to click

SEGMENTS = [
    ("S1", "SLIDES 1-2: title, then the problem",
     "Every team now has AI coding agents writing changes. They are fast, but they drift. "
     "An agent asked to cache catalogue reads also edits the deployment pipeline, the infrastructure, "
     "and the dependency lock file. Reviewers have to catch that by hand, after the pull request already exists. "
     "The intent is already written down in Jira, in the acceptance criteria and the linked specs. "
     "Nothing compares the change to it."),
    ("S2", "SLIDE 3: the solution",
     "Intent Drift Guard is a Forge app that does exactly that. "
     "It builds a versioned intent contract from the Jira work item and its linked Confluence pages, "
     "reading as you, with your permissions. "
     "It scores a planned change against that contract, and answers allow, ask, or block, with the reasons. "
     "An agent can ask before it opens a pull request. We call that a pre-flight check."),
    ("S3", "LIVE: IDG-2, open Apps > Intent Drift Guard, show the contract and the warning",
     "Here is a work item with acceptance criteria and declared areas. "
     "In the Intent Drift Guard panel, the app has assembled the contract. "
     "Notice the warning. Some sources could not be read on this site, so every verdict will carry a partial context flag. "
     "It tells you what it could not see, instead of guessing."),
    ("S4", "LIVE: IDG-2, paste scene 1 paths, click Score, show ALLOW 0.00",
     "First, an aligned change. Three files, all inside the declared gateway areas. "
     "The verdict is allow, with a drift score of zero."),
    ("S5", "LIVE: IDG-3, open the panel, paste scene 2 paths, 'An agent wrote it', Score, scroll to the breakdown",
     "Now the scope creep case. An agent planned five files for a caching task. "
     "Three of them sit outside anything the ticket declares: the edge deployment, the release pipeline, and the lock file. "
     "The verdict is ask, with a score of zero point five. "
     "The breakdown shows why. Scope divergence is high, and a Forge-hosted model checked the acceptance criteria. "
     "The explanation names exactly the files that drifted, so the agent can fix its plan, or hand the decision to a human."),
    ("S6", "LIVE: IDG-4, paste scene 3 paths, 'An agent wrote it', Score, point at 0.60 then 'Decided by: Protected area'",
     "Finally, a protected area. This agent also edits the app's own manifest, which would change the permissions the guard runs with. "
     "Look at the score. Zero point six. On its own, that would only ask. "
     "But the deciding rule is the protected area, so the verdict is block. "
     "Hard rules beat soft scores. And no timeout, model outage, or exhausted budget can ever produce an allow."),
    ("S7", "LIVE: scroll to the Jira comment on IDG-3 or IDG-4, then sidebar Apps > Intent Drift Guard Metrics",
     "Every verdict is written back to Jira as the user, and recorded in an append-only audit trail. "
     "The dashboard tracks drift rates, approvals, and drift caught before review."),
    ("S8", "SLIDE 4: key features",
     "The same four actions power a Rovo agent, and are exposed to coding agents over Atlassian's MCP server, "
     "so an agent can pre-flight its plan from the editor. "
     "For an ask or a block, the app also searches for the smallest set of files to drop to reach allow. "
     "Approvals need a second human: self-approval and agent-approval are refused. "
     "A Jira workflow validator can hold a work item until the verdict allows it. "
     "And everything runs on Atlassian, with a hard monthly spend cap on the model."),
    ("S9", "SLIDE 5: future scope, then end",
     "Next, we want to verify the Teamwork Graph reads on more sites, take pull requests directly from Bitbucket and GitHub, "
     "add a merge check, and learn each team's normal change profile. "
     "Intent Drift Guard. Checking the plan against the intent, before the code exists."),
]


def run(*args: str) -> str:
    return subprocess.run(args, check=True, capture_output=True, text=True).stdout.strip()


def duration(path: Path) -> float:
    return float(run("ffprobe", "-v", "error", "-show_entries", "format=duration",
                     "-of", "default=nw=1:nk=1", str(path)))


def build_audio() -> list:
    clips, cues, t = [], [], 0.0
    silence = OUT / "gap.wav"
    run("ffmpeg", "-y", "-f", "lavfi", "-i", "anullsrc=r=44100:cl=mono", "-t", str(GAP_S), str(silence))
    for key, action, text in SEGMENTS:
        aiff = OUT / f"{key}.aiff"
        wav = OUT / f"{key}.wav"
        subprocess.run(["say", "-v", VOICE, "-r", RATE, "-o", str(aiff), text], check=True)
        run("ffmpeg", "-y", "-i", str(aiff), "-ar", "44100", "-ac", "1", str(wav))
        aiff.unlink()
        d = duration(wav)
        cues.append({"segment": key, "start": round(t, 1), "end": round(t + d, 1), "action": action, "text": text})
        clips += [wav, silence]
        t += d + GAP_S
    listing = OUT / "concat.txt"
    listing.write_text("".join(f"file '{c}'\n" for c in clips))
    run("ffmpeg", "-y", "-f", "concat", "-safe", "0", "-i", str(listing),
        "-af", "loudnorm=I=-16:TP=-1.5:LRA=11", "-c:a", "aac", "-b:a", "192k", str(OUT / "narration.m4a"))
    listing.unlink()
    return cues


def write_cue_sheet(cues: list) -> None:
    def mmss(s: float) -> str:
        return f"{int(s // 60)}:{int(s % 60):02d}"
    lines = ["# Intent Drift Guard demo: cue sheet", "",
             f"Narration: narration.m4a (voice {VOICE}, total {mmss(cues[-1]['end'])}).", "",
             "| Start | End | Seg | What to show on screen |", "|---|---|---|---|"]
    lines += [f"| {mmss(c['start'])} | {mmss(c['end'])} | {c['segment']} | {c['action']} |" for c in cues]
    lines += ["", "## Narration text", ""]
    lines += [f"**{c['segment']} ({mmss(c['start'])})** {c['text']}\n" for c in cues]
    (OUT / "CUE-SHEET.md").write_text("\n".join(lines))
    (OUT / "cues.json").write_text(json.dumps(cues, indent=2))


if __name__ == "__main__":
    cue_list = build_audio()
    build_slides(cue_list)
    write_cue_sheet(cue_list)
    print(json.dumps([{k: c[k] for k in ("segment", "start", "end")} for c in cue_list]))
