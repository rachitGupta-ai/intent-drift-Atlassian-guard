"""Plays narration.m4a in the background and prompts each on-screen action from cues.json.

Keep this terminal off the recorded screen (second display, or behind the captured window).

  python3 play_narration.py            start from the top, after a countdown
  python3 play_narration.py --from S4  rehearse from a segment
  python3 play_narration.py --lead 3   warn 3 seconds before each action (default 2)
"""
import argparse
import json
import subprocess
import sys
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
AUDIO, CUES = HERE / "narration.m4a", HERE / "cues.json"
BOLD, DIM, GREEN, AMBER, RESET = "\033[1m", "\033[2m", "\033[32m", "\033[33m", "\033[0m"


def mmss(sec: float) -> str:
    return f"{int(sec // 60)}:{int(sec % 60):02d}"


def events(cues: list) -> list:
    """(time, kind, text) in playback order: a segment header, then its actions."""
    out = []
    for c in cues:
        out.append((c["start"], "segment", f"{c['segment']}  {c['action']}", c["text"]))
        out += [(b["t"], "action", b["do"], "") for b in c.get("beats", [])]
    return sorted(out, key=lambda e: (e[0], e[1] != "segment"))


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--from", dest="start_seg", help="segment to start from, e.g. S4")
    ap.add_argument("--lead", type=float, default=2.0, help="seconds of warning before an action")
    args = ap.parse_args()
    cues = json.loads(CUES.read_text())
    offset = 0.0
    if args.start_seg:
        match = [c for c in cues if c["segment"].lower() == args.start_seg.lower()]
        if not match:
            sys.exit(f"No segment {args.start_seg}; have {', '.join(c['segment'] for c in cues)}")
        offset = match[0]["start"]
    todo = [e for e in events(cues) if e[0] >= offset]

    print(f"{BOLD}Narration {mmss(cues[-1]['end'])}{RESET}, starting at {mmss(offset)}. "
          "Start the screen recording, then press Enter.")
    input()
    for n in (3, 2, 1):
        print(f"  {n}...", flush=True)
        time.sleep(1)
    player = subprocess.Popen(["ffplay", "-nodisp", "-autoexit", "-loglevel", "quiet",
                               "-ss", f"{offset:.2f}", str(AUDIO)])
    began = time.monotonic() - offset
    try:
        for at, kind, label, said in todo:
            lead = 0.0 if kind == "segment" else args.lead
            while time.monotonic() - began < at - lead:
                if player.poll() is not None:
                    return 0
                time.sleep(0.05)
            if kind == "segment":
                print(f"\n{GREEN}{BOLD}[{mmss(at)}] {label}{RESET}\n{DIM}{said}{RESET}", flush=True)
            else:
                print(f"{AMBER}{BOLD}  [{mmss(at)}] DO: {label}{RESET}", flush=True)
        player.wait()
        print(f"\n{BOLD}Narration finished. Stop the screen recording.{RESET}")
    except KeyboardInterrupt:
        player.terminate()
        print("\nStopped.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
